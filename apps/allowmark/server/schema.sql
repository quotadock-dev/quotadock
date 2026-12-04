CREATE TABLE IF NOT EXISTS users (
 id uuid PRIMARY KEY, apple_hash text UNIQUE NOT NULL, consent jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS session_families (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS session_families_user ON session_families(user_id);
-- PostgreSQL's implicit INSERT target is the first N columns for N values.
-- Existing three-value legacy inserts keep a NULL family; new sessions name it.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS family_id uuid REFERENCES session_families ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS sessions_family ON sessions(family_id);
CREATE TABLE IF NOT EXISTS session_refresh_tokens (
 hash text PRIMARY KEY, family_id uuid NOT NULL REFERENCES session_families ON DELETE CASCADE,
 rotated_at timestamptz, idem uuid, successor_hash text,
 access_expires_at timestamptz, expires_in integer,
 CHECK ((rotated_at IS NULL AND idem IS NULL AND successor_hash IS NULL AND access_expires_at IS NULL AND expires_in IS NULL)
   OR (rotated_at IS NOT NULL AND idem IS NOT NULL AND successor_hash IS NOT NULL AND access_expires_at IS NOT NULL
     AND expires_in IS NOT NULL AND expires_in BETWEEN 1 AND 3600))
);
CREATE INDEX IF NOT EXISTS session_refresh_family ON session_refresh_tokens(family_id);
CREATE TABLE IF NOT EXISTS challenges (
 id uuid PRIMARY KEY, nonce_hash text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 provider text NOT NULL CHECK (provider IN ('claude','codex','gemini','grok')),
 snapshot jsonb, observed_at timestamptz, last_error text
);
CREATE INDEX IF NOT EXISTS accounts_user ON accounts(user_id);
CREATE TABLE IF NOT EXISTS jobs (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 idem uuid NOT NULL, mode text NOT NULL CHECK (mode IN ('auto','force','live')),
 account_ids uuid[] NOT NULL, request_ids uuid[] NOT NULL,
 status text NOT NULL CHECK (status IN ('pending','completed','expired','cached')),
 early boolean NOT NULL DEFAULT false, budget_day date NOT NULL,
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 completed_at timestamptz, debited boolean NOT NULL DEFAULT false,
 UNIQUE(user_id,idem)
);
CREATE INDEX IF NOT EXISTS jobs_user ON jobs(user_id);
CREATE TABLE IF NOT EXISTS daily_usage (
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE, day date NOT NULL,
 early_batches integer NOT NULL DEFAULT 0 CHECK (early_batches BETWEEN 0 AND 10),
 PRIMARY KEY(user_id,day)
);
-- Shared multi-process limits; keys are hashes, never IPs or bearer tokens.
CREATE TABLE IF NOT EXISTS rate_limits (
 key text PRIMARY KEY, start_at timestamptz NOT NULL, count integer NOT NULL
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_minutes integer NOT NULL DEFAULT 20 CHECK(auto_minutes IN (20,30,60,120));
CREATE TABLE IF NOT EXISTS live_usage (
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 budget_key text NOT NULL, used integer NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND 5),
 PRIMARY KEY(user_id,budget_key)
);
CREATE TABLE IF NOT EXISTS live_sessions (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 account_ids uuid[] NOT NULL, budget_key text NOT NULL,
 created_at timestamptz NOT NULL, started_at timestamptz, deadline timestamptz,
 stopped boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS live_one_active ON live_sessions(user_id) WHERE NOT stopped;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS live_session_id uuid REFERENCES live_sessions ON DELETE CASCADE;
CREATE TABLE IF NOT EXISTS collector_pairs (
 polling_hash text PRIMARY KEY, code_hash text UNIQUE NOT NULL,
 expires_at timestamptz NOT NULL, user_id uuid REFERENCES users ON DELETE CASCADE,
 account_ids uuid[]
);
CREATE TABLE IF NOT EXISTS collectors (
 id uuid PRIMARY KEY, hash text UNIQUE NOT NULL,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 account_ids uuid[] NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS collectors_user ON collectors(user_id);
-- Unknown for existing grants; legacy five-value inserts retain a NULL contact.
ALTER TABLE collectors ADD COLUMN IF NOT EXISTS last_polled_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS background_collection boolean NOT NULL DEFAULT true;
-- Append only: legacy positional user inserts retain opt-out by default.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_storage boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS quota_history (
 account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 observed_at timestamptz NOT NULL, snapshot jsonb NOT NULL,
 PRIMARY KEY(account_id,observed_at)
);
CREATE INDEX IF NOT EXISTS quota_history_expiry ON quota_history(observed_at);
