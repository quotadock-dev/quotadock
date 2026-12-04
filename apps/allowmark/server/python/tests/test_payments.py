"""Actual cookie HTTP/PostgreSQL payments regressions; parent sandbox runner only.

Only the external Toss HTTP boundary uses MockTransport. No fake DB, session,
authorization, grants or delivered runtime provider. Synthetic credentials below
are not merchant credentials. These tests must never contact merchant APIs.
"""
import asyncio
import base64
import copy
import hmac
import json
from datetime import datetime, timezone
from uuid import UUID, uuid4

import asyncpg
import httpx
import pytest
import pytest_asyncio

from quotadock.app import at, wire
from quotadock.migrate import migrate
from quotadock.payments import Payments
from quotadock.server import production_app
from test_http import db
from test_web import web, register, reauth, login
from test_web_admin import principal


BASE = '/v2/web/billing'
ADMIN = '/v2/web/admin/payments/orders'
HOOK = '/v2/payments/toss/webhook'
CONFIG = {'mode': 'test', 'client_key': 'test_ck_syntheticClient0001',
          'secret_key': 'test_sk_syntheticSecret0001', 'security_key': 'ab' * 32}


class TossBoundary:
    def __init__(self, api):
        self.api, self.orders, self.calls = api, {}, []
        self.timeout_confirm = self.timeout_cancel = False
        self.override = {}
        self.hold = None
        self.on_get = None
        self.on_confirm = None
        self.on_cancel = None
        self.get_failures = 0
        self.raw_error = False
        self.oversized = False
        self.check_transactions = True
        self.uncertain_status = None
        self.get_missing = False
        self.confirm_waiting = False
        self.cancel_error = None
        self.cancel_ambiguous = False
        self.before_cancel = None

    def add(self, order, status='IN_PROGRESS'):
        self.orders[order['id']] = {'orderId': order['id'], 'paymentKey': 'tgen_' + UUID(order['id']).hex,
            'currency': 'KRW', 'totalAmount': order['amount'], 'balanceAmount': order['amount'],
            'type': 'NORMAL', 'method': '카드', 'status': status, 'approvedAt': None}
        return self.orders[order['id']]

    def paid(self, order):
        data = self.orders[order['id']]
        data['status'] = 'DONE'
        data['approvedAt'] = at(self.api.now[0]).isoformat(timespec='seconds')
        return data

    def canceled(self, order, partial=False):
        data = self.orders[order['id']]
        data['status'] = 'PARTIAL_CANCELED' if partial else 'CANCELED'
        data['balanceAmount'] = order['amount'] - 1 if partial else 0
        return data

    async def __call__(self, request):
        assert request.url.scheme == 'https' and request.url.host == 'api.tosspayments.com'
        assert request.headers['authorization'] == 'Basic ' + base64.b64encode((CONFIG['secret_key'] + ':').encode()).decode()
        assert request.headers['content-type'] == 'application/json'
        self.calls.append(request)
        # A discriminating guard for the 2s runtime transaction/lock policy.
        if self.check_transactions:
            assert await self.api.pool.fetchval("""SELECT count(*) FROM pg_stat_activity
                WHERE datname=current_database() AND state='idle in transaction'""") == 0
        path = request.url.path
        if request.method == 'GET' and path.startswith('/v1/payments/orders/'):
            if self.get_failures:
                self.get_failures -= 1
                raise httpx.ReadTimeout('synthetic reconciliation unavailable', request=request)
            oid = path.rsplit('/', 1)[1]
            if self.get_missing or oid not in self.orders:
                return httpx.Response(404, json={'code': 'NOT_FOUND_PAYMENT'})
            data = copy.deepcopy(self.orders[oid])
            data.update(self.override)
            if self.on_get:
                callback, self.on_get = self.on_get, None
                await callback()
            if self.hold:
                started, release = self.hold
                self.hold = None
                started.set()
                await release.wait()
            if self.oversized:
                data['private'] = 'x' * 70000
            return httpx.Response(200, json=data)
        if request.method == 'POST' and path == '/v1/payments/confirm':
            body = json.loads(request.content)
            data = self.orders[body['orderId']]
            assert body == {'orderId': data['orderId'], 'paymentKey': data['paymentKey'], 'amount': data['totalAmount']}
            assert request.headers['idempotency-key'] == 'allowmark-confirm-' + data['orderId']
            if self.raw_error:
                return httpx.Response(400, json={'message': 'raw-card-number-and-secret-PII'})
            self.paid({'id': data['orderId']})
            if self.confirm_waiting:
                data.update(status='WAITING_FOR_DEPOSIT', approvedAt=None, method='가상계좌')
            if self.on_confirm:
                callback, self.on_confirm = self.on_confirm, None
                await callback()
            if self.timeout_confirm:
                self.timeout_confirm = False
                raise httpx.ReadTimeout('synthetic ambiguous confirmation with private details', request=request)
            if self.uncertain_status:
                return httpx.Response(self.uncertain_status, json={'code': 'ALREADY_PROCESSED_PAYMENT', 'message': 'raw private response'})
            return httpx.Response(200, json=data)
        if request.method == 'POST' and path.endswith('/cancel'):
            key = path.split('/')[-2]
            data = next(d for d in self.orders.values() if d['paymentKey'] == key)
            body = json.loads(request.content)
            if data['status'] == 'WAITING_FOR_DEPOSIT':
                assert data['method'] == '가상계좌' and data['approvedAt'] is None
                assert body == {'cancelReason': 'Allowmark unsupported virtual account before deposit'}
                assert request.headers['idempotency-key'] == 'allowmark-deposit-abort-' + data['orderId']
            else:
                assert body == {'cancelReason': 'Allowmark administrator cancellation',
                                'refundableAmount': data['balanceAmount']}
                assert request.headers['idempotency-key'].startswith('allowmark-cancel-')
            if self.before_cancel:
                callback, self.before_cancel = self.before_cancel, None
                await callback()
            if self.cancel_error:
                status, code = self.cancel_error
                return httpx.Response(status, json={'code': code, 'message': 'raw private rejection details'})
            if self.cancel_ambiguous:
                raise httpx.ReadTimeout('synthetic ambiguous no visible effect', request=request)
            self.canceled({'id': data['orderId'], 'amount': data['totalAmount']})
            if self.on_cancel:
                callback, self.on_cancel = self.on_cancel, None
                await callback()
            if self.timeout_cancel:
                self.timeout_cancel = False
                raise httpx.ReadTimeout('synthetic ambiguous cancellation', request=request)
            return httpx.Response(200, json=data)
        raise AssertionError('unexpected external provider endpoint')


@pytest_asyncio.fixture
async def payments(web):
    api = web
    api.now[0] = datetime(2026, 1, 31, 1, 30, tzinfo=timezone.utc).timestamp() * 1000
    api.toss = TossBoundary(api)
    api.app.state.web.payments = Payments(api.app.state.web, CONFIG, httpx.MockTransport(api.toss))
    account = await register(api, 'payer')
    api.payer = UUID(account['user']['id'])
    api.payer_cookies = dict(api.client.cookies)
    await reauth(api)
    yield api


async def order(api, tier='plus', cycle='month', key=None):
    result = await api.client.post(BASE + '/orders', json={
        'tier': tier, 'cycle': cycle, 'idempotencyKey': key or str(uuid4())})
    assert result.status_code == 200, result.text
    value = result.json()['order']
    api.toss.add(value)
    return value


async def confirm(api, value, **changes):
    body = {'orderId': value['id'], 'paymentKey': api.toss.orders[value['id']]['paymentKey'], 'amount': value['amount']}
    body.update(changes)
    return await api.client.post(BASE + '/confirm', json=body)


async def notify(api, value, claimed='DONE', *, skew=0, multiple=False, tamper=False, headers=None):
    # Cookies and Origin are deliberately absent on the provider webhook.
    body = {'eventType': 'PAYMENT_STATUS_CHANGED', 'data': {
        'orderId': value['id'], 'paymentKey': api.toss.orders[value['id']]['paymentKey'],
        'status': claimed, 'totalAmount': 1, 'card': {'number': 'untrusted-body-PII'}}}
    raw = json.dumps(body, separators=(',', ':')).encode()
    stamp = at(api.now[0] + skew * 1000).isoformat(timespec='seconds')
    signature = base64.b64encode(hmac.digest(CONFIG['security_key'].encode('ascii'), raw + b':' + stamp.encode(), 'sha256')).decode()
    signature = ('v1:' + base64.b64encode(b'x' * 32).decode() + ',' if multiple else '') + 'v1:' + signature
    signed = {'Content-Type': 'application/json', 'tosspayments-webhook-transmission-time': stamp,
              'tosspayments-webhook-signature': signature}
    signed.update(headers or {})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app, client=('127.0.0.1', 43124)),
                                 base_url='https://localhost:8443') as client:
        return await client.post(HOOK, content=raw + (b' ' if tamper else b''), headers=signed)


async def grant_count(api, value):
    return await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])


@pytest.mark.parametrize('config', [None, {}, {'mode': 'live', 'client_key': CONFIG['client_key'], 'secret_key': CONFIG['secret_key']},
    {'mode': 'test', 'client_key': 'live_ck_unsafe00000', 'secret_key': 'live_sk_unsafe00000'},
    {'mode': 'test', 'client_key': CONFIG['client_key'], 'secret_key': 'live_sk_unsafe00000'},
    {'mode': 'test', 'client_key': 'test_gck_widgets000', 'secret_key': 'test_gsk_widgets000'},
    {'mode': 'test', 'client_key': CONFIG['client_key']}])
async def test_disabled_and_unsafe_keys_never_mock_or_expose_secret(web, config):
    api = web
    boundary = TossBoundary(api)
    api.app.state.web.payments = Payments(api.app.state.web, config, httpx.MockTransport(boundary))
    await register(api)
    await reauth(api)
    result = await api.client.get(BASE + '/payments')
    assert result.json() == {'mode': 'not_enabled', 'available': False, 'clientKey': None, 'orders': []}
    result = await api.client.post(BASE + '/orders', json={'tier': 'plus', 'cycle': 'month', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 503
    assert not boundary.calls
    assert await api.pool.fetchval('SELECT count(*) FROM payment_orders') == 0


async def test_order_snapshot_catalog_idempotency_and_owned_history(payments, db):
    api = payments
    key = str(uuid4())
    value = await order(api, key=key)
    assert value['amount'] == 2990 and value['currency'] == 'KRW' and value['status'] == 'pending'
    assert value['paidAt'] is None and value['expiresAt'] is None
    assert value['clientKey'] == CONFIG['client_key']
    assert value['successUrl'] == 'https://localhost:8443/api-account?payment=success'
    assert value['failUrl'] == 'https://localhost:8443/api-account?payment=fail'
    assert str(api.payer) not in value['customerKey'] and len(value['customerKey']) >= 2
    assert not api.toss.calls and await grant_count(api, value) == 0
    await api.pool.execute("UPDATE benefit_plans SET monthly_price=7777,version=version+1 WHERE tier='plus'")
    replay = await api.client.post(BASE + '/orders', json={'tier': 'plus', 'cycle': 'month', 'idempotencyKey': key})
    assert replay.json()['order'] == value
    changed = await api.client.post(BASE + '/orders', json={'tier': 'pro', 'cycle': 'month', 'idempotencyKey': key})
    assert changed.status_code == 409
    assert (await order(api))['amount'] == 7777
    async with api.pool.acquire() as c:
        with pytest.raises(asyncpg.RaiseError):
            await c.execute('UPDATE payment_orders SET amount=1 WHERE id=$1', UUID(value['id']))
    await migrate(db[1])
    await migrate(db[1])
    assert (await api.client.get(BASE + '/orders/' + value['id'])).json()['order'] == value
    api.client.cookies.clear()
    assert (await api.client.get(BASE + '/payments')).status_code == 401
    await register(api, 'other')
    await reauth(api)
    assert (await api.client.get(BASE + '/orders/' + value['id'])).status_code == 404
    assert (await confirm(api, value)).status_code == 404
    assert (await api.client.get(BASE + '/payments')).json()['orders'] == []


async def test_consent_strong_proof_readiness_and_csrf(payments):
    api = payments
    body = {'tier': 'plus', 'cycle': 'month', 'idempotencyKey': str(uuid4())}
    assert (await api.client.post(BASE + '/orders', json=body, headers={'Origin': 'https://evil.test'})).status_code == 403
    assert (await api.client.post(BASE + '/orders', content='{}', headers={'Content-Type': 'text/plain'})).status_code == 415
    api.now[0] += 300000
    assert (await api.client.post(BASE + '/orders', json=body)).status_code == 403
    await reauth(api)
    target = api.app.state.web
    for name in ('legal', 'custody'):
        old = getattr(target, name)
        setattr(target, name, False)
        result = await api.client.post(BASE + '/orders', json=body)
        assert result.status_code in (403, 503)
        setattr(target, name, old)
    keys, target.box.keys = target.box.keys, {}
    assert (await api.client.get(BASE + '/payments')).json()['available'] is False
    assert (await api.client.post(BASE + '/orders', json=body)).status_code == 503
    target.box.keys = keys
    await api.pool.execute("UPDATE web_credentials SET terms_version='expired' WHERE user_id=$1", api.payer)
    assert (await api.client.post(BASE + '/orders', json=body)).status_code == 403
    assert await api.pool.fetchval('SELECT count(*) FROM payment_orders') == 0
    assert not api.toss.calls


@pytest.mark.parametrize(('tier', 'cycle', 'amount', 'expires'), [
    ('plus', 'month', 2990, '2026-02-28T01:30:00.000Z'),
    ('pro', 'year', 59900, '2027-01-31T01:30:00.000Z')])
async def test_confirm_adapter_calendar_grant_duplicate_and_server_catalog(payments, tier, cycle, amount, expires):
    api = payments
    api.now[0] = datetime(2026, 1, 31, 1, 30, tzinfo=timezone.utc).timestamp() * 1000
    await reauth(api)
    value = await order(api, tier=tier, cycle=cycle)
    assert value['amount'] == amount
    # Mid-checkout price/availability changes cannot mutate the promised order.
    await api.pool.execute('UPDATE benefit_plans SET enabled=false,monthly_price=12345,annual_price=54321,version=version+1 WHERE tier=$1', tier)
    result = await confirm(api, value)
    assert result.status_code == 200, result.text
    paid = result.json()['order']
    assert paid['status'] == 'paid' and paid['paidAt'] == '2026-01-31T01:30:00.000Z' and paid['expiresAt'] == expires
    assert [r.method for r in api.toss.calls] == ['GET', 'POST', 'GET']
    assert await grant_count(api, value) == 1
    assert (await confirm(api, value)).json()['order'] == paid
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 1
    assert len([r for r in api.toss.calls if r.method == 'POST']) == 1
    grant = await api.pool.fetchrow("SELECT * FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])
    assert grant['user_id'] == api.payer and grant['tier'] == tier and wire(grant['expires_at']) == expires
    for forbidden in ('secret_key', CONFIG['secret_key'], 'paymentKey', 'credential_id', 'web_consent', 'card'):
        assert forbidden not in result.text


@pytest.mark.parametrize('changes', [{'amount': 1}, {'amount': True}, {'paymentKey': ''}, {'paymentKey': '../unsafe'}, {'paymentKey': None}])
async def test_client_amount_and_key_admission(payments, changes):
    api = payments
    value = await order(api)
    result = await confirm(api, value, **changes)
    assert result.status_code == 400
    assert not api.toss.calls and await grant_count(api, value) == 0


@pytest.mark.parametrize('bad', [{'currency': 'USD'}, {'totalAmount': 1}, {'totalAmount': True},
    {'orderId': str(uuid4())}, {'paymentKey': 'other-key'}, {'type': 'BILLING'},
    {'status': {}}, {'balanceAmount': -1}, {'approvedAt': 'not-a-timestamp', 'status': 'DONE'},
    {'approvedAt': None, 'status': 'DONE'}])
async def test_provider_identity_amount_currency_type_timestamp_failclosed(payments, bad):
    api = payments
    value = await order(api)
    api.toss.override = bad
    result = await confirm(api, value)
    assert result.status_code == 502, result.text
    assert result.json() == {'error': 'payment_state_mismatch'}
    assert await grant_count(api, value) == 0
    api.toss.override = {}
    assert (await api.client.get(BASE + '/orders/' + value['id'])).json()['order']['status'] == 'pending'


async def test_timeout_reconciles_before_retry_and_does_not_leak_provider_failure(payments):
    api = payments
    value = await order(api)
    api.toss.timeout_confirm = True
    result = await confirm(api, value)
    assert result.status_code == 200 and result.json()['order']['status'] == 'paid'
    assert len([r for r in api.toss.calls if r.method == 'POST']) == 1
    assert await grant_count(api, value) == 1
    wrong = await confirm(api, value, paymentKey='different-syntactic-key')
    assert wrong.status_code == 409
    second = await order(api)
    api.toss.raw_error = True
    result = await confirm(api, second)
    assert result.status_code == 503 and result.json() == {'error': 'payment_provider_unavailable'}
    assert 'raw-card' not in result.text and 'private details' not in result.text
    assert await grant_count(api, second) == 0
    api.toss.raw_error = False
    api.toss.oversized = True
    result = await confirm(api, second)
    assert result.status_code == 503 and await grant_count(api, second) == 0
    api.toss.oversized = False
    # An unclassified 400 is ambiguous, not permission to replay the write.
    assert (await confirm(api, second)).status_code == 503
    api.toss.paid(second)
    assert (await confirm(api, second)).json()['order']['status'] == 'paid'
    posts = [r for r in api.toss.calls if r.url.path == '/v1/payments/confirm'
             and json.loads(r.content)['orderId'] == second['id']]
    assert len(posts) == 1
    assert posts[0].headers['idempotency-key'] == 'allowmark-confirm-' + second['id']


async def test_webhook_never_trusts_body_duplicate_reverse_and_partial_refund(payments):
    api = payments
    value = await order(api)
    unrelated = uuid4()
    await api.pool.execute('''INSERT INTO benefit_grants(id,user_id,source,tier,starts_at,expires_at,created_at)
        VALUES($1,$2,'admin','pro',$3,$4,$3)''', unrelated, api.payer, at(api.now[0]), at(api.now[0] + 86400000))
    assert (await notify(api, value, claimed='DONE')).status_code == 200
    assert await grant_count(api, value) == 0  # Server currently says IN_PROGRESS.
    api.toss.paid(value)
    assert (await notify(api, value, claimed='CANCELED')).status_code == 200
    assert await grant_count(api, value) == 1
    api.toss.canceled(value, partial=True)
    assert (await notify(api, value)).status_code == 200
    result = (await api.client.get(BASE + '/orders/' + value['id'])).json()['order']
    assert result['status'] == 'canceled' and result['cancellationType'] == 'partial'
    row = await api.pool.fetchrow("SELECT revoked_at FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])
    assert row['revoked_at'] is not None
    assert await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE user_id=$1 AND source='signup_coupon' AND revoked_at IS NULL", api.payer) == 1
    assert await api.pool.fetchval('SELECT revoked_at FROM benefit_grants WHERE id=$1', unrelated) is None
    api.toss.paid(value)
    api.toss.orders[value['id']]['balanceAmount'] = value['amount']
    assert (await notify(api, value)).status_code == 200  # Even stale provider DONE cannot resurrect.
    assert (await api.client.get(BASE + '/orders/' + value['id'])).json()['order']['status'] == 'canceled'
    api.toss.canceled(value)
    assert (await notify(api, value)).status_code == 200
    assert (await api.client.get(BASE + '/orders/' + value['id'])).json()['order']['cancellationType'] == 'full'
    assert await grant_count(api, value) == 1


async def test_concurrent_confirm_and_stale_done_after_cancellation(payments):
    api = payments
    # Other requests may legitimately own transactions while this one does I/O;
    # use the explicit NOWAIT ownership assertion below instead of a global scan.
    api.toss.check_transactions = False
    value = await order(api)
    results = await asyncio.gather(confirm(api, value), confirm(api, value))
    assert all(r.status_code in (200, 503) for r in results)
    assert any(r.status_code == 200 for r in results)
    assert (await confirm(api, value)).status_code == 200
    assert len([r for r in api.toss.calls if r.url.path == '/v1/payments/confirm']) == 1
    assert await grant_count(api, value) == 1
    other = await order(api)
    api.toss.paid(other)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    stale = asyncio.create_task(notify(api, other))
    try:
        await asyncio.wait_for(started.wait(), 2)
        # Network suspension must not retain either user or order DB locks.
        async with api.pool.acquire() as c:
            async with c.transaction():
                await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', api.payer)
                await c.fetchval('SELECT id FROM payment_orders WHERE id=$1 FOR UPDATE NOWAIT', UUID(other['id']))
        api.toss.canceled(other)
        assert (await notify(api, other)).status_code == 200
    finally:
        release.set()
    assert (await stale).status_code == 200
    assert (await api.client.get(BASE + '/orders/' + other['id'])).json()['order']['status'] == 'canceled'
    assert await grant_count(api, other) == 0


@pytest.mark.parametrize('source', ['webhook', 'worker', 'read', 'confirm'])
async def test_preapproval_snapshot_cannot_revoke_concurrent_confirmed_pass(payments, source):
    api = payments
    api.toss.check_transactions = False
    value = await order(api)
    # Bind the payment key without approving, so the owned GET also does I/O.
    assert (await notify(api, value)).status_code == 200
    assert api.toss.orders[value['id']]['status'] == 'IN_PROGRESS'
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    if source == 'webhook':
        operation = notify(api, value)
    elif source == 'worker':
        operation = api.app.state.web.payments.reconcile_batch()
    elif source == 'read':
        operation = api.client.get(BASE + '/orders/' + value['id'])
    else:
        operation = confirm(api, value)
    stale = asyncio.create_task(operation)
    try:
        # TossBoundary deep-copies IN_PROGRESS before setting started. The
        # provider itself never regresses: only this in-flight response is old.
        await asyncio.wait_for(started.wait(), 2)
        async with api.pool.acquire() as c:
            async with c.transaction():
                await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', api.payer)
                await c.fetchval('SELECT id FROM payment_orders WHERE id=$1 FOR UPDATE NOWAIT', UUID(value['id']))
        result = await confirm(api, value)
        assert result.status_code == 200, result.text
        paid = result.json()['order']
        assert paid['status'] == 'paid' and paid['benefitStatus'] == 'granted'
        grant = await api.pool.fetchrow("SELECT * FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])
        assert grant is not None and grant['revoked_at'] is None
        assert grant['starts_at'] <= at(api.now[0]) < grant['expires_at']
    finally:
        release.set()
        if not started.is_set():
            stale.cancel()
        outcome = await asyncio.gather(stale, return_exceptions=True)
    if source == 'worker':
        assert outcome == [None]
    else:
        assert not isinstance(outcome[0], BaseException)
        assert outcome[0].status_code == 200, outcome[0].text
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['provider_status'] == 'DONE' and row['benefit_status'] == 'granted'
    assert wire(row['paid_at']) == paid['paidAt'] and wire(row['expires_at']) == paid['expiresAt']
    after = await api.pool.fetchrow("SELECT * FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])
    assert after['id'] == grant['id'] and after['revoked_at'] is None
    assert api.toss.orders[value['id']]['status'] == 'DONE'
    result = await api.client.get(BASE + '/orders/' + value['id'])
    assert result.status_code == 200 and result.json()['order'] == paid
    assert await grant_count(api, value) == 1
    assert await api.pool.fetchval("SELECT revoked_at FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id']) is None
    assert len([r for r in api.toss.calls if r.url.path == '/v1/payments/confirm']) == 1


@pytest.mark.parametrize(('role', 'proof', 'read'), [('agent', True, 403), ('manager', True, 200), ('admin', False, 403)])
async def test_admin_role_and_mfa_proof_denials(payments, role, proof, read):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    await principal(api, 'operator', role, proof=proof)
    before = len(api.toss.calls)
    result = await api.client.get(ADMIN)
    assert result.status_code == read, result.text
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 403
    assert len(api.toss.calls) == before


async def test_admin_full_cancel_timeout_idempotency_audit_and_self_policy(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    uid, _, _ = await principal(api, 'operator', 'admin')
    listing = await api.client.get(ADMIN)
    assert listing.status_code == 200, listing.text
    assert listing.json()['orders'][0]['userId'] == str(api.payer)
    body = {'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())}
    api.toss.timeout_cancel = True
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)
    assert result.status_code == 200, result.text
    assert result.json()['order']['status'] == 'canceled' and result.json()['order']['cancellationType'] == 'full'
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1
    replay = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)
    assert replay.json() == result.json()
    changed = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={**body, 'reason': 'Different reason'})
    assert changed.status_code == 409
    audits = await api.pool.fetch('SELECT action,reason FROM web_admin_audit WHERE actor_id=$1 ORDER BY id', uid)
    assert [r['action'] for r in audits] == ['payment_orders', 'payment_cancel', 'payment_cancel']
    assert all('Reviewed refund' != r['reason'] for r in audits)
    assert await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE reference=$1 AND revoked_at IS NOT NULL", value['id']) == 1
    own = await order(api)
    result = await api.client.post(ADMIN + '/' + own['id'] + '/cancel', json={'reason': 'Own refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 403 and result.json()['error'] == 'self_refund_forbidden'


async def test_admin_rechecks_role_after_query_before_irreversible_call(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    uid, _, _ = await principal(api, 'operator', 'admin')

    async def demote():
        await api.pool.execute("UPDATE support_operators SET role='manager' WHERE user_id=$1", uid)

    api.toss.on_get = demote
    before = len([r for r in api.toss.calls if r.method == 'POST'])
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 403
    assert len([r for r in api.toss.calls if r.method == 'POST']) == before
    assert api.toss.orders[value['id']]['status'] == 'DONE'


async def test_audit_failure_rolls_back_cancel_intent_before_provider(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    await principal(api, 'operator', 'admin')
    await api.pool.execute('''CREATE FUNCTION deny_payment_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action='payment_cancel' THEN RAISE EXCEPTION 'audit denied'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER deny_payment_audit BEFORE INSERT ON web_admin_audit FOR EACH ROW EXECUTE FUNCTION deny_payment_audit()''')
    before = len(api.toss.calls)
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 503 and result.json() == {'error': 'service_unavailable'}
    assert len(api.toss.calls) == before
    assert not await api.pool.fetchval('SELECT cancel_requested FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert await api.pool.fetchval('SELECT count(*) FROM payment_cancellations') == 0


async def test_withdrawal_erases_identity_but_preserves_financial_fact_even_during_webhook(payments):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    pending = asyncio.create_task(notify(api, value))
    try:
        await asyncio.wait_for(started.wait(), 2)
        assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    finally:
        release.set()
    assert (await pending).status_code == 200
    assert await api.pool.fetchval('SELECT count(*) FROM payment_orders WHERE user_id=$1', api.payer) == 0
    assert await api.pool.fetchval('SELECT count(*) FROM payment_cancellations') == 0
    assert await api.pool.fetchval('SELECT count(*) FROM benefit_grants WHERE user_id=$1', api.payer) == 0
    retained = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
    assert retained['status'] == 'paid' and retained['paid_at'] == at(api.now[0])
    assert retained['payment_key'] == api.toss.orders[value['id']]['paymentKey']
    assert not {'user_id', 'actor_id', 'customer_key', 'reason_hash'} & set(retained.keys())
    calls = len(api.toss.calls)
    assert (await notify(api, value)).status_code == 200
    assert len(api.toss.calls) == calls + 1  # Financial reconciliation survives identity erasure.
    assert api.toss.calls[-1].method == 'GET'
    api.toss.canceled(value)
    await api.app.state.web.payments.reconcile_batch()
    assert await api.pool.fetchval('SELECT cancellation_type FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id'])) == 'full'
    assert await grant_count(api, value) == 0


@pytest.mark.parametrize('source', ['webhook', 'worker'])
async def test_preapproval_snapshot_after_confirm_and_withdrawal_keeps_detached_financial_approval(payments, source):
    api = payments
    api.toss.check_transactions = False
    value = await order(api)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    operation = notify(api, value) if source == 'webhook' else api.app.state.web.payments.reconcile_batch()
    stale = asyncio.create_task(operation)
    try:
        await asyncio.wait_for(started.wait(), 2)
        result = await confirm(api, value)
        assert result.status_code == 200 and result.json()['order']['benefitStatus'] == 'granted'
        assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
        retained = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
        assert retained['status'] == 'paid' and retained['provider_status'] == 'DONE'
    finally:
        release.set()
        if not started.is_set():
            stale.cancel()
        outcome = await asyncio.gather(stale, return_exceptions=True)
    if source == 'worker':
        assert outcome == [None]
    else:
        assert not isinstance(outcome[0], BaseException)
        assert outcome[0].status_code == 200, outcome[0].text
    after = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
    assert after['status'] == 'paid' and after['provider_status'] == 'DONE'
    assert after['paid_at'] == retained['paid_at'] and after['expires_at'] == retained['expires_at']
    assert not {'user_id', 'actor_id', 'customer_key', 'reason_hash'} & set(after.keys())
    assert await api.pool.fetchval('SELECT count(*) FROM users WHERE id=$1', api.payer) == 0
    assert await api.pool.fetchval('SELECT count(*) FROM payment_orders WHERE id=$1', UUID(value['id'])) == 0
    assert await grant_count(api, value) == 0
    # A later authenticated provider notification still updates this ledger.
    api.toss.canceled(value)
    assert (await notify(api, value)).status_code == 200
    after = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
    assert after['status'] == 'canceled' and after['cancellation_type'] == 'full'
    assert after['paid_at'] == retained['paid_at'] and after['expires_at'] == retained['expires_at']
    assert await grant_count(api, value) == 0


async def test_webhook_signature_raw_bytes_age_rotation_and_security_key_failclosed(payments):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    for options in ({'headers': {'tosspayments-webhook-signature': ''}},
                    {'headers': {'tosspayments-webhook-signature': 'v1:not-base64'}},
                    {'headers': {'tosspayments-webhook-transmission-time': 'not-a-time'}},
                    {'tamper': True}, {'skew': -301}, {'skew': 301}):
        result = await notify(api, value, **options)
        assert result.status_code == 401, result.text
        assert result.json() == {'error': 'payment_webhook_signature_invalid'}
    assert not api.toss.calls and await grant_count(api, value) == 0
    assert (await notify(api, value, multiple=True)).status_code == 200
    assert await grant_count(api, value) == 1
    api.app.state.web.payments = Payments(api.app.state.web, {**CONFIG, 'security_key': None}, httpx.MockTransport(api.toss))
    before = len(api.toss.calls)
    result = await notify(api, value)
    assert result.status_code == 503 and result.json() == {'error': 'payment_webhook_unavailable'}
    assert len(api.toss.calls) == before
    assert (await api.client.get(BASE + '/payments')).json()['available'] is False


@pytest.mark.parametrize('status', [409, 500])
async def test_uncertain_status_grants_only_after_authoritative_query(payments, status):
    api = payments
    value = await order(api)
    api.toss.uncertain_status = status
    result = await confirm(api, value)
    assert result.status_code == 200, result.text
    assert [r.method for r in api.toss.calls] == ['GET', 'POST', 'GET']
    assert result.json()['order']['status'] == 'paid' and await grant_count(api, value) == 1


async def test_late_reconciliation_never_blindly_confirms_or_expires_pending_order(payments):
    api = payments
    value = await order(api)
    api.toss.raw_error = True
    assert (await confirm(api, value)).status_code == 503
    api.toss.raw_error = False
    api.toss.paid(value)
    api.now[0] += 31 * 60000
    await reauth(api)
    # Authoritative DONE can be reconciled even beyond the 30-minute window.
    assert (await confirm(api, value)).json()['order']['status'] == 'paid'
    assert len([r for r in api.toss.calls if r.method == 'POST']) == 1
    second = await order(api)
    api.now[0] += 31 * 60000
    await login(api, 'payer')  # The original one-hour access cookie has expired.
    await reauth(api)
    count = len([r for r in api.toss.calls if r.method == 'POST'])
    result = await confirm(api, second)
    assert result.status_code == 409 and result.json()['error'] == 'payment_confirmation_expired'
    assert len([r for r in api.toss.calls if r.method == 'POST']) == count
    assert (await api.client.get(BASE + '/orders/' + second['id'])).json()['order']['status'] == 'pending'
    api.toss.orders[second['id']]['status'] = 'EXPIRED'
    assert (await api.client.get(BASE + '/orders/' + second['id'])).json()['order']['status'] == 'failed'
    assert await grant_count(api, second) == 0


async def test_bounded_histories_and_confirm_missing_required_key(payments):
    api = payments
    first = await order(api)
    result = await api.client.post(BASE + '/confirm', json={'orderId': first['id'], 'amount': first['amount']})
    assert result.status_code == 400 and not api.toss.calls
    await api.pool.executemany('''INSERT INTO payment_orders
        (id,user_id,request_key,tier,cycle,amount,catalog_version,credential_id,customer_key,created_at)
        SELECT $1,user_id,$2,tier,cycle,amount,catalog_version,credential_id,$3,created_at
        FROM payment_orders WHERE id=$4''', [(uuid4(), uuid4(), uuid4(), UUID(first['id'])) for _ in range(51)])
    assert len((await api.client.get(BASE + '/payments')).json()['orders']) == 50
    await principal(api, 'manager', 'manager')
    result = await api.client.get(ADMIN)
    assert result.status_code == 200 and len(result.json()['orders']) == 50
    assert all(value['userId'] == str(api.payer) for value in result.json()['orders'])


async def test_cancel_post_network_role_loss_is_denied_and_webhook_reconciles(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    uid, _, _ = await principal(api, 'operator', 'admin')

    async def demote():
        await api.pool.execute("UPDATE support_operators SET role='manager' WHERE user_id=$1", uid)

    api.toss.on_cancel = demote
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 403
    assert api.toss.orders[value['id']]['status'] == 'CANCELED'
    # Irreversible financial truth is projected before the now-denied response,
    # not left stale until a future webhook that might never arrive.
    assert await api.pool.fetchval('SELECT status FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'canceled'
    assert await api.pool.fetchval("SELECT revoked_at FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id']) is not None
    assert (await notify(api, value)).status_code == 200


@pytest.mark.parametrize(('change', 'expected'), [
    ('custody', 200), ('legal', 403), ('terms', 403), ('disabled', 401), ('proof', 403), ('session', 401)])
async def test_done_survives_post_approval_eligibility_loss_and_admin_can_refund(payments, change, expected):
    api = payments
    _, operator_cookies, _ = await principal(api, 'operator', 'admin')
    api.client.cookies.clear()
    api.client.cookies.update(api.payer_cookies)
    await reauth(api)
    value = await order(api)

    async def revoke_eligibility():
        # Runs after PG approved the charge, before the confirm HTTP response.
        if change in ('custody', 'legal'):
            setattr(api.app.state.web, change, False)
        elif change == 'terms':
            await api.pool.execute("UPDATE web_credentials SET terms_version='old' WHERE user_id=$1", api.payer)
        elif change == 'disabled':
            await api.pool.execute('UPDATE users SET disabled=true WHERE id=$1', api.payer)
        elif change == 'proof':
            await api.pool.execute('''DELETE FROM web_proofs WHERE credential_hash IN
                (SELECT hash FROM sessions WHERE user_id=$1)''', api.payer)
        else:
            await api.pool.execute('DELETE FROM sessions WHERE user_id=$1', api.payer)

    api.toss.on_confirm = revoke_eligibility
    result = await confirm(api, value)
    assert result.status_code == expected, result.text
    if expected == 200:
        assert result.json()['order']['status'] == 'paid'
        assert result.json()['order']['benefitStatus'] == 'deferred'
    else:
        assert 'order' not in result.json()  # Revoked callers get no private order response.
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['provider_status'] == 'DONE'
    assert row['provider_method'] == '카드' and row['benefit_status'] == 'deferred'
    assert row['paid_at'] == at(api.now[0]) and row['expires_at'] > row['paid_at']
    assert await grant_count(api, value) == 0
    assert len([r for r in api.toss.calls if r.url.path == '/v1/payments/confirm']) == 1
    # Management consent=False is deliberate: closed legal/custody and disabled
    # target users must not prevent a different, properly authorized admin refund.
    api.client.cookies.clear()
    api.client.cookies.update(operator_cookies)
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Approved but unusable pass', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200, result.text
    canceled = result.json()['order']
    assert canceled['status'] == 'canceled' and canceled['benefitStatus'] == 'revoked'
    assert canceled['paidAt'] == wire(row['paid_at']) and canceled['expiresAt'] == wire(row['expires_at'])
    assert await grant_count(api, value) == 0
    assert api.toss.orders[value['id']]['status'] == 'CANCELED'
    assert await api.pool.fetchval("SELECT count(*) FROM web_admin_audit WHERE action='payment_cancel' AND target_id=$1", api.payer) == 2


async def test_deferred_approval_activates_only_when_usable_without_restarting_period(payments):
    api = payments
    value = await order(api)

    async def close_custody():
        api.app.state.web.custody = False

    api.toss.on_confirm = close_custody
    result = await confirm(api, value)
    assert result.status_code == 200 and result.json()['order']['benefitStatus'] == 'deferred'
    original = result.json()['order']
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 0
    api.now[0] += 86400000
    api.app.state.web.custody = True
    assert (await notify(api, value)).status_code == 200
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['benefit_status'] == 'granted'
    assert wire(row['paid_at']) == original['paidAt'] and wire(row['expires_at']) == original['expiresAt']
    assert await grant_count(api, value) == 1
    grant = await api.pool.fetchrow("SELECT * FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id'])
    assert grant['starts_at'] == row['paid_at'] and grant['expires_at'] == row['expires_at']


async def test_successful_confirm_response_is_durable_when_followup_query_times_out(payments):
    api = payments
    value = await order(api)

    async def lose_reconciliation():
        api.toss.get_failures = 1

    api.toss.on_confirm = lose_reconciliation
    result = await confirm(api, value)
    assert result.status_code == 503 and result.json() == {'error': 'payment_provider_unavailable'}
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['paid_at'] is not None and row['benefit_status'] == 'deferred'
    assert await grant_count(api, value) == 0
    await principal(api, 'operator', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Ambiguous browser return', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200 and result.json()['order']['status'] == 'canceled'
    assert len([r for r in api.toss.calls if r.url.path == '/v1/payments/confirm']) == 1


async def test_admin_refunds_provider_done_even_if_local_order_is_unbound_pending(payments):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    assert await api.pool.fetchval('SELECT payment_key FROM payment_orders WHERE id=$1', UUID(value['id'])) is None
    await principal(api, 'operator', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Provider approved, client disconnected', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200, result.text
    assert result.json()['order']['status'] == 'canceled' and result.json()['order']['paidAt'] is not None
    assert await grant_count(api, value) == 0
    assert [r.method for r in api.toss.calls] == ['GET', 'POST', 'GET']


@pytest.mark.parametrize('method', ['가상계좌', '계좌이체', '휴대폰', 'CARD', None, {}])
async def test_unsupported_done_preserves_approval_but_never_grants_or_claims_refund_support(payments, method):
    api = payments
    value = await order(api)
    api.toss.paid(value)['method'] = method
    result = await confirm(api, value)
    assert result.status_code == 200, result.text
    assert result.json()['order']['status'] == 'paid' and result.json()['order']['benefitStatus'] == 'unsupported'
    assert result.json()['order']['paidAt'] is not None
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 0
    assert not any(r.method == 'POST' for r in api.toss.calls)
    await principal(api, 'operator', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Unsupported payment needs merchant review', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 409 and result.json()['error'] == 'payment_method_unsupported'
    assert not any(r.url.path.endswith('/cancel') for r in api.toss.calls)
    assert await api.pool.fetchval('SELECT provider_method FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'unsupported'


async def test_official_easy_payment_method_can_grant(payments):
    api = payments
    value = await order(api)
    api.toss.orders[value['id']]['method'] = '간편결제'
    result = await confirm(api, value)
    assert result.status_code == 200 and result.json()['order']['benefitStatus'] == 'granted'
    assert await grant_count(api, value) == 1


@pytest.mark.parametrize('status', ['WAITING_FOR_DEPOSIT', 'IN_PROGRESS', 'READY', 'ABORTED', 'EXPIRED'])
async def test_approval_withdrawal_revokes_existing_pass_and_later_done_cannot_resurrect(payments, status):
    api = payments
    value = await order(api)
    paid = (await confirm(api, value)).json()['order']
    approved = api.toss.orders[value['id']]['approvedAt']
    api.toss.orders[value['id']].update(status=status, approvedAt=None)
    assert (await notify(api, value)).status_code == 200
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'failed' and row['provider_status'] == status and row['benefit_status'] == 'revoked'
    assert wire(row['paid_at']) == paid['paidAt'] and wire(row['expires_at']) == paid['expiresAt']
    assert await api.pool.fetchval("SELECT revoked_at FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id']) is not None
    assert await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE source='signup_coupon' AND user_id=$1 AND revoked_at IS NULL", api.payer) == 1
    api.toss.orders[value['id']].update(status='DONE', approvedAt=approved)
    assert (await notify(api, value)).status_code == 200
    result = (await api.client.get(BASE + '/orders/' + value['id'])).json()['order']
    assert result['status'] == 'failed' and result['benefitStatus'] == 'revoked'
    assert await grant_count(api, value) == 1  # The one historical grant stays revoked.
    assert await api.pool.fetchval("SELECT revoked_at FROM benefit_grants WHERE source='web_payment' AND reference=$1", value['id']) is not None


async def test_fresh_postconfirm_nonapproval_is_not_mistaken_for_preapproval_snapshot(payments):
    api = payments
    value = await order(api)

    async def withdraw_before_followup_get():
        # Only GET is overridden. The POST response remains DONE and must be
        # committed before a genuinely later GET reports approval withdrawal.
        api.toss.override = {'status': 'IN_PROGRESS', 'approvedAt': None}

    api.toss.on_confirm = withdraw_before_followup_get
    result = await confirm(api, value)
    assert result.status_code == 503
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['paid_at'] is not None and row['expires_at'] is not None
    assert row['status'] == 'failed' and row['provider_status'] == 'IN_PROGRESS' and row['benefit_status'] == 'revoked'
    assert await grant_count(api, value) == 0
    api.toss.override = {}
    result = await api.client.get(BASE + '/orders/' + value['id'])
    assert result.status_code == 200
    assert result.json()['order']['status'] == 'failed' and result.json()['order']['benefitStatus'] == 'revoked'
    assert await grant_count(api, value) == 0


@pytest.mark.parametrize('minutes', [15, 29])
async def test_order_window_is_thirty_minutes_not_ten_minutes_from_creation(payments, minutes):
    api = payments
    value = await order(api)
    api.now[0] += minutes * 60000
    await reauth(api)
    result = await confirm(api, value)
    assert result.status_code == 200, result.text
    assert result.json()['order']['status'] == 'paid' and await grant_count(api, value) == 1
    assert len([r for r in api.toss.calls if r.url.path == '/v1/payments/confirm']) == 1


@pytest.mark.parametrize(('change', 'expected'), [('custody', 503), ('terms', 403), ('disabled', 401), ('proof', 403)])
async def test_eligibility_lost_during_initial_query_cannot_initiate_approval(payments, change, expected):
    api = payments
    value = await order(api)

    async def revoke_before_approval():
        if change == 'custody':
            api.app.state.web.custody = False
        elif change == 'terms':
            await api.pool.execute("UPDATE web_credentials SET terms_version='old' WHERE user_id=$1", api.payer)
        elif change == 'disabled':
            await api.pool.execute('UPDATE users SET disabled=true WHERE id=$1', api.payer)
        else:
            await api.pool.execute('DELETE FROM web_proofs')

    api.toss.on_get = revoke_before_approval
    result = await confirm(api, value)
    assert result.status_code == expected, result.text
    assert not any(r.method == 'POST' for r in api.toss.calls)
    assert await api.pool.fetchval('SELECT status FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'pending'
    assert await grant_count(api, value) == 0


async def test_webhook_provider_timeout_is_short_and_releases_all_resources(payments):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    before = asyncio.get_running_loop().time()
    try:
        result = await notify(api, value)
    finally:
        release.set()
    assert result.status_code == 503 and started.is_set()
    assert asyncio.get_running_loop().time() - before < 6
    assert api.app.state.web.payments.inflight == 0
    assert await grant_count(api, value) == 0
    async with api.pool.acquire() as c:
        async with c.transaction():
            await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', api.payer)
            await c.fetchval('SELECT id FROM payment_orders WHERE id=$1 FOR UPDATE NOWAIT', UUID(value['id']))
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 1


async def test_webhook_grant_timeout_rolls_back_activation_not_financial_approval(payments):
    api = payments
    api.toss.check_transactions = False  # This test deliberately owns a competing DB transaction.
    value = await order(api)
    api.toss.paid(value)
    async with api.pool.acquire() as c:
        async with c.transaction():
            # Blocks the real INSERT into benefit_grants, after the separate
            # financial transaction commits. A timed-out projection must end,
            # not continue in a detached task after a 503 response.
            await c.execute('LOCK TABLE benefit_grants IN ACCESS EXCLUSIVE MODE')
            before = asyncio.get_running_loop().time()
            result = await notify(api, value)
            assert result.status_code == 503, result.text
            assert asyncio.get_running_loop().time() - before < 6
            row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
            assert row['status'] == 'paid' and row['benefit_status'] == 'deferred'
    assert await grant_count(api, value) == 0
    assert api.app.state.web.payments.inflight == 0
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 1
    assert await api.pool.fetchval('SELECT benefit_status FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'granted'


async def test_canceled_webhook_does_not_continue_work_after_request_ends(payments):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    pending = asyncio.create_task(notify(api, value))
    try:
        await asyncio.wait_for(started.wait(), 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
    finally:
        release.set()
        if not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
    assert api.app.state.web.payments.inflight == 0
    assert await api.pool.fetchval('SELECT status FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'pending'
    assert await grant_count(api, value) == 0
    assert (await notify(api, value)).status_code == 200
    assert await grant_count(api, value) == 1


async def test_webhook_deadline_includes_incomplete_body_admission(payments):
    api = payments
    release, closed = asyncio.Event(), asyncio.Event()

    async def incomplete_body():
        try:
            yield b'{'
            await release.wait()
        finally:
            closed.set()

    before = asyncio.get_running_loop().time()
    try:
        result = await api.client.post(HOOK, content=incomplete_body(),
                                       headers={'Content-Type': 'application/json'})
    finally:
        release.set()
    assert result.status_code == 503
    assert result.json() == {'error': 'payment_reconciliation_unavailable'}
    assert asyncio.get_running_loop().time() - before < 9.5
    assert closed.is_set()
    assert api.app.state.web.payments.inflight == 0
    assert await api.pool.fetchval('SELECT count(*) FROM payment_orders') == 0


@pytest.mark.parametrize('missing', [True, False])
async def test_confirm_requires_authoritative_supported_method_even_after_get404(payments, missing):
    api = payments
    value = await order(api)
    api.toss.get_missing = missing
    api.toss.orders[value['id']]['method'] = None
    result = await confirm(api, value)
    assert result.status_code == 409 and result.json()['error'] == 'payment_method_unverified'
    assert [r.method for r in api.toss.calls] == ['GET']
    assert not await api.pool.fetchval('SELECT confirm_submitted FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert await grant_count(api, value) == 0
    api.toss.get_missing = False
    api.toss.orders[value['id']]['method'] = '카드'
    assert (await confirm(api, value)).status_code == 200


@pytest.mark.parametrize('from_confirm', [False, True])
async def test_virtual_account_predeposit_voids_without_bank_details_or_pass(payments, from_confirm):
    api = payments
    value = await order(api)
    if from_confirm:
        api.toss.confirm_waiting = True
    else:
        api.toss.orders[value['id']].update(status='WAITING_FOR_DEPOSIT', method='가상계좌')
    result = await confirm(api, value)
    assert result.status_code == 200, result.text
    assert result.json()['order']['status'] == 'canceled'
    assert result.json()['order']['paidAt'] is None
    assert await grant_count(api, value) == 0
    posts = [r for r in api.toss.calls if r.method == 'POST']
    assert len(posts) == (2 if from_confirm else 1)
    assert json.loads(posts[-1].content) == {'cancelReason': 'Allowmark unsupported virtual account before deposit'}
    assert await api.pool.fetchval('SELECT deposit_cancel_state FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'confirmed'
    assert (await notify(api, value)).status_code == 200
    await api.app.state.web.payments.reconcile_batch()
    assert len([r for r in api.toss.calls if r.method == 'POST']) == len(posts)


async def test_deposit_abort_ambiguity_is_get_only_across_restart_and_later_approval_never_grants(payments):
    api = payments
    value = await order(api)
    api.toss.orders[value['id']].update(status='WAITING_FOR_DEPOSIT', method='가상계좌')
    api.toss.cancel_ambiguous = True
    assert (await confirm(api, value)).status_code == 409
    assert await api.pool.fetchval('SELECT deposit_cancel_state FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'submitted'
    api.app.state.web.payments = Payments(api.app.state.web, CONFIG, httpx.MockTransport(api.toss))
    assert (await notify(api, value)).status_code == 200
    await api.app.state.web.payments.reconcile_batch()
    assert (await confirm(api, value)).status_code == 409
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1
    api.toss.paid(value)  # Deposit won the race; do not invent a bank refund.
    assert (await notify(api, value)).status_code == 200
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['benefit_status'] == 'unsupported'
    assert await grant_count(api, value) == 0
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1


async def test_deposit_wins_abort_race_explicit_rejection_preserves_unsupported_approval(payments):
    api = payments
    value = await order(api)
    api.toss.orders[value['id']].update(status='WAITING_FOR_DEPOSIT', method='가상계좌')

    async def deposit():
        api.toss.paid(value)

    api.toss.before_cancel = deposit
    api.toss.cancel_error = (403, 'NOT_CANCELABLE_PAYMENT')
    result = await confirm(api, value)
    assert result.status_code == 200 and result.json()['order']['benefitStatus'] == 'unsupported'
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['paid_at'] is not None and row['deposit_cancel_state'] == 'rejected'
    assert row['cancellation_type'] is None and await grant_count(api, value) == 0


@pytest.mark.parametrize('error', [(403, 'NOT_CANCELABLE_PAYMENT'), (400, 'INVALID_REFUNDABLE_AMOUNT')])
async def test_definitive_cancel_rejection_unpins_intent_and_new_admin_can_retry_new_operation(payments, error):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    await principal(api, 'operator', 'admin')
    body = {'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())}
    api.toss.cancel_error = error
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)
    assert result.status_code == 409 and result.json() == {'error': 'payment_cancel_rejected'}
    assert not await api.pool.fetchval('SELECT cancel_requested FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert await api.pool.fetchval('SELECT state FROM payment_cancellations WHERE order_id=$1', UUID(value['id'])) == 'rejected'
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)).status_code == 409
    api.toss.cancel_error = None
    await principal(api, 'replacement', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Independently reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200 and result.json()['order']['cancellationType'] == 'full'
    states = await api.pool.fetch('SELECT state FROM payment_cancellations WHERE order_id=$1 ORDER BY created_at', UUID(value['id']))
    assert [r['state'] for r in states] == ['rejected', 'confirmed']
    posts = [r for r in api.toss.calls if r.url.path.endswith('/cancel')]
    assert len(posts) == 2 and posts[0].content == posts[1].content
    assert posts[0].headers['idempotency-key'] != posts[1].headers['idempotency-key']


@pytest.mark.parametrize('error', [None, (400, 'ALREADY_CANCELED_PAYMENT'), (409, 'CONFLICT'), (500, 'INTERNAL_ERROR')])
async def test_ambiguous_cancel_never_reposts_even_with_different_admin_and_key(payments, error):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    await principal(api, 'operator', 'admin')
    api.toss.cancel_error, api.toss.cancel_ambiguous = error, error is None
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 503
    assert await api.pool.fetchval('SELECT cancel_requested FROM payment_orders WHERE id=$1', UUID(value['id']))
    api.app.state.web.payments = Payments(api.app.state.web, CONFIG, httpx.MockTransport(api.toss))
    await principal(api, 'replacement', 'admin')
    body = {'reason': 'Reconcile previous operation', 'idempotencyKey': str(uuid4())}
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)).status_code == 503
    # A recovery alias binds the second administrator's body as well.
    before = len(api.toss.calls)
    changed = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={**body, 'reason': 'Changed recovery reason'})
    assert changed.status_code == 409 and changed.json()['error'] == 'idempotency_conflict'
    assert len(api.toss.calls) == before
    await api.app.state.web.payments.reconcile_batch()
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1
    api.toss.canceled(value)
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json=body)
    assert result.status_code == 200 and result.json()['order']['cancellationType'] == 'full'
    assert await api.pool.fetchval('SELECT state FROM payment_cancellations WHERE order_id=$1', UUID(value['id'])) == 'confirmed'


async def test_pending_operation_can_be_taken_over_after_original_admin_loses_role(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    uid, _, _ = await principal(api, 'operator', 'admin')

    async def demote():
        await api.pool.execute("UPDATE support_operators SET role='manager' WHERE user_id=$1", uid)

    api.toss.on_get = demote
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})).status_code == 403
    original = await api.pool.fetchrow('SELECT * FROM payment_cancellations WHERE order_id=$1', UUID(value['id']))
    assert original['state'] == 'pending'
    await principal(api, 'replacement', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Recovery after role loss', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200
    assert await api.pool.fetchval('SELECT id FROM payment_cancellations WHERE order_id=$1', UUID(value['id'])) == original['id']
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1


async def test_full_remaining_card_balance_after_external_partial_refund(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    api.toss.canceled(value, partial=True)
    assert (await notify(api, value)).status_code == 200
    await principal(api, 'operator', 'admin')
    result = await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Cancel remaining balance', 'idempotencyKey': str(uuid4())})
    assert result.status_code == 200 and result.json()['order']['cancellationType'] == 'full'
    posted = next(r for r in api.toss.calls if r.url.path.endswith('/cancel'))
    assert json.loads(posted.content)['refundableAmount'] == value['amount'] - 1
    assert 'cancelAmount' not in json.loads(posted.content)
    assert await grant_count(api, value) == 1
    assert await api.pool.fetchval('SELECT revoked_at FROM benefit_grants WHERE reference=$1', value['id']) is not None


async def test_bounded_reconciliation_fairly_finds_unbound_orders_without_confirming(payments):
    api = payments
    first, second = await order(api), await order(api)
    api.toss.paid(first)
    api.toss.paid(second)
    adapter = api.app.state.web.payments
    await adapter.reconcile_batch(limit=1)
    assert len(api.toss.calls) == 1
    await adapter.reconcile_batch(limit=1)
    assert len(api.toss.calls) == 2 and all(r.method == 'GET' for r in api.toss.calls)
    assert await grant_count(api, first) == await grant_count(api, second) == 1
    api.toss.canceled(first)
    await adapter.reconcile_batch()
    assert await api.pool.fetchval('SELECT status FROM payment_orders WHERE id=$1', UUID(first['id'])) == 'canceled'
    assert await api.pool.fetchval('SELECT revoked_at FROM benefit_grants WHERE reference=$1', first['id']) is not None


async def test_production_lifespan_starts_reconciler_and_stops_inflight_get_before_pool_close(payments, db):
    api = payments
    value = await order(api)
    api.toss.paid(value)
    app = await production_app({'DATABASE_URL': db[1], 'PSEUDONYM_KEY': 'x' * 32,
        'QUOTADOCK_PAYMENT_MODE': 'test', 'QUOTADOCK_TOSS_CLIENT_KEY': CONFIG['client_key'],
        'QUOTADOCK_TOSS_SECRET_KEY': CONFIG['secret_key'], 'QUOTADOCK_TOSS_SECURITY_KEY': CONFIG['security_key']})
    adapter = app.state.web.payments
    adapter.transport = httpx.MockTransport(api.toss)
    started, release = asyncio.Event(), asyncio.Event()
    api.toss.hold = (started, release)
    try:
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(started.wait(), 2)
            assert adapter.worker is not None and not adapter.worker.done()
            async with api.pool.acquire() as c:
                async with c.transaction():
                    await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT', api.payer)
                    await c.fetchval('SELECT id FROM payment_orders WHERE id=$1 FOR UPDATE NOWAIT', UUID(value['id']))
    finally:
        release.set()
    assert adapter.worker is None and adapter.inflight == 0 and adapter.stopping.is_set()
    assert await api.pool.fetchval('SELECT status FROM payment_orders WHERE id=$1', UUID(value['id'])) == 'pending'
    assert not any(r.method == 'POST' for r in api.toss.calls)


async def test_withdrawal_during_confirm_retains_approval_without_recreating_identity(payments, db):
    api = payments
    value = await order(api)

    async def withdraw():
        assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204

    api.toss.on_confirm = withdraw
    result = await confirm(api, value)
    assert result.status_code == 401
    row = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
    assert row['status'] == 'paid' and row['paid_at'] == at(api.now[0])
    assert row['confirm_submitted'] and row['payment_key'] == api.toss.orders[value['id']]['paymentKey']
    assert not await api.pool.fetchval('SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)', api.payer)
    assert await grant_count(api, value) == 0
    await migrate(db[1])
    await migrate(db[1])
    assert await api.pool.fetchval('SELECT amount FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id'])) == value['amount']


async def test_withdrawn_predeposit_account_is_voided_by_reconciler_without_identity_or_grant(payments):
    api = payments
    value = await order(api)
    api.toss.orders[value['id']].update(status='WAITING_FOR_DEPOSIT', method='가상계좌')
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    await api.app.state.web.payments.reconcile_batch()
    row = await api.pool.fetchrow('SELECT * FROM payment_withdrawal_records WHERE order_id=$1', UUID(value['id']))
    assert row['status'] == 'canceled' and row['deposit_cancel_state'] == 'confirmed'
    assert row['paid_at'] is None and await grant_count(api, value) == 0
    assert [r.method for r in api.toss.calls] == ['GET', 'POST', 'GET']


async def test_operator_withdrawal_cannot_erase_an_ambiguous_cancellation_operation(payments):
    api = payments
    value = await order(api)
    assert (await confirm(api, value)).status_code == 200
    original, original_cookies, _ = await principal(api, 'operator', 'admin')
    api.toss.cancel_ambiguous = True
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reviewed refund', 'idempotencyKey': str(uuid4())})).status_code == 503
    _, replacement_cookies, _ = await principal(api, 'replacement', 'admin')
    api.client.cookies.clear()
    api.client.cookies.update(original_cookies)
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    operation = await api.pool.fetchrow('SELECT * FROM payment_cancellations WHERE order_id=$1', UUID(value['id']))
    assert operation['actor_id'] is None and operation['state'] == 'submitted'
    assert not await api.pool.fetchval('SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)', original)
    api.client.cookies.clear()
    api.client.cookies.update(replacement_cookies)
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reconcile withdrawn operator request', 'idempotencyKey': str(uuid4())})).status_code == 503
    assert len([r for r in api.toss.calls if r.url.path.endswith('/cancel')]) == 1


async def test_rejected_cancel_no_longer_prevents_deferred_benefit_recovery(payments):
    api = payments
    value = await order(api)

    async def close_custody():
        api.app.state.web.custody = False

    api.toss.on_confirm = close_custody
    result = await confirm(api, value)
    assert result.status_code == 200 and result.json()['order']['benefitStatus'] == 'deferred'
    await principal(api, 'operator', 'admin')
    api.toss.cancel_error = (403, 'NOT_CANCELABLE_PAYMENT')
    assert (await api.client.post(ADMIN + '/' + value['id'] + '/cancel', json={
        'reason': 'Reviewed unusable pass', 'idempotencyKey': str(uuid4())})).status_code == 409
    api.app.state.web.custody = True
    await api.app.state.web.payments.reconcile_batch()
    assert await grant_count(api, value) == 1
    row = await api.pool.fetchrow('SELECT * FROM payment_orders WHERE id=$1', UUID(value['id']))
    assert row['benefit_status'] == 'granted' and wire(row['paid_at']) == result.json()['order']['paidAt']
    assert wire(row['expires_at']) == result.json()['order']['expiresAt']


@pytest.mark.parametrize('failure', ['timeout', 'mismatch'])
async def test_reconciler_isolates_one_bad_order_and_eventually_repairs_it(payments, failure):
    api = payments
    values = [await order(api), await order(api)]
    for value in values:
        api.toss.paid(value)
    if failure == 'timeout':
        api.toss.get_failures = 1
    else:
        api.toss.override = {'totalAmount': 1}

        async def clear_override():
            api.toss.override = {}

        api.toss.on_get = clear_override
    await api.app.state.web.payments.reconcile_batch()
    assert sum([await grant_count(api, value) for value in values]) == 1
    await api.app.state.web.payments.reconcile_batch()
    assert all([await grant_count(api, value) == 1 for value in values])
    assert all(r.method == 'GET' for r in api.toss.calls)


async def test_upgrade_fences_legacy_confirm_uncertainty_and_replay_keeps_new_defaults(payments, db):
    api = payments
    legacy = await order(api)
    # Recreate only the older schema's missing reservation column, in this
    # disposable PostgreSQL database. No target code or fake DB is substituted.
    await api.pool.execute('ALTER TABLE payment_orders DROP COLUMN confirm_submitted')
    await migrate(db[1])
    await migrate(db[1])
    await api.pool.expire_connections()  # The real schema upgrade requires fresh row-description caches.
    assert await api.pool.fetchval('SELECT confirm_submitted FROM payment_orders WHERE id=$1', UUID(legacy['id']))
    assert (await confirm(api, legacy)).status_code == 503
    assert not any(r.method == 'POST' for r in api.toss.calls)
    fresh = await order(api)
    assert not await api.pool.fetchval('SELECT confirm_submitted FROM payment_orders WHERE id=$1', UUID(fresh['id']))
    assert (await confirm(api, fresh)).status_code == 200
