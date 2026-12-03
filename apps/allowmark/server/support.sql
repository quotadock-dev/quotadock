CREATE TABLE IF NOT EXISTS support_operators (
 user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
 role text NOT NULL CHECK(role IN ('agent','manager','admin')),
 enabled boolean NOT NULL DEFAULT true
);
ALTER TABLE support_operators ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1 CHECK(version>0);
CREATE TABLE IF NOT EXISTS support_tickets (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 assignee_id uuid REFERENCES support_operators(user_id) ON DELETE SET NULL,
 subject text NOT NULL CHECK(length(subject) BETWEEN 1 AND 120),
 category text NOT NULL CHECK(length(category) BETWEEN 1 AND 40),
 status text NOT NULL CHECK(status IN ('open','waiting','resolved')),
 created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS support_tickets_owner ON support_tickets(owner_id,created_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_assignee ON support_tickets(assignee_id,created_at DESC);
CREATE TABLE IF NOT EXISTS support_messages (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 ticket_id uuid NOT NULL REFERENCES support_tickets ON DELETE CASCADE,
 author_id uuid REFERENCES users ON DELETE SET NULL,
 staff boolean NOT NULL, internal boolean NOT NULL DEFAULT false,
 message text NOT NULL CHECK(length(message) BETWEEN 1 AND 4000),
 created_at timestamptz NOT NULL, CHECK(NOT internal OR staff)
);
CREATE INDEX IF NOT EXISTS support_messages_ticket ON support_messages(ticket_id,id);
CREATE TABLE IF NOT EXISTS support_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor_id uuid REFERENCES users ON DELETE SET NULL,
 owner_id uuid REFERENCES users ON DELETE CASCADE,
 action text NOT NULL CHECK(action IN ('read','reply','note','update','list','metrics','operators')),
 ticket_id uuid REFERENCES support_tickets ON DELETE CASCADE,
 created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS support_audit_owner ON support_audit(owner_id);
-- Actor-wide keys bind the exact operation and JSON content, not just text.
CREATE TABLE IF NOT EXISTS support_idempotency (
 actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
 key uuid NOT NULL,
 ticket_id uuid NOT NULL REFERENCES support_tickets ON DELETE CASCADE,
 operation text NOT NULL,
 request jsonb NOT NULL,
 response jsonb NOT NULL,
 PRIMARY KEY(actor_id,key)
);
CREATE TABLE IF NOT EXISTS support_operator_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 user_id uuid REFERENCES users ON DELETE SET NULL,
 action text NOT NULL CHECK(action='bootstrap'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE support_operator_audit DROP CONSTRAINT IF EXISTS support_operator_audit_action_check;
ALTER TABLE support_operator_audit ADD CONSTRAINT support_operator_audit_action_check CHECK(action IN ('bootstrap','set'));
ALTER TABLE support_operator_audit ADD COLUMN IF NOT EXISTS actor_id uuid REFERENCES users ON DELETE SET NULL;
ALTER TABLE support_operator_audit ADD COLUMN IF NOT EXISTS role text CHECK(role IN ('agent','manager','admin'));
ALTER TABLE support_operator_audit ADD COLUMN IF NOT EXISTS enabled boolean;
ALTER TABLE support_operator_audit ADD COLUMN IF NOT EXISTS version bigint;
-- Management metadata only: never store request bodies or credential material.
-- SET NULL preserves history when either principal is erased.
CREATE TABLE IF NOT EXISTS web_admin_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor_id uuid REFERENCES users ON DELETE SET NULL,
 target_id uuid REFERENCES users ON DELETE SET NULL,
 action text NOT NULL CHECK(action IN ('session','overview','users_page','user_read',
   'user_status','user_revoke','session_delete','connection_delete','operator_set','audit_page')),
 reason text CHECK(length(reason) BETWEEN 1 AND 500),
 created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS web_admin_audit_page ON web_admin_audit(id DESC);
ALTER TABLE web_admin_audit DROP CONSTRAINT IF EXISTS web_admin_audit_action_check;
ALTER TABLE web_admin_audit ADD CONSTRAINT web_admin_audit_action_check CHECK(action IN (
 'session','overview','users_page','user_read','user_status','user_revoke',
 'session_delete','connection_delete','operator_set','audit_page',
 'plans_read','plan_update','benefits_read','benefit_grant','benefit_revoke',
 'payment_orders','payment_cancel'));
