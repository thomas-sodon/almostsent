-- AlmostSent database (Cloudflare D1 / SQLite).
-- No form answers are stored here: only ids, timestamps and settings. Answers are
-- fetched from Tally at the moment they are sent, and never written down.

-- One row per connected Tally user.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  tally_user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  plan TEXT NOT NULL,
  key_enc TEXT NOT NULL,             -- the Tally API key, AES-GCM encrypted
  key_status TEXT NOT NULL DEFAULT 'ok', -- ok | invalid
  created_at INTEGER NOT NULL,
  next_poll_at INTEGER NOT NULL DEFAULT 0,
  poll_lock_until INTEGER NOT NULL DEFAULT 0,
  backoff_s INTEGER NOT NULL DEFAULT 0,
  -- Bumped on sign-out and reconnect, so old session cookies stop working.
  session_version INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_error TEXT
);

-- Forms the owner turned on.
CREATE TABLE IF NOT EXISTS forms (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  idle_minutes INTEGER NOT NULL DEFAULT 30,
  enabled_at INTEGER NOT NULL,       -- partials last active before this are never sent
  last_polled_at INTEGER,
  -- Last time a poll of this form succeeded; a long gap moves enabled_at forward.
  last_ok_at INTEGER,
  last_error TEXT,
  PRIMARY KEY (account_id, form_id)
);

-- Where a form's unfinished responses go.
CREATE TABLE IF NOT EXISTS destinations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id TEXT NOT NULL,
  kind TEXT NOT NULL,                -- webhook | slack | discord
  url_enc TEXT NOT NULL,             -- encrypted: Slack and Discord URLs are secrets
  host TEXT NOT NULL,                -- shown in the dashboard
  secret_enc TEXT,                   -- webhook signing secret, encrypted
  created_at INTEGER NOT NULL,
  FOREIGN KEY (account_id, form_id) REFERENCES forms(account_id, form_id) ON DELETE CASCADE
);

-- Unfinished submissions seen. Ids and times only.
CREATE TABLE IF NOT EXISTS partials (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  respondent_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  forwarded_at INTEGER,
  completed_at INTEGER,
  completed_submission_id TEXT,
  gone_at INTEGER,
  PRIMARY KEY (account_id, form_id, submission_id)
);

-- One row per event per destination. The payload is built when it is sent.
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  form_id TEXT NOT NULL,
  destination_id TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  submission_id TEXT NOT NULL,
  completed_submission_id TEXT,
  event_type TEXT NOT NULL,          -- PARTIAL_RESPONSE | PARTIAL_COMPLETED | TEST
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sending | sent | failed | dropped
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (account_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS deliveries_form ON deliveries (account_id, form_id, created_at);
CREATE INDEX IF NOT EXISTS partials_open ON partials (account_id, form_id, completed_at, gone_at);
CREATE INDEX IF NOT EXISTS accounts_due ON accounts (key_status, next_poll_at);
CREATE INDEX IF NOT EXISTS destinations_form ON destinations (account_id, form_id);
CREATE INDEX IF NOT EXISTS deliveries_dest ON deliveries (destination_id, submission_id);
