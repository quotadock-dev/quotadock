-- Test-only, one-off Toss Payments orders. No billing keys or provider payloads.
-- Run after subscriptions.sql/support.sql. The parent migration adds the
-- payment_orders/payment_cancel web_admin_audit action names, preserving all
-- existing and benefit-management action names in its CHECK constraint.
CREATE TABLE IF NOT EXISTS payment_orders (
 id uuid PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 request_key uuid NOT NULL,
 tier text NOT NULL CHECK(tier IN ('plus','pro')),
 cycle text NOT NULL CHECK(cycle IN ('month','year')),
 amount integer NOT NULL CHECK(amount BETWEEN 1 AND 100000000),
 currency text NOT NULL DEFAULT 'KRW' CHECK(currency='KRW'),
 catalog_version integer NOT NULL CHECK(catalog_version>0),
 mode text NOT NULL DEFAULT 'test' CHECK(mode='test'),
 credential_id text NOT NULL CHECK(length(credential_id)=64),
 customer_key uuid NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','canceled','failed')),
 provider_status text CHECK(provider_status IN ('READY','IN_PROGRESS','WAITING_FOR_DEPOSIT','DONE','CANCELED','PARTIAL_CANCELED','ABORTED','EXPIRED')),
 payment_key text UNIQUE CHECK(length(payment_key) BETWEEN 1 AND 200),
 cancellation_type text CHECK(cancellation_type IN ('full','partial')),
 cancel_requested boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL,
 paid_at timestamptz,
 expires_at timestamptz,
 UNIQUE(user_id,request_key),
 CHECK((paid_at IS NULL)=(expires_at IS NULL)),
 CHECK(expires_at IS NULL OR expires_at>paid_at),
 CHECK(status<>'paid' OR paid_at IS NOT NULL),
 CHECK((status='canceled')=(cancellation_type IS NOT NULL))
);
-- Financial approval survives loss of legal/custody/consent/session eligibility.
-- provider_method is a bounded classification, never a raw provider payload.
-- These additive statements also upgrade the earlier candidate schema.
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS provider_method text
 CHECK(provider_method IN ('카드','간편결제','unsupported'));
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS benefit_status text NOT NULL DEFAULT 'none'
 CHECK(benefit_status IN ('none','deferred','granted','revoked','unsupported'));
UPDATE payment_orders p SET benefit_status=CASE
 WHEN p.status='canceled' OR EXISTS(SELECT 1 FROM benefit_grants g
   WHERE g.source='web_payment' AND g.reference=p.id::text AND g.revoked_at IS NOT NULL) THEN 'revoked'
 WHEN EXISTS(SELECT 1 FROM benefit_grants g
   WHERE g.source='web_payment' AND g.reference=p.id::text) THEN 'granted'
 WHEN p.status='paid' THEN 'deferred'
 ELSE 'none' END
 WHERE p.benefit_status='none' AND (p.status IN ('paid','canceled') OR EXISTS(
   SELECT 1 FROM benefit_grants g WHERE g.source='web_payment' AND g.reference=p.id::text));
CREATE INDEX IF NOT EXISTS payment_orders_user_history ON payment_orders(user_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS payment_orders_history ON payment_orders(created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS payment_cancellations (
 id uuid PRIMARY KEY,
 order_id uuid NOT NULL UNIQUE REFERENCES payment_orders ON DELETE CASCADE,
 actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 request_key uuid NOT NULL,
 reason_hash text NOT NULL CHECK(length(reason_hash)=64),
 created_at timestamptz NOT NULL,
 UNIQUE(actor_id,request_key)
);

-- Reserve each provider write durably BEFORE leaving the short DB phase.
-- Legacy operations may have reached PG: migrate them as ambiguous, not retryable.
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS confirm_submitted boolean NOT NULL DEFAULT true;
ALTER TABLE payment_orders ALTER COLUMN confirm_submitted SET DEFAULT false;
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS deposit_cancel_state text
 CHECK(deposit_cancel_state IN ('submitted','rejected','confirmed'));
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
ALTER TABLE payment_cancellations ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'submitted'
 CHECK(state IN ('pending','submitted','rejected','confirmed'));
ALTER TABLE payment_cancellations ADD COLUMN IF NOT EXISTS refundable_amount integer
 CHECK(refundable_amount BETWEEN 0 AND 100000000);
ALTER TABLE payment_cancellations ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE payment_cancellations DROP CONSTRAINT IF EXISTS payment_cancellations_actor_id_fkey;
ALTER TABLE payment_cancellations ADD CONSTRAINT payment_cancellations_actor_id_fkey
 FOREIGN KEY(actor_id) REFERENCES users ON DELETE SET NULL;
ALTER TABLE payment_cancellations DROP CONSTRAINT IF EXISTS payment_cancellations_order_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS payment_cancellations_active ON payment_cancellations(order_id)
 WHERE state IN ('pending','submitted');
CREATE INDEX IF NOT EXISTS payment_orders_reconciliation ON payment_orders(reconciled_at NULLS FIRST,id);

-- Recovery by a second actor still binds THEIR key/body to the same operation.
CREATE TABLE IF NOT EXISTS payment_cancellation_requests (
 id uuid PRIMARY KEY,
 actor_id uuid REFERENCES users ON DELETE SET NULL,
 request_key uuid NOT NULL,
 reason_hash text NOT NULL CHECK(length(reason_hash)=64),
 order_id uuid NOT NULL REFERENCES payment_orders ON DELETE CASCADE,
 operation_id uuid NOT NULL REFERENCES payment_cancellations ON DELETE CASCADE,
 UNIQUE(actor_id,request_key)
);

-- Erase login/identity/entitlements on withdrawal, not the financial ledger.
-- No email, user ID, actor ID, customer key, reason, or provider payload is copied.
-- Access/retention/purge policy requires legal review; this defines NO duration.
-- These records are not entitlement sources and cannot restore an account.
CREATE TABLE IF NOT EXISTS payment_withdrawal_records (
 order_id uuid PRIMARY KEY,
 amount integer NOT NULL,
 currency text NOT NULL,
 mode text NOT NULL,
 credential_id text NOT NULL,
 payment_key text,
 status text NOT NULL,
 provider_status text,
 provider_method text,
 cancellation_type text,
 created_at timestamptz NOT NULL,
 paid_at timestamptz,
 expires_at timestamptz,
 withdrawn_at timestamptz NOT NULL,
 cancel_requested boolean NOT NULL,
 confirm_submitted boolean NOT NULL,
 deposit_cancel_state text,
 cycle text NOT NULL CHECK(cycle IN ('month','year')),
 reconciled_at timestamptz
);
CREATE INDEX IF NOT EXISTS payment_withdrawal_reconciliation ON payment_withdrawal_records(reconciled_at NULLS FIRST,order_id);
CREATE TABLE IF NOT EXISTS payment_withdrawal_cancellations (
 id uuid PRIMARY KEY,
 order_id uuid NOT NULL REFERENCES payment_withdrawal_records,
 state text NOT NULL,
 refundable_amount integer,
 created_at timestamptz NOT NULL
);
CREATE OR REPLACE FUNCTION payment_preserve_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO payment_withdrawal_records
 SELECT id,amount,currency,mode,credential_id,payment_key,status,provider_status,
        provider_method,cancellation_type,created_at,paid_at,expires_at,clock_timestamp(),
        cancel_requested,confirm_submitted,deposit_cancel_state,cycle,reconciled_at
 FROM payment_orders WHERE user_id=OLD.id
 ON CONFLICT(order_id) DO NOTHING;
 INSERT INTO payment_withdrawal_cancellations
 SELECT x.id,x.order_id,x.state,x.refundable_amount,x.created_at
 FROM payment_cancellations x JOIN payment_orders p ON p.id=x.order_id
 WHERE p.user_id=OLD.id ON CONFLICT(id) DO NOTHING;
 RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS payment_preserve_withdrawal ON users;
CREATE TRIGGER payment_preserve_withdrawal BEFORE DELETE ON users
 FOR EACH ROW EXECUTE FUNCTION payment_preserve_withdrawal();

CREATE OR REPLACE FUNCTION payment_order_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.id,NEW.user_id,NEW.request_key,NEW.tier,NEW.cycle,NEW.amount,
        NEW.currency,NEW.catalog_version,NEW.mode,NEW.credential_id,NEW.customer_key,NEW.created_at)
    IS DISTINCT FROM
    ROW(OLD.id,OLD.user_id,OLD.request_key,OLD.tier,OLD.cycle,OLD.amount,
        OLD.currency,OLD.catalog_version,OLD.mode,OLD.credential_id,OLD.customer_key,OLD.created_at)
    OR (OLD.payment_key IS NOT NULL AND NEW.payment_key IS DISTINCT FROM OLD.payment_key)
    OR (OLD.paid_at IS NOT NULL AND ROW(NEW.paid_at,NEW.expires_at) IS DISTINCT FROM ROW(OLD.paid_at,OLD.expires_at))
    OR (OLD.status='canceled' AND NEW.status<>'canceled')
    OR (OLD.benefit_status='revoked' AND NEW.benefit_status<>'revoked')
    OR (OLD.cancellation_type='full' AND NEW.cancellation_type IS DISTINCT FROM 'full') THEN
   RAISE EXCEPTION 'immutable payment order';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_order_immutable ON payment_orders;
CREATE TRIGGER payment_order_immutable BEFORE UPDATE ON payment_orders
 FOR EACH ROW EXECUTE FUNCTION payment_order_immutable();
