"""Toss v2 standard payment window / v1 REST API, test-only single payments.

Parent wiring: Payments(web, payment_config, transport=None); dispatch admitted
cookie/Origin/JSON requests to handle(request, absolute_path, parsed_body).
Dispatch bounded POST /v2/payments/toss/webhook separately to webhook(), preserving
the exact admitted bytes in request.state.raw_body before parsing/dispatch. Toss
HMAC verifies raw_body + b':' + transmission-time; only then is the body a hint.
Even signed payloads never grant: server-secret GET projects known orders only.
Parent must rate-limit this public endpoint. No security_key means rejection.

Configuration accepts only mode=test + standard test_ck_/test_sk_ credentials
(not widget gck/gsk keys). No configuration means not_enabled, never a mock.
security_key is a separate 64-hex-character webhook security key. This adapter
uses its literal ASCII bytes for HMAC, NOT hex decoding. The official webhook
page does not unambiguously specify key decoding; a real merchant-signed test
delivery must verify this assumption before release. It does not try both keys.
transport is solely an explicit external HTTP-boundary injection for tests.
No DB transaction/connection or lock is retained across provider I/O.

Order checkout extras: name, customerKey (random, no customer PII), clientKey,
successUrl, failUrl. Returns use same-origin /api-account?payment=success and
/api-account?payment=fail; the browser calls confirm, never grants from query args.
cancellationType is null/full/partial: ANY external partial cancellation revokes
the whole associated pass conservatively, without touching unrelated grants.
Only official method values 카드 / 간편결제 can grant or use our full-refund API;
virtual-account/bank-transfer refunds are not implemented. Self-refunds fail.
paid/paidAt/expiresAt record financial approval, NOT entitlement eligibility.
benefitStatus is none/deferred/granted/revoked/unsupported; granted means the
fixed-period grant was issued, not that it has not subsequently expired.
Approval is committed before session/proof revalidation or grant activation.
An ineligible owner leaves a paid, refundable order with a deferred grant.
Reconciliation can later issue that same period, never restart/extend it.
Approval withdrawal revokes permanently; subsequent stale DONE cannot regrant.
Passes start at provider approvedAt, overlap rather than stack/auto-renew, and
expire after 1/12 Seoul calendar months. Refund/legal policy needs owner review.
Startup and bounded periodic GET reconciliation repair missed browser/webhooks.
Credential rotation requires an operator migration; old
credential fingerprints are intentionally not silently reassigned. A cancellation
operation has an immutable provider key/body. Another authorized administrator
may reconcile an ambiguous operation, never resubmit it. A definitively rejected
operation permits a new audited request/key. Full remaining card balance can be
canceled after an external partial refund; no partial amount API is exposed.
Only a known virtual account WAITING_FOR_DEPOSIT with no approval is automatically
voided, without bank details. An unsupported DONE requires merchant intervention.
GET404 or an absent method cannot authorize a confirm. A submitted confirm/cancel
is never blindly repeated, including after a process crash before sending HTTP.
The worker starts immediately, scans at most 20 records, then waits 60 seconds,
with 5 seconds per record and a 25-second scan deadline. Withdrawal atomically
copies only financial facts/operation IDs into an identity-detached ledger; GET and
predeposit void recovery continue there, but no account/grant is recreated.
Archive access, purge/retention policy and merchant-side refunds need owner/legal
review; this adapter does not assign a retention duration or expose an archive API.

Parent must migrate payments.sql and extend web_admin_audit's action CHECK with
payment_orders and payment_cancel alongside existing/benefit actions. Cancellation
audit is a request/confirmed metadata record, not raw provider/customer data.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import re
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from uuid import UUID, uuid4

import httpx

from . import benefits
from .app import fail, wire
from .runtime import acquire, transaction
from .web import fields, text
from .web_admin import WebAdmin, query_values


BASE = '/v2/web/billing'
ADMIN = '/v2/web/admin/payments/orders'
STATUSES = frozenset(('READY', 'IN_PROGRESS', 'WAITING_FOR_DEPOSIT', 'DONE',
                      'CANCELED', 'PARTIAL_CANCELED', 'ABORTED', 'EXPIRED'))
TERMINAL = frozenset(('DONE', 'CANCELED', 'PARTIAL_CANCELED', 'ABORTED', 'EXPIRED'))
METHODS = ('카드', '간편결제')
ADMIN_CANCEL_REASON = 'Allowmark administrator cancellation'
DEPOSIT_CANCEL_REASON = 'Allowmark unsupported virtual account before deposit'


def identifier(value):
    if not isinstance(value, str):
        fail(400, 'invalid_request')
    try:
        parsed = UUID(value)
    except ValueError:
        fail(400, 'invalid_request')
    if str(parsed) != value.lower():
        fail(400, 'invalid_request')
    return parsed


def payment_key(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_=-]{1,200}', value, re.ASCII):
        fail(400, 'invalid_request')
    return value


def hashed(value):
    return hashlib.sha256(value.encode()).hexdigest()


class ProviderUnavailable(Exception):
    """Internal, deliberately contains no response, URL, credential or PII."""


class ProviderRejected(Exception):
    """An allowlisted no-write rejection, not a transport/processing ambiguity."""


class ProviderObservation(dict):
    """Provider payload plus a server-only, pre-I/O approval fence, not JSON."""

    def __init__(self, data, paid_at):
        super().__init__(data)
        self.observed_paid_at = paid_at


class Payments:
    def __init__(self, web, config=None, transport=None):
        self.web, self.transport = web, transport
        config = config if isinstance(config, dict) else {}
        ck, sk = config.get('client_key'), config.get('secret_key')
        self.enabled = bool(config.get('mode') == 'test'
            and isinstance(ck, str) and re.fullmatch(r'test_ck_[A-Za-z0-9_-]{8,200}', ck, re.ASCII)
            and isinstance(sk, str) and re.fullmatch(r'test_sk_[A-Za-z0-9_-]{8,200}', sk, re.ASCII))
        self.client_key = ck if self.enabled else None
        self.secret_key = sk if self.enabled else None
        self.credential_id = hashed(ck + ':' + sk) if self.enabled else None
        security_key = config.get('security_key')
        self.webhook_key = (security_key.encode('ascii') if isinstance(security_key, str)
            and re.fullmatch(r'[A-Fa-f0-9]{64}', security_key, re.ASCII) else None)
        self.inflight = 0
        self.worker = None
        self.stopping = asyncio.Event()

    def available(self):
        web = self.web
        return bool(self.enabled and self.webhook_key and web.enabled and web.legal and web.custody and web.box.keys)

    def ready(self):
        if not self.available():
            fail(503, 'payments_unavailable')

    def credentials(self, order):
        if not self.enabled or order['mode'] != 'test' or order['credential_id'] != self.credential_id:
            fail(503, 'payments_unavailable')

    def order_wire(self, row, *, checkout=False, admin=False):
        result = {'id': str(row['id']), 'tier': row['tier'], 'cycle': row['cycle'],
            'amount': row['amount'], 'currency': row['currency'], 'status': row['status'],
            'createdAt': wire(row['created_at']), 'paidAt': wire(row['paid_at']),
            'expiresAt': wire(row['expires_at']), 'cancellationType': row['cancellation_type'],
            'benefitStatus': row['benefit_status']}
        if admin:
            result['userId'] = str(row['user_id'])
        if checkout and row['status'] == 'pending' and self.available() and row['credential_id'] == self.credential_id:
            result.update(name='Allowmark ' + row['tier'].title() + (' 1 month' if row['cycle'] == 'month' else ' 1 year'),
                customerKey='am_' + row['customer_key'].hex, clientKey=self.client_key,
                successUrl=self.web.origin + '/api-account?payment=success', failUrl=self.web.origin + '/api-account?payment=fail')
        return result

    async def request(self, method, path, body=None, key=None, *, budget=12):
        if not self.enabled:
            raise ProviderUnavailable()
        if self.inflight >= 8:
            raise ProviderUnavailable()
        self.inflight += 1
        try:
            headers = {'Authorization': 'Basic ' + base64.b64encode((self.secret_key + ':').encode()).decode(),
                       'Content-Type': 'application/json', 'Accept-Encoding': 'identity'}
            if key:
                headers['Idempotency-Key'] = key
            async with asyncio.timeout(budget):
                async with httpx.AsyncClient(base_url='https://api.tosspayments.com', transport=self.transport,
                        timeout=httpx.Timeout(min(8, budget), connect=min(3, budget),
                                              write=min(3, budget), pool=1), follow_redirects=False,
                        trust_env=False) as client:
                    async with client.stream(method, path, headers=headers, json=body) as response:
                        if method == 'GET' and response.status_code == 404:
                            return None
                        if response.headers.get('content-encoding', 'identity') != 'identity':
                            raise ProviderUnavailable()
                        raw = bytearray()
                        async for chunk in response.aiter_bytes(chunk_size=16384):
                            if len(raw) + len(chunk) > 65536:
                                raise ProviderUnavailable()
                            raw.extend(chunk)
                        data = json.loads(raw)
                        if not isinstance(data, dict):
                            raise ProviderUnavailable()
                        # Do not equate all 4xx with rejection: ALREADY_* and
                        # processing conflicts can follow a successful write.
                        if method == 'POST' and path.endswith('/cancel') and (
                                (response.status_code == 403 and data.get('code') == 'NOT_CANCELABLE_PAYMENT')
                                or (response.status_code == 400 and data.get('code') == 'INVALID_REFUNDABLE_AMOUNT')):
                            raise ProviderRejected()
                        if response.status_code != 200:
                            raise ProviderUnavailable()
                        return data
        except (httpx.HTTPError, TimeoutError, ValueError, UnicodeError, RecursionError):
            raise ProviderUnavailable() from None
        finally:
            self.inflight -= 1

    def validate(self, order, data, expected_key=None):
        self.credentials(order)
        if (not isinstance(data, dict) or data.get('orderId') != str(order['id'])
                or data.get('currency') != 'KRW' or type(data.get('totalAmount')) is not int
                or data['totalAmount'] != order['amount'] or data.get('type') != 'NORMAL'
                or not isinstance(data.get('status'), str) or data['status'] not in STATUSES
                or not isinstance(data.get('paymentKey'), str)
                or not re.fullmatch(r'[A-Za-z0-9_=-]{1,200}', data['paymentKey'], re.ASCII)
                or (expected_key is not None and data['paymentKey'] != expected_key)
                or (order['payment_key'] is not None and data['paymentKey'] != order['payment_key'])
                or type(data.get('balanceAmount')) is not int
                or not 0 <= data['balanceAmount'] <= order['amount']):
            fail(502, 'payment_state_mismatch')
        status, balance = data['status'], data['balanceAmount']
        if ((status == 'DONE' and balance != order['amount'])
                or (status == 'CANCELED' and balance != 0)
                or (status == 'PARTIAL_CANCELED' and not 0 < balance < order['amount'])):
            fail(502, 'payment_state_mismatch')
        approved = data.get('approvedAt')
        stamp = None
        if approved is not None:
            if not isinstance(approved, str) or not re.fullmatch(
                    r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}:\d{2}', approved, re.ASCII):
                fail(502, 'payment_state_mismatch')
            try:
                stamp = datetime.fromisoformat(approved)
            except ValueError:
                fail(502, 'payment_state_mismatch')
            if not order['created_at'] - timedelta(minutes=5) <= stamp <= self.web.now() + timedelta(minutes=5):
                fail(502, 'payment_state_mismatch')
            if order['paid_at'] is not None and order['paid_at'] != stamp:
                fail(502, 'payment_state_mismatch')
        if status == 'DONE' and stamp is None:
            fail(502, 'payment_state_mismatch')
        return status, stamp

    async def observe(self, order, method, path, body=None, key=None, *, budget=12):
        # Read a fresh committed approval epoch for EVERY request, not the
        # caller's possibly pre-confirm snapshot. One statement also spans an
        # atomic withdrawal. Release the connection before any provider I/O.
        async with acquire(self.web.pool, timeout=0.5) as c:
            before = await c.fetchrow('''SELECT paid_at FROM payment_orders WHERE id=$1
                UNION ALL SELECT paid_at FROM payment_withdrawal_records WHERE order_id=$1''',
                order['id'], timeout=0.5)
        if before is None:
            raise ProviderUnavailable()
        data = await self.request(method, path, body, key, budget=budget)
        return ProviderObservation(data, before['paid_at']) if data is not None else None

    def superseded(self, order, data):
        # paid_at is immutable once set. An unapproved observation started
        # before that transition cannot withdraw a concurrently committed
        # approval. A fresh post-approval GET still revokes; cancellation always
        # wins. Keep the original fence through replays and activation apply().
        return (isinstance(data, ProviderObservation) and data.observed_paid_at is None
                and order['paid_at'] is not None
                and data['status'] not in ('DONE', 'CANCELED', 'PARTIAL_CANCELED'))

    async def fetch(self, order, expected_key=None, *, budget=12):
        data = await self.observe(order, 'GET', '/v1/payments/orders/' + str(order['id']), budget=budget)
        if data is not None:
            self.validate(order, data, expected_key)
        return data

    async def apply(self, c, order, data, *, activate=False):
        """Locked projection. Financial facts never depend on current auth/readiness.

        Activate only in a subsequent transaction, after approval is durable.
        Revocation + entitlement-state transition remain atomic with the grant.
        """
        status, approved = self.validate(order, data)
        if self.superseded(order, data):
            return order  # A later fresh reconciliation can observe a real reversal.
        expires = benefits.calendar_end(approved, 1 if order['cycle'] == 'month' else 12) if approved else None
        if order['status'] == 'canceled':
            # Partial -> full is a useful refinement; DONE can never resurrect.
            if status == 'CANCELED' and order['cancellation_type'] == 'partial':
                await c.execute("UPDATE payment_orders SET cancellation_type='full',provider_status='CANCELED' WHERE id=$1", order['id'])
            if approved is not None and order['paid_at'] is None:
                await c.execute('UPDATE payment_orders SET paid_at=$2,expires_at=$3 WHERE id=$1',
                                order['id'], approved, expires)
        elif status in ('CANCELED', 'PARTIAL_CANCELED'):
            await benefits.revoke_payment(c, order['id'], self.web.now())
            await c.execute("""UPDATE payment_orders SET status='canceled',provider_status=$2,
                payment_key=COALESCE(payment_key,$3),cancellation_type=$4,benefit_status='revoked',
                paid_at=COALESCE(paid_at,$5),expires_at=COALESCE(expires_at,$6) WHERE id=$1""",
                order['id'], status, data['paymentKey'], 'full' if status == 'CANCELED' else 'partial', approved, expires)
        elif status == 'DONE':
            method = data.get('method') if data.get('method') in METHODS else 'unsupported'
            state = order['benefit_status']
            if method == 'unsupported':
                # Even an unsupported approval is a financial fact. Never issue
                # a pass, and revoke a previous pass if the provider changes type.
                await benefits.revoke_payment(c, order['id'], self.web.now())
                state = 'revoked' if state in ('granted', 'revoked') else 'unsupported'
            elif state not in ('granted', 'revoked'):
                state = 'deferred'
                if activate and order['status'] != 'failed' and not order['cancel_requested'] and self.available():
                    owner = await c.fetchrow('''SELECT u.disabled,u.consent AS web_consent,w.terms_version,w.accepted_at,
                        w.quota_storage,w.collector_processing
                        FROM users u JOIN web_credentials w ON w.user_id=u.id WHERE u.id=$1''', order['user_id'])
                    if owner and not owner['disabled'] and self.web.has_consent(owner):
                        grant = await benefits.payment_grant(c, order['user_id'], order['id'], order['tier'], approved, expires)
                        state = 'revoked' if grant['status'] == 'revoked' else 'granted'
            # Failed/withdrawn approvals cannot be resurrected by a stale DONE,
            # but the first valid financial approval/period is still retained.
            await c.execute("""UPDATE payment_orders SET status=$2,provider_status='DONE',payment_key=$3,
                paid_at=COALESCE(paid_at,$4),expires_at=COALESCE(expires_at,$5),
                provider_method=$6,benefit_status=$7 WHERE id=$1""", order['id'],
                'failed' if order['status'] == 'failed' or state == 'revoked' else 'paid',
                data['paymentKey'], approved, expires, method, state)
        elif order['paid_at'] is not None:
            # A current non-approved state (including WAITING_FOR_DEPOSIT) must
            # not leave an already projected pass usable. Keep historical dates.
            await benefits.revoke_payment(c, order['id'], self.web.now())
            await c.execute("""UPDATE payment_orders SET status='failed',provider_status=$2,
                benefit_status='revoked' WHERE id=$1""", order['id'], status)
        elif order['status'] == 'pending':
            await c.execute("""UPDATE payment_orders SET status=$2,provider_status=$3,
                payment_key=COALESCE(payment_key,$4) WHERE id=$1""", order['id'],
                'failed' if status in ('ABORTED', 'EXPIRED') else 'pending', status, data['paymentKey'])
        if status == 'CANCELED':
            await c.execute("UPDATE payment_orders SET cancel_requested=false,deposit_cancel_state=CASE WHEN deposit_cancel_state IS NOT NULL THEN 'confirmed' END WHERE id=$1", order['id'])
            await c.execute("UPDATE payment_cancellations SET state='confirmed' WHERE order_id=$1 AND state IN ('pending','submitted')", order['id'])
        return await c.fetchrow('SELECT * FROM payment_orders WHERE id=$1', order['id'])

    async def reject_cancel(self, order, operation=None):
        """Only called for an explicit no-write rejection, under user -> order."""
        async with self.webhook_transaction() as c:
            if not await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', order['user_id']):
                # Same archive -> operation order as financial projection.
                if await self.archived(c, order['id'], lock=True) is None:
                    return
                if operation is None:
                    await c.execute("UPDATE payment_withdrawal_records SET deposit_cancel_state='rejected' WHERE order_id=$1 AND deposit_cancel_state='submitted'", order['id'])
                else:
                    await c.execute("UPDATE payment_withdrawal_cancellations SET state='rejected' WHERE id=$1 AND state='submitted'", operation['id'])
                    await c.execute("""UPDATE payment_withdrawal_records SET cancel_requested=EXISTS(
                        SELECT 1 FROM payment_withdrawal_cancellations WHERE order_id=$1 AND state='submitted')
                        WHERE order_id=$1""", order['id'])
                return
            current = await self.locked(c, order['id'])
            if operation is None:
                await c.execute("UPDATE payment_orders SET deposit_cancel_state='rejected' WHERE id=$1 AND deposit_cancel_state='submitted'", current['id'])
            else:
                await c.execute("UPDATE payment_cancellations SET state='rejected' WHERE id=$1 AND state='submitted'", operation['id'])
                await c.execute("""UPDATE payment_orders SET cancel_requested=EXISTS(
                    SELECT 1 FROM payment_cancellations WHERE order_id=$1 AND state='submitted') WHERE id=$1""", current['id'])

    async def abort_deposit(self, order, data, *, budget=2):
        """Toss permits virtual-account cancellation without refund bank details
        BEFORE deposit. No such assumption is made for DONE or an unknown method.
        Reserve once; ambiguous writes are GET-only forever, even across restart.
        """
        if (data['status'] != 'WAITING_FOR_DEPOSIT' or data.get('method') != '가상계좌'
                or data.get('approvedAt') is not None or order['paid_at'] is not None):
            return data
        async with self.webhook_transaction() as c:
            owner = await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', order['user_id'])
            current = await self.locked(c, order['id']) if owner else await self.archived(c, order['id'], lock=True)
            if current is None:
                return data
            submit = (current['status'] == 'pending' and current['paid_at'] is None
                      and current['deposit_cancel_state'] is None)
            if submit:
                if owner:
                    await c.execute("UPDATE payment_orders SET deposit_cancel_state='submitted' WHERE id=$1", order['id'])
                else:
                    await c.execute("UPDATE payment_withdrawal_records SET deposit_cancel_state='submitted' WHERE order_id=$1", order['id'])
        if submit:
            try:
                response = await self.observe(order, 'POST', '/v1/payments/' + data['paymentKey'] + '/cancel',
                    {'cancelReason': DEPOSIT_CANCEL_REASON}, 'allowmark-deposit-abort-' + str(order['id']), budget=budget)
                self.validate(order, response, data['paymentKey'])
                await self.persist(order, response, webhook=True)
            except ProviderRejected:
                await self.reject_cancel(order)
            except ProviderUnavailable:
                pass
            latest = await self.fetch(order, data['paymentKey'], budget=budget)
            if latest is not None:
                await self.persist(order, latest, webhook=True)
                return latest
        return data

    async def reconcile_batch(self, limit=20):
        """GET-only financial repair, except the narrowly defined predeposit void.
        Old credentials are deliberately skipped, never rebound. Fair bounded
        scanning includes unbound orders: a browser may never return at all.
        """
        if not self.enabled:
            return
        async with acquire(self.web.pool, timeout=0.5) as c:
            rows = await c.fetch('''SELECT id,user_id,false AS withdrawn,reconciled_at FROM payment_orders WHERE credential_id=$1
                AND cancellation_type IS DISTINCT FROM 'full'
                AND (status IN ('pending','paid') OR paid_at IS NOT NULL OR cancel_requested)
                UNION ALL SELECT order_id,NULL::uuid,true,reconciled_at FROM payment_withdrawal_records
                WHERE credential_id=$1 AND cancellation_type IS DISTINCT FROM 'full'
                ORDER BY reconciled_at NULLS FIRST,id LIMIT $2''', self.credential_id, min(max(limit, 1), 20), timeout=0.5)
        for order in rows:
            if self.stopping.is_set():
                break
            try:
                async with asyncio.timeout(5):
                    async with self.webhook_transaction() as c:
                        if order['withdrawn']:
                            current = await self.archived(c, order['id'], lock=True)
                            if current is None:
                                continue
                            await c.execute('UPDATE payment_withdrawal_records SET reconciled_at=$2 WHERE order_id=$1', order['id'], self.web.now())
                        else:
                            if not await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', order['user_id']):
                                continue
                            current = await self.locked(c, order['id'])
                            await c.execute('UPDATE payment_orders SET reconciled_at=$2 WHERE id=$1', order['id'], self.web.now())
                    data = await self.fetch(current, budget=2)
                    if data is not None:
                        projected = await self.persist(current, data, webhook=True)
                        if projected is not None or order['withdrawn']:
                            data = await self.abort_deposit(projected or current, data)
                            if data['status'] == 'DONE':
                                await self.persist(projected or current, data, activate=True, webhook=True)
            except Exception:
                # Isolate one unavailable/mismatched order. Never log payloads,
                # credentials, HTTP exceptions or customer data. Next scan retries GET.
                continue

    async def run(self):
        while not self.stopping.is_set():
            try:
                async with asyncio.timeout(25):
                    await self.reconcile_batch()
            except Exception:
                pass  # DB/provider failures must not kill future scans.
            try:
                await asyncio.wait_for(self.stopping.wait(), 60)
            except TimeoutError:
                pass

    def start(self):
        if self.enabled and self.worker is None:
            self.stopping.clear()
            self.worker = asyncio.create_task(self.run())

    async def stop(self):
        self.stopping.set()
        if self.worker is not None:
            # All writes were reserved before I/O; cancellation cannot authorize
            # a repeated POST. Short DB phases terminate/rollback on cancellation.
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None

    @asynccontextmanager
    async def webhook_transaction(self):
        """Short webhook-only DB phase, including cancellation/rollback cleanup.

        Terminate on failure/cancellation (PG rolls back on disconnect), instead
        of spending the general runtime's extra 3s ROLLBACK + 3s pool release.
        A lost COMMIT is never blindly retried; later deliveries reconcile it.
        """
        async with acquire(self.web.pool, timeout=0.5) as c:
            try:
                async with asyncio.timeout(1):
                    await c.execute('BEGIN', timeout=0.5)
                    yield c
                    await c.execute('COMMIT', timeout=0.5)
            except BaseException:
                c.terminate()
                raise

    async def persist(self, order, data, *, activate=False, webhook=False):
        """No session dependency. Withdrawal erases identity, not charge facts."""
        scope = self.webhook_transaction() if webhook else transaction(self.web.pool)
        async with scope as c:
            if not await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', order['user_id']):
                # A response can arrive after withdrawal's atomic snapshot.
                # Update only that existing financial record, never an identity
                # or entitlement, and never resurrect an archived reversal.
                current = await self.archived(c, order['id'], lock=True)
                if current is None:
                    return None
                status, approved = self.validate(current, data)
                if self.superseded(current, data):
                    return None
                expires = benefits.calendar_end(approved, 1 if current['cycle'] == 'month' else 12) if approved else None
                canceled = status in ('CANCELED', 'PARTIAL_CANCELED')
                await c.execute('''UPDATE payment_withdrawal_records SET
                    status=CASE WHEN status='canceled' OR $2 THEN 'canceled'
                        WHEN $3='DONE' THEN 'paid' ELSE status END,
                    provider_status=CASE WHEN cancellation_type='full' THEN 'CANCELED'
                        WHEN status='canceled' AND NOT $2 THEN provider_status ELSE $3 END,
                    payment_key=COALESCE(payment_key,$4),paid_at=COALESCE(paid_at,$5),expires_at=COALESCE(expires_at,$6),
                    provider_method=CASE WHEN $3='DONE' THEN $7 ELSE provider_method END,
                    cancellation_type=CASE WHEN cancellation_type='full' OR $3='CANCELED' THEN 'full'
                        WHEN $3='PARTIAL_CANCELED' THEN 'partial' ELSE cancellation_type END,
                    cancel_requested=CASE WHEN $3='CANCELED' THEN false ELSE cancel_requested END,
                    deposit_cancel_state=CASE WHEN $3='CANCELED' AND deposit_cancel_state IS NOT NULL
                        THEN 'confirmed' ELSE deposit_cancel_state END
                    WHERE order_id=$1''', order['id'], canceled, status, data['paymentKey'], approved, expires,
                    data.get('method') if data.get('method') in METHODS else 'unsupported')
                if status == 'CANCELED':
                    await c.execute("UPDATE payment_withdrawal_cancellations SET state='confirmed' WHERE order_id=$1 AND state IN ('pending','submitted')", order['id'])
                return None
            current = await c.fetchrow('SELECT * FROM payment_orders WHERE id=$1 FOR UPDATE', order['id'])
            if current is not None:
                return await self.apply(c, current, data, activate=activate)

    async def archived(self, c, oid, *, lock=False):
        return await c.fetchrow('''SELECT *,order_id AS id,NULL::uuid AS user_id
            FROM payment_withdrawal_records WHERE order_id=$1''' + (' FOR UPDATE' if lock else ''), oid)

    async def locked(self, c, oid, uid=None):
        order = await c.fetchrow('SELECT * FROM payment_orders WHERE id=$1 FOR UPDATE', oid)
        if not order or (uid is not None and order['user_id'] != uid):
            fail(404, 'not_found')
        return order

    async def handle(self, request, path, body):
        if path == ADMIN or path.startswith(ADMIN + '/'):
            return await self.admin(request, path, body)
        method, web = request.method, self.web
        query_values(request, ())
        confirm = path == BASE + '/confirm' and method == 'POST'
        reconcile = False
        async with web.owned(request) as (c, user, proof):
            uid = user['user_id']
            if path == BASE + '/payments' and method == 'GET':
                fields(body, ())
                orders = await c.fetch('SELECT * FROM payment_orders WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50', uid)
                return {'mode': 'test' if self.enabled else 'not_enabled', 'available': self.available(),
                    'clientKey': self.client_key, 'orders': [self.order_wire(r) for r in orders]}
            if path == BASE + '/orders' and method == 'POST':
                fields(body, ('tier', 'cycle', 'idempotencyKey'))
                if body['tier'] not in ('plus', 'pro') or body['cycle'] not in ('month', 'year'):
                    fail(400, 'invalid_request')
                key = identifier(body['idempotencyKey'])
                await web.strong(c, user, proof)
                self.ready()
                old = await c.fetchrow('SELECT * FROM payment_orders WHERE user_id=$1 AND request_key=$2', uid, key)
                if old:
                    if (old['tier'], old['cycle']) != (body['tier'], body['cycle']):
                        fail(409, 'idempotency_conflict')
                    self.credentials(old)
                    return {'order': self.order_wire(old, checkout=True)}
                plan = next((p for p in await benefits.catalog(c) if p['tier'] == body['tier']), None)
                price = plan['monthlyPrice' if body['cycle'] == 'month' else 'annualPrice'] if plan else None
                if not plan or not plan['enabled'] or type(price) is not int or not 1 <= price <= 100000000:
                    fail(409, 'plan_unavailable')
                row = await c.fetchrow('''INSERT INTO payment_orders
                    (id,user_id,request_key,tier,cycle,amount,catalog_version,credential_id,customer_key,created_at)
                    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *''', uuid4(), uid, key,
                    body['tier'], body['cycle'], price, plan['version'], self.credential_id, uuid4(), web.now())
                return {'order': self.order_wire(row, checkout=True)}
            match = re.fullmatch(re.escape(BASE) + r'/orders/([^/]+)', path)
            if match and method == 'GET':
                fields(body, ())
                oid = identifier(match[1])
                order = await self.locked(c, oid, uid)
                if not order['payment_key'] or not self.enabled or order['credential_id'] != self.credential_id:
                    return {'order': self.order_wire(order, checkout=True)}
                key, reconcile = order['payment_key'], True
            if not reconcile:
                if not confirm:
                    fail(404, 'not_found')
                fields(body, ('paymentKey', 'orderId', 'amount'))
                oid, key = identifier(body['orderId']), payment_key(body['paymentKey'])
                await web.strong(c, user, proof)
                self.ready()
                order = await self.locked(c, oid, uid)
                self.credentials(order)
                if type(body['amount']) is not int or body['amount'] != order['amount']:
                    fail(400, 'payment_amount_mismatch')
                if order['payment_key'] is not None and order['payment_key'] != key:
                    fail(409, 'payment_key_mismatch')
                await c.execute('UPDATE payment_orders SET payment_key=$2 WHERE id=$1', oid, key)
                order = dict(order, payment_key=key)
        # Durable submission reservation, not an assumed idempotency retention
        # period, prevents repeats after worker death. Always GET first.
        try:
            data = await self.fetch(order, key)
            if data is not None:
                current = await self.persist(order, data)
                if current is not None:
                    data = await self.abort_deposit(current, data)
            if not reconcile and (data is None or data['status'] not in TERMINAL):
                # Toss enforces approval within ten minutes of authentication,
                # NOT order creation. Our checkout order window is thirty
                # minutes; authoritative reconciliation has no such time limit.
                if self.web.now() - order['created_at'] >= timedelta(minutes=30):
                    fail(409, 'payment_confirmation_expired')
                if data is None or data.get('method') is None:
                    fail(409, 'payment_method_unverified')
                if data['method'] not in METHODS or data['status'] == 'WAITING_FOR_DEPOSIT':
                    fail(409, 'payment_method_unsupported')
                # GET may itself take long enough for consent/proof/custody to
                # change. Recheck immediately before an irreversible approval.
                async with web.owned(request) as (c, user, proof):
                    if user['user_id'] != uid:
                        fail(401, 'unauthorized')
                    await web.strong(c, user, proof)
                    self.ready()
                    current = await self.locked(c, oid, uid)
                    call_confirm = (current['status'] == 'pending' and not current['cancel_requested']
                                    and not current['confirm_submitted'])
                    if call_confirm:
                        await c.execute('UPDATE payment_orders SET confirm_submitted=true WHERE id=$1', oid)
                try:
                    if call_confirm:
                        response = await self.observe(order, 'POST', '/v1/payments/confirm',
                            {'paymentKey': key, 'orderId': str(oid), 'amount': order['amount']},
                            'allowmark-confirm-' + str(oid))
                        self.validate(order, response, key)
                        # Preserve approval even if follow-up GET/auth fails.
                        # Grant only after GET observes concurrent reversals.
                        current = await self.persist(order, response)
                        if current is not None:
                            await self.abort_deposit(current, response)
                except ProviderUnavailable:
                    pass  # Ambiguous outcome: reconcile, never blindly retry.
                data = await self.fetch(order, key)
                if data is not None:
                    await self.persist(order, data)
                if data is None or data['status'] not in TERMINAL:
                    raise ProviderUnavailable()
            if data is None:
                raise ProviderUnavailable()
        except ProviderUnavailable:
            fail(503, 'payment_provider_unavailable')
        await self.persist(order, data)
        # Financial truth is already committed. These gates control activation
        # and private response disclosure, never the existence of an approval.
        async with web.owned(request) as (c, user, proof):
            if user['user_id'] != uid:
                fail(401, 'unauthorized')
            if not reconcile:
                await web.strong(c, user, proof)
            row = await self.locked(c, oid, uid)
            return {'order': self.order_wire(await self.apply(c, row, data, activate=True))}

    def verify_webhook(self, request):
        if not self.enabled or not self.webhook_key:
            fail(503, 'payment_webhook_unavailable')
        raw = getattr(request.state, 'raw_body', None)
        if not isinstance(raw, bytes) or len(raw) > 32768:
            fail(503, 'payment_webhook_unavailable')
        stamps = request.headers.getlist('tosspayments-webhook-transmission-time')
        signatures = request.headers.getlist('tosspayments-webhook-signature')
        if len(stamps) != 1 or len(signatures) != 1 or len(signatures[0]) > 2048:
            fail(401, 'payment_webhook_signature_invalid')
        stamp, signature = stamps[0], signatures[0]
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}:\d{2}', stamp, re.ASCII):
            fail(401, 'payment_webhook_signature_invalid')
        try:
            moment = datetime.fromisoformat(stamp)
        except ValueError:
            fail(401, 'payment_webhook_signature_invalid')
        if abs((self.web.now() - moment).total_seconds()) > 300:
            fail(401, 'payment_webhook_signature_invalid')
        expected = hmac.digest(self.webhook_key, raw + b':' + stamp.encode('ascii'), 'sha256')
        valid = False
        for candidate in signature.split(','):
            if not re.fullmatch(r'v1:[A-Za-z0-9+/]{43}=', candidate.strip(), re.ASCII):
                continue
            supplied = base64.b64decode(candidate.strip()[3:], validate=True)
            valid |= hmac.compare_digest(expected, supplied)
        if not valid:
            fail(401, 'payment_webhook_signature_invalid')

    async def webhook(self, request, body):
        # Body-size/time admission belongs to the parent's non-cookie endpoint.
        self.verify_webhook(request)
        try:
            # Whole reconciliation deadline, not a sum of per-request budgets.
            # DB failure terminates its connection; pool cleanup is capped at
            # 0.5s, leaving substantial margin below Toss's ten-second response.
            async with asyncio.timeout(5):
                return await self.webhook_reconcile(body)
        except ProviderUnavailable:
            fail(503, 'payment_provider_unavailable')
        except TimeoutError:
            fail(503, 'payment_reconciliation_unavailable')

    async def webhook_reconcile(self, body):
        if not isinstance(body, dict):
            fail(400, 'invalid_request')
        if body.get('eventType') != 'PAYMENT_STATUS_CHANGED':
            return {'received': True}
        event = body.get('data')
        if not isinstance(event, dict):
            fail(400, 'invalid_request')
        oid, key = identifier(event.get('orderId')), payment_key(event.get('paymentKey'))
        # No untrusted payload, PII, event status or signature is persisted.
        async with self.webhook_transaction() as c:
            order = await c.fetchrow('SELECT * FROM payment_orders WHERE id=$1', oid)
            if order is None:
                order = await self.archived(c, oid)
        if order is None:
            return {'received': True}
        self.credentials(order)
        if order['payment_key'] is not None and order['payment_key'] != key:
            fail(400, 'payment_key_mismatch')
        data = await self.fetch(order, key, budget=2)
        if data is None:
            raise ProviderUnavailable()
        # Commit approval before the independently fallible entitlement phase.
        # Both phases re-lock current rows; a concurrent reversal always wins.
        current = await self.persist(order, data, webhook=True)
        if current is not None or order['user_id'] is None:
            data = await self.abort_deposit(current or order, data)
            if data['status'] == 'DONE':
                await self.persist(current or order, data, activate=True, webhook=True)
        return {'received': True}

    async def admin_authorized(self, c, actor, proof, required):
        admin = WebAdmin(self.web)
        await admin.authorize(c, actor['user_id'], required)
        await admin.proof(c, actor, proof)
        return admin

    async def admin(self, request, path, body):
        web, method = self.web, request.method
        query_values(request, ())
        async with web.owned(request, consent=False, management=True) as (c, actor, proof):
            admin = await self.admin_authorized(c, actor, proof, 'manager' if method == 'GET' else 'admin')
            aid = actor['user_id']
            if path == ADMIN and method == 'GET':
                fields(body, ())
                rows = await c.fetch('SELECT * FROM payment_orders ORDER BY created_at DESC,id DESC LIMIT 50')
                await admin.audit(c, aid, 'payment_orders')
                return {'orders': [self.order_wire(r, admin=True) for r in rows]}
            match = re.fullmatch(re.escape(ADMIN) + r'/([^/]+)/cancel', path)
            if not match or method != 'POST':
                fail(404, 'not_found')
            fields(body, ('reason', 'idempotencyKey'))
            oid, key = identifier(match[1]), identifier(body['idempotencyKey'])
            reason = text(body['reason'], 1, 200)
            if not reason.strip():
                fail(400, 'invalid_request')
            first = await c.fetchrow('SELECT user_id FROM payment_orders WHERE id=$1', oid)
            if not first:
                fail(404, 'not_found')
            uid = first['user_id']
            if uid == aid:
                fail(403, 'self_refund_forbidden')
            await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
            order = await self.locked(c, oid)
            self.credentials(order)
            previous = await c.fetchrow('''SELECT r.order_id,r.reason_hash,x.state
                FROM payment_cancellation_requests r JOIN payment_cancellations x ON x.id=r.operation_id
                WHERE r.actor_id=$1 AND r.request_key=$2''', aid, key)
            if previous is None:
                previous = await c.fetchrow('SELECT * FROM payment_cancellations WHERE actor_id=$1 AND request_key=$2', aid, key)
            if previous and (previous['order_id'] != oid or previous['reason_hash'] != hashed(reason)):
                fail(409, 'idempotency_conflict')
            if previous and previous['state'] == 'rejected':
                fail(409, 'payment_cancel_rejected')
            if order['cancellation_type'] == 'full':
                return {'order': self.order_wire(order, admin=True)}
            # A different admin may reconcile/resume the same stable operation.
            # Submitted is GET-only; pending has not authorized a provider write.
            operation = await c.fetchrow("SELECT * FROM payment_cancellations WHERE order_id=$1 AND state IN ('pending','submitted')", oid)
            # Local pending is not proof that PG did not charge. Query PG even
            # for an unbound/deferred order, but authorize/audit before any I/O.
            if not operation:
                if order['cancel_requested']:
                    # A legacy actor-cascade may have erased the provider key.
                    # Do not fabricate a replacement operation for that write.
                    fail(409, 'payment_operation_review_required')
                operation = await c.fetchrow('''INSERT INTO payment_cancellations
                    (id,order_id,actor_id,request_key,reason_hash,created_at,state) VALUES($1,$2,$3,$4,$5,$6,'pending') RETURNING *''',
                    uuid4(), oid, aid, key, hashed(reason), web.now())
                await admin.audit(c, aid, 'payment_cancel', uid, 'full test cancellation requested')
            elif operation['actor_id'] != aid:
                await admin.audit(c, aid, 'payment_cancel', uid, 'existing cancellation recovery requested')
            await c.execute('''INSERT INTO payment_cancellation_requests
                (id,actor_id,request_key,reason_hash,order_id,operation_id) VALUES($1,$2,$3,$4,$5,$6)
                ON CONFLICT(actor_id,request_key) DO NOTHING''', uuid4(), aid, key, hashed(reason), oid, operation['id'])
        try:
            data = await self.fetch(order, order['payment_key'])
            if data is None:
                raise ProviderUnavailable()
            await self.persist(order, data)
            if data['status'] != 'CANCELED':
                if data['status'] not in ('DONE', 'PARTIAL_CANCELED'):
                    fail(409, 'payment_not_paid')
                if data.get('method') not in METHODS:
                    fail(409, 'payment_method_unsupported')
                # Do not carry an old async authorization decision across GET.
                async with web.owned(request, consent=False, management=True) as (c, actor, proof):
                    if actor['user_id'] != aid:
                        fail(401, 'unauthorized')
                    await self.admin_authorized(c, actor, proof, 'admin')
                    await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
                    current = await self.locked(c, oid)
                    operation = await c.fetchrow('SELECT * FROM payment_cancellations WHERE id=$1 FOR UPDATE', operation['id'])
                    if operation is None:
                        fail(409, 'payment_operation_changed')
                    if operation['state'] == 'rejected':
                        fail(409, 'payment_cancel_rejected')
                    call_cancel = operation['state'] == 'pending' and current['cancellation_type'] != 'full'
                    if call_cancel:
                        await c.execute("UPDATE payment_cancellations SET state='submitted',refundable_amount=$2 WHERE id=$1",
                                        operation['id'], data['balanceAmount'])
                        await c.execute('UPDATE payment_orders SET cancel_requested=true WHERE id=$1', oid)
                cancel_rejected = False
                try:
                    if call_cancel:
                        response = await self.observe(order, 'POST', '/v1/payments/' + data['paymentKey'] + '/cancel',
                            {'cancelReason': ADMIN_CANCEL_REASON, 'refundableAmount': data['balanceAmount']},
                            'allowmark-cancel-' + str(operation['id']))
                        self.validate(order, response, data['paymentKey'])
                        await self.persist(order, response)
                except ProviderRejected:
                    await self.reject_cancel(order, operation)
                    cancel_rejected = True
                except ProviderUnavailable:
                    pass
                data = await self.fetch(order, data['paymentKey'])
                if data is not None:
                    await self.persist(order, data)
                if cancel_rejected and data is not None and data['status'] != 'CANCELED':
                    fail(409, 'payment_cancel_rejected')
            if data is None or data['status'] != 'CANCELED':
                raise ProviderUnavailable()
        except ProviderUnavailable:
            fail(503, 'payment_provider_unavailable')
        async with web.owned(request, consent=False, management=True) as (c, actor, proof):
            if actor['user_id'] != aid:
                fail(401, 'unauthorized')
            admin = await self.admin_authorized(c, actor, proof, 'admin')
            await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
            order = await self.locked(c, oid)
            result = self.order_wire(order, admin=True)
            await admin.audit(c, aid, 'payment_cancel', uid, 'provider reversal reconciled')
            return {'order': result}
