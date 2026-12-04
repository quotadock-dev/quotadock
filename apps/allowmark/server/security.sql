-- Additive security state; no identity/password or operator-role ownership here.
CREATE TABLE IF NOT EXISTS security_factors (
 user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, secret text, last_counter bigint NOT NULL DEFAULT -1,
 pending text, pending_id uuid, pending_at timestamptz, pending_until timestamptz,
 replacement boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS security_apple_families (
 family_id uuid PRIMARY KEY REFERENCES session_families ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 authenticated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS security_apple_user ON security_apple_families(user_id);
CREATE TABLE IF NOT EXISTS security_assurance (
 credential_hash text PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, verified_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 CHECK(expires_at > verified_at AND expires_at <= verified_at + interval '5 minutes')
);
CREATE INDEX IF NOT EXISTS security_assurance_user ON security_assurance(user_id);
CREATE TABLE IF NOT EXISTS security_recovery_codes (
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 hash text NOT NULL, PRIMARY KEY(user_id,hash)
);
CREATE TABLE IF NOT EXISTS security_login_challenges (
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 CHECK(expires_at > created_at AND expires_at <= created_at + interval '5 minutes')
);
CREATE INDEX IF NOT EXISTS security_challenges_user ON security_login_challenges(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS security_pending_id ON security_factors(pending_id) WHERE pending_id IS NOT NULL;
-- Successful security changes commit with the change. No proofs or request bodies.
CREATE TABLE IF NOT EXISTS security_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 user_id uuid REFERENCES users ON DELETE SET NULL,
 action text NOT NULL CHECK(action IN ('enroll','confirm','step_up','codes','disable','recover','login','revoke_all')),
 created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS security_audit_user ON security_audit(user_id,created_at);
-- No subject, JWT, event body or user link: retain across user erasure/recreation
-- so a previously consumed event cannot revoke a newly created login family.
-- expires_at is the exact end of this notification's local acceptance window.
CREATE TABLE IF NOT EXISTS security_apple_notifications (
 hash text PRIMARY KEY CHECK(hash ~ '^[0-9a-f]{64}$'),
 expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS security_apple_notifications_expiry ON security_apple_notifications(expires_at);
-- Web identities coexist with existing Apple identities without invented subjects.
ALTER TABLE users ALTER COLUMN apple_hash DROP NOT NULL;
CREATE TABLE IF NOT EXISTS web_credentials (
 user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
 username text UNIQUE NOT NULL, password_hash text NOT NULL,
 generation uuid NOT NULL, terms_version text NOT NULL, accepted_at timestamptz NOT NULL,
 quota_storage boolean NOT NULL CHECK(quota_storage),
 collector_processing boolean NOT NULL CHECK(collector_processing)
);
-- Offline owner preparation creates authentication, not legal acceptance. Widen
-- the old contract without rewriting accepted rows or changing column order:
-- existing positional registration inserts still record full explicit consent.
ALTER TABLE web_credentials ALTER COLUMN accepted_at DROP NOT NULL;
ALTER TABLE web_credentials DROP CONSTRAINT IF EXISTS web_credentials_quota_storage_check;
ALTER TABLE web_credentials DROP CONSTRAINT IF EXISTS web_credentials_collector_processing_check;
ALTER TABLE web_credentials DROP CONSTRAINT IF EXISTS web_credentials_consent_state_check;
ALTER TABLE web_credentials ADD CONSTRAINT web_credentials_consent_state_check CHECK (
 (terms_version='' AND accepted_at IS NULL AND NOT quota_storage AND NOT collector_processing)
 OR (terms_version<>'' AND accepted_at IS NOT NULL AND quota_storage AND collector_processing)
);
CREATE TABLE IF NOT EXISTS web_password_recovery (
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 hash text NOT NULL, PRIMARY KEY(user_id,hash)
);
CREATE TABLE IF NOT EXISTS web_families (
 family_id uuid PRIMARY KEY REFERENCES session_families ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, method text NOT NULL CHECK(method='password'),
 authenticated_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS web_refresh (
 hash text PRIMARY KEY, family_id uuid NOT NULL REFERENCES web_families ON DELETE CASCADE,
 consumed boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS web_proofs (
 credential_hash text PRIMARY KEY REFERENCES sessions ON DELETE CASCADE,
 generation uuid NOT NULL, verified_at timestamptz NOT NULL, mfa_generation uuid
);
CREATE TABLE IF NOT EXISTS web_login_challenges (
 hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, mfa_generation uuid NOT NULL,
 authenticated_at timestamptz NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS web_connections (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 provider text NOT NULL, label text NOT NULL, ciphertext text NOT NULL,
 version integer NOT NULL DEFAULT 1, custody_version text NOT NULL,
 custody_accepted_at timestamptz NOT NULL, created_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'unchecked', checked_at timestamptz,
 model_count integer, metrics_state text NOT NULL DEFAULT 'unavailable',
 metrics jsonb NOT NULL DEFAULT '[]', last_error text,
 lease uuid, lease_until timestamptz, refresh_after timestamptz
);
CREATE INDEX IF NOT EXISTS web_connections_user ON web_connections(user_id);

-- Sanitized, manually supplied consumer CLI reports, not API-key metrics or
-- verified provider identities. A reconnect never changes the original receipt.
CREATE TABLE IF NOT EXISTS web_usage_reports (
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 provider text NOT NULL CHECK(provider IN ('claude','codex')),
 report jsonb NOT NULL CHECK(jsonb_typeof(report)='object' AND octet_length(report::text)<=4096),
 imported_at timestamptz NOT NULL,
 PRIMARY KEY(user_id,provider),
 CHECK(report->>'provider'=provider)
);
ALTER TABLE web_usage_reports ADD COLUMN IF NOT EXISTS delivery text NOT NULL DEFAULT 'manual'
 CHECK(delivery IN ('manual','cli'));

-- Explicit migration only. These grants never enter sessions or collectors.
-- A pending grant contains only a keyed digest of a 256-bit once-shown code;
-- consumption replaces that digest with an independently generated token digest.
CREATE TABLE IF NOT EXISTS web_cli_connections (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 generation uuid NOT NULL, terms_version text NOT NULL, label text NOT NULL,
 secret_tag text NOT NULL,
 pairing_hash text UNIQUE, token_hash text UNIQUE,
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 last_received_at timestamptz, last_report_at timestamptz,
 last_seen_at timestamptz NOT NULL,
 CHECK((pairing_hash IS NOT NULL) <> (token_hash IS NOT NULL)),
 CHECK(label <> '' AND length(label)<=80),
 CHECK(expires_at > created_at),
 CHECK(last_seen_at >= created_at),
 CHECK(pairing_hash IS NULL OR expires_at <= created_at + interval '5 minutes'),
 CHECK(token_hash IS NULL OR expires_at <= created_at + interval '30 days 5 minutes')
);
CREATE INDEX IF NOT EXISTS web_cli_connections_user ON web_cli_connections(user_id);
CREATE INDEX IF NOT EXISTS web_cli_connections_expiry ON web_cli_connections(expires_at);

-- Administration suspends admission without deleting user data. A restoration
-- never recreates credentials revoked when the account was disabled.
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK(version > 0);
