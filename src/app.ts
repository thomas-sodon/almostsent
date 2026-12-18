// Request handling for every page.

import { encrypt, decrypt, randomId, sign, unsign } from "./crypto";
import {
  deleteAccount,
  getAccount,
  getAccountByTallyUser,
  getForm,
  listDestinations,
  listForms,
  recentDeliveries,
  type AccountRow,
  type DestinationRow,
  type Env,
  type FormRow,
} from "./db";
import { checkUrl, KINDS, newSecret, type Kind, type PartialEvent } from "./destinations";
import { h, page, raw, setBaseUrl, type Raw } from "./html";
import { HOME_CSS, HOME_NAV, HOME_TITLE, homeBody, privacyBody } from "./home";
import { deliver } from "./relay";
import { displayName, Tally, TallyError, type Fetch, type TallyForm } from "./tally";

export interface Deps {
  fetch: Fetch;
  now: () => number;
}

const SESSION_COOKIE = "almostsent_session";
const SESSION_DAYS = 30;
export const IDLE_CHOICES = [10, 15, 30, 60, 120, 240, 720, 1440];
export const MAX_DESTINATIONS_PER_FORM = 5;
const FORM_ID = /^[A-Za-z0-9_-]{3,40}$/;

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 303, headers });
}

function cookie(env: Env, name: string, value: string, maxAge: number): string {
  const secure = env.BASE_URL.startsWith("https://") ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/** Forms must come from our own pages (see Standing's notes on Origin: null). */
function sameOrigin(req: Request, env: Env): boolean {
  const origin = req.headers.get("Origin");
  if (origin === new URL(env.BASE_URL).origin) return true;
  return (origin === null || origin === "null") && req.headers.get("Sec-Fetch-Site") === "same-origin";
}

async function currentAccount(req: Request, env: Env, deps: Deps): Promise<AccountRow | null> {
  const value = await unsign(env.SESSION_SECRET, readCookie(req, SESSION_COOKIE), deps.now());
  const m = value?.match(/^([A-Za-z0-9_-]+)\.(\d+)$/);
  if (!m) return null;
  const acct = await getAccount(env, m[1]!);
  return acct && acct.session_version === Number(m[2]) ? acct : null;
}

async function startSession(env: Env, deps: Deps, id: string, version: number): Promise<string> {
  return cookie(env, SESSION_COOKIE, await sign(env.SESSION_SECRET, `${id}.${version}`, SESSION_DAYS * 86400, deps.now()), SESSION_DAYS * 86400);
}

function withStatus(res: Response, status: number): Response {
  return new Response(res.body, { status, headers: res.headers });
}

function notFound(): Response {
  return withStatus(page("Not found - AlmostSent", h`<h1>Not found</h1><p>There's nothing here.</p><p><a href="/">Back to AlmostSent</a></p>`), 404);
}

function errorPage(message: string, status = 400, back = "/"): Response {
  return withStatus(
    page("Something went wrong - AlmostSent", h`<h1>Something went wrong</h1><p>${message}</p><p><a href="${back}">Go back</a></p>`),
    status,
  );
}

async function formBody(req: Request): Promise<URLSearchParams | null> {
  if (!(req.headers.get("Content-Type") ?? "").startsWith("application/x-www-form-urlencoded")) return null;
  const text = await req.text();
  if (text.length > 10_000) return null;
  return new URLSearchParams(text);
}

const DASH_NAV = raw(`<li class="keep"><a href="/dashboard">Dashboard</a></li><li><a href="/privacy">Privacy</a></li>`);

export async function handle(req: Request, env: Env, deps: Deps): Promise<Response> {
  setBaseUrl(env.BASE_URL);
  if (req.method === "HEAD") {
    const p = new URL(req.url).pathname;
    if (p !== "/" && p !== "/privacy") return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const res = await handle(new Request(req.url, { method: "GET", headers: req.headers }), env, deps);
    return new Response(null, { status: res.status, headers: res.headers });
  }
  try {
    const res = await route(req, env, deps);
    const p = new URL(req.url).pathname;
    if (p.startsWith("/dashboard") || p === "/connect") res.headers.set("Cache-Control", "no-store, private, no-transform");
    return res;
  } catch (e) {
    if (e instanceof TallyError && e.notFound) return notFound();
    if (e instanceof TallyError) return errorPage(e.userMessage, e.keyInvalid ? 401 : 502, e.keyInvalid ? "/connect" : "/dashboard");
    console.error("request failed", new URL(req.url).pathname, e instanceof Error ? e.message : e);
    return errorPage("Please try again in a few minutes.", 500);
  }
}

async function route(req: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  {
    if (method === "POST" && !sameOrigin(req, env)) return errorPage("This form has to be sent from AlmostSent's own pages. Please try again.", 403);
    if (method === "GET" && path === "/") {
      const acct = await currentAccount(req, env, deps);
      return page(HOME_TITLE, homeBody(acct !== null), { nav: HOME_NAV, css: HOME_CSS });
    }
    if (method === "GET" && path === "/privacy") return page("Privacy - AlmostSent", privacyBody());
    if (method === "GET" && path === "/connect") return connectPage();
    if (method === "POST" && path === "/connect") return connect(req, env, deps);
    if (method === "POST" && path === "/logout") {
      // Ends every session for this account, not just this browser's.
      const acct = await currentAccount(req, env, deps);
      if (acct) await env.DB.prepare("UPDATE accounts SET session_version = session_version + 1 WHERE id = ?").bind(acct.id).run();
      return redirect("/", [cookie(env, SESSION_COOKIE, "", 0)]);
    }

    if (path.startsWith("/dashboard")) {
      const acct = await currentAccount(req, env, deps);
      if (!acct) return method === "GET" ? redirect("/connect") : errorPage("Please connect again.", 401, "/connect");
      if (method === "GET" && path === "/dashboard") return dashboard(env, deps, acct);
      if (method === "POST" && path === "/dashboard/disconnect") return disconnect(env, acct);
      if (method === "POST" && path === "/dashboard/destinations/delete") return deleteDestination(req, env, acct);
      if (method === "POST" && path === "/dashboard/destinations/test") return testDestination(req, env, deps, acct);
      const m = path.match(/^\/dashboard\/forms\/([^/]+)(\/settings|\/destinations)?$/);
      if (m && FORM_ID.test(m[1]!)) {
        const formId = m[1]!;
        if (method === "GET" && !m[2]) return formPage(env, deps, acct, formId, url);
        if (method === "POST" && m[2] === "/settings") return saveSettings(req, env, deps, acct, formId);
        if (method === "POST" && m[2] === "/destinations") return addDestination(req, env, deps, acct, formId);
      }
    }
    return notFound();
  }
}

// ---------- Connecting ----------

function connectPage(error?: string): Response {
  const res = page(
    "Connect your Tally account - AlmostSent",
    h`<h1>Connect your Tally account</h1>
${error ? h`<p class="bad" role="alert">${error}</p>` : ""}
<ol>
<li>In Tally, open <strong>Settings</strong>, then <strong>API keys</strong> (<a href="https://tally.so/settings/api-keys" rel="noopener">tally.so/settings/api-keys</a>).</li>
<li>Choose <strong>Create API key</strong> and copy it. Tally shows it only once.</li>
<li>Paste it below.</li>
</ol>
<form class="card" method="post" action="/connect">
<label for="key">Tally API key</label>
<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required maxlength="300" placeholder="tly-...">
<p class="small muted">A Tally key can do everything your Tally user can, and keys can't be limited. AlmostSent only reads your forms and submissions, and stores the key encrypted. You can delete the key in Tally at any time, and "Disconnect" here deletes everything at once. <a href="/#access">More about access and data</a>. Prefer not to share a key? <a href="https://github.com/thomas-sodon/almostsent">Run your own copy</a>.</p>
<button>Connect</button>
</form>
<p class="small muted">Already connected? Paste your key again to sign back in.</p>`,
    { nav: DASH_NAV },
  );
  return error ? withStatus(res, 400) : res;
}

async function connect(req: Request, env: Env, deps: Deps): Promise<Response> {
  const body = await formBody(req);
  const key = (body?.get("key") ?? "").trim();
  if (key.length < 8 || key.length > 300 || /\s/.test(key)) return connectPage("That doesn't look like a Tally API key. Copy it again from Tally's API keys page.");
  let me;
  try {
    me = await new Tally(key, deps.fetch).me();
  } catch (e) {
    if (e instanceof TallyError && (e.keyInvalid || e.status === 403)) return connectPage("Tally didn't accept that key. Check you copied all of it, and that it hasn't been deleted.");
    if (e instanceof TallyError) return connectPage(e.userMessage);
    throw e;
  }
  if (!me?.id || !me.email) return connectPage("Tally's answer didn't include your account details. Please try again.");
  const now = deps.now();
  const keyEnc = await encrypt(env.TOKEN_KEY, key);
  const plan = String(me.subscriptionPlan ?? "UNKNOWN");
  const existing = await getAccountByTallyUser(env, me.id);
  let id: string;
  let version = 0;
  if (existing) {
    id = existing.id;
    version = existing.session_version + 1;
    const stmts = [
      // A new key signs out every other browser.
      env.DB.prepare(
        "UPDATE accounts SET name = ?, email = ?, plan = ?, key_enc = ?, key_status = 'ok', last_error = NULL, backoff_s = 0, next_poll_at = 0, session_version = ? WHERE id = ?",
      ).bind(displayName(me), me.email, plan, keyEnc, version, id),
    ];
    // Sending had stopped. Start the line again from now, so the gap isn't sent in a burst.
    if (existing.key_status !== "ok") stmts.push(env.DB.prepare("UPDATE forms SET enabled_at = ? WHERE account_id = ?").bind(now, id));
    await env.DB.batch(stmts);
  } else {
    id = randomId(12);
    await env.DB.prepare(
      "INSERT INTO accounts (id, tally_user_id, name, email, plan, key_enc, key_status, created_at, next_poll_at) VALUES (?, ?, ?, ?, ?, ?, 'ok', ?, 0)",
    )
      .bind(id, me.id, displayName(me), me.email, plan, keyEnc, now)
      .run();
  }
  return redirect("/dashboard", [await startSession(env, deps, id, version)]);
}

async function tallyFor(env: Env, deps: Deps, acct: AccountRow): Promise<Tally> {
  return new Tally(await decrypt(env.TOKEN_KEY, acct.key_enc), deps.fetch);
}

// ---------- Dashboard ----------

function ago(now: number, t: number | null): string {
  if (!t) return "never";
  const m = Math.round((now - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `${hrs} h ago` : `${Math.round(hrs / 24)} days ago`;
}

function keyProblem(acct: AccountRow): Raw {
  return acct.key_status === "ok"
    ? h``
    : h`<div class="card"><p class="bad"><strong>Sending has stopped:</strong> ${acct.last_error ?? "Tally no longer accepts your API key."}</p>
<p><a class="button" href="/connect">Connect a new key</a></p></div>`;
}

async function dashboard(env: Env, deps: Deps, acct: AccountRow): Promise<Response> {
  const now = deps.now();
  const ours = new Map((await listForms(env, acct.id)).map((f) => [f.form_id, f]));
  const destCount = new Map<string, number>();
  for (const d of await listDestinations(env, acct.id)) destCount.set(d.form_id, (destCount.get(d.form_id) ?? 0) + 1);
  let forms: TallyForm[] = [];
  let listError: string | null = null;
  if (acct.key_status === "ok") {
    try {
      forms = await (await tallyFor(env, deps, acct)).forms(1);
    } catch (e) {
      if (!(e instanceof TallyError)) throw e;
      listError = e.userMessage;
      if (e.keyInvalid) {
        await env.DB.prepare("UPDATE accounts SET key_status = 'invalid', last_error = ? WHERE id = ?").bind(e.userMessage, acct.id).run();
        acct = { ...acct, key_status: "invalid", last_error: e.userMessage };
      }
    }
  }
  // Forms we know about but Tally didn't list (deleted, or past the first 500) still show.
  for (const f of ours.values()) if (!forms.some((t) => t.id === f.form_id)) forms.push({ id: f.form_id, name: f.name });
  const pro = acct.plan === "PRO" || acct.plan === "BUSINESS";
  const rows = forms.map((f) => {
    const o = ours.get(f.id);
    const n = destCount.get(f.id) ?? 0;
    const state = o?.enabled && n ? h`<span class="ok">On</span> · ${n} destination${n === 1 ? "" : "s"}` : o?.enabled ? h`<span class="warn">On, but nowhere to send</span>` : h`<span class="muted">Off</span>`;
    return h`<tr><td><a href="/dashboard/forms/${f.id}">${f.name || f.id}</a>${f.status && f.status !== "PUBLISHED" ? h` <span class="small muted">(${f.status.toLowerCase()})</span>` : ""}</td><td>${state}${o?.last_error ? h`<br><span class="small warn">${o.last_error}</span>` : ""}</td></tr>`;
  });
  return page(
    "Dashboard - AlmostSent",
    h`<h1>Your forms</h1>
<p class="muted">Connected as ${acct.name} (${acct.email}). Last check: ${ago(now, acct.last_run_at)}.</p>
${keyProblem(acct)}
${acct.key_status === "ok" && acct.last_error ? h`<p class="warn">${acct.last_error}</p>` : ""}
${!pro ? h`<p class="card warn">Your Tally plan is ${acct.plan.toLowerCase()}. Tally saves unfinished responses only on Pro, so there will be nothing to send until the form's owner has Tally Pro.</p>` : ""}
${listError ? h`<p class="bad">${listError}</p>` : ""}
${forms.length ? h`<table><thead><tr><th>Form</th><th>AlmostSent</th></tr></thead><tbody>${rows}</tbody></table>` : h`<p>No forms found for this key.</p>`}
<h2>Account</h2>
<div class="row"><form method="post" action="/logout"><button class="secondary">Sign out</button></form>
<form method="post" action="/dashboard/disconnect"><button class="danger">Disconnect and delete my data</button></form></div>
<p class="small muted">Disconnecting deletes your key, settings and history here at once. Then delete the key in Tally (Settings, then API keys).</p>`,
    { nav: DASH_NAV },
  );
}

async function disconnect(env: Env, acct: AccountRow): Promise<Response> {
  await deleteAccount(env, acct.id);
  const res = page(
    "Disconnected - AlmostSent",
    h`<h1>Disconnected</h1><p>Your key, settings and history are deleted from AlmostSent. Nothing more will be sent.</p>
<p><strong>One more step:</strong> delete the API key in Tally too, under Settings, then API keys (<a href="https://tally.so/settings/api-keys" rel="noopener">tally.so/settings/api-keys</a>).</p><p><a href="/">Back to AlmostSent</a></p>`,
  );
  res.headers.append("Set-Cookie", cookie(env, SESSION_COOKIE, "", 0));
  return res;
}

// ---------- One form ----------

function kindName(k: string): string {
  return k === "slack" ? "Slack" : k === "discord" ? "Discord" : "Webhook";
}

function idleLabel(m: number): string {
  return m < 60 ? `${m} minutes` : m === 60 ? "1 hour" : m < 1440 ? `${m / 60} hours` : "1 day";
}

async function formPage(env: Env, deps: Deps, acct: AccountRow, formId: string, url: URL): Promise<Response> {
  const now = deps.now();
  const ours = await getForm(env, acct.id, formId);
  let tallyForm: TallyForm | null = null;
  let problem: string | null = null;
  if (acct.key_status === "ok") {
    try {
      tallyForm = await (await tallyFor(env, deps, acct)).form(formId);
    } catch (e) {
      if (!(e instanceof TallyError)) throw e;
      if (e.notFound && !ours) return notFound();
      problem = e.userMessage;
    }
  }
  const name = tallyForm?.name ?? ours?.name ?? formId;
  const partialsOn = tallyForm?.settings?.hasPartialSubmissions;
  const dests = ours ? await listDestinations(env, acct.id, formId) : [];
  const deliveries = ours ? await recentDeliveries(env, acct.id, formId) : [];
  const destById = new Map(dests.map((d) => [d.id, d]));
  const secrets = new Map<string, string>();
  for (const d of dests) if (d.secret_enc) secrets.set(d.id, await decrypt(env.TOKEN_KEY, d.secret_enc));
  const test = url.searchParams.get("test");
  const added = url.searchParams.get("added");

  const destRows = dests.map(
    (d) => h`<tr><td>${kindName(d.kind)}<br><span class="small muted">${d.host}</span>${
      secrets.has(d.id) ? h`<br><span class="small">Signing secret: <code>${secrets.get(d.id)}</code></span>` : ""
    }</td><td><div class="row">
<form method="post" action="/dashboard/destinations/test"><input type="hidden" name="id" value="${d.id}"><button class="secondary">Send a test</button></form>
<form method="post" action="/dashboard/destinations/delete"><input type="hidden" name="id" value="${d.id}"><button class="danger">Remove</button></form></div></td></tr>`,
  );
  const status: Record<string, string> = { pending: "Waiting", sending: "Sending", sent: "Sent", failed: "Failed", dropped: "Not sent" };
  const eventName: Record<string, string> = { PARTIAL_RESPONSE: "Unfinished response", PARTIAL_COMPLETED: "Finished later", TEST: "Test" };
  const delRows = deliveries.map((d) => {
    const dest = destById.get(d.destination_id);
    const cls = d.status === "sent" ? "ok" : d.status === "failed" ? "bad" : d.status === "dropped" ? "muted" : "warn";
    return h`<tr><td>${ago(now, d.created_at)}</td><td>${eventName[d.event_type] ?? d.event_type}</td><td>${dest ? kindName(dest.kind) : "removed"}</td><td class="${cls}">${status[d.status] ?? d.status}${
      d.last_error ? h`<br><span class="small">${d.last_error}</span>` : ""
    }</td></tr>`;
  });

  return page(
    `${name} - AlmostSent`,
    h`<p class="small"><a href="/dashboard">← Your forms</a></p>
<h1>${name}</h1>
${keyProblem(acct)}
${problem ? h`<p class="bad">${problem}</p>` : ""}
${partialsOn === false ? h`<p class="card warn"><strong>Partial submissions are off for this form in Tally</strong>, so there's nothing to send yet. In Tally, open the form, then Settings, and turn on Partial submissions (Tally Pro). Only responses started after that are saved.</p>` : ""}
${test === "ok" ? h`<p class="ok" role="status">Test sent. Check that it arrived.</p>` : test === "failed" ? h`<p class="bad" role="alert">The test didn't go through. The reason is in the history below.</p>` : ""}
${added ? h`<p class="ok" role="status">Destination added.</p>` : ""}
${ours?.last_error ? h`<p class="warn">${ours.last_error}</p>` : ""}

<form class="card" method="post" action="/dashboard/forms/${formId}/settings">
<h2>Settings</h2>
<label style="font-weight:400"><input type="checkbox" name="enabled" value="1" ${ours?.enabled ? raw("checked") : ""}> <strong>Send unfinished responses from this form</strong></label>
<label for="idle">Send once someone has stopped answering for</label>
<select id="idle" name="idle_minutes">${IDLE_CHOICES.map((m) => h`<option value="${m}" ${(ours?.idle_minutes ?? 30) === m ? raw("selected") : ""}>${idleLabel(m)}</option>`)}</select>
<p class="small muted">Only responses with an answer after you turn this on are sent. ${ours ? h`Last checked ${ago(now, ours.last_polled_at)}.` : ""}</p>
<button>Save</button>
</form>

<div class="card">
<h2>Where to send</h2>
${dests.length ? h`<table><tbody>${destRows}</tbody></table>` : h`<p class="muted">Nowhere yet. Add a destination below.</p>`}
${dests.length < MAX_DESTINATIONS_PER_FORM ? h`<form method="post" action="/dashboard/forms/${formId}/destinations">
<label for="kind">Add a destination</label>
<select id="kind" name="kind"><option value="webhook">Webhook (Make, n8n, Zapier, Pipedream, Google Sheets, your own code)</option><option value="slack">Slack incoming webhook</option><option value="discord">Discord webhook</option></select>
<label for="dest-url">Address</label>
<input id="dest-url" name="url" type="url" required maxlength="2048" placeholder="https://..." autocomplete="off">
<p class="small muted">Webhooks get a JSON POST signed with their own secret. Slack and Discord get a short message with the answers. Anyone who can read that channel will see them.</p>
<button>Add</button>
</form>` : h`<p class="small muted">That's the most destinations for one form.</p>`}
</div>

<h2>Recent history</h2>
${deliveries.length ? h`<table><thead><tr><th>When</th><th>What</th><th>Where</th><th>Result</th></tr></thead><tbody>${delRows}</tbody></table>` : h`<p class="muted">Nothing sent yet.</p>`}`,
    { nav: DASH_NAV },
  );
}

async function ensureForm(env: Env, deps: Deps, acct: AccountRow, formId: string): Promise<FormRow> {
  const existing = await getForm(env, acct.id, formId);
  if (existing) return existing;
  // Check the key can see this form before we track it.
  const f = await (await tallyFor(env, deps, acct)).form(formId);
  const now = deps.now();
  await env.DB.prepare("INSERT OR IGNORE INTO forms (account_id, form_id, name, enabled, idle_minutes, enabled_at) VALUES (?, ?, ?, 0, 30, ?)")
    .bind(acct.id, formId, (f.name || formId).slice(0, 200), now)
    .run();
  return (await getForm(env, acct.id, formId))!;
}

async function saveSettings(req: Request, env: Env, deps: Deps, acct: AccountRow, formId: string): Promise<Response> {
  const body = await formBody(req);
  if (!body) return errorPage("That request wasn't understood.", 400, `/dashboard/forms/${formId}`);
  const idle = Number(body.get("idle_minutes"));
  if (!IDLE_CHOICES.includes(idle)) return errorPage("Pick a wait time from the list.", 400, `/dashboard/forms/${formId}`);
  const enabled = body.get("enabled") === "1" ? 1 : 0;
  const form = await ensureForm(env, deps, acct, formId);
  const now = deps.now();
  // Turning a form on (again) sets the start line, so old responses aren't sent in a burst.
  const enabledAt = enabled && !form.enabled ? now : form.enabled_at;
  await env.DB.prepare("UPDATE forms SET enabled = ?, idle_minutes = ?, enabled_at = ? WHERE account_id = ? AND form_id = ?")
    .bind(enabled, idle, enabledAt, acct.id, formId)
    .run();
  return redirect(`/dashboard/forms/${formId}`);
}

async function addDestination(req: Request, env: Env, deps: Deps, acct: AccountRow, formId: string): Promise<Response> {
  const back = `/dashboard/forms/${formId}`;
  const body = await formBody(req);
  const kind = body?.get("kind") as Kind | null;
  const rawUrl = (body?.get("url") ?? "").trim();
  if (!kind || !KINDS.includes(kind)) return errorPage("Pick a kind of destination.", 400, back);
  const problem = checkUrl(kind, rawUrl);
  if (problem) return errorPage(problem, 400, back);
  await ensureForm(env, deps, acct, formId);
  const count = (await listDestinations(env, acct.id, formId)).length;
  if (count >= MAX_DESTINATIONS_PER_FORM) return errorPage("That's the most destinations for one form.", 400, back);
  const u = new URL(rawUrl);
  const secret = kind === "webhook" ? await encrypt(env.TOKEN_KEY, newSecret()) : null;
  const stmts = [
    env.DB.prepare(
      "INSERT INTO destinations (id, account_id, form_id, kind, url_enc, host, secret_enc, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(randomId(12), acct.id, formId, kind, await encrypt(env.TOKEN_KEY, u.toString()), u.hostname, secret, deps.now()),
  ];
  // The form wasn't being checked while it had nowhere to send. Start the line from now,
  // so responses from that gap aren't sent in a burst.
  if (count === 0) stmts.push(env.DB.prepare("UPDATE forms SET enabled_at = ? WHERE account_id = ? AND form_id = ?").bind(deps.now(), acct.id, formId));
  await env.DB.batch(stmts);
  return redirect(`${back}?added=1`);
}

async function ownedDestination(req: Request, env: Env, acct: AccountRow): Promise<DestinationRow | null> {
  const body = await formBody(req);
  const id = body?.get("id") ?? "";
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) return null;
  return env.DB.prepare("SELECT * FROM destinations WHERE id = ? AND account_id = ?").bind(id, acct.id).first<DestinationRow>();
}

async function deleteDestination(req: Request, env: Env, acct: AccountRow): Promise<Response> {
  const d = await ownedDestination(req, env, acct);
  if (!d) return errorPage("That destination doesn't exist.", 404, "/dashboard");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM deliveries WHERE destination_id = ? AND account_id = ?").bind(d.id, acct.id),
    env.DB.prepare("DELETE FROM destinations WHERE id = ? AND account_id = ?").bind(d.id, acct.id),
  ]);
  return redirect(`/dashboard/forms/${d.form_id}`);
}

/** Sends made-up sample answers, so a test never sends a real respondent's data by surprise. */
async function testDestination(req: Request, env: Env, deps: Deps, acct: AccountRow): Promise<Response> {
  const d = await ownedDestination(req, env, acct);
  if (!d) return errorPage("That destination doesn't exist.", 404, "/dashboard");
  const now = deps.now();
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE account_id = ? AND event_type = 'TEST' AND created_at > ?")
    .bind(acct.id, now - 60_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= 5) return errorPage("That's a lot of tests in a minute. Please wait a minute and try again.", 429, `/dashboard/forms/${d.form_id}`);
  const form = await getForm(env, acct.id, d.form_id);
  const id = randomId(12);
  const event: PartialEvent = {
    eventId: id,
    eventType: "TEST",
    createdAt: new Date(now).toISOString(),
    data: {
      responseId: "test",
      submissionId: "test",
      respondentId: "test",
      formId: d.form_id,
      formName: form?.name ?? d.form_id,
      isCompleted: false,
      startedAt: new Date(now - 40 * 60000).toISOString(),
      lastAnsweredAt: new Date(now - 32 * 60000).toISOString(),
      answeredCount: 2,
      questionCount: 3,
      submissionPreviewUrl: null,
      submissionPdfUrl: null,
      fields: [
        { key: "question_example1", label: "Name (sample)", type: "INPUT_TEXT", value: "Sample Person" },
        { key: "question_example2", label: "Email (sample)", type: "INPUT_EMAIL", value: "sample@example.com" },
        { key: "question_example3", label: "Message (sample)", type: "TEXTAREA", value: null },
      ],
    },
  };
  const result = await deliver(env, deps.fetch, d, event);
  await env.DB.prepare(
    `INSERT INTO deliveries (id, account_id, form_id, destination_id, submission_id, event_type, status, attempts, next_attempt_at, last_error, created_at, sent_at)
     VALUES (?, ?, ?, ?, 'test', 'TEST', ?, 1, ?, ?, ?, ?)`,
  )
    .bind(id, acct.id, d.form_id, d.id, result.ok ? "sent" : "failed", now, result.ok ? null : (result.error ?? "It didn't go through."), now, result.ok ? now : null)
    .run();
  return redirect(`/dashboard/forms/${d.form_id}?test=${result.ok ? "ok" : "failed"}`);
}
