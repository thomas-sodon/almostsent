// The public home page and the privacy page. Static HTML, no scripts.

import { h, raw, type Raw } from "./html";

export const HOME_TITLE = "AlmostSent: send unfinished Tally responses to your webhook, Slack or Discord";

export const HOME_NAV = raw(
  `<li><a href="#how">How it works</a></li><li class="keep"><a href="#access">Access &amp; data</a></li><li><a href="#maker">Who made it</a></li><li><a href="#limits">Limits</a></li>`,
);

export const HOME_CSS = `
.hero{padding:8px 0 8px}.hero h1{font-size:clamp(2rem,5vw,2.8rem);line-height:1.1;margin:0 0 16px}
.lead{font-size:1.12rem;color:var(--ink2)}
.cta{display:flex;flex-wrap:wrap;gap:12px 18px;align-items:center;margin:22px 0 6px}
.cta .button{padding:13px 20px;font-size:1.02rem}
.note{border-left:4px solid var(--accent);background:#fff;border-radius:10px;padding:12px 16px;margin:18px 0}
.chat{background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:22px 0;box-shadow:0 18px 40px -26px rgba(20,33,43,.35);font-size:.93rem}
.chat .who{font-weight:700}.chat .who span{font-weight:400;color:var(--muted);font-size:.82rem;margin-left:6px}
.chat p{margin:.35em 0}.chat ul{margin:.3em 0 .2em;padding-left:1.2em}
.steps{counter-reset:s;list-style:none;padding:0}.steps li{counter-increment:s;position:relative;padding:0 0 12px 42px}
.steps li:before{content:counter(s);position:absolute;left:0;top:0;width:28px;height:28px;border-radius:50%;background:var(--mint);color:var(--accent);font-weight:700;display:grid;place-items:center}
pre{background:#1f2230;color:#e9e9f2;border-radius:10px;padding:14px;overflow:auto;font-size:.82rem;line-height:1.45}
ul.plain{padding-left:1.2em}ul.plain li{margin:.25em 0}
p code{white-space:nowrap;word-break:keep-all}
`;

const SAMPLE = `{
  "eventId": "q3X8yLm0vT2a",
  "eventType": "PARTIAL_RESPONSE",
  "createdAt": "2026-12-18T15:31:02.000Z",
  "data": {
    "responseId": "GG6z5L",
    "submissionId": "GG6z5L",
    "respondentId": "jzQdR9",
    "formId": "mexJoq",
    "formName": "Coaching application",
    "isCompleted": false,
    "startedAt": "2026-12-18T14:58:40.000Z",
    "lastAnsweredAt": "2026-12-18T15:00:12.000Z",
    "answeredCount": 2,
    "questionCount": 6,
    "fields": [
      { "key": "question_EKOE2N", "label": "Name", "type": "INPUT_TEXT", "value": "Alex" },
      { "key": "question_w4Q4Xn", "label": "Email", "type": "INPUT_EMAIL", "value": "alex@example.com" },
      { "key": "question_3Nrpl3", "label": "What do you want help with?", "type": "TEXTAREA", "value": null },
      …
    ],
    "submissionPreviewUrl": "https://tally.so/…",
    "submissionPdfUrl": null
  }
}`;

export function homeBody(signedIn: boolean): Raw {
  const start = signedIn ? h`<a class="button" href="/dashboard">Go to your dashboard</a>` : h`<a class="button" href="/connect">Connect your Tally account</a>`;
  return h`<section class="hero">
<p class="muted small" style="margin:0 0 6px">Free and open source, for Tally Pro forms</p>
<h1>Hear about the people who leave your Tally form halfway.</h1>
<p class="lead">Tally Pro can save the answers of people who start your form but never press Submit. Tally doesn't send those answers to your integrations or email you about them. AlmostSent does. Once someone has stopped answering for a while (30 minutes, or whatever you choose), it sends what they typed to your webhook, a Slack channel or a Discord channel, once per response.</p>
<div class="cta">${start}<span class="small muted">Free, no ads, MIT-licensed. <a href="https://github.com/thomas-sodon/almostsent">Read the code</a> or run your own copy.</span></div>
<p class="note">AlmostSent is an independent app. It isn't made by or affiliated with Tally.</p>
</section>

<div class="chat" role="img" aria-label="Example Slack message from AlmostSent">
<div class="who">AlmostSent <span>APP · 3:31 PM</span></div>
<p>✋ Someone stopped partway through "Coaching application" (2 of 6 questions answered).</p>
<ul><li>Name: Alex</li><li>Email: alex@example.com</li></ul>
<p class="small muted">View in Tally: tally.so/forms/…/submissions/…/preview</p>
</div>

<h2 id="how">How it works</h2>
<ol class="steps">
<li><strong>Turn on partial submissions in Tally</strong> for the form (Form settings, then Partial submissions). This is a Tally Pro feature.</li>
<li><strong>Connect with a Tally API key.</strong> Make one in Tally under Settings, then API keys, and paste it here.</li>
<li><strong>Pick a form, a wait time and where to send.</strong> Your own webhook (for Make, n8n, Zapier, Pipedream, Google Sheets or your code), a Slack incoming webhook, or a Discord webhook.</li>
<li><strong>That's it.</strong> About every 5 minutes AlmostSent checks for unfinished responses. When one has had no new answer for your wait time, it's sent. If Tally then shows that the person came back and submitted, a short "completed" message follows, so you can stop chasing them.</li>
</ol>

<h2 id="access">What it can access, and what it keeps</h2>
<div class="card">
<p><strong>A Tally API key can't be limited.</strong> Tally keys carry all the permissions of the user who made them, so whoever holds one can read and change everything that user can. AlmostSent only ever reads: it lists your forms and reads their submissions. It never creates, changes or deletes anything in Tally. You can check that in the <a href="https://github.com/thomas-sodon/almostsent/blob/main/src/tally.ts">code</a>.</p>
<p><strong>If you'd rather not hand a key to anyone, run your own copy.</strong> It's one Cloudflare Worker and a small database. Cloudflare's free plan handles light use (each run is sized to fit its limits); busier setups need Workers Paid. The README explains how.</p>
<ul class="plain">
<li>Your key is stored encrypted (AES-GCM) and used only to read your forms.</li>
<li><strong>Answers aren't stored.</strong> They're fetched from Tally at the moment they're sent and passed straight on. The database keeps your Tally name, email and plan, your encrypted key, form names and settings, and ids and times. No answers.</li>
<li>Webhook, Slack and Discord addresses are stored encrypted, because they work like passwords.</li>
<li>Delivery history (when, where, whether it worked; no answers) is deleted after 30 days. So are ids, except for a sent response that's still unfinished in Tally: its ids and delivery record are kept while Tally keeps it, so it isn't sent twice and a "completed" message can still follow.</li>
<li>No ads, no analytics, no trackers, and nothing is sold or shared.</li>
<li>"Disconnect" deletes everything we hold about you from the live database at once. Cloudflare's automatic database backups keep it for up to 30 more days, then it's gone. Then delete the key in Tally too.</li>
</ul>
<p class="small muted">Your respondents haven't pressed Submit, but Tally already saves these answers once partial submissions are on. Make sure your form's privacy notice covers how you use them.</p>
</div>

<h2>What your webhook receives</h2>
<p>A JSON POST shaped like Tally's own webhook, with <code>eventType</code> <code>PARTIAL_RESPONSE</code>, then <code>PARTIAL_COMPLETED</code> if the person finishes later. Each webhook gets its own signing secret. The <code>AlmostSent-Signature</code> header is the base64 HMAC-SHA256 of the body, the same scheme Tally uses for <code>Tally-Signature</code>. Unanswered questions have <code>"value": null</code>. Answers are passed on as Tally's API returns them. Delivery is at least once: a retry after a timeout can repeat an event, so use <code>eventId</code> to drop duplicates. A shortened example:</p>
<pre>${SAMPLE}</pre>

<h2 id="limits">Limits, honestly</h2>
<ul class="plain">
<li>It needs Tally Pro, because only Pro forms save unfinished responses.</li>
<li>It checks about every 5 minutes, so messages arrive a few minutes after the wait time, not to the second.</li>
<li>Responses that were last touched before you turned a form on aren't sent, so turning it on doesn't flood you with old ones.</li>
<li>Tally doesn't save signatures in unfinished responses, so they can't be passed on.</li>
<li>It doesn't email your respondents. To send a "come back and finish" reminder, point the webhook at the email tool you already use.</li>
<li>For forms with more than 2,000 unfinished responses, only the first 2,000 Tally lists are checked, and "completed" messages pause for that form.</li>
<li>If the key stops working (deleted, or its owner left the Tally organization), sending stops and the dashboard says so.</li>
</ul>

<h2 id="maker">Who made it</h2>
<div class="card">
<p>Thomas Sodon is a senior software engineer with more than 20 years of experience, based in New Jersey. He built AlmostSent because Tally users have asked since 2023 for unfinished responses to reach their integrations, and Tally points them to its API. It's free and open source. Email goes straight to him at <a href="mailto:contact@thomassodon.com">contact@thomassodon.com</a>. If anything works differently from what this page says, please write.</p>
<p class="small muted"><strong>Where AlmostSent is today (December 2026):</strong> brand new, with no users yet. It has an automated test suite that runs against a stand-in built from Tally's API documentation, and it hasn't yet been tried on a live Tally Pro account. Expect rough edges, and tell me about them.</p>
</div>
<div class="cta">${start}</div>`;
}

export function privacyBody(): Raw {
  return h`<h1>Privacy</h1>
<p>AlmostSent is run by Thomas Sodon (contact@thomassodon.com). This page says what it stores and why. Last updated December 18, 2026.</p>
<h2>What's stored</h2>
<ul class="plain">
<li><strong>Your Tally account:</strong> your Tally user id, name, email, plan, and your API key, encrypted.</li>
<li><strong>Your settings:</strong> which forms are on, the wait time, and your destination addresses (encrypted) with their signing secrets (encrypted).</li>
<li><strong>Ids and times for unfinished responses:</strong> the submission id, the respondent id Tally assigns, and when we saw it, sent it, or saw it completed. Not the answers.</li>
<li><strong>Delivery history:</strong> when an event was sent, to which destination, and any error. Deleted after 30 days, except the record that a still-unfinished response was sent, which is kept while Tally keeps that response.</li>
</ul>
<h2>What isn't stored</h2>
<p>The answers in your forms. They're read from Tally when an event is sent, passed to the destination you chose, and not written down. There are no analytics, ads or trackers, and only a sign-in cookie.</p>
<h2>Who sees it</h2>
<p>Only the destinations you add receive answers. AlmostSent runs on Cloudflare (Workers and D1), which processes the data on its behalf. Nothing is sold or shared.</p>
<h2>Your respondents</h2>
<p>You (the form owner) decide to collect unfinished responses and where they go, so you're responsible for telling your respondents. AlmostSent acts on your behalf. To remove a respondent's data, delete their submission in Tally; AlmostSent never held their answers.</p>
<h2>Deleting everything</h2>
<p>"Disconnect and delete my data" on the dashboard deletes your account, settings and history at once. Then delete the API key in Tally (Settings, then API keys). Cloudflare's automatic database backups keep deleted data for up to 30 days. Ids are deleted automatically 30 days after we last saw them in Tally.</p>
<p><a href="/">Back to AlmostSent</a></p>`;
}
