// A small browser for tests: keeps cookies, sends Origin on posts, and drives the cron.

import { expect } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { handle, type Deps } from "../src/app";
import { decrypt } from "../src/crypto";
import type { Env } from "../src/db";
import { budgetFor, runAll, type Budget } from "../src/relay";
import { FakeNet, FakeTally, GOOD_KEY, KEY, testDb, testEnv } from "./support";

export const BASE = "https://almostsent.example";
export const MIN = 60_000;
export const T0 = Date.parse("2027-01-04T12:00:00Z");

export class Harness {
  env: Env;
  raw: DatabaseSync;
  tally = new FakeTally();
  net = new FakeNet(this.tally);
  now = T0;
  jar = new Map<string, string>();
  deps: Deps;

  constructor() {
    const { d1, raw } = testDb();
    this.raw = raw;
    this.env = testEnv(d1);
    this.deps = { fetch: this.net.fetch, now: () => this.now };
  }

  async call(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.set("Cookie", cookie);
    const method = init.method ?? (init.body ? "POST" : "GET");
    if (method === "POST" && !headers.has("Origin")) headers.set("Origin", BASE);
    const res = await handle(new Request(BASE + path, { method, headers, body: init.body }), this.env, this.deps);
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const [k, ...v] = pair!.split("=");
      if (/Max-Age=0/.test(c)) this.jar.delete(k!);
      else this.jar.set(k!, v.join("="));
    }
    return res;
  }

  post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    return this.call(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  }

  async connect(key = GOOD_KEY): Promise<void> {
    const res = await this.post("/connect", { key });
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/dashboard");
  }

  /** Connect, turn formA on with the given wait, and add a webhook. */
  async setup(idle = 30, url = "https://hooks.example.com/tally"): Promise<void> {
    await this.connect();
    expect((await this.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: String(idle) })).status).toBe(303);
    expect((await this.post("/dashboard/forms/formA/destinations", { kind: "webhook", url })).status).toBe(303);
  }

  /** The budget of the last run, to check it stayed within Cloudflare's limits. */
  lastBudget: Budget | null = null;

  run(): Promise<void> {
    this.lastBudget = budgetFor(this.env);
    return runAll(this.env, this.net.fetch, () => this.now, this.lastBudget);
  }

  /** Advance the clock and run the cron every minute on the way. */
  async advance(minutes: number): Promise<void> {
    for (let i = 0; i < minutes; i++) {
      this.now += MIN;
      await this.run();
    }
  }

  rows<T = Record<string, unknown>>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  async webhookSecret(): Promise<string> {
    const row = this.rows<{ secret_enc: string }>("SELECT secret_enc FROM destinations WHERE kind = 'webhook'")[0]!;
    return decrypt(KEY, row.secret_enc);
  }
}
