// Where events go: the owner's own webhook, a Slack incoming webhook, or a Discord webhook.
// Builds each event from Tally data at send time and signs webhook bodies.

import { b64url } from "./crypto";
import type { Fetch, TallyQuestion, TallyResponse, TallySubmission } from "./tally";

export type Kind = "webhook" | "slack" | "discord";
export const KINDS: Kind[] = ["webhook", "slack", "discord"];

export const SIGNATURE_HEADER = "AlmostSent-Signature";

export interface Field {
  key: string;
  label: string;
  type: string;
  value: unknown;
  formattedValue?: string;
}

export interface PartialEvent {
  eventId: string;
  eventType: "PARTIAL_RESPONSE" | "TEST";
  createdAt: string;
  data: {
    responseId: string;
    submissionId: string;
    respondentId: string | null;
    formId: string;
    formName: string;
    isCompleted: false;
    startedAt: string | null;
    lastAnsweredAt: string | null;
    answeredCount: number;
    questionCount: number;
    submissionPreviewUrl: string | null;
    submissionPdfUrl: string | null;
    fields: Field[];
  };
}

export interface CompletedEvent {
  eventId: string;
  eventType: "PARTIAL_COMPLETED";
  createdAt: string;
  data: {
    submissionId: string;
    completedSubmissionId: string;
    respondentId: string | null;
    formId: string;
    formName: string;
  };
}

export type RelayEvent = PartialEvent | CompletedEvent;

/** Checks a destination URL. Returns an error message, or null if it's fine. */
export function checkUrl(kind: Kind, raw: string): string | null {
  if (raw.length > 2048) return "That address is too long.";
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return "That isn't a web address. It should start with https://";
  }
  if (u.protocol !== "https:") return "The address must start with https://";
  if (u.username || u.password) return "Leave the user name and password out of the address.";
  if (u.port && u.port !== "443") return "Use the standard https port.";
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (kind === "slack") {
    return host === "hooks.slack.com" && u.pathname.startsWith("/services/")
      ? null
      : "A Slack incoming webhook address starts with https://hooks.slack.com/services/";
  }
  if (kind === "discord") {
    return (host === "discord.com" || host === "discordapp.com") && u.pathname.startsWith("/api/webhooks/")
      ? null
      : "A Discord webhook address starts with https://discord.com/api/webhooks/";
  }
  if (isPrivateHost(host)) return "That address points to a private or local network. Use a public https address.";
  return null;
}

function isPrivateHost(rawHost: string): boolean {
  // "localhost." is the same host as "localhost".
  const host = rawHost.replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (!host.includes(".")) return true;
  // IP literals: refuse all of them. A real webhook has a name.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith("[") || host.includes(":")) return true;
  if (/^\d+$/.test(host) || /^0x/i.test(host)) return true;
  return false;
}

export function hasAnswer(r: { answer?: unknown }): boolean {
  const a = r.answer;
  return a !== null && a !== undefined && a !== "" && !(Array.isArray(a) && a.length === 0);
}

/** Turns Tally's questions and answers into a field list like Tally's own webhook. */
export function fieldsOf(questions: TallyQuestion[], s: TallySubmission): { fields: Field[]; answered: number } {
  // A question can have more than one response row (for example, multi-part questions); keep them all.
  const byQuestion = new Map<string, TallyResponse[]>();
  for (const r of s.responses ?? []) {
    if (!hasAnswer(r)) continue;
    byQuestion.set(r.questionId, [...(byQuestion.get(r.questionId) ?? []), r]);
  }
  const field = (key: string, label: string, type: string, rs: TallyResponse[] | undefined): Field => {
    if (!rs?.length) return { key, label, type, value: null };
    const f: Field = { key, label, type, value: rs.length === 1 ? rs[0]!.answer : rs.map((r) => r.answer) };
    const formatted = rs.map((r) => r.formattedAnswer).filter(Boolean);
    if (formatted.length) f.formattedValue = formatted.join(", ");
    return f;
  };
  const fields: Field[] = [];
  const seen = new Set<string>();
  for (const q of questions) {
    if (q.isDeleted) continue;
    seen.add(q.id);
    fields.push(field(`question_${q.id}`, q.title ?? "", q.type ?? "", byQuestion.get(q.id)));
  }
  // Answers to questions the list didn't include (for example, since deleted) still go out.
  for (const [qid, rs] of byQuestion) if (!seen.has(qid)) fields.push(field(`question_${qid}`, "", "", rs));
  return { fields, answered: [...byQuestion.keys()].length };
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export function partialEvent(
  eventId: string,
  type: "PARTIAL_RESPONSE" | "TEST",
  formId: string,
  formName: string,
  questions: TallyQuestion[],
  s: TallySubmission,
  respondentId: string | null,
  startedAt: number | null,
  lastAnsweredAt: number | null,
  now: number,
): PartialEvent {
  const { fields, answered } = fieldsOf(questions, s);
  return {
    eventId,
    eventType: type,
    createdAt: new Date(now).toISOString(),
    data: {
      responseId: s.id,
      submissionId: s.id,
      respondentId,
      formId,
      formName,
      isCompleted: false,
      startedAt: isoOrNull(startedAt),
      lastAnsweredAt: isoOrNull(lastAnsweredAt),
      answeredCount: answered,
      questionCount: questions.filter((q) => !q.isDeleted).length,
      submissionPreviewUrl: s.previewUrl ?? null,
      submissionPdfUrl: s.pdfUrl ?? null,
      fields,
    },
  };
}

/** Earliest answer time, for "started at". */
export function firstActivity(s: TallySubmission): number | null {
  let first: number | null = null;
  for (const r of s.responses ?? []) {
    const t = r.createdAt ? Date.parse(r.createdAt) : NaN;
    if (Number.isFinite(t) && (first === null || t < first)) first = t;
  }
  return first;
}

function valueText(f: Field): string {
  if (f.formattedValue) return f.formattedValue;
  const v = f.value;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.join(", ");
  if (Array.isArray(v)) {
    const names = v.map((x) => (x && typeof x === "object" && "name" in x ? String((x as { name: unknown }).name) : null));
    if (names.every((n) => n)) return names.join(", ");
  }
  return JSON.stringify(v);
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

/** One line of respondent text: no line breaks, so an answer can't fake a line of its own. */
function oneLine(s: string): string {
  return s.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** Discord markdown in respondent text is shown as typed, not rendered (no masked links). */
function discordEscape(s: string): string {
  return s.replace(/([\\*_~`|>#\[\]()<:-])/g, "\\$1");
}

/** A short plain-text summary for chat apps. Respondent text goes through `esc`. */
export function chatText(e: RelayEvent, esc: (s: string) => string = (s) => s): string {
  if (e.eventType === "PARTIAL_COMPLETED") {
    return `✅ Someone who left "${esc(oneLine(e.data.formName))}" earlier came back and submitted it.`;
  }
  const d = e.data;
  const head =
    e.eventType === "TEST"
      ? `🧪 Test from AlmostSent for "${esc(oneLine(d.formName))}". This is what an unfinished response will look like.`
      : `✋ Someone stopped partway through "${esc(oneLine(d.formName))}" (${d.answeredCount} of ${d.questionCount} questions answered).`;
  // The real Tally link goes before the answers, so a respondent can't fake it below them.
  const link = d.submissionPreviewUrl ? [`View in Tally: ${d.submissionPreviewUrl}`] : [];
  const lines = d.fields
    .filter((f) => f.value !== null)
    .slice(0, 15)
    .map((f) => `• ${esc(clip(oneLine(f.label || f.key), 80))}: ${esc(clip(oneLine(valueText(f)), 300))}`);
  const more = d.fields.filter((f) => f.value !== null).length > 15 ? ["• …"] : [];
  return [head, ...link, ...lines, ...more].join("\n");
}

function slackEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function hmacBase64(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  let s = "";
  for (const b of sig) s += String.fromCharCode(b);
  return btoa(s);
}

export function newSecret(): string {
  return "as_" + b64url(crypto.getRandomValues(new Uint8Array(24)));
}

export interface SendResult {
  ok: boolean;
  /** Worth trying again later. */
  retry: boolean;
  error?: string;
}

export async function send(fetchFn: Fetch, kind: Kind, url: string, secret: string | null, e: RelayEvent): Promise<SendResult> {
  let body: string;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "AlmostSent (+https://github.com/thomas-sodon/almostsent)",
  };
  if (kind === "webhook") {
    body = JSON.stringify(e);
    if (secret) headers[SIGNATURE_HEADER] = await hmacBase64(secret, body);
  } else if (kind === "slack") {
    body = JSON.stringify({ text: clip(chatText(e, slackEscape), 3500) });
  } else {
    // allowed_mentions: none, so an answer like "@everyone" can't ping the whole server.
    body = JSON.stringify({ content: clip(chatText(e, discordEscape), 1990), allowed_mentions: { parse: [] } });
  }
  let res: Response;
  try {
    res = await fetchFn(url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch {
    return { ok: false, retry: true, error: "No answer within 10 seconds." };
  }
  await res.text().catch(() => "");
  if (res.status >= 200 && res.status < 300) return { ok: true, retry: false };
  // Google Apps Script web apps run doPost, then answer with a redirect to the output.
  if (res.status === 302 && new URL(url).hostname === "script.google.com") return { ok: true, retry: false };
  if (res.status >= 300 && res.status < 400) return { ok: false, retry: false, error: `It answered with a redirect (${res.status}). Use the final address.` };
  // 404/410 from Slack or Discord means the webhook was deleted; don't keep trying.
  const gone = res.status === 404 || res.status === 410;
  return { ok: false, retry: !gone, error: `It answered ${res.status}.` };
}
