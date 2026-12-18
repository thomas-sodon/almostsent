// The background job: find unfinished Tally responses that have gone quiet, and send them on.
//
// Every minute the cron picks accounts that are due (each is polled about every 5 minutes),
// lists each enabled form's partial submissions, and queues one delivery per destination
// for each partial that has had no new answer for the form's idle time. Each partial is
// queued once. If a partial we sent later turns into a finished submission, a short
// "completed" event follows. Answers are fetched from Tally when a delivery is sent and
// never stored.
//
// One cron run is one Worker invocation, and Cloudflare caps what an invocation may do
// (on Workers Free: 50 subrequests and 50 D1 queries). Every fetch and query goes through
// a Budget, and work is only started when the budget can finish it, so a run never stops
// halfway through a step.

import { decrypt, randomId } from "./crypto";
import type { AccountRow, DeliveryRow, DestinationRow, Env, FormRow, PartialRow } from "./db";
import { firstActivity, hasAnswer, partialEvent, send, type CompletedEvent, type Kind, type RelayEvent } from "./destinations";
import { lastActivity, respondentOf, Tally, TallyError, type Fetch, type TallyQuestion, type TallySubmission } from "./tally";

const MIN = 60_000;
export const POLL_MS = 5 * MIN;
export const LIMITS = {
  /** Tally allows 100 requests a minute per key. Per account and run: */
  pollCalls: 25,
  sendCalls: 15,
  partialPages: 4,
  pageSize: 500,
  accountsPerRun: 25,
  /** Per account and run, so one account's backlog can't take a whole run. */
  sendsPerRun: 20,
  maxAttempts: 6,
  /** Longer than any run can last, so a lock never expires while its run is still going. */
  lockMs: 16 * MIN,
  /** A delivery claimed but never finished becomes due again after this. */
  leaseMs: 20 * MIN,
};
/** Per-invocation limits, a little under Cloudflare's. */
export const PLAN_LIMITS = {
  free: { fetches: 45, queries: 45 },
  paid: { fetches: 900, queries: 900 },
};
/** Waits before each retry of a failed delivery. */
export const RETRY_MS = [5 * MIN, 30 * MIN, 60 * MIN, 6 * 60 * MIN, 24 * 60 * MIN];
/** Queries always kept back so an account's run can record how it ended. */
const RESERVE_Q = 2;

export class OutOfBudget extends Error {}

export class Budget {
  fetches = 0;
  queries = 0;
  constructor(
    readonly maxFetches: number,
    readonly maxQueries: number,
  ) {}
  has(fetches: number, queries: number): boolean {
    return this.fetches + fetches <= this.maxFetches && this.queries + queries + RESERVE_Q <= this.maxQueries;
  }
  need(fetches: number, queries: number): void {
    if (!this.has(fetches, queries)) throw new OutOfBudget();
  }
}

export function budgetFor(env: Env): Budget {
  const l = env.WORKERS_PLAN === "paid" ? PLAN_LIMITS.paid : PLAN_LIMITS.free;
  return new Budget(l.fetches, l.queries);
}

/** A D1 database that counts queries against the budget. A batch is one query. */
export function countingDb(db: D1Database, budget: Budget): D1Database {
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...v: unknown[]) => wrap(target.bind(...v));
        if (prop === "first" || prop === "all" || prop === "run" || prop === "raw") {
          return (...a: unknown[]) => {
            budget.queries++;
            return (target as unknown as Record<string, (...x: unknown[]) => unknown>)[prop]!(...a);
          };
        }
        if (prop === "__inner") return target;
        return Reflect.get(target, prop);
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          budget.queries++;
          return target.batch(stmts.map((s) => (s as unknown as { __inner?: D1PreparedStatement }).__inner ?? s));
        };
      }
      return Reflect.get(target, prop);
    },
  });
}

function countingFetch(fetchFn: Fetch, budget: Budget): Fetch {
  return (input, init) => {
    budget.fetches++;
    return fetchFn(input, init);
  };
}

interface Run {
  env: Env;
  budget: Budget;
  fetch: Fetch;
  clock: () => number;
}

export async function runAll(rawEnv: Env, fetchFn: Fetch, clock: () => number, budget = budgetFor(rawEnv)): Promise<void> {
  const env = { ...rawEnv, DB: countingDb(rawEnv.DB, budget) };
  const run: Run = { env, budget, fetch: countingFetch(fetchFn, budget), clock };
  const now = clock();
  // Accounts with something to do: a poll that's due (on a form that's on, with somewhere to
  // send), or a delivery that's due. Deliveries go out every minute; polls every 5 minutes.
  const due = (
    await env.DB.prepare(
      `SELECT a.* FROM accounts a
       WHERE a.key_status = 'ok' AND a.poll_lock_until < ?
         AND ((a.next_poll_at <= ? AND EXISTS (SELECT 1 FROM forms f JOIN destinations d ON d.account_id = f.account_id AND d.form_id = f.form_id
                                               WHERE f.account_id = a.id AND f.enabled = 1))
              OR EXISTS (SELECT 1 FROM deliveries v WHERE v.account_id = a.id AND v.status IN ('pending','sending') AND v.next_attempt_at <= ?))
       ORDER BY COALESCE(a.last_run_at, 0)
       LIMIT ?`,
    )
      .bind(now, now, now, LIMITS.accountsPerRun)
      .all<AccountRow>()
  ).results;
  for (const acct of due) {
    // Room to claim, look around, send at least one thing and record the result.
    if (!budget.has(3, 10)) break;
    const t = clock();
    const lock = t + LIMITS.lockMs;
    // Claim it, so two overlapping runs never work on the same account at once.
    const pollNow = acct.next_poll_at <= t;
    const claimed = await env.DB.prepare(
      "UPDATE accounts SET poll_lock_until = ?, next_poll_at = ? WHERE id = ? AND poll_lock_until < ? AND key_status = 'ok'",
    )
      .bind(lock, pollNow ? t + POLL_MS : acct.next_poll_at, acct.id, t)
      .run();
    if (claimed.meta.changes !== 1) continue;
    await runAccount(run, acct, lock, pollNow);
  }
}

async function runAccount(run: Run, acct: AccountRow, lock: number, pollNow: boolean): Promise<void> {
  const { env } = run;
  const finishRun = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(`UPDATE accounts SET ${sql}, last_run_at = ?, poll_lock_until = 0 WHERE id = ? AND poll_lock_until = ?`)
      .bind(...values, run.clock(), acct.id, lock)
      .run();
  let key: string;
  try {
    key = await decrypt(env.TOKEN_KEY, acct.key_enc);
  } catch {
    await finishRun("key_status = 'invalid', last_error = ?", "We couldn't read the saved key. Please connect again.");
    return;
  }
  const tally = new Tally(key, run.fetch);
  const state: RunState = { calls: 0, sends: 0, cache: new Map(), keyOk: undefined, backoffMs: nextBackoff(acct) * 1000 };
  let note: string | null = null;
  try {
    // Send what's already queued first, so polling can never crowd out sending.
    await sendDue(run, acct, tally, state);
    if (pollNow) {
      const result = await pollAccount(run, acct, tally, state);
      if (!result.complete) note = "There was more to check than fits in one run, so some forms are checked less often.";
      if (result.queued) await sendDue(run, acct, tally, state);
      await finishRun("last_error = ?, backoff_s = 0", note);
    } else {
      await finishRun("backoff_s = 0");
    }
  } catch (e) {
    if (e instanceof OutOfBudget) {
      // Picked up again at the next run; nothing was left half done.
      await finishRun("last_error = ?", note);
    } else if (e instanceof TallyError && e.keyInvalid) {
      // Only rethrown once /users/me has also refused the key (see keyStillWorks).
      await finishRun("key_status = 'invalid', last_error = ?", e.userMessage);
    } else if (e instanceof TallyError && e.rateLimited) {
      const backoff = nextBackoff(acct);
      await finishRun("backoff_s = ?, next_poll_at = ?, last_error = ?", backoff, run.clock() + backoff * 1000, e.userMessage);
    } else {
      const msg = e instanceof TallyError ? e.userMessage : "Something went wrong on our side. We'll try again shortly.";
      if (!(e instanceof TallyError)) console.error("run failed", acct.id, e instanceof Error ? e.message : e);
      await finishRun("last_error = ?", msg);
    }
  }
}

function nextBackoff(acct: AccountRow): number {
  return Math.min(Math.max(acct.backoff_s * 2, 300), 3600);
}

interface RunState {
  /** Tally calls made for sending. */
  calls: number;
  sends: number;
  cache: Map<string, Loaded | "gone">;
  /** Whether /users/me accepted the key this run, once checked. */
  keyOk: boolean | undefined;
  /** How long to hold a delivery if Tally rate-limits us. */
  backoffMs: number;
}

/**
 * Tally has been seen to answer 401 for one form while the key itself still works. So before
 * treating a 401 as a dead key, ask /users/me, once per run. Throws OutOfBudget if there's no
 * room to ask, and passes on errors other than a 401, so a key is only marked invalid when
 * Tally clearly refused it.
 */
async function keyStillWorks(run: Run, tally: Tally, state: RunState): Promise<boolean> {
  if (state.keyOk !== undefined) return state.keyOk;
  if (!run.budget.has(1, 0)) throw new OutOfBudget();
  try {
    await tally.me();
    state.keyOk = true;
  } catch (e) {
    if (e instanceof TallyError && e.keyInvalid) state.keyOk = false;
    else throw e;
  }
  return state.keyOk;
}

/** Checks the forms; says whether it got through all of them, and whether it queued anything. */
async function pollAccount(run: Run, acct: AccountRow, tally: Tally, state: RunState): Promise<{ complete: boolean; queued: number }> {
  const { env, budget } = run;
  budget.need(0, 1);
  const forms = (
    await env.DB.prepare(
      `SELECT f.* FROM forms f WHERE f.account_id = ? AND f.enabled = 1
         AND EXISTS (SELECT 1 FROM destinations d WHERE d.account_id = f.account_id AND d.form_id = f.form_id)
       ORDER BY COALESCE(f.last_polled_at, 0)`,
    )
      .bind(acct.id)
      .all<FormRow>()
  ).results;
  const start = tally.calls;
  const pollBudget = () => LIMITS.pollCalls - (tally.calls - start);
  let queued = 0;
  for (const form of forms) {
    // A form poll takes at least one list call and a handful of queries.
    if (pollBudget() < 1 || !budget.has(1, 6)) return { complete: false, queued };
    try {
      queued += await pollForm(run, acct, form, tally, pollBudget);
    } catch (e) {
      if (e instanceof OutOfBudget) return { complete: false, queued };
      if (e instanceof TallyError && e.rateLimited) throw e;
      if (e instanceof TallyError && e.keyInvalid) {
        let ok: boolean;
        try {
          ok = await keyStillWorks(run, tally, state);
        } catch (x) {
          if (x instanceof OutOfBudget) return { complete: false, queued };
          throw x;
        }
        if (!ok) throw e;
      }
      const msg =
        e instanceof TallyError && e.keyInvalid
          ? "Tally refused this key access to this form. Check the key's user can still see it."
          : e instanceof TallyError
            ? e.userMessage
            : "Something went wrong reading this form.";
      if (!(e instanceof TallyError)) console.error("form poll failed", form.form_id, e instanceof Error ? e.message : e);
      budget.need(0, 1);
      await env.DB.prepare("UPDATE forms SET last_error = ?, last_polled_at = ? WHERE account_id = ? AND form_id = ?")
        .bind(msg, run.clock(), acct.id, form.form_id)
        .run();
    }
  }
  return { complete: true, queued };
}

/** Returns how many events it queued. */
export async function pollForm(run: Run, acct: AccountRow, form: FormRow, tally: Tally, callsLeft: () => number): Promise<number> {
  const { env, budget } = run;
  const now = run.clock();
  // If this form couldn't be read for over a day, start its line again from now, so the gap
  // isn't sent in a burst (and partials whose records were purged meanwhile aren't sent twice).
  const enabledAt = form.last_ok_at !== null && now - form.last_ok_at > 24 * 60 * MIN ? now : form.enabled_at;
  let queued = 0;
  const subs: TallySubmission[] = [];
  let complete = false;
  for (let page = 1; page <= LIMITS.partialPages; page++) {
    if (callsLeft() < 1) throw new OutOfBudget();
    budget.need(1, 4);
    const body = await tally.submissions(form.form_id, "partial", page, LIMITS.pageSize);
    const items = body.submissions ?? [];
    subs.push(...items);
    // A full page with no hasMore might still have more behind it.
    const more = body.hasMore ?? items.length >= LIMITS.pageSize;
    if (!more || items.length === 0) {
      complete = true;
      break;
    }
  }

  budget.need(0, 3);
  const tracked = new Map(
    (
      await env.DB.prepare("SELECT * FROM partials WHERE account_id = ? AND form_id = ?")
        .bind(acct.id, form.form_id)
        .all<PartialRow>()
    ).results.map((p) => [p.submission_id, p]),
  );
  const destinations = (
    await env.DB.prepare("SELECT * FROM destinations WHERE account_id = ? AND form_id = ? ORDER BY created_at")
      .bind(acct.id, form.form_id)
      .all<DestinationRow>()
  ).results;
  const idleMs = form.idle_minutes * MIN;
  const seen = new Set<string>();
  // Each group is written in one batch, so a partial is never marked sent without its deliveries.
  const groups: D1PreparedStatement[][] = [];

  for (const s of subs) {
    if (!s.id || s.isCompleted === true) continue; // a finished one is handled below, by id
    if (!(s.responses ?? []).some(hasAnswer)) continue; // nothing answered yet
    seen.add(s.id);
    const row = tracked.get(s.id);
    // If Tally gives no times, the clock starts when we first saw it.
    const activity = lastActivity(s) ?? row?.last_activity_at ?? now;
    const group: D1PreparedStatement[] = [];
    if (!row) {
      group.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO partials (account_id, form_id, submission_id, respondent_id, first_seen_at, last_seen_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(acct.id, form.form_id, s.id, respondentOf(s), now, now, activity),
      );
    } else if (activity > row.last_activity_at || now - row.last_seen_at > 12 * 60 * MIN || (row.gone_at !== null && row.forwarded_at === null)) {
      // Seen again: refresh it, and if we'd wrongly marked an unsent one gone, bring it back.
      group.push(
        env.DB.prepare(
          `UPDATE partials SET last_activity_at = MAX(last_activity_at, ?), last_seen_at = ?,
             gone_at = CASE WHEN forwarded_at IS NULL THEN NULL ELSE gone_at END
           WHERE account_id = ? AND form_id = ? AND submission_id = ?`,
        ).bind(activity, now, acct.id, form.form_id, s.id),
      );
    }
    const alreadyDone = row?.forwarded_at != null || row?.completed_at != null;
    const lastActivityAt = Math.max(activity, row?.last_activity_at ?? 0);
    if (!alreadyDone && lastActivityAt >= enabledAt && now - lastActivityAt >= idleMs) {
      queued++;
      group.push(
        env.DB.prepare(
          "UPDATE partials SET forwarded_at = ?, gone_at = NULL WHERE account_id = ? AND form_id = ? AND submission_id = ? AND forwarded_at IS NULL",
        ).bind(now, acct.id, form.form_id, s.id),
      );
      // Queued only if this run is the one whose mark landed, so overlapping runs can't double up.
      for (const d of destinations) {
        group.push(
          env.DB.prepare(
            `INSERT INTO deliveries (id, account_id, form_id, destination_id, submission_id, event_type, status, attempts, next_attempt_at, created_at)
             SELECT ?, ?, ?, ?, ?, 'PARTIAL_RESPONSE', 'pending', 0, ?, ?
             WHERE EXISTS (SELECT 1 FROM partials WHERE account_id = ? AND form_id = ? AND submission_id = ? AND forwarded_at = ?)`,
          ).bind(randomId(12), acct.id, form.form_id, d.id, s.id, now, now, acct.id, form.form_id, s.id, now),
        );
      }
    }
    if (group.length) groups.push(group);
  }
  await writeGroups(run, groups);

  // Partials that dropped off the list either became finished submissions or were deleted.
  // We can only tell when we saw the whole list.
  if (complete) {
    const vanished = [...tracked.values()].filter((p) => !seen.has(p.submission_id) && p.completed_at === null && p.gone_at === null);
    const unsent = vanished.filter((p) => p.forwarded_at === null);
    if (unsent.length) {
      // Finished (or deleted) before we sent it: nothing to follow up. If it shows up again, it comes back.
      await writeGroups(
        run,
        unsent.map((p) => [
          env.DB.prepare("UPDATE partials SET gone_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ?").bind(
            now,
            acct.id,
            form.form_id,
            p.submission_id,
          ),
        ]),
      );
    }
    let completedPage: TallySubmission[] | null = null;
    for (const p of vanished.filter((v) => v.forwarded_at !== null)) {
      if (callsLeft() < 2) throw new OutOfBudget();
      budget.need(2, 2);
      let finishedId: string | null = null;
      try {
        const one = await tally.submission(form.form_id, p.submission_id);
        if (!one.submission?.isCompleted) continue; // still unfinished; it just wasn't on this listing
        finishedId = one.submission.id;
      } catch (e) {
        if (!(e instanceof TallyError && e.notFound)) throw e;
        // The partial is gone. Did the same person submit a new response after it?
        if (p.respondent_id) {
          if (completedPage === null) {
            completedPage = (await tally.submissions(form.form_id, "completed", 1, 100)).submissions ?? [];
          }
          const after = p.last_activity_at - 2 * MIN;
          const match = completedPage
            .filter((c) => respondentOf(c) === p.respondent_id && submittedAt(c) !== null && submittedAt(c)! >= after)
            .sort((a, b) => submittedAt(a)! - submittedAt(b)!)[0];
          if (match) finishedId = match.id;
        }
      }
      const where = [acct.id, form.form_id, p.submission_id] as const;
      if (finishedId) {
        const group = [
          env.DB.prepare(
            "UPDATE partials SET completed_at = ?, completed_submission_id = ? WHERE account_id = ? AND form_id = ? AND submission_id = ? AND completed_at IS NULL",
          ).bind(now, finishedId, ...where),
          // Only to destinations that actually got the partial, and only from the run that marked it.
          ...destinations.map((d) =>
            env.DB.prepare(
              `INSERT INTO deliveries (id, account_id, form_id, destination_id, submission_id, completed_submission_id, event_type, status, attempts, next_attempt_at, created_at)
               SELECT ?, ?, ?, ?, ?, ?, 'PARTIAL_COMPLETED', 'pending', 0, ?, ?
               WHERE EXISTS (SELECT 1 FROM partials WHERE account_id = ? AND form_id = ? AND submission_id = ? AND completed_at = ?)
                 AND EXISTS (SELECT 1 FROM deliveries WHERE destination_id = ? AND submission_id = ? AND event_type = 'PARTIAL_RESPONSE' AND status = 'sent')`,
            ).bind(randomId(12), acct.id, form.form_id, d.id, p.submission_id, finishedId, now, now, ...where, now, d.id, p.submission_id),
          ),
        ];
        await writeGroups(run, [group]);
        queued++;
      } else {
        await writeGroups(run, [
          [env.DB.prepare("UPDATE partials SET gone_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ?").bind(now, ...where)],
        ]);
      }
    }
  }

  budget.need(0, 1);
  await env.DB.prepare("UPDATE forms SET last_polled_at = ?, last_ok_at = ?, enabled_at = ?, last_error = ? WHERE account_id = ? AND form_id = ?")
    .bind(
      now,
      now,
      enabledAt,
      complete
        ? null
        : `This form has more than ${(LIMITS.partialPages * LIMITS.pageSize).toLocaleString("en-US")} unfinished responses. Only the first ${(LIMITS.partialPages * LIMITS.pageSize).toLocaleString("en-US")} Tally lists are checked, and "finished later" messages are paused for it.`,
      acct.id,
      form.form_id,
    )
    .run();
  return queued;
}

function submittedAt(s: TallySubmission): number | null {
  const v = s.submittedAt ?? s.createdAt;
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** Writes groups of statements, up to 100 statements per batch, never splitting a group. */
async function writeGroups(run: Run, groups: D1PreparedStatement[][]): Promise<void> {
  let batch: D1PreparedStatement[] = [];
  const flush = async () => {
    if (!batch.length) return;
    run.budget.need(0, 1);
    await run.env.DB.batch(batch);
    batch = [];
  };
  for (const g of groups) {
    if (batch.length && batch.length + g.length > 100) await flush();
    batch.push(...g);
  }
  await flush();
}

interface Loaded {
  questions: TallyQuestion[];
  submission: TallySubmission;
}

type DueRow = DeliveryRow & {
  respondent_id: string | null;
  form_name: string | null;
  form_enabled: number | null;
  dest_kind: string | null;
  dest_url_enc: string | null;
  dest_secret_enc: string | null;
};

async function sendDue(run: Run, acct: AccountRow, tally: Tally, state: RunState): Promise<void> {
  const { env, budget } = run;
  if (!budget.has(0, 2) || state.sends >= LIMITS.sendsPerRun) return;
  const now = run.clock();
  // One query for everything the sends need.
  const due = (
    await env.DB.prepare(
      `SELECT v.*, p.respondent_id, f.name AS form_name, f.enabled AS form_enabled,
              d.kind AS dest_kind, d.url_enc AS dest_url_enc, d.secret_enc AS dest_secret_enc
       FROM deliveries v
       LEFT JOIN partials p ON p.account_id = v.account_id AND p.form_id = v.form_id AND p.submission_id = v.submission_id
       LEFT JOIN forms f ON f.account_id = v.account_id AND f.form_id = v.form_id
       LEFT JOIN destinations d ON d.id = v.destination_id
       WHERE v.account_id = ? AND v.status IN ('pending','sending') AND v.next_attempt_at <= ?
       ORDER BY v.next_attempt_at, v.created_at LIMIT ?`,
    )
      .bind(acct.id, now, LIMITS.sendsPerRun - state.sends)
      .all<DueRow>()
  ).results;

  for (const d of due) {
    const key = `${d.form_id}/${d.submission_id}`;
    const needsTally = d.event_type === "PARTIAL_RESPONSE" && !state.cache.has(key);
    // Claim, maybe one Tally call, the send, and recording the result.
    if (state.sends >= LIMITS.sendsPerRun) return;
    if (needsTally && state.calls >= LIMITS.sendCalls) return;
    if (!budget.has(needsTally ? 2 : 1, 4)) return;
    const t = run.clock();
    const claimed = await env.DB.prepare(
      "UPDATE deliveries SET status = 'sending', next_attempt_at = ? WHERE id = ? AND status IN ('pending','sending') AND next_attempt_at <= ?",
    )
      .bind(t + LIMITS.leaseMs, d.id, t)
      .run();
    if (claimed.meta.changes !== 1) continue;
    state.sends++;
    const retryLater = (error: string) => {
      const last = d.attempts + 1 >= LIMITS.maxAttempts;
      return env.DB.prepare(
        "UPDATE deliveries SET status = ?, attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?",
      )
        .bind(last ? "failed" : "pending", run.clock() + RETRY_MS[Math.min(d.attempts, RETRY_MS.length - 1)]!, error, d.id)
        .run();
    };
    if (!d.dest_kind || !d.dest_url_enc) {
      await finish(run, d.id, "dropped", "The destination was removed.");
      continue;
    }
    if (d.form_enabled !== 1) {
      await finish(run, d.id, "dropped", "The form was turned off before this was sent.");
      continue;
    }
    const dest = { kind: d.dest_kind, url_enc: d.dest_url_enc, secret_enc: d.dest_secret_enc };
    const formName = d.form_name ?? d.form_id;
    let event: RelayEvent;
    if (d.event_type === "PARTIAL_COMPLETED") {
      event = {
        eventId: d.id,
        eventType: "PARTIAL_COMPLETED",
        createdAt: new Date(t).toISOString(),
        data: {
          submissionId: d.submission_id,
          completedSubmissionId: d.completed_submission_id ?? d.submission_id,
          respondentId: d.respondent_id,
          formId: d.form_id,
          formName,
        },
      } satisfies CompletedEvent;
    } else {
      let loaded = state.cache.get(key);
      if (!loaded) {
        state.calls++;
        try {
          const one = await tally.submission(d.form_id, d.submission_id);
          loaded = one.submission ? { questions: one.questions ?? [], submission: one.submission } : "gone";
        } catch (e) {
          const putBack = (at: number) =>
            env.DB.prepare("UPDATE deliveries SET status = 'pending', next_attempt_at = ? WHERE id = ?").bind(at, d.id).run();
          if (e instanceof TallyError && e.notFound) loaded = "gone";
          else if (e instanceof TallyError && e.rateLimited) {
            // Not this delivery's fault: hold it for the backoff, and stop the run.
            await putBack(run.clock() + state.backoffMs);
            throw e;
          } else if (e instanceof TallyError && e.keyInvalid) {
            let ok: boolean;
            try {
              ok = await keyStillWorks(run, tally, state);
            } catch (x) {
              await putBack(run.clock());
              throw x;
            }
            if (!ok) {
              await putBack(run.clock());
              throw e;
            }
            await retryLater("Tally refused this key access to this response.");
            continue;
          } else {
            await retryLater(e instanceof TallyError ? `Couldn't read the response from Tally: ${e.userMessage}` : "Couldn't read the response from Tally.");
            continue;
          }
        }
        state.cache.set(key, loaded);
      }
      if (loaded === "gone") {
        await finish(run, d.id, "dropped", "The response was deleted in Tally before it could be sent.");
        continue;
      }
      if (loaded.submission.isCompleted) {
        await finish(run, d.id, "dropped", "The person finished the form before this could be sent.");
        continue;
      }
      const s = loaded.submission;
      event = partialEvent(d.id, "PARTIAL_RESPONSE", d.form_id, formName, loaded.questions, s, respondentOf(s), firstActivity(s), lastActivity(s), t);
    }

    const result = await deliver(env, run.fetch, dest, event);
    if (result.ok) await finish(run, d.id, "sent", null);
    else if (result.retry) await retryLater(result.error ?? "It didn't go through.");
    else {
      await env.DB.prepare("UPDATE deliveries SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?")
        .bind(result.error ?? null, d.id)
        .run();
    }
  }
}

async function finish(run: Run, id: string, status: "sent" | "dropped", error: string | null): Promise<void> {
  const t = run.clock();
  await run.env.DB.prepare("UPDATE deliveries SET status = ?, last_error = ?, sent_at = ? WHERE id = ?")
    .bind(status, error, status === "sent" ? t : null, id)
    .run();
}

export async function deliver(env: Env, fetchFn: Fetch, dest: Pick<DestinationRow, "kind" | "url_enc" | "secret_enc">, event: RelayEvent) {
  const url = await decrypt(env.TOKEN_KEY, dest.url_enc);
  const secret = dest.secret_enc ? await decrypt(env.TOKEN_KEY, dest.secret_enc) : null;
  return send(fetchFn, dest.kind as Kind, url, secret, event);
}
