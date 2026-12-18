import { beforeEach, describe, expect, it } from "vitest";
import { purgeOld } from "../src/db";
import { hmacBase64, SIGNATURE_HEADER } from "../src/destinations";
import { LIMITS, runAll } from "../src/relay";
import { Harness, MIN } from "./harness";

let t: Harness;
beforeEach(() => {
  t = new Harness();
});

function events(type?: string) {
  return t.net.bodies("hooks.example.com").filter((b) => !type || b.eventType === type);
}

describe("sending unfinished responses", () => {
  it("sends a partial once, after it has been idle for the wait time", async () => {
    await t.setup(30);
    t.now += MIN;
    const sid = t.tally.answer("formA", t.now, { q1: "Alex", q2: "alex@example.com" });
    await t.advance(25);
    expect(events()).toHaveLength(0);
    await t.advance(15);
    const sent = events("PARTIAL_RESPONSE");
    expect(sent).toHaveLength(1);
    const e = sent[0];
    expect(e.data.submissionId).toBe(sid);
    expect(e.data.formName).toBe("Coaching application");
    expect(e.data.answeredCount).toBe(2);
    expect(e.data.questionCount).toBe(3);
    expect(e.data.isCompleted).toBe(false);
    expect(e.data.fields).toEqual([
      { key: "question_q1", label: "Name", type: "INPUT_TEXT", value: "Alex" },
      { key: "question_q2", label: "Email", type: "INPUT_EMAIL", value: "alex@example.com" },
      { key: "question_q3", label: "What do you want help with?", type: "TEXTAREA", value: null },
    ]);
    // Never again, however long we wait.
    await t.advance(120);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    expect(t.rows("SELECT status FROM deliveries")).toEqual([{ status: "sent" }]);
  });

  it("signs webhook bodies with the destination's own secret", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Sam" });
    await t.advance(20);
    const r = t.net.received.find((x) => x.url.startsWith("https://hooks.example.com"))!;
    expect(r.headers.get(SIGNATURE_HEADER)).toBe(await hmacBase64(await t.webhookSecret(), r.body));
    expect(r.headers.get("Tally-Signature")).toBeNull();
  });

  it("waits again when the person keeps answering", async () => {
    await t.setup(30);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    t.tally.answer("formA", t.now, { q2: "alex@example.com" }, sid);
    await t.advance(20);
    expect(events()).toHaveLength(0);
    await t.advance(15);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    expect(events()[0].data.answeredCount).toBe(2);
  });

  it("doesn't send responses last touched before the form was turned on", async () => {
    t.tally.answer("formA", t.now - 3 * 60 * MIN, { q1: "Old" });
    await t.setup(30);
    await t.advance(60);
    expect(events()).toHaveLength(0);
  });

  it("does nothing for forms that are off or have nowhere to send", async () => {
    await t.connect();
    await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "10" });
    t.tally.answer("formA", t.now, { q1: "Alex" });
    const before = t.tally.calls.length;
    await t.advance(30);
    expect(t.tally.calls.length).toBe(before);
  });

  it("polls each account about every 5 minutes, not every minute", async () => {
    await t.setup(30);
    const before = t.tally.calls.length;
    await t.advance(30);
    const polls = t.tally.calls.slice(before).filter((c) => c.includes("filter=partial"));
    expect(polls.length).toBeGreaterThanOrEqual(6);
    expect(polls.length).toBeLessThanOrEqual(7);
  });

  it("drops a delivery when the response is finished before it goes out", async () => {
    t.net.status.set("hooks.example.com", 500);
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(15);
    // Tried once; the destination failed, so it waits for a retry.
    expect(events()).toHaveLength(1);
    t.net.status.delete("hooks.example.com");
    t.tally.complete("formA", sid, t.now);
    await t.advance(10);
    // The retry is dropped (they finished). No "completed" event either: this destination never got the partial.
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    expect(events("PARTIAL_COMPLETED")).toHaveLength(0);
    const statuses = t.rows<{ event_type: string; status: string }>("SELECT event_type, status FROM deliveries ORDER BY created_at");
    expect(statuses).toEqual([{ event_type: "PARTIAL_RESPONSE", status: "dropped" }]);
  });

  it("forwards each partial to every destination of the form", async () => {
    await t.setup(10);
    await t.post("/dashboard/forms/formA/destinations", { kind: "discord", url: "https://discord.com/api/webhooks/1/abc" });
    t.tally.answer("formA", t.now, { q1: "@everyone hi" });
    await t.advance(20);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    const d = t.net.bodies("discord.com");
    expect(d).toHaveLength(1);
    expect(d[0].allowed_mentions).toEqual({ parse: [] });
    expect(d[0].content).toContain("@everyone hi");
  });
});

describe("finishing later", () => {
  for (const inPlace of [true, false]) {
    it(`sends PARTIAL_COMPLETED when the person comes back and submits (${inPlace ? "same id" : "new id"})`, async () => {
      t.tally.completeInPlace = inPlace;
      await t.setup(10);
      const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
      await t.advance(20);
      expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
      const doneId = t.tally.complete("formA", sid, t.now);
      await t.advance(10);
      const done = events("PARTIAL_COMPLETED");
      expect(done).toHaveLength(1);
      expect(done[0].data.submissionId).toBe(sid);
      expect(done[0].data.completedSubmissionId).toBe(doneId);
      await t.advance(30);
      expect(events("PARTIAL_COMPLETED")).toHaveLength(1);
    });
  }

  it("sends nothing for a response finished before it was ever sent", async () => {
    await t.setup(30);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(10);
    t.tally.complete("formA", sid, t.now);
    await t.advance(60);
    expect(events()).toHaveLength(0);
  });

  it("marks a deleted partial as gone, without a completed event", async () => {
    t.tally.completeInPlace = false;
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    t.tally.remove("formA", sid);
    await t.advance(10);
    expect(events("PARTIAL_COMPLETED")).toHaveLength(0);
    expect(t.rows("SELECT gone_at IS NOT NULL AS gone FROM partials")).toEqual([{ gone: 1 }]);
  });
});

describe("failures", () => {
  it("retries a failing destination with growing waits, then gives up", async () => {
    t.net.status.set("hooks.example.com", 500);
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(15);
    expect(events()).toHaveLength(1);
    let d = t.rows<{ status: string; attempts: number; next_attempt_at: number }>("SELECT * FROM deliveries")[0]!;
    expect(d.status).toBe("pending");
    expect(d.attempts).toBe(1);
    expect(d.next_attempt_at - t.now).toBeGreaterThan(0);
    // Recovers on the next try.
    t.net.status.delete("hooks.example.com");
    await t.advance(10);
    expect(events()).toHaveLength(2);
    d = t.rows<{ status: string; attempts: number; next_attempt_at: number }>("SELECT * FROM deliveries")[0]!;
    expect(d.status).toBe("sent");
  });

  it("stops after the last attempt", async () => {
    t.net.status.set("hooks.example.com", 503);
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(3 * 24 * 60);
    expect(events()).toHaveLength(LIMITS.maxAttempts);
    expect(t.rows("SELECT status FROM deliveries")).toEqual([{ status: "failed" }]);
  });

  it("doesn't retry when the webhook is gone (404)", async () => {
    t.net.status.set("hooks.example.com", 404);
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(120);
    expect(events()).toHaveLength(1);
    expect(t.rows("SELECT status FROM deliveries")).toEqual([{ status: "failed" }]);
  });

  it("stops polling when Tally rejects the key, and says so", async () => {
    await t.setup(10);
    t.tally.keys.clear();
    await t.advance(10);
    expect(t.rows("SELECT key_status FROM accounts")).toEqual([{ key_status: "invalid" }]);
    const before = t.tally.calls.length;
    await t.advance(30);
    expect(t.tally.calls.length).toBe(before);
    const page = await (await t.call("/dashboard")).text();
    expect(page).toContain("Sending has stopped");
    // Connecting a working key starts it again.
    t.tally.keys.add("tly-new-key-9999999");
    await t.connect("tly-new-key-9999999");
    expect(t.rows("SELECT key_status FROM accounts")).toEqual([{ key_status: "ok" }]);
  });

  it("backs off when Tally rate-limits", async () => {
    await t.setup(10);
    t.tally.failWith = { status: 429, count: 1 };
    t.now += 5 * MIN;
    await t.run();
    const a = t.rows<{ backoff_s: number; next_poll_at: number }>("SELECT backoff_s, next_poll_at FROM accounts")[0]!;
    expect(a.backoff_s).toBe(300);
    expect(a.next_poll_at).toBe(t.now + 300_000);
  });

  it("records a Tally outage on the account and keeps going", async () => {
    await t.setup(10);
    t.tally.failWith = { status: 503, count: 1 };
    t.now += 5 * MIN;
    await t.run();
    expect(t.rows<{ last_error: string }>("SELECT last_error FROM forms")[0]!.last_error).toContain("Tally had a problem");
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    expect(t.rows("SELECT last_error FROM forms")).toEqual([{ last_error: null }]);
  });

  it("stays within its request budget on big forms", async () => {
    await t.setup(10);
    for (let i = 0; i < 2600; i++) t.tally.answer("formA", t.now, { q1: `p${i}` });
    const before = t.tally.calls.length;
    t.now += 5 * MIN;
    await t.run();
    expect(t.tally.calls.length - before).toBeLessThanOrEqual(LIMITS.pollCalls + LIMITS.sendCalls);
    expect(t.rows<{ last_error: string }>("SELECT last_error FROM forms")[0]!.last_error).toContain("more than 2,000");
  });
});

describe("housekeeping", () => {
  it("forgets finished records after 30 days", async () => {
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    expect(t.rows("SELECT * FROM deliveries")).toHaveLength(1);
    t.tally.remove("formA", sid);
    await t.advance(10);
    await purgeOld(t.env, t.now + 31 * 24 * 60 * MIN);
    expect(t.rows("SELECT * FROM deliveries")).toHaveLength(0);
  });

  it("never stores answers", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Very Secret Name", q2: "secret@example.com" });
    await t.advance(30);
    const dump = JSON.stringify(t.raw.prepare("SELECT * FROM partials").all()) + JSON.stringify(t.raw.prepare("SELECT * FROM deliveries").all());
    expect(dump).not.toContain("Very Secret");
    expect(dump).not.toContain("secret@example.com");
  });
});

describe("fixes from review", () => {
  it("still sends when polling uses up its share of Tally calls", async () => {
    await t.connect();
    for (let i = 0; i < 30; i++) {
      const id = `f${String(i).padStart(2, "0")}`;
      t.tally.addForm(id);
      expect((await t.post(`/dashboard/forms/${id}/settings`, { enabled: "1", idle_minutes: "10" })).status).toBe(303);
      await t.post(`/dashboard/forms/${id}/destinations`, { kind: "webhook", url: "https://hooks.example.com/x" });
    }
    t.tally.answer("f29", t.now, { x1: "Late form" });
    await t.advance(40);
    expect(events("PARTIAL_RESPONSE").map((e) => e.data.formId)).toEqual(["f29"]);
  });

  it("never goes over the Workers Free per-run limits", async () => {
    await t.connect();
    for (let i = 0; i < 12; i++) {
      const id = `g${String(i).padStart(2, "0")}`;
      t.tally.addForm(id);
      expect((await t.post(`/dashboard/forms/${id}/settings`, { enabled: "1", idle_minutes: "10" })).status).toBe(303);
      for (const h of ["a", "b", "c"]) await t.post(`/dashboard/forms/${id}/destinations`, { kind: "webhook", url: `https://${h}.example.com/x` });
      for (let j = 0; j < 4; j++) t.tally.answer(id, t.now, { x1: `p${j}` });
    }
    let max = { fetches: 0, queries: 0 };
    for (let m = 0; m < 60; m++) {
      t.now += MIN;
      await t.run();
      const b = t.lastBudget!;
      max = { fetches: Math.max(max.fetches, b.fetches), queries: Math.max(max.queries, b.queries) };
    }
    expect(max.fetches).toBeLessThanOrEqual(45);
    expect(max.queries).toBeLessThanOrEqual(45);
    // Everything still got through, a bit at a time: 12 forms x 4 partials x 3 destinations.
    expect(t.net.received.filter((r) => !r.url.includes("tally.so")).length).toBe(144);
  });

  it("doesn't take an older submission by the same person as a completion", async () => {
    t.tally.completeInPlace = false;
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Again" });
    const respondent = t.tally.subs.formA!.find((s) => s.id === sid)!.respondentId;
    t.tally.completedBy("formA", respondent, t.now - 24 * 60 * MIN);
    await t.advance(20);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    t.tally.remove("formA", sid);
    await t.advance(10);
    expect(events("PARTIAL_COMPLETED")).toHaveLength(0);
  });

  it("doesn't send the gap in a burst when a form gets a destination again", async () => {
    await t.setup(10);
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    await t.post("/dashboard/destinations/delete", { id });
    t.tally.answer("formA", t.now, { q1: "During the gap" });
    await t.advance(90);
    await purgeOld(t.env, t.now + 61 * 24 * 60 * MIN);
    await t.post("/dashboard/forms/formA/destinations", { kind: "webhook", url: "https://hooks.example.com/tally" });
    await t.advance(30);
    expect(events()).toHaveLength(0);
  });

  it("doesn't send a partial twice after its record is purged, if Tally keeps listing it", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
    // Weeks of polling keep last_seen_at fresh, so the purge keeps the row.
    for (let d = 0; d < 40; d++) {
      t.now += 13 * 60 * MIN;
      await t.run();
      t.now += 5 * MIN;
      await t.run();
      await purgeOld(t.env, t.now);
    }
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
  });

  it("retries a delivery whose response Tally won't return, without blocking the others", async () => {
    await t.setup(10);
    const bad = t.tally.answer("formA", t.now, { q1: "Bad" });
    t.tally.answer("formA", t.now + 1000, { q1: "Good" });
    await t.advance(10);
    const realFetch = t.tally.fetch;
    t.tally.fetch = async (input, init) =>
      input.endsWith(`/submissions/${bad}`) ? new Response("{}", { status: 500 }) : realFetch(input, init);
    await t.advance(10);
    expect(events("PARTIAL_RESPONSE").map((e) => e.data.fields[0].value)).toEqual(["Good"]);
    const row = t.rows<{ status: string; attempts: number }>("SELECT status, attempts FROM deliveries WHERE submission_id = ?", bad)[0]!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBeGreaterThanOrEqual(1);
    await t.advance(3 * 24 * 60);
    expect(t.rows("SELECT status FROM deliveries WHERE submission_id = ?", bad)).toEqual([{ status: "failed" }]);
  });

  it("drops queued deliveries when the form is turned off", async () => {
    t.net.status.set("hooks.example.com", 500);
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(15);
    await t.post("/dashboard/forms/formA/settings", { idle_minutes: "10" });
    t.net.status.delete("hooks.example.com");
    await t.advance(60);
    expect(events()).toHaveLength(1);
    expect(t.rows("SELECT status FROM deliveries")).toEqual([{ status: "dropped" }]);
  });

  it("still sends when Tally's partials carry no timestamps", async () => {
    t.tally.noTimes = true;
    await t.setup(30);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    expect(events()).toHaveLength(0);
    await t.advance(20);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
  });

  it("checks the key before giving up on a 401 for one form", async () => {
    await t.setup(10);
    t.tally.failWith = { status: 401, count: 1 };
    await t.advance(6);
    expect(t.rows("SELECT key_status FROM accounts")).toEqual([{ key_status: "ok" }]);
  });

  it("skips partials with only empty answers", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "" });
    await t.advance(30);
    expect(events()).toHaveLength(0);
  });

  it("brings back an unsent partial it had marked gone, if Tally lists it again", async () => {
    await t.setup(30);
    const sid = t.tally.answer("formA", t.now, { q1: "Flicker" });
    await t.advance(6);
    const saved = t.tally.subs.formA!.splice(0, 1);
    await t.advance(6);
    expect(t.rows("SELECT gone_at IS NOT NULL AS g FROM partials")).toEqual([{ g: 1 }]);
    t.tally.subs.formA!.push(...saved);
    await t.advance(40);
    expect(events("PARTIAL_RESPONSE").map((e) => e.data.submissionId)).toEqual([sid]);
  });
});

describe("fixes from the second review", () => {
  it("a 401 for one response doesn't stall the account while the key works", async () => {
    await t.setup(10);
    await t.post("/dashboard/forms/formB/settings", { enabled: "1", idle_minutes: "10" });
    await t.post("/dashboard/forms/formB/destinations", { kind: "webhook", url: "https://other.example.com/x" });
    const bad = t.tally.answer("formA", t.now, { q1: "Hidden" });
    const realFetch = t.tally.fetch;
    t.tally.fetch = async (input, init) => (input.endsWith(`/submissions/${bad}`) ? new Response("{}", { status: 401 }) : realFetch(input, init));
    await t.advance(15);
    t.tally.answer("formB", t.now, { n1: "b@example.com" });
    await t.advance(20);
    expect(t.net.bodies("other.example.com")).toHaveLength(1);
    expect(t.rows("SELECT key_status FROM accounts")).toEqual([{ key_status: "ok" }]);
    const row = t.rows<{ attempts: number; last_error: string }>("SELECT attempts, last_error FROM deliveries WHERE submission_id = ?", bad)[0]!;
    expect(row.attempts).toBeGreaterThanOrEqual(1);
    expect(row.last_error).toContain("refused");
  });

  it("a 401 listing one form doesn't stop the other forms", async () => {
    await t.setup(10);
    await t.post("/dashboard/forms/formB/settings", { enabled: "1", idle_minutes: "10" });
    await t.post("/dashboard/forms/formB/destinations", { kind: "webhook", url: "https://other.example.com/x" });
    const realFetch = t.tally.fetch;
    t.tally.fetch = async (input, init) => (input.includes("/forms/formA/submissions") ? new Response("{}", { status: 401 }) : realFetch(input, init));
    t.tally.answer("formB", t.now, { n1: "b@example.com" });
    await t.advance(30);
    expect(t.net.bodies("other.example.com")).toHaveLength(1);
    expect(t.rows<{ last_error: string }>("SELECT last_error FROM forms WHERE form_id = 'formA'")[0]!.last_error).toContain("refused");
  });

  it("only marks the key invalid when /users/me refuses it too", async () => {
    await t.setup(10);
    const realFetch = t.tally.fetch;
    t.tally.fetch = async (input, init) => (input.endsWith("/users/me") ? new Response("{}", { status: 503 }) : realFetch(input, init));
    t.tally.failWith = { status: 401, count: 1 };
    await t.advance(6);
    expect(t.rows("SELECT key_status FROM accounts")).toEqual([{ key_status: "ok" }]);
  });

  it("holds a delivery for the backoff when Tally rate-limits a send", async () => {
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(10);
    const realFetch = t.tally.fetch;
    let hits = 0;
    t.tally.fetch = async (input, init) => {
      if (input.endsWith(`/submissions/${sid}`)) {
        hits++;
        return new Response("{}", { status: 429 });
      }
      return realFetch(input, init);
    };
    await t.advance(4);
    expect(hits).toBeLessThanOrEqual(1);
    t.tally.fetch = realFetch;
    await t.advance(10);
    expect(events("PARTIAL_RESPONSE")).toHaveLength(1);
  });

  it("shares runs between accounts when one has a backlog", async () => {
    await t.setup(10);
    for (let i = 0; i < 40; i++) t.tally.answer("formA", t.now, { q1: `p${i}` });
    await t.advance(10);
    // A second account connects in another browser and gets one partial.
    const other = new Harness();
    other.env = t.env;
    other.raw = t.raw;
    other.now = t.now;
    other.tally.user = { id: "user2", fullName: "Eve", email: "eve@example.com", subscriptionPlan: "PRO" };
    other.tally.keys = new Set(["tly-eve-key-0000000"]);
    await other.connect("tly-eve-key-0000000");
    await other.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "10" });
    await other.post("/dashboard/forms/formA/destinations", { kind: "webhook", url: "https://eve.example.com/x" });
    other.tally.answer("formA", t.now, { q1: "Eve's" });
    const both = async (input: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("Authorization") ?? "";
      return key.includes("eve") ? other.net.fetch(input, init) : t.net.fetch(input, init);
    };
    for (let m = 0; m < 15; m++) {
      t.now += MIN;
      await runAll(t.env, both, () => t.now);
    }
    // Destination POSTs carry no Tally key, so they all land in t.net.
    expect(t.net.bodies("eve.example.com")).toHaveLength(1);
  });

  it("still sends 'completed' when someone finishes more than 30 days later", async () => {
    await t.setup(10);
    const sid = t.tally.answer("formA", t.now, { q1: "Slow" });
    await t.advance(20);
    for (let d = 0; d < 35; d++) {
      t.now += 12 * 60 * MIN;
      await t.run();
      t.now += 12 * 60 * MIN;
      await t.run();
      await purgeOld(t.env, t.now);
    }
    t.tally.complete("formA", sid, t.now);
    await t.advance(10);
    expect(events("PARTIAL_COMPLETED")).toHaveLength(1);
  });

  it("doesn't send the gap in a burst after a form couldn't be read for days", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "First" });
    await t.advance(20);
    const realFetch = t.tally.fetch;
    t.tally.fetch = async (input, init) => (input.includes("/forms/formA/submissions") ? new Response("{}", { status: 500 }) : realFetch(input, init));
    t.tally.answer("formA", t.now, { q1: "During outage" });
    for (let d = 0; d < 3 * 24 * 12; d++) {
      t.now += 5 * MIN;
      await t.run();
    }
    t.tally.fetch = realFetch;
    await t.advance(30);
    expect(events("PARTIAL_RESPONSE").map((e) => e.data.fields[0].value)).toEqual(["First"]);
  });
});
