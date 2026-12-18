// Test support: a D1 stand-in on node:sqlite, a fake Tally API, and fake destinations.

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import type { Env } from "../src/db";

type Param = string | number | null;

class Statement {
  private params: Param[] = [];
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
  ) {}
  bind(...values: unknown[]): Statement {
    const s = new Statement(this.db, this.sql);
    s.params = values.map((v) => (v === undefined ? null : (v as Param)));
    return s;
  }
  async first<T>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
  }
  async run(): Promise<{ meta: { changes: number } }> {
    const r = this.db.prepare(this.sql).run(...this.params);
    return { meta: { changes: Number(r.changes) } };
  }
  runSync(): void {
    this.db.prepare(this.sql).run(...this.params);
  }
}

export function testDb(): { d1: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON;");
  raw.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const d1 = {
    prepare: (sql: string) => new Statement(raw, sql),
    batch: async (stmts: Statement[]) => {
      raw.exec("BEGIN");
      try {
        for (const s of stmts) s.runSync();
        raw.exec("COMMIT");
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
      return [];
    },
  };
  return { d1: d1 as unknown as D1Database, raw };
}

export const KEY = Buffer.alloc(32, 7).toString("base64");
export const SECRET = Buffer.alloc(32, 9).toString("base64");

export function testEnv(d1: D1Database): Env {
  return { DB: d1, BASE_URL: "https://almostsent.example", TOKEN_KEY: KEY, SESSION_SECRET: SECRET };
}

export const GOOD_KEY = "tly-good-key-123456";

export interface FakeSub {
  id: string;
  respondentId: string;
  isCompleted: boolean;
  submittedAt: string | null;
  answers: Record<string, { answer: unknown; at: number }>;
}

/**
 * A fake Tally. Several behaviors aren't documented, so switches choose between the
 * plausible ones and tests run both ways:
 *  - completeInPlace: finishing keeps the same submission id (true) or makes a new one (false).
 */
export class FakeTally {
  user = { id: "user1", fullName: "Pat Owner", email: "pat@example.com", subscriptionPlan: "PRO" };
  forms = [
    { id: "formA", name: "Coaching application", status: "PUBLISHED", settings: { hasPartialSubmissions: true } },
    { id: "formB", name: "Newsletter", status: "PUBLISHED", settings: { hasPartialSubmissions: false } },
  ];
  questions: Record<string, Array<{ id: string; type: string; title: string }>> = {
    formA: [
      { id: "q1", type: "INPUT_TEXT", title: "Name" },
      { id: "q2", type: "INPUT_EMAIL", title: "Email" },
      { id: "q3", type: "TEXTAREA", title: "What do you want help with?" },
    ],
    formB: [{ id: "n1", type: "INPUT_EMAIL", title: "Email" }],
  };
  subs: Record<string, FakeSub[]> = { formA: [], formB: [] };
  keys = new Set([GOOD_KEY]);
  completeInPlace = true;
  /** Leave out every timestamp, in case Tally's partials carry none. */
  noTimes = false;
  /** Answer the next N requests with this status. */
  failWith: { status: number; count: number } | null = null;
  calls: string[] = [];
  private seq = 0;

  addForm(id: string): void {
    this.forms.push({ id, name: `Form ${id}`, status: "PUBLISHED", settings: { hasPartialSubmissions: true } });
    this.questions[id] = [{ id: "x1", type: "INPUT_TEXT", title: "Name" }];
    this.subs[id] = [];
  }

  /** A submission that was finished straight away (no partial stage), by a given respondent. */
  completedBy(formId: string, respondentId: string, at: number): string {
    const s: FakeSub = { id: `done${++this.seq}`, respondentId, isCompleted: true, submittedAt: new Date(at).toISOString(), answers: { q1: { answer: "x", at } } };
    this.subs[formId]!.push(s);
    return s.id;
  }

  /** Someone answers questions without submitting. Returns the submission id. */
  answer(formId: string, at: number, answers: Record<string, unknown>, subId?: string): string {
    let s = subId ? this.subs[formId]!.find((x) => x.id === subId) : undefined;
    if (!s) {
      s = { id: subId ?? `sub${++this.seq}`, respondentId: `resp${this.seq}`, isCompleted: false, submittedAt: null, answers: {} };
      this.subs[formId]!.push(s);
    }
    for (const [q, a] of Object.entries(answers)) s.answers[q] = { answer: a, at };
    return s.id;
  }

  /** The respondent presses Submit. Returns the completed submission's id. */
  complete(formId: string, subId: string, at: number): string {
    const list = this.subs[formId]!;
    const s = list.find((x) => x.id === subId)!;
    if (this.completeInPlace) {
      s.isCompleted = true;
      s.submittedAt = new Date(at).toISOString();
      return s.id;
    }
    list.splice(list.indexOf(s), 1);
    const done: FakeSub = { ...s, id: `done${++this.seq}`, isCompleted: true, submittedAt: new Date(at).toISOString() };
    list.push(done);
    return done.id;
  }

  remove(formId: string, subId: string): void {
    this.subs[formId] = this.subs[formId]!.filter((x) => x.id !== subId);
  }

  private render(formId: string, s: FakeSub) {
    const times = Object.values(s.answers).map((a) => a.at);
    return {
      id: s.id,
      formId,
      respondentId: s.respondentId,
      isCompleted: s.isCompleted,
      submittedAt: this.noTimes && !s.isCompleted ? null : (s.submittedAt ?? (times.length ? new Date(Math.min(...times)).toISOString() : null)),
      previewUrl: `https://tally.so/forms/${formId}/submissions/${s.id}/preview`,
      responses: Object.entries(s.answers).map(([q, a]) => ({
        id: `r-${s.id}-${q}`,
        questionId: q,
        respondentId: s.respondentId,
        submissionId: s.isCompleted ? s.id : null,
        answer: a.answer,
        ...(this.noTimes ? {} : { createdAt: new Date(a.at).toISOString(), updatedAt: new Date(a.at).toISOString() }),
      })),
    };
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    this.calls.push(url.pathname + url.search);
    if (url.origin !== "https://api.tally.so") throw new Error(`unexpected host ${url.origin}`);
    if ((init?.method ?? "GET") !== "GET") return json({ message: "read only" }, 405);
    const headers = new Headers(init?.headers);
    if (headers.get("tally-version") !== "2025-02-01") return json({ message: "missing version" }, 400);
    const key = (headers.get("Authorization") ?? "").replace(/^Bearer /, "");
    if (this.failWith && this.failWith.count > 0) {
      this.failWith.count--;
      return json({ message: "fail" }, this.failWith.status);
    }
    if (!this.keys.has(key)) return json({ message: "Unauthorized" }, 401);
    const p = url.pathname;
    if (p === "/users/me") {
      if (url.searchParams.has("timezone")) throw new Error("never send ?timezone");
      return json(this.user);
    }
    if (p === "/forms") return json({ items: this.forms, page: 1, limit: 500, total: this.forms.length, hasMore: false });
    let m = p.match(/^\/forms\/([^/]+)$/);
    if (m) {
      const f = this.forms.find((x) => x.id === m![1]);
      return f ? json(f) : json({ message: "Not found" }, 404);
    }
    m = p.match(/^\/forms\/([^/]+)\/submissions$/);
    if (m) {
      const formId = m[1]!;
      if (!this.subs[formId]) return json({ message: "Not found" }, 404);
      const filter = url.searchParams.get("filter") ?? "all";
      const page = Number(url.searchParams.get("page") ?? 1);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const all = this.subs[formId]!.filter((s) => (filter === "partial" ? !s.isCompleted : filter === "completed" ? s.isCompleted : true)).reverse();
      const slice = all.slice((page - 1) * limit, page * limit);
      return json({
        page,
        limit,
        hasMore: page * limit < all.length,
        questions: this.questions[formId],
        submissions: slice.map((s) => this.render(formId, s)),
      });
    }
    m = p.match(/^\/forms\/([^/]+)\/submissions\/([^/]+)$/);
    if (m) {
      const s = this.subs[m[1]!]?.find((x) => x.id === m![2]);
      return s ? json({ questions: this.questions[m[1]!], submission: this.render(m[1]!, s) }) : json({ message: "Not found" }, 404);
    }
    return json({ message: "Not found" }, 404);
  };
}

/** Records what destinations receive. Responds with `status` (per host). */
export class FakeNet {
  received: Array<{ url: string; headers: Headers; body: string }> = [];
  status = new Map<string, number>();
  constructor(private readonly tally: FakeTally) {}
  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    if (url.origin === "https://api.tally.so") return this.tally.fetch(input, init);
    this.received.push({ url: input, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    return new Response("ok", { status: this.status.get(url.hostname) ?? 200 });
  };
  bodies(host?: string): any[] {
    return this.received.filter((r) => !host || new URL(r.url).hostname === host).map((r) => JSON.parse(r.body));
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
