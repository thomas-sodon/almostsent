// The background job: find unfinished Tally responses that have gone quiet, and send them on.
//
// Every minute the cron picks accounts that are due (each is polled every 5 minutes),
// lists each enabled form's partial submissions, and queues one delivery per destination
// for each partial that has had no new answer for the form's idle time. Each partial is
// sent once. If a partial we sent later turns into a finished submission, a short
// "completed" event follows. Answers are fetched from Tally when a delivery is sent and
// never stored.

import { decrypt, randomId } from "./crypto";
import { listDestinations, type AccountRow, type DeliveryRow, type DestinationRow, type Env, type FormRow, type PartialRow } from "./db";
import { firstActivity, partialEvent, send, type CompletedEvent, type Kind, type RelayEvent } from "./destinations";
import { lastActivity, respondentOf, Tally, TallyError, type Fetch, type TallyQuestion, type TallySubmission } from "./tally";

const MIN = 60_000;
export const POLL_MS = 5 * MIN;
export const LIMITS = {
  /** Tally allows 100 requests a minute per key; one run of ours stays well under half. */
  callsPerRun: 40,
  partialPages: 4,
  pageSize: 500,
  accountsPerRun: 25,
  deliveriesPerRun: 50,
  maxAttempts: 6,
};
/** Waits before each retry of a failed delivery. */
export const RETRY_MS = [5 * MIN, 30 * MIN, 60 * MIN, 6 * 60 * MIN, 24 * 60 * MIN];

class OutOfBudget extends Error {}

function guard(tally: Tally): void {
  if (tally.calls >= LIMITS.callsPerRun) throw new OutOfBudget();
}

export async function runAll(env: Env, fetchFn: Fetch, now: number): Promise<void> {
  const due = (
    await env.DB.prepare(
      "SELECT * FROM accounts WHERE key_status = 'ok' AND next_poll_at <= ? AND poll_lock_until < ? ORDER BY next_poll_at LIMIT ?",
    )
      .bind(now, now, LIMITS.accountsPerRun)
      .all<AccountRow>()
  ).results;
  for (const acct of due) {
    // Claim it, so two overlapping runs never poll the same account at once.
    const claimed = await env.DB.prepare(
      "UPDATE accounts SET poll_lock_until = ?, next_poll_at = ? WHERE id = ? AND poll_lock_until < ? AND key_status = 'ok'",
    )
      .bind(now + 4 * MIN, now + POLL_MS, acct.id, now)
      .run();
    if (claimed.meta.changes !== 1) continue;
    await runAccount(env, acct, fetchFn, now);
  }
}

export async function runAccount(env: Env, acct: AccountRow, fetchFn: Fetch, now: number): Promise<void> {
  let key: string;
  try {
    key = await decrypt(env.TOKEN_KEY, acct.key_enc);
  } catch {
    await env.DB.prepare("UPDATE accounts SET key_status = 'invalid', last_error = ?, poll_lock_until = 0 WHERE id = ?")
      .bind("We couldn't read the saved key. Please connect again.", acct.id)
      .run();
    return;
  }
  const tally = new Tally(key, fetchFn);
  try {
    await pollAccount(env, acct, tally, now);
    await sendDue(env, acct, tally, fetchFn, now);
    await env.DB.prepare("UPDATE accounts SET last_run_at = ?, last_error = NULL, backoff_s = 0, poll_lock_until = 0 WHERE id = ?")
      .bind(now, acct.id)
      .run();
  } catch (e) {
    if (e instanceof OutOfBudget) {
      // Picked up again at the next poll.
      await env.DB.prepare("UPDATE accounts SET last_run_at = ?, poll_lock_until = 0 WHERE id = ?").bind(now, acct.id).run();
    } else if (e instanceof TallyError && e.keyInvalid) {
      await env.DB.prepare("UPDATE accounts SET key_status = 'invalid', last_error = ?, last_run_at = ?, poll_lock_until = 0 WHERE id = ?")
        .bind(e.userMessage, now, acct.id)
        .run();
    } else if (e instanceof TallyError && e.rateLimited) {
      const backoff = Math.min(Math.max(acct.backoff_s * 2, 300), 3600);
      await env.DB.prepare(
        "UPDATE accounts SET backoff_s = ?, next_poll_at = ?, last_error = ?, last_run_at = ?, poll_lock_until = 0 WHERE id = ?",
      )
        .bind(backoff, now + backoff * 1000, e.userMessage, now, acct.id)
        .run();
    } else {
      const msg = e instanceof TallyError ? e.userMessage : "Something went wrong on our side. We'll try again shortly.";
      if (!(e instanceof TallyError)) console.error("run failed", acct.id, e instanceof Error ? e.message : e);
      await env.DB.prepare("UPDATE accounts SET last_error = ?, last_run_at = ?, poll_lock_until = 0 WHERE id = ?")
        .bind(msg, now, acct.id)
        .run();
    }
  }
}

async function pollAccount(env: Env, acct: AccountRow, tally: Tally, now: number): Promise<void> {
  const forms = (
    await env.DB.prepare(
      `SELECT f.* FROM forms f WHERE f.account_id = ? AND f.enabled = 1
         AND EXISTS (SELECT 1 FROM destinations d WHERE d.account_id = f.account_id AND d.form_id = f.form_id)
       ORDER BY COALESCE(f.last_polled_at, 0)`,
    )
      .bind(acct.id)
      .all<FormRow>()
  ).results;
  for (const form of forms) {
    try {
      await pollForm(env, acct, form, tally, now);
    } catch (e) {
      if (e instanceof OutOfBudget) throw e;
      if (e instanceof TallyError && (e.keyInvalid || e.rateLimited)) throw e;
      const msg = e instanceof TallyError ? e.userMessage : "Something went wrong reading this form.";
      if (!(e instanceof TallyError)) console.error("form poll failed", form.form_id, e instanceof Error ? e.message : e);
      await env.DB.prepare("UPDATE forms SET last_error = ?, last_polled_at = ? WHERE account_id = ? AND form_id = ?")
        .bind(msg, now, acct.id, form.form_id)
        .run();
    }
  }
}

export async function pollForm(env: Env, acct: AccountRow, form: FormRow, tally: Tally, now: number): Promise<void> {
  const subs: TallySubmission[] = [];
  let complete = false;
  for (let page = 1; page <= LIMITS.partialPages; page++) {
    guard(tally);
    const body = await tally.submissions(form.form_id, "partial", page, LIMITS.pageSize);
    const items = body.submissions ?? [];
    subs.push(...items);
    if (!body.hasMore || items.length === 0) {
      complete = true;
      break;
    }
  }

  const tracked = new Map(
    (
      await env.DB.prepare("SELECT * FROM partials WHERE account_id = ? AND form_id = ?")
        .bind(acct.id, form.form_id)
        .all<PartialRow>()
    ).results.map((p) => [p.submission_id, p]),
  );
  const destinations = await listDestinations(env, acct.id, form.form_id);
  const idleMs = form.idle_minutes * MIN;
  const seen = new Set<string>();
  const writes: D1PreparedStatement[] = [];

  for (const s of subs) {
    if (!s.id || s.isCompleted === true) continue; // a finished one is handled below, by id
    if (!(s.responses ?? []).length) continue; // nothing answered yet
    seen.add(s.id);
    const activity = lastActivity(s) ?? now;
    const row = tracked.get(s.id);
    if (!row) {
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO partials (account_id, form_id, submission_id, respondent_id, first_seen_at, last_seen_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).bind(acct.id, form.form_id, s.id, respondentOf(s), now, now, activity),
      );
    } else if (activity > row.last_activity_at || now - row.last_seen_at > 12 * 60 * MIN) {
      writes.push(
        env.DB.prepare("UPDATE partials SET last_activity_at = MAX(last_activity_at, ?), last_seen_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ?")
          .bind(activity, now, acct.id, form.form_id, s.id),
      );
    }
    const alreadySent = row?.forwarded_at != null || row?.completed_at != null || row?.gone_at != null;
    const lastActivityAt = Math.max(activity, row?.last_activity_at ?? 0);
    if (!alreadySent && lastActivityAt >= form.enabled_at && now - lastActivityAt >= idleMs) {
      writes.push(
        env.DB.prepare(
          "UPDATE partials SET forwarded_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ? AND forwarded_at IS NULL",
        ).bind(now, acct.id, form.form_id, s.id),
      );
      // Queued only if this run is the one that marked it sent, so overlapping runs can't double up.
      for (const d of destinations) writes.push(queue(env, acct.id, form.form_id, d.id, s.id, null, "PARTIAL_RESPONSE", now, true));
    }
  }
  if (writes.length) await batched(env, writes);

  // Partials that dropped off the list either became finished submissions or were deleted.
  // We can only tell when we saw the whole list.
  if (complete) {
    const vanished = [...tracked.values()].filter((p) => !seen.has(p.submission_id) && p.completed_at === null && p.gone_at === null);
    let completedPage: TallySubmission[] | null = null;
    for (const p of vanished) {
      if (p.forwarded_at === null) {
        // Finished (or deleted) before we sent it: nothing to follow up.
        await env.DB.prepare("UPDATE partials SET gone_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ?")
          .bind(now, acct.id, form.form_id, p.submission_id)
          .run();
        continue;
      }
      guard(tally);
      let finishedId: string | null = null;
      let gone = false;
      try {
        const one = await tally.submission(form.form_id, p.submission_id);
        if (one.submission?.isCompleted) finishedId = one.submission.id;
        else continue; // still unfinished; it just wasn't on this page of the list
      } catch (e) {
        if (!(e instanceof TallyError && e.notFound)) throw e;
        // The partial is gone. Did the same person submit a new response?
        if (p.respondent_id) {
          if (completedPage === null) {
            guard(tally);
            completedPage = (await tally.submissions(form.form_id, "completed", 1, 100)).submissions ?? [];
          }
          const match = completedPage.find((c) => respondentOf(c) === p.respondent_id);
          if (match) finishedId = match.id;
          else gone = true;
        } else gone = true;
      }
      if (finishedId) {
        const changed = await env.DB.prepare(
          `UPDATE partials SET completed_at = ?, completed_submission_id = ?
           WHERE account_id = ? AND form_id = ? AND submission_id = ? AND completed_at IS NULL`,
        )
          .bind(now, finishedId, acct.id, form.form_id, p.submission_id)
          .run();
        if (changed.meta.changes === 1 && destinations.length) {
          await batched(
            env,
            destinations.map((d) => queue(env, acct.id, form.form_id, d.id, p.submission_id, finishedId, "PARTIAL_COMPLETED", now)),
          );
        }
      } else if (gone) {
        await env.DB.prepare("UPDATE partials SET gone_at = ? WHERE account_id = ? AND form_id = ? AND submission_id = ?")
          .bind(now, acct.id, form.form_id, p.submission_id)
          .run();
      }
    }
  }

  await env.DB.prepare("UPDATE forms SET last_polled_at = ?, last_error = ? WHERE account_id = ? AND form_id = ?")
    .bind(
      now,
      complete ? null : `This form has more than ${LIMITS.partialPages * LIMITS.pageSize} unfinished responses, so only the newest are checked.`,
      acct.id,
      form.form_id,
    )
    .run();
}

function queue(
  env: Env,
  accountId: string,
  formId: string,
  destinationId: string,
  submissionId: string,
  completedId: string | null,
  type: "PARTIAL_RESPONSE" | "PARTIAL_COMPLETED",
  now: number,
  onlyIfForwardedNow = false,
): D1PreparedStatement {
  const values = [randomId(12), accountId, formId, destinationId, submissionId, completedId, type, now, now];
  if (!onlyIfForwardedNow) {
    return env.DB.prepare(
      `INSERT INTO deliveries (id, account_id, form_id, destination_id, submission_id, completed_submission_id, event_type, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).bind(...values);
  }
  return env.DB.prepare(
    `INSERT INTO deliveries (id, account_id, form_id, destination_id, submission_id, completed_submission_id, event_type, status, attempts, next_attempt_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?
     WHERE EXISTS (SELECT 1 FROM partials WHERE account_id = ? AND form_id = ? AND submission_id = ? AND forwarded_at = ?)`,
  ).bind(...values, accountId, formId, submissionId, now);
}

async function batched(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
}

interface Loaded {
  questions: TallyQuestion[];
  submission: TallySubmission;
}

export async function sendDue(env: Env, acct: AccountRow, tally: Tally, fetchFn: Fetch, now: number): Promise<void> {
  const due = (
    await env.DB.prepare(
      `SELECT * FROM deliveries WHERE account_id = ? AND status IN ('pending','sending') AND next_attempt_at <= ?
       ORDER BY next_attempt_at LIMIT ?`,
    )
      .bind(acct.id, now, LIMITS.deliveriesPerRun)
      .all<DeliveryRow>()
  ).results;
  if (!due.length) return;
  const destinations = new Map((await listDestinations(env, acct.id)).map((d) => [d.id, d]));
  const formNames = new Map(
    (await env.DB.prepare("SELECT form_id, name FROM forms WHERE account_id = ?").bind(acct.id).all<{ form_id: string; name: string }>()).results.map(
      (f) => [f.form_id, f.name],
    ),
  );
  const cache = new Map<string, Loaded | "gone">();

  for (const d of due) {
    // Claim it; a stuck "sending" row becomes due again after 10 minutes.
    const claimed = await env.DB.prepare(
      "UPDATE deliveries SET status = 'sending', next_attempt_at = ? WHERE id = ? AND status IN ('pending','sending') AND next_attempt_at <= ?",
    )
      .bind(now + 10 * MIN, d.id, now)
      .run();
    if (claimed.meta.changes !== 1) continue;
    const release = () =>
      env.DB.prepare("UPDATE deliveries SET status = 'pending', next_attempt_at = ? WHERE id = ?").bind(now, d.id).run();
    const dest = destinations.get(d.destination_id);
    if (!dest) {
      await finish(env, d.id, "dropped", "The destination was removed.", now);
      continue;
    }
    const formName = formNames.get(d.form_id) ?? d.form_id;
    let event: RelayEvent;
    if (d.event_type === "PARTIAL_COMPLETED") {
      const respondent = await env.DB.prepare("SELECT respondent_id FROM partials WHERE account_id = ? AND form_id = ? AND submission_id = ?")
        .bind(acct.id, d.form_id, d.submission_id)
        .first<{ respondent_id: string | null }>();
      event = {
        eventId: d.id,
        eventType: "PARTIAL_COMPLETED",
        createdAt: new Date(now).toISOString(),
        data: {
          submissionId: d.submission_id,
          completedSubmissionId: d.completed_submission_id ?? d.submission_id,
          respondentId: respondent?.respondent_id ?? null,
          formId: d.form_id,
          formName,
        },
      } satisfies CompletedEvent;
    } else {
      const key = `${d.form_id}/${d.submission_id}`;
      let loaded = cache.get(key);
      if (!loaded) {
        try {
          guard(tally);
        } catch (e) {
          await release();
          throw e;
        }
        try {
          const one = await tally.submission(d.form_id, d.submission_id);
          loaded = one.submission ? { questions: one.questions ?? [], submission: one.submission } : "gone";
        } catch (e) {
          if (e instanceof TallyError && e.notFound) loaded = "gone";
          else {
            await release();
            throw e;
          }
        }
        cache.set(key, loaded);
      }
      if (loaded === "gone") {
        await finish(env, d.id, "dropped", "The response was deleted in Tally before it could be sent.", now);
        continue;
      }
      if (loaded.submission.isCompleted) {
        await finish(env, d.id, "dropped", "The person finished the form before this could be sent.", now);
        continue;
      }
      const s = loaded.submission;
      event = partialEvent(d.id, "PARTIAL_RESPONSE", d.form_id, formName, loaded.questions, s, respondentOf(s), firstActivity(s), lastActivity(s), now);
    }

    const result = await deliver(env, fetchFn, dest, event);
    if (result.ok) {
      await finish(env, d.id, "sent", null, now);
    } else if (result.retry && d.attempts + 1 < LIMITS.maxAttempts) {
      await env.DB.prepare("UPDATE deliveries SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?")
        .bind(now + RETRY_MS[Math.min(d.attempts, RETRY_MS.length - 1)]!, result.error ?? null, d.id)
        .run();
    } else {
      await env.DB.prepare("UPDATE deliveries SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?")
        .bind(result.error ?? null, d.id)
        .run();
    }
  }
}

async function finish(env: Env, id: string, status: "sent" | "dropped", error: string | null, now: number): Promise<void> {
  await env.DB.prepare("UPDATE deliveries SET status = ?, last_error = ?, sent_at = ? WHERE id = ?").bind(status, error, status === "sent" ? now : null, id).run();
}

export async function deliver(env: Env, fetchFn: Fetch, dest: DestinationRow, event: RelayEvent) {
  const url = await decrypt(env.TOKEN_KEY, dest.url_enc);
  const secret = dest.secret_enc ? await decrypt(env.TOKEN_KEY, dest.secret_enc) : null;
  return send(fetchFn, dest.kind as Kind, url, secret, event);
}
