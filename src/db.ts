// Database access. Uses only the D1 methods that the test shim also provides.

export interface Env {
  DB: D1Database;
  BASE_URL: string;
  TOKEN_KEY: string;
  SESSION_SECRET: string;
  /** "paid" on Workers Paid, which allows far more work per cron run. Anything else means Free. */
  WORKERS_PLAN?: string;
}

export interface AccountRow {
  id: string;
  tally_user_id: string;
  name: string;
  email: string;
  plan: string;
  key_enc: string;
  key_status: string;
  created_at: number;
  next_poll_at: number;
  poll_lock_until: number;
  backoff_s: number;
  session_version: number;
  last_run_at: number | null;
  last_error: string | null;
}

export interface FormRow {
  account_id: string;
  form_id: string;
  name: string;
  enabled: number;
  idle_minutes: number;
  enabled_at: number;
  last_polled_at: number | null;
  last_ok_at: number | null;
  last_error: string | null;
}

export interface DestinationRow {
  id: string;
  account_id: string;
  form_id: string;
  kind: string;
  url_enc: string;
  host: string;
  secret_enc: string | null;
  created_at: number;
}

export interface PartialRow {
  account_id: string;
  form_id: string;
  submission_id: string;
  respondent_id: string | null;
  first_seen_at: number;
  last_seen_at: number;
  last_activity_at: number;
  forwarded_at: number | null;
  completed_at: number | null;
  completed_submission_id: string | null;
  gone_at: number | null;
}

export interface DeliveryRow {
  id: string;
  account_id: string;
  form_id: string;
  destination_id: string;
  submission_id: string;
  completed_submission_id: string | null;
  event_type: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  sent_at: number | null;
}

export const getAccount = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<AccountRow>();

export const getAccountByTallyUser = (env: Env, tallyUserId: string) =>
  env.DB.prepare("SELECT * FROM accounts WHERE tally_user_id = ?").bind(tallyUserId).first<AccountRow>();

export async function listForms(env: Env, accountId: string): Promise<FormRow[]> {
  return (await env.DB.prepare("SELECT * FROM forms WHERE account_id = ? ORDER BY name").bind(accountId).all<FormRow>()).results;
}

export const getForm = (env: Env, accountId: string, formId: string) =>
  env.DB.prepare("SELECT * FROM forms WHERE account_id = ? AND form_id = ?").bind(accountId, formId).first<FormRow>();

export async function listDestinations(env: Env, accountId: string, formId?: string): Promise<DestinationRow[]> {
  const q = formId
    ? env.DB.prepare("SELECT * FROM destinations WHERE account_id = ? AND form_id = ? ORDER BY created_at").bind(accountId, formId)
    : env.DB.prepare("SELECT * FROM destinations WHERE account_id = ? ORDER BY created_at").bind(accountId);
  return (await q.all<DestinationRow>()).results;
}

export async function recentDeliveries(env: Env, accountId: string, formId: string, limit = 20): Promise<DeliveryRow[]> {
  return (
    await env.DB.prepare("SELECT * FROM deliveries WHERE account_id = ? AND form_id = ? ORDER BY created_at DESC LIMIT ?")
      .bind(accountId, formId, limit)
      .all<DeliveryRow>()
  ).results;
}

/** Removes the account and everything under it. */
export async function deleteAccount(env: Env, accountId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM deliveries WHERE account_id = ?").bind(accountId),
    env.DB.prepare("DELETE FROM partials WHERE account_id = ?").bind(accountId),
    env.DB.prepare("DELETE FROM destinations WHERE account_id = ?").bind(accountId),
    env.DB.prepare("DELETE FROM forms WHERE account_id = ?").bind(accountId),
    env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(accountId),
  ]);
}

const DAY = 86_400_000;

/**
 * Forget old ids and delivery records. Nothing here holds answers, but keep it short anyway.
 * Everything goes after 30 days, except that a sent partial that's still unfinished in Tally
 * is kept while Tally keeps listing it (its last_seen_at keeps moving), so it isn't sent twice.
 * When polling resumes after a gap, the form's start line moves forward (see app.ts), so a
 * purged partial from before the gap isn't sent again either.
 */
export async function purgeOld(env: Env, now: number): Promise<void> {
  await env.DB.batch([
    // Keep the record that a partial reached a destination while the partial is still open,
    // because a "completed" event only goes where the partial went.
    env.DB.prepare(
      `DELETE FROM deliveries WHERE created_at < ?
         AND NOT (event_type = 'PARTIAL_RESPONSE' AND status = 'sent' AND EXISTS (
           SELECT 1 FROM partials p WHERE p.account_id = deliveries.account_id AND p.form_id = deliveries.form_id
             AND p.submission_id = deliveries.submission_id AND p.completed_at IS NULL AND p.gone_at IS NULL))`,
    ).bind(now - 30 * DAY),
    env.DB.prepare("DELETE FROM partials WHERE last_seen_at < ?").bind(now - 30 * DAY),
  ]);
}
