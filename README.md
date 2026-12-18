# AlmostSent

Send the answers from people who start your Tally form but never submit it to your webhook, a Slack channel or a Discord channel.

Tally Pro can save partial submissions, but it doesn't send them to integrations, webhooks or email. AlmostSent reads them through Tally's API. Once someone has stopped answering for a while (30 minutes by default), it sends what they typed, once per response. If Tally then shows that they came back and submitted, a short "completed" event follows.

Hosted copy: https://almostsent.thomassodon.com. It's free, and it's the same code as this repository. AlmostSent is an independent project. It isn't made by or affiliated with Tally.

## How it works

1. Turn on **Partial submissions** for your form in Tally (a Tally Pro feature).
2. Make a Tally API key (Settings, then API keys) and paste it into AlmostSent.
3. Pick a form, a wait time (10 minutes to 1 day) and one or more destinations.

About every 5 minutes, a scheduled Worker lists each enabled form's partial submissions (`GET /forms/{id}/submissions?filter=partial`). A partial is sent when its last answer is older than the wait time and newer than the moment you turned the form on. Each one is queued once. When a sent partial leaves the list, AlmostSent checks whether it was completed and sends `PARTIAL_COMPLETED` if so.

AlmostSent only reads from Tally. It never creates, changes or deletes anything there.

## What's stored

- Your Tally user id, name, email and plan, and the API key (AES-GCM encrypted).
- Your settings, and destination addresses and signing secrets (encrypted).
- For each partial: the submission id, respondent id, and when it was seen, sent and completed.
- Delivery history (time, destination, result).

Delivery history and ids are deleted 30 days after they were last needed. A sent partial that's still unfinished in Tally, and the record of where it went, are kept while Tally keeps listing it, so it isn't sent twice and `PARTIAL_COMPLETED` can still follow.

**Answers are never stored.** They're fetched from Tally when an event is sent and passed straight to the destination. "Disconnect" deletes everything from the live database at once; Cloudflare's D1 Time Travel keeps restore points for up to 30 days.

## The webhook payload

`POST` with `Content-Type: application/json`, shaped like Tally's own `FORM_RESPONSE` webhook:

```json
{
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
    "submissionPreviewUrl": "https://tally.so/...",
    "submissionPdfUrl": null,
    "fields": [
      { "key": "question_EKOE2N", "label": "Name", "type": "INPUT_TEXT", "value": "Alex" },
      { "key": "question_3Nrpl3", "label": "What do you want help with?", "type": "TEXTAREA", "value": null }
    ]
  }
}
```

- Unanswered questions have `"value": null`. Answers are passed on in the shape Tally's API returns them (`answer`), with `formattedValue` when Tally provides `formattedAnswer`.
- `PARTIAL_COMPLETED` carries only ids: `submissionId` (the partial), `completedSubmissionId`, `respondentId`, `formId`, `formName`.
- `TEST` events (from the "Send a test" button) carry made-up sample answers.
- Use `eventId` to drop duplicates. Delivery is at least once.

### Verifying the signature

Each webhook gets its own secret, shown on the form's page. The `AlmostSent-Signature` header is the base64 HMAC-SHA256 of the raw body, the same scheme as Tally's `Tally-Signature`.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(rawBody, header, secret) {
  const expected = createHmac("sha256", secret).update(rawBody).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(header ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

### Retries

Any 2xx answer counts as delivered. Redirects aren't followed (except Google Apps Script's, below). Other answers and timeouts (10 seconds) are retried after 5 minutes, 30 minutes, 1 hour, 6 hours and 24 hours, then marked failed. A 404 or 410 isn't retried, because it usually means the webhook was deleted.

### Recipe: a Google Sheet

In the sheet, open Extensions, then Apps Script, paste this, and deploy it as a web app (Execute as: Me; Who has access: Anyone). Use the web app URL as a webhook destination.

```js
function doPost(e) {
  const event = JSON.parse(e.postData.contents);
  if (event.eventType !== "PARTIAL_RESPONSE") return ContentService.createTextOutput("ok");
  const d = event.data;
  const answers = d.fields.filter((f) => f.value !== null).map((f) => `${f.label}: ${f.formattedValue ?? JSON.stringify(f.value)}`);
  SpreadsheetApp.getActiveSheet().appendRow([d.lastAnsweredAt, d.formName, d.answeredCount + " of " + d.questionCount, answers.join("\n"), d.submissionPreviewUrl]);
  return ContentService.createTextOutput("ok");
}
```

Apps Script runs `doPost` and then answers with a redirect. AlmostSent counts that redirect from script.google.com as delivered. Apps Script can't read request headers, so this recipe can't check the signature; keep the web app URL private.

## Limits

- Needs Tally Pro: only Pro forms save partial submissions.
- Checks about every 5 minutes, so events arrive a few minutes after the wait time.
- Tally doesn't save signatures in partial submissions.
- For forms with more than 2,000 partial submissions, only the first 2,000 Tally lists are checked, and `PARTIAL_COMPLETED` pauses for that form.
- It doesn't email respondents. Point a webhook at your email tool for "come back and finish" reminders.
- A Tally API key can't be limited to reading: it carries all of its user's permissions. If that's a concern, run your own copy.

## Running your own copy

You need a Cloudflare account and Node.js 22.13 or later.

**Free or Paid?** Each cron run is one Worker invocation. On Workers Free an invocation gets 50 subrequests, 50 D1 queries and 10 ms of CPU, so AlmostSent sizes every run to fit (45 fetches and 45 queries) and spreads larger backlogs over the following minutes. Each account with nothing to send costs about 7 queries a run, so Free polls roughly 30 single-form accounts every 5 minutes. That's fine for a few forms with light traffic. For more, or if runs hit the CPU limit, use Workers Paid and set `WORKERS_PLAN = "paid"` in `wrangler.toml`.

```sh
git clone https://github.com/thomas-sodon/almostsent && cd almostsent
npm install
npx wrangler d1 create almostsent          # put the database_id in wrangler.toml
npx wrangler d1 execute almostsent --remote --file=schema.sql
openssl rand -base64 32 | npx wrangler secret put TOKEN_KEY
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
```

In `wrangler.toml`, set `BASE_URL` to your address and change or remove `routes`. Then `npm run deploy`.

For local work, create `.dev.vars` with `BASE_URL=http://localhost:8787`, `TOKEN_KEY=...` and `SESSION_SECRET=...`, run `npm run db:init:local`, then `npm run dev`. `npm test` runs the test suite against a fake Tally.

## License

MIT. Made by [Thomas Sodon](https://thomassodon.com). Questions and bug reports: contact@thomassodon.com or a GitHub issue.
