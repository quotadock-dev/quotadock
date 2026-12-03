-- Additive, idempotent migration; requires the initial users table.
CREATE TABLE IF NOT EXISTS apple_subscription_owners (
 environment text NOT NULL CHECK(environment IN ('Sandbox','Production')),
 original_transaction_id text NOT NULL,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 PRIMARY KEY(environment,original_transaction_id)
);
-- The latest observed current decision belongs to the entire subscription
-- chain, not just one renewal transaction. No initialized head means no grant.
ALTER TABLE apple_subscription_owners ADD COLUMN IF NOT EXISTS current_transaction_id text;
ALTER TABLE apple_subscription_owners ADD COLUMN IF NOT EXISTS status_checked_at timestamptz;
ALTER TABLE apple_subscription_owners ADD COLUMN IF NOT EXISTS status_grant boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS apple_subscription_owners_user ON apple_subscription_owners(user_id);
CREATE TABLE IF NOT EXISTS apple_transactions (
 environment text NOT NULL,
 transaction_id text NOT NULL,
 original_transaction_id text NOT NULL,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 product_id text NOT NULL CHECK(product_id IN ('com.quotadock.app.plus.monthly','com.quotadock.app.pro.monthly')),
 purchase_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 signed_at timestamptz NOT NULL, revoked_at timestamptz, upgraded boolean NOT NULL DEFAULT false,
 PRIMARY KEY(environment,transaction_id),
 FOREIGN KEY(environment,original_transaction_id) REFERENCES apple_subscription_owners(environment,original_transaction_id) ON DELETE CASCADE
);
-- Current Apple API state is separate from the historically signed transaction.
-- NULL is legacy data, never enough to grant in current-status-required mode.
ALTER TABLE apple_transactions ADD COLUMN IF NOT EXISTS store_status integer CHECK(store_status BETWEEN 1 AND 5);
ALTER TABLE apple_transactions ADD COLUMN IF NOT EXISTS store_checked_at timestamptz;
CREATE INDEX IF NOT EXISTS apple_transactions_active ON apple_transactions(user_id,environment,original_transaction_id,purchase_at DESC,signed_at DESC);
-- Upgrade the original monthly-only constraint as well as fresh installs.
ALTER TABLE apple_transactions DROP CONSTRAINT IF EXISTS apple_transactions_product_id_check;
ALTER TABLE apple_transactions ADD CONSTRAINT apple_transactions_product_id_check CHECK (
 product_id IN ('com.quotadock.app.plus.monthly','com.quotadock.app.plus.annual',
                'com.quotadock.app.pro.monthly','com.quotadock.app.pro.annual'));
CREATE TABLE IF NOT EXISTS apple_notifications (
 environment text NOT NULL CHECK(environment IN ('Sandbox','Production')),
 notification_uuid uuid NOT NULL,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 signed_at timestamptz NOT NULL,
 PRIMARY KEY(environment,notification_uuid)
);
CREATE INDEX IF NOT EXISTS apple_notifications_retention ON apple_notifications(signed_at);

-- Non-Apple entitlements are independent of store configuration and history.
CREATE TABLE IF NOT EXISTS benefit_grants (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 source text NOT NULL CHECK(source IN ('signup_coupon','admin','web_payment')),
 campaign text,
 reference text,
 tier text NOT NULL CHECK(tier IN ('plus','pro')),
 starts_at timestamptz,
 expires_at timestamptz,
 created_at timestamptz NOT NULL,
 created_by uuid REFERENCES users ON DELETE SET NULL,
 revoked_by uuid REFERENCES users ON DELETE SET NULL,
 reason text CHECK(length(reason) BETWEEN 3 AND 500),
 revoked_at timestamptz,
 revoke_reason text CHECK(length(revoke_reason) BETWEEN 3 AND 500),
 CHECK((starts_at IS NOT NULL AND expires_at>starts_at) OR
       (source='signup_coupon' AND starts_at IS NULL AND expires_at IS NULL)),
 CHECK((starts_at IS NULL)=(expires_at IS NULL)),
 CHECK(source<>'signup_coupon' OR (campaign IS NOT NULL AND tier='plus')),
 CHECK(source<>'web_payment' OR reference IS NOT NULL)
);
-- Revoked coupons deliberately remain issued for campaign eligibility.
CREATE UNIQUE INDEX IF NOT EXISTS benefit_grants_campaign ON benefit_grants(user_id,campaign)
 WHERE campaign IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS benefit_grants_payment ON benefit_grants(source,reference)
 WHERE source='web_payment';
CREATE INDEX IF NOT EXISTS benefit_grants_user ON benefit_grants(user_id,created_at,id);
CREATE TABLE IF NOT EXISTS benefit_plans (
 tier text PRIMARY KEY CHECK(tier IN ('free','plus','pro')),
 monthly_price integer NOT NULL CHECK(monthly_price>=0),
 annual_price integer NOT NULL CHECK(annual_price>=0),
 enabled boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 CHECK(tier<>'free' OR (monthly_price=0 AND annual_price=0))
);
INSERT INTO benefit_plans(tier,monthly_price,annual_price) VALUES
 ('free',0,0),('plus',2990,29900),('pro',5990,59900) ON CONFLICT DO NOTHING;
-- Actor-wide keys bind target, operation and exact JSON. Authorization must
-- still be checked before replay; target erasure removes cached grant data.
CREATE TABLE IF NOT EXISTS benefit_idempotency (
 actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 key uuid NOT NULL,
 target_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 operation text NOT NULL,
 request jsonb NOT NULL,
 response jsonb NOT NULL,
 PRIMARY KEY(actor_id,key)
);
-- Typed, non-secret pricing history complements the management activity log.
-- Orders retain their own version/price snapshot, not a live catalog join.
CREATE TABLE IF NOT EXISTS benefit_plan_audit (
 tier text NOT NULL REFERENCES benefit_plans,
 version integer NOT NULL,
 monthly_price integer NOT NULL,
 annual_price integer NOT NULL,
 enabled boolean NOT NULL,
 actor_id uuid REFERENCES users ON DELETE SET NULL,
 reason text NOT NULL CHECK(length(reason) BETWEEN 3 AND 500),
 created_at timestamptz NOT NULL,
 PRIMARY KEY(tier,version)
);
