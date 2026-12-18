import { beforeEach, describe, expect, it } from "vitest";
import { checkUrl, hmacBase64, SIGNATURE_HEADER } from "../src/destinations";
import { Harness } from "./harness";

let t: Harness;
beforeEach(() => {
  t = new Harness();
});

describe("public pages", () => {
  it("serves the home page with a strict policy and no scripts", async () => {
    const res = await t.call("/");
    expect(res.status).toBe(200);
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("form-action 'self'");
    const html = await res.text();
    expect(html).not.toContain("<script");
    expect(html).toContain("isn't made by or affiliated with Tally");
    expect(html).toContain("Answers aren't stored");
    expect(html).toContain('href="/connect"');
  });

  it("answers HEAD on public pages without a body, and refuses it elsewhere", async () => {
    const res = await t.call("/", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    expect((await t.call("/dashboard", { method: "HEAD" })).status).toBe(405);
  });

  it("has a privacy page and a 404", async () => {
    expect((await t.call("/privacy")).status).toBe(200);
    expect((await t.call("/nope")).status).toBe(404);
  });
});

describe("connecting", () => {
  it("rejects a key Tally doesn't accept", async () => {
    const res = await t.post("/connect", { key: "tly-wrong-key-000000" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Tally didn&#39;t accept that key");
    expect(t.rows("SELECT * FROM accounts")).toHaveLength(0);
  });

  it("stores the key encrypted and lists the forms", async () => {
    await t.connect();
    const acct = t.rows<{ key_enc: string; email: string; plan: string }>("SELECT * FROM accounts")[0]!;
    expect(acct.key_enc).not.toContain("tly-");
    expect(acct.email).toBe("pat@example.com");
    expect(acct.plan).toBe("PRO");
    const html = await (await t.call("/dashboard")).text();
    expect(html).toContain("Coaching application");
    expect(html).toContain("Newsletter");
    expect(html).not.toContain("Tally saves unfinished responses only on Pro");
  });

  it("warns on a free plan", async () => {
    t.tally.user.subscriptionPlan = "FREE";
    await t.connect();
    expect(await (await t.call("/dashboard")).text()).toContain("only on Pro");
  });

  it("reconnecting the same Tally user replaces the key instead of adding an account", async () => {
    await t.connect();
    t.jar.clear();
    t.tally.keys.add("tly-second-key-55555");
    await t.connect("tly-second-key-55555");
    expect(t.rows("SELECT * FROM accounts")).toHaveLength(1);
  });

  it("refuses posts from other sites", async () => {
    const res = await t.post("/connect", { key: "tly-good-key-123456" }, { Origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });

  it("sends signed-out visitors to connect", async () => {
    const res = await t.call("/dashboard");
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/connect");
    expect((await t.post("/dashboard/disconnect", {})).status).toBe(401);
  });
});

describe("form settings", () => {
  it("warns when partial submissions are off in Tally", async () => {
    await t.connect();
    expect(await (await t.call("/dashboard/forms/formB")).text()).toContain("Partial submissions are off");
    expect(await (await t.call("/dashboard/forms/formA")).text()).not.toContain("Partial submissions are off");
  });

  it("404s on a form the key can't see", async () => {
    await t.connect();
    expect((await t.call("/dashboard/forms/zzzzzz")).status).toBe(404);
    expect((await t.post("/dashboard/forms/zzzzzz/settings", { enabled: "1", idle_minutes: "30" })).status).toBe(404);
  });

  it("saves the toggle and wait, and only accepts listed waits", async () => {
    await t.connect();
    expect((await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "7" })).status).toBe(400);
    expect((await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "60" })).status).toBe(303);
    expect(t.rows("SELECT enabled, idle_minutes FROM forms")).toEqual([{ enabled: 1, idle_minutes: 60 }]);
    const html = await (await t.call("/dashboard/forms/formA")).text();
    expect(html).toMatch(/<option value="60" selected>1 hour/);
  });

  it("re-enabling moves the start line forward", async () => {
    await t.connect();
    await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "30" });
    const first = t.rows<{ enabled_at: number }>("SELECT enabled_at FROM forms")[0]!.enabled_at;
    t.now += 60_000;
    await t.post("/dashboard/forms/formA/settings", { idle_minutes: "30" });
    t.now += 60_000;
    await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "30" });
    expect(t.rows<{ enabled_at: number }>("SELECT enabled_at FROM forms")[0]!.enabled_at).toBe(first + 120_000);
  });
});

describe("destinations", () => {
  it("checks addresses", () => {
    expect(checkUrl("webhook", "https://hook.eu1.make.com/abc")).toBeNull();
    expect(checkUrl("webhook", "http://example.com/x")).toMatch(/https/);
    expect(checkUrl("webhook", "https://localhost/x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://127.0.0.1/x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://[::1]/x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://printer.local/x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://intranet/x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://user:pw@example.com/x")).toMatch(/password/);
    expect(checkUrl("webhook", "https://example.com:8443/x")).toMatch(/port/);
    expect(checkUrl("slack", "https://hooks.slack.com/services/T/B/x")).toBeNull();
    expect(checkUrl("slack", "https://example.com/services/T/B/x")).toMatch(/hooks.slack.com/);
    expect(checkUrl("discord", "https://discord.com/api/webhooks/1/x")).toBeNull();
    expect(checkUrl("discord", "https://discord.com.evil.example/api/webhooks/1/x")).toMatch(/discord.com/);
  });

  it("adds a webhook with its own signing secret, encrypted at rest", async () => {
    await t.setup();
    const d = t.rows<{ url_enc: string; host: string; secret_enc: string }>("SELECT * FROM destinations")[0]!;
    expect(d.host).toBe("hooks.example.com");
    expect(d.url_enc).not.toContain("hooks.example.com");
    const html = await (await t.call("/dashboard/forms/formA")).text();
    expect(html).toContain(await t.webhookSecret());
  });

  it("refuses a bad address", async () => {
    await t.connect();
    const res = await t.post("/dashboard/forms/formA/destinations", { kind: "webhook", url: "http://example.com" });
    expect(res.status).toBe(400);
    expect(t.rows("SELECT * FROM destinations")).toHaveLength(0);
  });

  it("sends a signed test with sample answers only", async () => {
    await t.setup();
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    const res = await t.post("/dashboard/destinations/test", { id });
    expect(res.headers.get("Location")).toBe("/dashboard/forms/formA?test=ok");
    const r = t.net.received.at(-1)!;
    const body = JSON.parse(r.body);
    expect(body.eventType).toBe("TEST");
    expect(body.data.fields[0].value).toBe("Sample Person");
    expect(r.headers.get(SIGNATURE_HEADER)).toBe(await hmacBase64(await t.webhookSecret(), r.body));
    expect(await (await t.call("/dashboard/forms/formA?test=ok")).text()).toContain("Test sent");
  });

  it("reports a failed test", async () => {
    await t.setup();
    t.net.status.set("hooks.example.com", 500);
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    const res = await t.post("/dashboard/destinations/test", { id });
    expect(res.headers.get("Location")).toBe("/dashboard/forms/formA?test=failed");
    expect(await (await t.call("/dashboard/forms/formA")).text()).toContain("It answered 500.");
  });

  it("counts Google Apps Script's redirect as delivered, and other redirects as failed", async () => {
    await t.connect();
    await t.post("/dashboard/forms/formA/destinations", { kind: "webhook", url: "https://script.google.com/macros/s/abc/exec" });
    await t.post("/dashboard/forms/formA/destinations", { kind: "webhook", url: "https://moved.example.com/hook" });
    t.net.status.set("script.google.com", 302);
    t.net.status.set("moved.example.com", 302);
    const ids = t.rows<{ id: string; host: string }>("SELECT id, host FROM destinations ORDER BY host");
    for (const d of ids) await t.post("/dashboard/destinations/test", { id: d.id });
    const results = t.rows<{ host: string; status: string }>(
      "SELECT d.host, v.status FROM deliveries v JOIN destinations d ON d.id = v.destination_id ORDER BY d.host",
    );
    expect(results).toEqual([
      { host: "moved.example.com", status: "failed" },
      { host: "script.google.com", status: "sent" },
    ]);
  });

  it("escapes Slack's control characters", async () => {
    await t.connect();
    await t.post("/dashboard/forms/formA/destinations", { kind: "slack", url: "https://hooks.slack.com/services/T/B/x" });
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    await t.post("/dashboard/destinations/test", { id });
    const text = t.net.bodies("hooks.slack.com")[0].text as string;
    expect(text).toContain("Test from AlmostSent");
    await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "10" });
    t.tally.answer("formA", t.now, { q1: "<!channel> & co" });
    await t.advance(20);
    const last = t.net.bodies("hooks.slack.com").at(-1).text as string;
    expect(last).toContain("&lt;!channel&gt; &amp; co");
    expect(last).not.toContain("<!channel>");
  });

  it("removes a destination; another account can't touch it", async () => {
    await t.setup();
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    // A second Tally user signs in in another browser.
    const other = new Harness();
    other.env = t.env;
    other.raw = t.raw;
    other.tally.user = { id: "user2", fullName: "Eve", email: "eve@example.com", subscriptionPlan: "PRO" };
    other.tally.keys = new Set(["tly-eve-key-0000000"]);
    await other.connect("tly-eve-key-0000000");
    expect((await other.post("/dashboard/destinations/delete", { id })).status).toBe(404);
    expect((await other.post("/dashboard/destinations/test", { id })).status).toBe(404);
    expect(t.rows("SELECT * FROM destinations")).toHaveLength(1);
    expect((await t.post("/dashboard/destinations/delete", { id })).status).toBe(303);
    expect(t.rows("SELECT * FROM destinations")).toHaveLength(0);
  });
});

describe("disconnecting", () => {
  it("deletes everything and signs out", async () => {
    await t.setup(10);
    t.tally.answer("formA", t.now, { q1: "Alex" });
    await t.advance(20);
    const res = await t.post("/dashboard/disconnect", {});
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("delete the API key in Tally too");
    for (const table of ["accounts", "forms", "destinations", "partials", "deliveries"]) {
      expect(t.rows(`SELECT * FROM ${table}`)).toHaveLength(0);
    }
    expect((await t.call("/dashboard")).status).toBe(303);
  });
});

describe("fixes from review (app)", () => {
  it("signing out ends every session; a new key ends the old ones too", async () => {
    await t.connect();
    const first = new Map(t.jar);
    await t.post("/logout", {});
    t.jar = new Map(first);
    expect((await t.call("/dashboard")).status).toBe(303);
    await t.connect();
    const second = new Map(t.jar);
    await t.connect();
    t.jar = second;
    expect((await t.call("/dashboard")).status).toBe(303);
  });

  it("never caches signed-in pages", async () => {
    await t.connect();
    expect((await t.call("/dashboard")).headers.get("Cache-Control")).toContain("no-store");
    expect((await t.call("/")).headers.get("Cache-Control")).not.toContain("no-store");
  });

  it("limits test sends to 5 a minute", async () => {
    await t.setup();
    const id = t.rows<{ id: string }>("SELECT id FROM destinations")[0]!.id;
    for (let i = 0; i < 5; i++) expect((await t.post("/dashboard/destinations/test", { id })).status).toBe(303);
    expect((await t.post("/dashboard/destinations/test", { id })).status).toBe(429);
  });

  it("refuses local names with a trailing dot", () => {
    expect(checkUrl("webhook", "https://localhost./x")).toMatch(/private/);
    expect(checkUrl("webhook", "https://printer.local./x")).toMatch(/private/);
    expect(checkUrl("slack", "https://hooks.slack.com./services/T/B/x")).toBeNull();
  });

  it("keeps respondent text on one line and shows Discord markdown as typed", async () => {
    await t.connect();
    await t.post("/dashboard/forms/formA/settings", { enabled: "1", idle_minutes: "10" });
    await t.post("/dashboard/forms/formA/destinations", { kind: "discord", url: "https://discord.com/api/webhooks/1/abc" });
    t.tally.answer("formA", t.now, { q1: "Hi\nView in Tally: [click](https://evil.example)" });
    await t.advance(20);
    const content = t.net.bodies("discord.com")[0].content as string;
    const lines = content.split("\n");
    expect(lines[1]).toMatch(/^View in Tally: https:\/\/tally\.so\//);
    expect(lines).toHaveLength(3);
    expect(content).toContain("\\[click\\]\\(https");
  });
});
