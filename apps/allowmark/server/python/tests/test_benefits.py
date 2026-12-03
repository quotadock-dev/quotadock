"""Benefit contracts over real HTTP/PostgreSQL; isolated parent runner only.

SQL is fixture setup and persistence evidence, not mocked authorization. No
payment provider, Apple network, production database or host execution needed.
"""
import asyncio
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import asyncpg
import pytest

from quotadock import benefits
from quotadock.app import at, digest
from quotadock.migrate import migrate
from quotadock.subscriptions import Subscriptions
from quotadock.support import SupportError
from test_http import db
from test_subscriptions import apple, TRANSACTION
from test_web import web, register, reauth, login, connection
from test_web_admin import BASE, principal, cookies


BENEFITS = '/v2/web/billing'


def redeem_path(coupon):
    return BENEFITS + '/coupons/' + coupon + '/redeem'


def grant_body(**changes):
    return {'tier': 'plus', 'months': 1, 'reason': 'Reviewed support request',
            'idempotencyKey': str(uuid4()), **changes}


async def target(api):
    created = await register(api, 'target')
    uid = UUID(created['user']['id'])
    return uid, dict(api.client.cookies)


async def entitlement(api, uid):
    async with api.pool.acquire() as c:
        return await api.app.state.web.subscriptions.active(c, uid)


@pytest.mark.parametrize('start,months,expected', [
    # UTC calendar arithmetic would incorrectly land on Feb 28 15:30Z.
    ('2027-01-30T15:30:00+00:00', 1, '2027-02-27T15:30:00+00:00'),
    ('2028-01-30T15:30:00+00:00', 1, '2028-02-28T15:30:00+00:00'),
    ('2028-02-28T15:30:00+00:00', 12, '2029-02-27T15:30:00+00:00'),
    ('2027-01-30T15:30:00+00:00', 2, '2027-03-30T15:30:00+00:00'),
    # Jan 31 UTC is Feb 1 in Korea: clamp must use the Korean anchor.
    ('2027-01-31T15:30:00+00:00', 1, '2027-02-28T15:30:00+00:00'),
])
def test_calendar_month_kst_boundaries(start, months, expected):
    result = benefits.calendar_end(datetime.fromisoformat(start), months)
    assert result.tzinfo is not None
    assert result == datetime.fromisoformat(expected)


async def test_registration_issues_pending_once_even_when_closed_and_revoked(web, db):
    api = web
    api.app.state.web.custody = False
    uid, _ = await target(api)
    response = await api.client.get(BENEFITS)
    assert response.status_code == 200, response.text
    data = response.json()
    assert data['activationAvailable'] is False
    assert data['subscription']['tier'] == 'free'
    assert len(data['coupons']) == 1
    coupon = data['coupons'][0]
    assert coupon == {'id': coupon['id'], 'tier': 'plus', 'status': 'issued',
                      'startsAt': None, 'expiresAt': None, 'source': 'signup_coupon'}
    result = await api.client.post(redeem_path(coupon['id']), json={})
    assert result.status_code == 503, result.text
    async with api.pool.acquire() as c, c.transaction():
        await benefits.issue_welcome(c, uid, at(api.now[0]))
        await c.execute('UPDATE benefit_grants SET revoked_at=$2 WHERE user_id=$1', uid, at(api.now[0]))
        await benefits.issue_welcome(c, uid, at(api.now[0]))
        assert await c.fetchval('SELECT count(*) FROM benefit_grants WHERE user_id=$1', uid) == 1
        assert await c.fetchval('SELECT starts_at FROM benefit_grants WHERE user_id=$1', uid) is None
    await migrate(db[1])
    await migrate(db[1])
    assert (await api.client.get(BENEFITS)).json()['coupons'][0]['status'] == 'revoked'
    assert (await api.client.post(redeem_path(coupon['id']), json={})).status_code == 409


async def test_redeem_tenant_scope_atomic_retries_stable_period_and_exact_expiry(web):
    api = web
    api.now[0] = int(datetime(2027, 1, 30, 15, 30, tzinfo=timezone.utc).timestamp() * 1000)
    uid, saved = await target(api)
    listing = await api.client.get(BENEFITS)
    assert listing.status_code == 200, listing.text
    coupon = listing.json()['coupons'][0]['id']
    api.client.cookies.clear()
    await register(api, 'other')
    assert (await api.client.post(redeem_path(coupon), json={})).status_code == 404
    cookies(api, saved)
    results = await asyncio.gather(*(api.client.post(redeem_path(coupon), json={}) for _ in range(2)))
    assert [r.status_code for r in results] == [200, 200]
    assert results[0].json() == results[1].json()
    activated = results[0].json()['coupons'][0]
    assert activated['startsAt'] == '2027-01-30T15:30:00.000Z'
    assert activated['expiresAt'] == '2027-02-27T15:30:00.000Z'
    first = await entitlement(api, uid)
    assert first['tier'] == 'plus' and first['source'] == 'signup_coupon'
    assert first['periodId'] == 'benefit:' + coupon
    api.now[0] += 86400000
    assert (await entitlement(api, uid))['periodId'] == first['periodId']
    # Exact end is excluded, one millisecond before it is included.
    api.now[0] = int(datetime(2027, 2, 27, 15, 30, tzinfo=timezone.utc).timestamp() * 1000) - 1
    assert (await entitlement(api, uid))['tier'] == 'plus'
    api.now[0] += 1
    assert (await entitlement(api, uid)) == {'tier': 'free', 'periodId': None, 'expiresAt': None, 'source': 'none'}
    await login(api, 'target')
    after = await api.client.post(redeem_path(coupon), json={})
    assert after.status_code == 200, after.text
    assert after.json()['coupons'][0]['status'] == 'expired'
    assert after.json()['coupons'][0]['expiresAt'] == activated['expiresAt']


@pytest.mark.parametrize('role', ['agent', 'manager', 'admin'])
async def test_benefit_and_plan_role_matrix_and_fresh_authorization(web, role):
    api = web
    tid, _ = await target(api)
    actor, _, _ = await principal(api, 'operator', role)
    route = BASE + f'/users/{tid}/benefits'
    for path in (BASE + '/plans', route):
        result = await api.client.get(path)
        assert result.status_code == (403 if role == 'agent' else 200), result.text
    grant = await api.client.post(route, json=grant_body())
    assert grant.status_code == (200 if role == 'admin' else 403), grant.text
    coupon = await api.pool.fetchval("SELECT id FROM benefit_grants WHERE user_id=$1 AND source='signup_coupon'", tid)
    revoked = await api.client.post(route + f'/{coupon}/revoke', json={
        'reason': 'Welcome coupon revoked', 'idempotencyKey': str(uuid4())})
    assert revoked.status_code == (200 if role == 'admin' else 403), revoked.text
    update = {'monthlyPrice': 3990, 'annualPrice': 39900, 'enabled': False,
              'expectedVersion': 1, 'reason': 'New pricing policy'}
    result = await api.client.put(BASE + '/plans/plus', json=update)
    assert result.status_code == (200 if role == 'admin' else 403), result.text
    await api.pool.execute('UPDATE support_operators SET enabled=false WHERE user_id=$1', actor)
    for method, path, body in [('GET', route, None), ('GET', BASE + '/plans', None),
                               ('POST', route, grant_body()), ('PUT', BASE + '/plans/plus', update)]:
        result = await api.client.request(method, path, **({'json': body} if body is not None else {}))
        assert result.status_code == 403, result.text


async def test_admin_grant_atomic_idempotency_revoke_and_actual_source(web):
    api = web
    tid, _ = await target(api)
    actor, _, _ = await principal(api, 'operator', 'admin')
    route = BASE + f'/users/{tid}/benefits'
    body = grant_body(tier='pro', months=12)
    results = await asyncio.gather(*(api.client.post(route, json=body) for _ in range(2)))
    assert [r.status_code for r in results] == [200, 200]
    assert results[0].json() == results[1].json()
    grants = [r for r in results[0].json()['grants'] if r['source'] == 'admin']
    assert len(grants) == 1 and grants[0]['tier'] == 'pro'
    grant = grants[0]
    assert (await entitlement(api, tid))['periodId'] == 'benefit:' + grant['id']
    detail = await api.client.get(BASE + f'/users/{tid}')
    assert detail.json()['subscription']['source'] == 'admin'
    assert (await api.client.post(route, json={**body, 'months': 11})).status_code == 409
    assert (await api.client.post(BASE + f'/users/{actor}/benefits', json=grant_body())).status_code == 403
    assert (await api.client.post(BASE + f'/users/{actor}/benefits', json=body)).status_code == 403
    revoke = route + '/' + grant['id'] + '/revoke'
    request = {'reason': 'Grant no longer needed', 'idempotencyKey': str(uuid4())}
    revoked = await api.client.post(revoke, json=request)
    assert revoked.status_code == 200, revoked.text
    assert (await api.client.post(revoke, json=request)).json() == revoked.json()
    assert (await api.client.post(revoke, json={**request, 'reason': 'Changed reason'})).status_code == 409
    assert (await api.client.post(route, json=grant_body(idempotencyKey=request['idempotencyKey']))).status_code == 409
    assert (await api.client.post(revoke, json={**request, 'idempotencyKey': str(uuid4())})).status_code == 200
    assert (await entitlement(api, tid))['tier'] == 'free'
    async with api.pool.acquire() as c:
        assert await c.fetchval("SELECT count(*) FROM benefit_grants WHERE user_id=$1 AND source='admin'", tid) == 1
        assert await c.fetchval("SELECT count(*) FROM web_admin_audit WHERE target_id=$1 AND action='benefit_grant'", tid) == 1
        assert await c.fetchval("SELECT count(*) FROM web_admin_audit WHERE target_id=$1 AND action='benefit_revoke'", tid) == 1
    # Replaying a successful grant never creates or resurrects an entitlement.
    assert (await api.client.post(route, json=body)).json() == results[0].json()
    assert (await entitlement(api, tid))['tier'] == 'free'


@pytest.mark.parametrize('changes', [
    {'tier': 'free'}, {'tier': []}, {'months': 0}, {'months': 13}, {'months': True},
    {'months': 1.5}, {'reason': 'ab'}, {'reason': ' ' * 3}, {'reason': 'x' * 501},
    {'reason': 'bad\nreason'}, {'idempotencyKey': 'not-a-uuid'}, {'extra': True},
])
async def test_admin_grant_strict_validation_no_writes(web, changes):
    api = web
    tid, _ = await target(api)
    await principal(api, 'operator', 'admin')
    response = await api.client.post(BASE + f'/users/{tid}/benefits', json=grant_body(**changes))
    assert response.status_code == 400, response.text
    assert await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE source='admin'") == 0


async def test_disabled_target_missing_target_foreign_grant_and_recent_proof(web):
    api = web
    tid, _ = await target(api)
    actor, _, _ = await principal(api, 'operator', 'admin')
    route = BASE + f'/users/{tid}/benefits'
    await api.pool.execute('UPDATE users SET disabled=true WHERE id=$1', tid)
    assert (await api.client.post(route, json=grant_body())).status_code == 409
    assert (await api.client.post(BASE + f'/users/{uuid4()}/benefits', json=grant_body())).status_code == 404
    own_coupon = await api.pool.fetchval('SELECT id FROM benefit_grants WHERE user_id=$1', actor)
    assert (await api.client.post(route + f'/{own_coupon}/revoke', json={
        'reason': 'Foreign resource', 'idempotencyKey': str(uuid4())})).status_code == 404
    api.now[0] += 300000
    assert (await api.client.get(BASE + '/plans')).status_code == 403
    assert (await api.client.get(route)).status_code == 403
    assert (await api.client.post(route, json=grant_body())).status_code == 403


async def test_plan_policy_concurrent_version_conflict_and_existing_grants_unchanged(web):
    api = web
    tid, _ = await target(api)
    await principal(api, 'operator', 'admin')
    granted = await api.client.post(BASE + f'/users/{tid}/benefits', json=grant_body())
    assert granted.status_code == 200, granted.text
    before = await entitlement(api, tid)
    initial = await api.client.get(BASE + '/plans')
    assert initial.json()['plans'] == [
        {'tier': 'free', 'monthlyPrice': 0, 'annualPrice': 0, 'enabled': True, 'version': 1, 'accounts': 3, 'collectors': 1},
        {'tier': 'plus', 'monthlyPrice': 2990, 'annualPrice': 29900, 'enabled': True, 'version': 1, 'accounts': 10, 'collectors': 3},
        {'tier': 'pro', 'monthlyPrice': 5990, 'annualPrice': 59900, 'enabled': True, 'version': 1, 'accounts': 25, 'collectors': 5}]
    body = {'monthlyPrice': 4990, 'annualPrice': 49900, 'enabled': False,
            'expectedVersion': 1, 'reason': 'Reviewed pricing change'}
    results = await asyncio.gather(*(api.client.put(BASE + '/plans/plus', json=body) for _ in range(2)))
    assert sorted(r.status_code for r in results) == [200, 409]
    updated = next(r for r in results if r.status_code == 200).json()['plans'][1]
    assert updated == {'tier': 'plus', 'monthlyPrice': 4990, 'annualPrice': 49900,
                       'enabled': False, 'version': 2, 'accounts': 10, 'collectors': 3}
    assert await entitlement(api, tid) == before
    for change in ({'accounts': 100}, {'collectors': 100}, {'monthlyPrice': True},
                   {'annualPrice': -1}, {'enabled': 1}, {'reason': 'ab'}):
        assert (await api.client.put(BASE + '/plans/plus', json={**body, **change, 'expectedVersion': 2})).status_code == 400
    assert await api.pool.fetchval("SELECT count(*) FROM web_admin_audit WHERE action='plan_update'") == 1
    revision = await api.pool.fetchrow("SELECT version,monthly_price,annual_price,enabled,reason FROM benefit_plan_audit WHERE tier='plus'")
    assert dict(revision) == {'version': 2, 'monthly_price': 4990, 'annual_price': 49900,
                              'enabled': False, 'reason': 'Reviewed pricing change'}


async def test_benefit_audit_failure_rolls_back_grant_and_idempotency(web):
    api = web
    tid, _ = await target(api)
    await principal(api, 'operator', 'admin')
    await api.pool.execute("ALTER TABLE web_admin_audit ADD CONSTRAINT deny_grant CHECK(action!='benefit_grant') NOT VALID")
    response = await api.client.post(BASE + f'/users/{tid}/benefits', json=grant_body())
    assert response.status_code == 503, response.text
    assert await api.pool.fetchval("SELECT count(*) FROM benefit_grants WHERE source='admin'") == 0
    assert await api.pool.fetchval('SELECT count(*) FROM benefit_idempotency') == 0


async def test_highest_tier_then_expiry_across_apple_and_benefits_without_apple_config(web):
    api = web
    uid, _ = await target(api)
    now = at(api.now[0])
    async with api.pool.acquire() as c, c.transaction():
        # A long Plus grant never masks a shorter Pro grant.
        plus = await benefits.payment_grant(c, uid, uuid4(), 'plus', now, now + timedelta(days=300))
        pro = await benefits.payment_grant(c, uid, uuid4(), 'pro', now, now + timedelta(days=1))
        no_apple = Subscriptions(clock=lambda: api.now[0])
        assert not no_apple.available
        assert (await no_apple.active(c, uid))['periodId'] == 'benefit:' + pro['id']
        service = Subscriptions(apple(), clock=lambda: api.now[0])
        transaction = {**TRANSACTION, 'appAccountToken': str(uid), 'purchaseDate': api.now[0] - 1000,
                       'signedDate': api.now[0], 'expiresDate': api.now[0] + 2 * 86400000,
                       'productId': 'com.quotadock.app.pro.monthly'}
        await service.apply(c, uid, transaction)
        current = await service.active(c, uid)
        assert current['source'] == 'apple' and current['tier'] == 'pro'
        longer_pro = await benefits.payment_grant(c, uid, uuid4(), 'pro', now, now + timedelta(days=3))
        assert (await service.active(c, uid))['periodId'] == 'benefit:' + longer_pro['id']
        # Native period keys remain Apple-compatible if benefits are revoked.
        await c.execute('UPDATE benefit_grants SET revoked_at=$2 WHERE user_id=$1', uid, now)
        assert (await service.active(c, uid))['periodId'] == 'Sandbox:101'
        assert (await no_apple.active(c, uid))['tier'] == 'free'
        assert plus['source'] == 'web_payment'


async def test_payment_projection_idempotency_reversal_and_conflicting_owner(web):
    api = web
    uid, _ = await target(api)
    api.client.cookies.clear()
    other = UUID((await register(api, 'other'))['user']['id'])
    order, now = uuid4(), at(api.now[0])
    async with api.pool.acquire() as c, c.transaction():
        grant = await benefits.payment_grant(c, uid, order, 'pro', now, now + timedelta(days=30))
        assert await benefits.active(c, uid, now - timedelta(milliseconds=1)) is None
        assert (await benefits.active(c, uid, now))['periodId'] == 'benefit:' + grant['id']
        assert await benefits.payment_grant(c, uid, order, 'pro', now, now + timedelta(days=30)) == grant
        await benefits.revoke_payment(c, order, now)
        await benefits.revoke_payment(c, order, now + timedelta(seconds=1))
        retry = await benefits.payment_grant(c, uid, order, 'pro', now, now + timedelta(days=30))
        assert retry['id'] == grant['id'] and retry['status'] == 'revoked'
        with pytest.raises(SupportError) as error:
            await benefits.payment_grant(c, other, order, 'pro', now, now + timedelta(days=30))
        assert error.value.status == 409
        assert await c.fetchval("SELECT count(*) FROM benefit_grants WHERE source='web_payment'") == 1
        assert await benefits.active(c, uid, now) is None


async def test_paid_grants_require_refund_path_without_generic_revocation_side_effects(web):
    api = web
    tid, _ = await target(api)
    actor, _, _ = await principal(api, 'operator', 'admin')
    now = at(api.now[0])
    async with api.pool.acquire() as c, c.transaction():
        grant = await benefits.payment_grant(c, tid, uuid4(), 'pro', now, benefits.calendar_end(now, 1))
    request = {'reason': 'Must use payment refund', 'idempotencyKey': str(uuid4())}
    response = await api.client.post(BASE + f'/users/{tid}/benefits/{grant["id"]}/revoke', json=request)
    assert response.status_code == 409, response.text
    assert response.json() == {'error': 'payment_refund_required'}
    assert (await entitlement(api, tid))['tier'] == 'pro'
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT revoked_at FROM benefit_grants WHERE id=$1', UUID(grant['id'])) is None
        assert await c.fetchval("SELECT count(*) FROM web_admin_audit WHERE actor_id=$1 AND action='benefit_revoke'", actor) == 0
        assert await c.fetchval('SELECT count(*) FROM benefit_idempotency WHERE actor_id=$1', actor) == 0


async def test_revocation_and_expiry_preserve_over_limit_data_and_block_new_connections(web):
    api = web
    tid, saved = await target(api)
    actor, admin, _ = await principal(api, 'operator', 'admin')
    route = BASE + f'/users/{tid}/benefits'
    response = await api.client.post(route, json=grant_body())
    assert response.status_code == 200, response.text
    grant = next(r for r in response.json()['grants'] if r['source'] == 'admin')
    cookies(api, saved)
    created = [await connection(api, str(i)) for i in range(10)]
    assert (await api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': 'eleventh', 'key': 'synthetic', 'custodyConsent': True})).status_code == 409
    async with api.pool.acquire() as c:
        for _ in range(10):
            await c.execute("INSERT INTO accounts(id,user_id,provider) VALUES($1,$2,'codex')", uuid4(), tid)
        for i in range(3):
            await c.execute('INSERT INTO collectors(id,hash,user_id,account_ids,expires_at) VALUES($1,$2,$3,$4,$5)',
                            uuid4(), digest(f'collector-{i}'), tid, [], at(api.now[0] + 86400000))
    cookies(api, admin)
    revoked = await api.client.post(route + '/' + grant['id'] + '/revoke', json={
        'reason': 'Support grant removed', 'idempotencyKey': str(uuid4())})
    assert revoked.status_code == 200, revoked.text
    cookies(api, saved)
    assert len((await api.client.get('/v2/web/connections')).json()['connections']) == 10
    result = await api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': 'over free', 'key': 'synthetic', 'custodyConsent': True})
    assert result.status_code == 409 and result.json() == {'error': 'connection_limit'}, result.text
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM accounts WHERE user_id=$1', tid) == 10
        assert await c.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1', tid) == 3
        assert await c.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1', tid) == 10
        # Independently exercise expiry: no cleanup/deletion side effects.
        await benefits.payment_grant(c, tid, uuid4(), 'pro', at(api.now[0] - 10000), at(api.now[0]))
        assert await benefits.active(c, tid, at(api.now[0])) is None
        assert await c.fetchval('SELECT count(*) FROM accounts WHERE user_id=$1', tid) == 10
    assert len(created) == 10 and actor != tid


async def test_deletion_cascades_and_new_account_is_separately_eligible(web):
    api = web
    uid, _ = await target(api)
    old = await api.pool.fetchval('SELECT id FROM benefit_grants WHERE user_id=$1', uid)
    await reauth(api)
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    assert await api.pool.fetchval('SELECT count(*) FROM benefit_grants WHERE user_id=$1', uid) == 0
    assert await api.pool.fetchval('SELECT count(*) FROM benefit_idempotency WHERE target_id=$1', uid) == 0
    api.client.cookies.clear()
    new_uid, _ = await target(api)
    assert new_uid != uid
    listing = await api.client.get(BENEFITS)
    assert listing.status_code == 200, listing.text
    assert len(listing.json()['coupons']) == 1
    assert listing.json()['coupons'][0]['id'] != str(old)
    assert listing.json()['coupons'][0]['status'] == 'issued'


async def test_schema_rejects_invalid_interval_duplicate_campaign_and_invalid_tier(web):
    api = web
    uid, _ = await target(api)
    now = at(api.now[0])
    async with api.pool.acquire() as c:
        with pytest.raises(asyncpg.CheckViolationError):
            await c.execute("""INSERT INTO benefit_grants(id,user_id,source,tier,starts_at,expires_at,created_at)
                VALUES($1,$2,'admin','plus',$3,$3,$3)""", uuid4(), uid, now)
        with pytest.raises(asyncpg.CheckViolationError):
            await c.execute("""INSERT INTO benefit_grants(id,user_id,source,tier,created_at)
                VALUES($1,$2,'admin','pro',$3)""", uuid4(), uid, now)
        with pytest.raises(asyncpg.UniqueViolationError):
            await c.execute("""INSERT INTO benefit_grants(id,user_id,source,campaign,tier,created_at)
                VALUES($1,$2,'signup_coupon',$3,'plus',$4)""", uuid4(), uid, benefits.WELCOME_CAMPAIGN, now)
        with pytest.raises(asyncpg.CheckViolationError):
            await c.execute("""INSERT INTO benefit_grants(id,user_id,source,tier,starts_at,expires_at,created_at)
                VALUES($1,$2,'admin','free',$3,$4,$3)""", uuid4(), uid, now, now + timedelta(days=1))


async def test_billing_cookie_csrf_and_disabled_lifecycle_boundary(web):
    api = web
    assert (await api.client.get(BENEFITS)).status_code == 401
    assert (await api.client.post(redeem_path(str(uuid4())), json={})).status_code == 401
    uid, _ = await target(api)
    coupon = str(await api.pool.fetchval('SELECT id FROM benefit_grants WHERE user_id=$1', uid))
    assert (await api.client.post(redeem_path(coupon), headers={'Origin': 'https://evil.test'}, json={})).status_code == 403
    assert (await api.client.post(redeem_path(coupon), json={'userId': str(uid)})).status_code == 400
    assert (await api.client.get(BENEFITS + '?unknown=1')).status_code == 400
    assert await api.pool.fetchval('SELECT starts_at FROM benefit_grants WHERE id=$1', UUID(coupon)) is None
    await api.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    assert (await api.client.get(BENEFITS)).status_code == 401
    assert (await api.client.post(redeem_path(coupon), json={})).status_code == 401
    assert await api.pool.fetchval('SELECT starts_at FROM benefit_grants WHERE id=$1', UUID(coupon)) is None


@pytest.mark.parametrize('tier,limit', [('free', 3), ('pro', 25)])
async def test_actual_connection_limits_and_concurrent_last_slot(web, tier, limit):
    api = web
    tid, saved = await target(api)
    if tier == 'pro':
        await principal(api, 'operator', 'admin')
        grant = await api.client.post(BASE + f'/users/{tid}/benefits', json=grant_body(tier='pro'))
        assert grant.status_code == 200, grant.text
        cookies(api, saved)
    for i in range(limit - 1):
        await connection(api, str(i))
    results = await asyncio.gather(*(api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': 'last slot', 'key': 'synthetic', 'custodyConsent': True}) for _ in range(2)))
    assert sorted(r.status_code for r in results) == [200, 409]
    rejected = next(r for r in results if r.status_code == 409)
    assert rejected.json() == {'error': 'connection_limit'}
    assert await api.pool.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1', tid) == limit
