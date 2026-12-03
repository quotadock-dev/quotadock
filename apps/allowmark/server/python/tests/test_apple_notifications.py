"""SIWA revoke-only contract: real signatures, ASGI and disposable PostgreSQL.

No Apple requests/accounts; the injected public key represents a local issuer.
"""
import asyncio
import json
from types import SimpleNamespace
from uuid import uuid4

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
import jwt
import pytest
import pytest_asyncio

from quotadock.app import AppleKeys, AppleKeysUnavailable, at, create_app, digest
from quotadock.security import Security
from quotadock.server import production_app
from quotadock.worker import maintain
from test_http import account, auth, db, login
from test_security import otp
from test_security_http import enroll


ROUTE = '/v2/auth/apple/notifications'
PRIMARY = 'com.quotadock.primary'


@pytest_asyncio.fixture
async def notified(db):
    pool, _ = db
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = [1780000000123]
    app = create_app(pool=pool, audience='com.quotadock.app', notification_audience=PRIMARY,
                     pseudonym_key='test-secret-' * 4, key_resolver=private.public_key(),
                     clock=lambda: now[0], security=Security({'test': Fernet.generate_key()}, 'test'))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        yield SimpleNamespace(pool=pool, private=private, now=now, app=app, client=client)


def notification(api, kind='consent-revoked', subject='owner', **claims):
    payload = dict(iss='https://appleid.apple.com', aud=PRIMARY, iat=api.now[0] // 1000,
                   jti=str(uuid4()), events=dict(type=kind, sub=subject, event_time=api.now[0] // 1000))
    payload.update(claims)
    return {'payload': jwt.encode(payload, api.private, algorithm='RS256', headers={'kid': 'local'})}


async def rows(api, *tables):
    return {name: await api.pool.fetch(f'SELECT * FROM {name} ORDER BY 1') for name in tables}


@pytest.mark.parametrize('kind', ['consent-revoked', 'account-deleted'])
async def test_exact_principal_app_families_only_and_replay_preserves_new_login(notified, kind):
    api = notified
    a, b, other = await login(api), await login(api), await login(api, 'other')
    uid = (await api.client.get('/v2/me', headers=auth(a))).json()['id']
    aid = await account(api, a)
    pair = (await api.client.post('/v2/collector/pair', json={})).json()
    assert (await api.client.post('/v2/collector/approve', headers=auth(a), json={
        'code': pair['code'], 'accountIds': [aid]})).status_code == 204
    collector = (await api.client.get('/v2/collector/pair', headers={
        'Authorization': 'Bearer ' + pair['pollingToken']})).json()['collectorToken']
    legacy, unregistered, family = 'L' * 43, 'U' * 43, uuid4()
    await api.pool.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, uid, at(api.now[0] + 86400000))
    for raw, fid in [(legacy, None), (unregistered, family)]:
        await api.pool.execute('INSERT INTO sessions(hash,user_id,expires_at,family_id) VALUES($1,$2,$3,$4)',
                               digest(raw), uid, at(api.now[0] + 3600000), fid)
    await api.pool.execute("INSERT INTO support_operators(user_id,role) VALUES($1,'agent')", uid)
    await api.pool.execute("INSERT INTO apple_subscription_owners(environment,original_transaction_id,user_id) VALUES('Sandbox','local-chain',$1)", uid)
    await api.pool.execute('''INSERT INTO apple_transactions(environment,transaction_id,original_transaction_id,
        user_id,product_id,purchase_at,expires_at,signed_at) VALUES('Sandbox','local-tx','local-chain',
        $1,'com.quotadock.app.plus.monthly',$2,$3,$2)''', uid, at(api.now[0]), at(api.now[0] + 86400000))
    before = await rows(api, 'users', 'accounts', 'collectors', 'collector_pairs', 'security_factors',
                        'security_recovery_codes', 'support_operators', 'apple_subscription_owners', 'apple_transactions')
    # A conflicting top-level subject must not redirect events.sub's identity.
    body = notification(api, kind, sub='other')
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert await rows(api, *before) == before
    for session in (a, b):
        assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401
        assert (await api.client.post('/v2/auth/refresh', json={
            'refreshToken': session['refreshToken'], 'idempotencyKey': str(uuid4())})).status_code == 401
    for session in (other, {'sessionToken': legacy}, {'sessionToken': unregistered}):
        assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth({'sessionToken': collector}))).status_code == 200
    fresh = await login(api)
    assert [r.status_code for r in await asyncio.gather(*(
        api.client.post(ROUTE, json=body) for _ in range(3)))] == [204] * 3
    assert (await api.client.get('/v2/me', headers=auth(fresh))).status_code == 200
    receipt = await api.pool.fetchrow('SELECT * FROM security_apple_notifications')
    assert set(receipt.keys()) == {'hash', 'expires_at'} and len(receipt['hash']) == 64
    assert receipt['expires_at'] == at((1780000000 + 86400) * 1000)


@pytest.mark.parametrize('bad', [
    'signature', 'algorithm', 'issuer', 'audience', 'audience-list', 'expired', 'old', 'future',
    'nbf', 'bool-date', 'nan-date', 'missing-iat', 'missing-jti', 'missing-events', 'duplicate',
    'string-events', 'list-events', 'missing-sub', 'surrogate-sub', 'wrong-type', 'bool-event-time',
    'millisecond-event-time', 'future-event-time', 'critical-header',
])
async def test_invalid_notification_cannot_mutate_authority_or_poison_receipt(notified, bad):
    api = notified
    session = await login(api)
    good = notification(api)
    p = jwt.decode(good['payload'], options={'verify_signature': False})
    if bad == 'issuer': p['iss'] = 'https://not-apple.invalid'
    elif bad == 'audience': p['aud'] = 'com.quotadock.app'
    elif bad == 'audience-list': p['aud'] = [PRIMARY, 'other']
    elif bad == 'expired': p['exp'] = api.now[0] / 1000
    elif bad == 'old': p['iat'] = api.now[0] / 1000 - 86400
    elif bad == 'future': p['iat'] = api.now[0] / 1000 + 5.001
    elif bad == 'nbf': p['nbf'] = api.now[0] / 1000 + 5.001
    elif bad == 'bool-date': p['iat'] = True
    elif bad == 'nan-date': p['exp'] = float('nan')
    elif bad.startswith('missing-'): p.pop(bad[8:], None) if bad != 'missing-sub' else p['events'].pop('sub')
    elif bad == 'string-events': p['events'] = json.dumps(p['events'])
    elif bad == 'list-events': p['events'] = [p['events']]
    elif bad == 'surrogate-sub': p['events']['sub'] = '\ud800'
    elif bad == 'wrong-type': p['events']['type'] = 1
    elif bad == 'bool-event-time': p['events']['event_time'] = True
    elif bad == 'millisecond-event-time': p['events']['event_time'] *= 1000
    elif bad == 'future-event-time': p['events']['event_time'] = p['iat'] + 5.001
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048) if bad == 'signature' else api.private
    headers = {'kid': 'local', **({'crit': ['unsupported']} if bad == 'critical-header' else {})}
    if bad == 'algorithm':
        signed = jwt.encode(p, 'not-an-apple-key-' * 4, algorithm='HS256', headers=headers)
    elif bad == 'duplicate':
        raw = (json.dumps(p)[:-1] + ',"jti":"duplicate"}').encode()
        signed = jwt.api_jws.encode(raw, private, algorithm='RS256', headers=headers)
    else:
        signed = jwt.encode(p, private, algorithm='RS256', headers=headers)
    before = await rows(api, 'users', 'sessions', 'session_families', 'security_apple_families', 'security_login_challenges')
    result = await api.client.post(ROUTE, json={'payload': signed})
    assert result.status_code == 401 and result.json() == {'error': 'invalid_apple_notification'}
    assert await rows(api, *before) == before
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200
    assert (await api.client.post(ROUTE, json=good)).status_code == 204


@pytest.mark.parametrize('kind', ['email-enabled', 'email-disabled', 'future-unknown-event'])
async def test_non_revocation_events_do_not_change_authority(notified, kind):
    api = notified
    session = await login(api)
    before = await rows(api, 'users', 'sessions', 'session_families', 'security_factors')
    assert (await api.client.post(ROUTE, json=notification(api, kind))).status_code == 204
    assert await rows(api, *before) == before
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200


async def test_five_second_future_skew_boundary_and_strict_envelope(notified):
    api = notified
    session = await login(api)
    body = notification(api, iat=api.now[0] / 1000 + 5, nbf=api.now[0] / 1000 + 5)
    assert (await api.client.post(ROUTE, json={**body, 'subject': 'other'})).status_code == 400
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401


async def test_audience_jti_pair_has_unambiguous_replay_encoding(notified):
    api = notified
    # These pairs collide under plain audience+jti concatenation.
    for audience, jti in [('a', 'bc'), ('ab', 'c')]:
        session = await login(api)
        app = create_app(pool=api.pool, audience='com.quotadock.app', notification_audience=audience,
                         pseudonym_key='test-secret-' * 4, key_resolver=api.private.public_key(), clock=lambda: api.now[0])
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            assert (await client.post(ROUTE, json=notification(api, aud=audience, jti=jti))).status_code == 204
        assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 2


@pytest.mark.parametrize('expiry_delta', [None, 120000, 120123])
async def test_acceptance_and_cleanup_exact_expiry_and_unknown_deleted_recreated_user(notified, expiry_delta):
    api = notified
    issued = api.now[0] // 1000
    expiry = issued * 1000 + (86400000 if expiry_delta is None else expiry_delta)
    # Include a sub-millisecond exp; the local acceptance deadline floors to ms.
    exp = (expiry + (0.75 if expiry_delta == 120123 else 0)) / 1000
    body = notification(api, subject='later', **({'exp': exp} if expiry_delta is not None else {}))
    api.now[0] = expiry - 1
    # Unknown user, then signup, then deletion/recreation: receipt is not erased.
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    first = await login(api, 'later')
    first_id = (await api.client.get('/v2/me', headers=auth(first))).json()['id']
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert (await api.client.request('DELETE', '/v2/me', headers=auth(first), json={})).status_code == 204
    # First delivery for an already deleted principal is another consumed no-op.
    deleted = notification(api, subject='later')
    assert (await api.client.post(ROUTE, json=deleted)).status_code == 204
    current = await login(api, 'later')
    current_id = (await api.client.get('/v2/me', headers=auth(current))).json()['id']
    assert current_id != first_id
    for old in (body, deleted):
        assert (await api.client.post(ROUTE, json=old)).status_code == 204
    await maintain(api.pool, api.now[0])
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 2
    for instant in (expiry, expiry + 1):
        api.now[0] = instant
        await maintain(api.pool, api.now[0])
        assert (await api.client.post(ROUTE, json=body)).status_code == 401
        assert (await api.client.get('/v2/me', headers=auth(current))).status_code == 200
    assert await api.pool.fetchval('SELECT min(expires_at) FROM security_apple_notifications') > at(expiry)


@pytest.mark.parametrize('ordering', [-1000, 0, 1000])
async def test_first_delayed_event_conservatively_revokes_even_newer_authentication(notified, ordering):
    api = notified
    api.now[0] = api.now[0] // 1000 * 1000
    session = await login(api)
    body = notification(api, iat=api.now[0] / 1000 + 1,
                        events=dict(type='consent-revoked', sub='owner', event_time=(api.now[0] + ordering) / 1000))
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401


async def test_pending_apple_mfa_proof_is_cancelled_but_factors_and_other_challenges_survive(notified):
    api = notified
    key, _ = await enroll(api, await login(api))
    api.now[0] += 60000
    pending = await login(api)
    generic = (await api.client.post('/v2/auth/challenge', json={})).json()
    before = await rows(api, 'security_factors', 'security_recovery_codes')
    body = notification(api)
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert await rows(api, *before) == before
    assert await api.pool.fetchval('SELECT count(*) FROM challenges WHERE id=$1', generic['challengeId']) == 1
    proof = {'challenge': pending['challenge'], 'code': otp(key, at(api.now[0]))}
    assert (await api.client.post('/v2/auth/mfa/verify', json=proof)).status_code == 401
    fresh = await login(api)
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    result = await api.client.post('/v2/auth/mfa/verify', json={
        'challenge': fresh['challenge'], 'code': otp(key, at(api.now[0]))})
    assert result.status_code == 200
    assert (await api.client.get('/v2/me', headers=auth(result.json()))).status_code == 200


async def blocked(api, pid, pattern):
    async with asyncio.timeout(1.5):
        while True:
            waiter = await api.pool.fetchval('''SELECT pid FROM pg_stat_activity WHERE datname=current_database()
                AND $1::int=ANY(pg_blocking_pids(pid)) AND query LIKE $2''', pid, pattern)
            if waiter:
                return waiter
            await asyncio.sleep(.005)


@pytest.mark.parametrize('login_kind', ['login', 'mfa'])
@pytest.mark.parametrize('notification_first', [True, False])
async def test_notification_login_and_mfa_completion_serialize_on_real_user_lock(notified, login_kind, notification_first):
    api = notified
    initial = await login(api)
    uid = (await api.client.get('/v2/me', headers=auth(initial))).json()['id']
    if login_kind == 'mfa':
        key, _ = await enroll(api, initial)
        api.now[0] += 60000
        pending = await login(api)
        async def finish_login():
            return await api.client.post('/v2/auth/mfa/verify', json={
                'challenge': pending['challenge'], 'code': otp(key, at(api.now[0]))})
        pattern = 'SELECT id FROM users WHERE id=%'
    else:
        challenge = (await api.client.post('/v2/auth/challenge', json={})).json()
        payload = dict(sub='owner', iss='https://appleid.apple.com', aud='com.quotadock.app',
                       iat=api.now[0] // 1000, exp=api.now[0] // 1000 + 300, nonce=challenge['nonce'])
        signed = jwt.encode(payload, api.private, algorithm='RS256')
        async def finish_login():
            return await api.client.post('/v2/auth/apple', json={
                'challengeId': challenge['challengeId'], 'identityToken': signed,
                'consent': {'quotaStorage': True, 'collectorProcessing': True}})
        pattern = 'INSERT INTO users%'
    body = notification(api)
    async def notify():
        return await api.client.post(ROUTE, json=body)
    operations = [(notify, 'SELECT id FROM users WHERE apple_hash=%'), (finish_login, pattern)]
    if not notification_first:
        operations.reverse()
    tasks = []
    async with api.pool.acquire() as locker:
        await locker.execute('BEGIN')
        await locker.execute('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
        try:
            tasks.append(asyncio.create_task(operations[0][0]()))
            first_pid = await blocked(api, locker.get_server_pid(), operations[0][1])
            tasks.append(asyncio.create_task(operations[1][0]()))
            await blocked(api, first_pid, operations[1][1])
        finally:
            await locker.execute('ROLLBACK')
            results = await asyncio.wait_for(asyncio.gather(*tasks), 3)
    notified_result, login_result = results if notification_first else results[::-1]
    assert notified_result.status_code == 204
    if login_kind == 'mfa' and notification_first:
        assert login_result.status_code == 401
        assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 0
    else:
        assert login_result.status_code == 200
        status = (await api.client.get('/v2/me', headers=auth(login_result.json()))).status_code
        assert status == (200 if notification_first else 401)


@pytest.mark.parametrize('mfa', [False, True])
async def test_duplicate_does_not_lock_user_or_cancel_concurrent_new_login(notified, mfa):
    api = notified
    original = await login(api)
    uid = (await api.client.get('/v2/me', headers=auth(original))).json()['id']
    if mfa:
        key, _ = await enroll(api, original)
        api.now[0] += 60000
    body = notification(api)
    assert [r.status_code for r in await asyncio.gather(*(
        api.client.post(ROUTE, json=body) for _ in range(2)))] == [204, 204]
    pending = None
    async with api.pool.acquire() as locker:
        await locker.execute('BEGIN')
        await locker.execute('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
        try:
            pending = asyncio.create_task(login(api))
            await blocked(api, locker.get_server_pid(), 'INSERT INTO users%')
            assert (await asyncio.wait_for(api.client.post(ROUTE, json=body), 1)).status_code == 204
        finally:
            await locker.execute('ROLLBACK')
            fresh = await asyncio.wait_for(pending, 3) if pending else None
    if mfa:
        assert (await api.client.post(ROUTE, json=body)).status_code == 204
        verified = await api.client.post('/v2/auth/mfa/verify', json={
            'challenge': fresh['challenge'], 'code': otp(key, at(api.now[0]))})
        assert verified.status_code == 200
        fresh = verified.json()
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert (await api.client.get('/v2/me', headers=auth(fresh))).status_code == 200
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 1


async def test_receipt_family_and_pending_proof_rollback_together(notified):
    api = notified
    session = await login(api)
    uid = (await api.client.get('/v2/me', headers=auth(session))).json()['id']
    await api.pool.execute('''INSERT INTO security_login_challenges
        SELECT $2,user_id,generation,$3,$4 FROM security_factors WHERE user_id=$1''',
        uid, digest('local-restricted-proof'), at(api.now[0]), at(api.now[0] + 300000))
    await api.pool.execute('''CREATE FUNCTION refuse_proof_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'local rollback fixture'; END $$;
        CREATE TRIGGER refuse_proof_delete BEFORE DELETE ON security_login_challenges
        FOR EACH ROW EXECUTE FUNCTION refuse_proof_delete();''')
    before = await rows(api, 'sessions', 'session_families', 'security_apple_families', 'security_login_challenges')
    body = notification(api)
    assert (await api.client.post(ROUTE, json=body)).status_code == 503
    assert await rows(api, *before) == before
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    await api.pool.execute('DROP TRIGGER refuse_proof_delete ON security_login_challenges')
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM security_login_challenges') == 0


async def test_expiry_while_waiting_for_user_lock_rolls_back_receipt_and_revocation(notified):
    api = notified
    session = await login(api)
    uid = (await api.client.get('/v2/me', headers=auth(session))).json()['id']
    expiry = api.now[0] + 1000
    body = notification(api, exp=expiry / 1000)
    pending = None
    async with api.pool.acquire() as locker:
        await locker.execute('BEGIN')
        await locker.execute('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
        try:
            pending = asyncio.create_task(api.client.post(ROUTE, json=body))
            await blocked(api, locker.get_server_pid(), 'SELECT id FROM users WHERE apple_hash=%')
            api.now[0] = expiry
        finally:
            await locker.execute('ROLLBACK')
            result = await asyncio.wait_for(pending, 3) if pending else None
    assert result.status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200


async def test_concurrent_cleanup_cannot_readmit_a_previously_valid_expired_replay(notified):
    api = notified
    await login(api)
    expiry = api.now[0] + 1000
    body = notification(api, exp=expiry / 1000)
    assert (await api.client.post(ROUTE, json=body)).status_code == 204
    fresh = await login(api)
    # Pause an already-validated replay before unique admission. Maintenance
    # removes its old receipt while this transaction waits, not a fake DB call.
    await api.pool.execute('''CREATE FUNCTION pause_replayed_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS(SELECT 1 FROM security_apple_notifications WHERE hash=NEW.hash) THEN
            PERFORM pg_advisory_xact_lock(7362431);
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER pause_replayed_receipt BEFORE INSERT ON security_apple_notifications
        FOR EACH ROW EXECUTE FUNCTION pause_replayed_receipt();''')
    replay = None
    async with api.pool.acquire() as barrier:
        await barrier.execute('SELECT pg_advisory_lock(7362431)')
        try:
            api.now[0] = expiry - 1
            replay = asyncio.create_task(api.client.post(ROUTE, json=body))
            await blocked(api, barrier.get_server_pid(), 'INSERT INTO security_apple_notifications%')
            api.now[0] = expiry
            await maintain(api.pool, api.now[0])
            assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
        finally:
            await barrier.execute('SELECT pg_advisory_unlock(7362431)')
            result = await asyncio.wait_for(replay, 3) if replay else None
    assert result.status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    assert (await api.client.get('/v2/me', headers=auth(fresh))).status_code == 200


async def test_missing_primary_audience_is_fail_closed_without_changing_login_or_delete(db):
    pool, _ = db
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = [1780000000123]
    app = create_app(pool=pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=private.public_key(), clock=lambda: now[0])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        api = SimpleNamespace(pool=pool, private=private, now=now, client=client)
        assert (await client.post(ROUTE, json=notification(api))).status_code == 503
        session = await login(api)
        assert (await client.request('DELETE', '/v2/me', headers=auth(session), json={})).status_code == 204


async def test_production_notification_audience_environment_is_wired(db):
    _, url = db
    app = await production_app({'DATABASE_URL': url, 'APPLE_AUDIENCE': 'com.quotadock.app',
                                'APPLE_NOTIFICATION_AUDIENCE': PRIMARY, 'PSEUDONYM_KEY': 'test-secret-' * 4})
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            # Invalid JWS fails locally before any key/provider request. A lost
            # production config handoff would incorrectly return 503 instead.
            result = await client.post(ROUTE, json={'payload': 'not-a-signed-token' * 2})
            assert result.status_code == 401 and result.json() == {'error': 'invalid_apple_notification'}


async def test_production_key_resolver_matches_trusted_kid_and_ignores_untrusted_key_urls(notified, monkeypatch):
    api = notified
    session = await login(api)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(api.private.public_key()))
    public.update(kid='local', alg='RS256', use='sig')
    original_client = httpx.AsyncClient
    seen = []
    def transport(request):
        seen.append(str(request.url))
        assert str(request.url) == 'https://appleid.apple.com/auth/keys'
        return httpx.Response(200, json={'keys': [public]})
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_client(**kw, transport=httpx.MockTransport(transport)))
    app = create_app(pool=api.pool, audience='com.quotadock.app', notification_audience=PRIMARY,
                     pseudonym_key='test-secret-' * 4, key_resolver=AppleKeys(), clock=lambda: api.now[0])
    async with original_client(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        payload = jwt.decode(notification(api)['payload'], options={'verify_signature': False})
        for kid, expected in [('unknown', 401), ('local', 204)]:
            signed = jwt.encode(payload, api.private, algorithm='RS256', headers={
                'kid': kid, 'jku': 'https://untrusted.invalid/keys'})
            assert (await client.post(ROUTE, json={'payload': signed})).status_code == expected
    assert seen == ['https://appleid.apple.com/auth/keys']
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401


@pytest.mark.parametrize('failure', ['connect', 'http', 'timeout', 'malformed', 'oversize'])
async def test_key_service_outage_is_retryable_without_mutation_and_recovers(notified, monkeypatch, failure):
    api = notified
    session = await login(api)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(api.private.public_key()))
    public.update(kid='old', alg='RS256', use='sig')
    current = {**public, 'kid': 'local'}
    elapsed, mode, requests = [100.0], ['warm'], []
    original_client = httpx.AsyncClient

    def transport(request):
        requests.append(str(request.url))
        assert str(request.url) == 'https://appleid.apple.com/auth/keys'
        if mode[0] == 'warm':
            return httpx.Response(200, json={'keys': [public]})
        if mode[0] == 'recovered':
            return httpx.Response(200, json={'keys': [public, current]})
        if failure == 'connect':
            raise httpx.ConnectError('private upstream detail', request=request)
        if failure == 'http':
            return httpx.Response(503, text='private upstream detail')
        if failure == 'timeout':
            raise TimeoutError('private upstream detail')
        if failure == 'malformed':
            return httpx.Response(200, json={'keys': [{}]})
        return httpx.Response(200, content=b'x' * 65537)

    monkeypatch.setattr('quotadock.app.time', SimpleNamespace(monotonic=lambda: elapsed[0]))
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_client(**kw, transport=httpx.MockTransport(transport)))
    resolver = AppleKeys()
    assert await resolver({'alg': 'RS256', 'kid': 'old'})
    app = create_app(pool=api.pool, audience='com.quotadock.app', notification_audience=PRIMARY,
                     pseudonym_key='test-secret-' * 4, key_resolver=resolver, clock=lambda: api.now[0])
    body = notification(api)
    before = await rows(api, 'users', 'sessions', 'session_families', 'security_login_challenges')
    elapsed[0], mode[0] = 380.0, 'failed'
    async with original_client(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        for _ in range(2):
            response = await client.post(ROUTE, json=body)
            assert response.status_code == 503 and response.json() == {'error': 'authentication_unavailable'}
        assert len(requests) == 2, 'failed fetches must also be throttled'
        assert await rows(api, *before) == before
        assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
        assert await resolver({'alg': 'RS256', 'kid': 'old'}), 'still-fresh known keys survive refresh failure'
        elapsed[0] = 400.0
        with pytest.raises(AppleKeysUnavailable):
            await resolver({'alg': 'RS256', 'kid': 'old'})
        assert len(requests) == 2, 'a failed refresh must not extend the original key lifetime'
        elapsed[0], mode[0] = 440.0, 'recovered'
        assert (await client.post(ROUTE, json=body)).status_code == 204
    assert len(requests) == 3
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401


async def test_rotated_signing_key_refresh_is_single_flight_and_unknown_kids_are_bounded(notified, monkeypatch):
    api = notified
    session = await login(api)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(api.private.public_key()))
    public.update(kid='old', alg='RS256', use='sig')
    current = {**public, 'kid': 'local'}
    elapsed, requests = [100.0], []
    original_client = httpx.AsyncClient

    async def transport(request):
        requests.append(str(request.url))
        assert str(request.url) == 'https://appleid.apple.com/auth/keys'
        await asyncio.sleep(0)
        return httpx.Response(200, json={'keys': [public] if len(requests) == 1 else [public, current]})

    monkeypatch.setattr('quotadock.app.time', SimpleNamespace(monotonic=lambda: elapsed[0]))
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_client(**kw, transport=httpx.MockTransport(transport)))
    resolver = AppleKeys()
    assert await resolver({'alg': 'RS256', 'kid': 'old'})
    app = create_app(pool=api.pool, audience='com.quotadock.app', notification_audience=PRIMARY,
                     pseudonym_key='test-secret-' * 4, key_resolver=resolver, clock=lambda: api.now[0])
    body = notification(api)
    async with original_client(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        elapsed[0] = 159.999
        assert (await client.post(ROUTE, json=body)).status_code == 503
        assert len(requests) == 1
        assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200
        elapsed[0] = 160.0
        assert [r.status_code for r in await asyncio.gather(*(
            client.post(ROUTE, json=body) for _ in range(4)))] == [204] * 4
        assert len(requests) == 2, 'rotation must not wait for the five-minute cache TTL'
        payload = jwt.decode(body['payload'], options={'verify_signature': False})
        for kid in ('untrusted-1', 'untrusted-2'):
            signed = jwt.encode(payload, api.private, algorithm='RS256', headers={'kid': kid})
            assert (await client.post(ROUTE, json={'payload': signed})).status_code == 503
        assert len(requests) == 2, 'unknown kid input must not force unbounded outbound fetches'
        elapsed[0] = 220.0
        assert (await client.post(ROUTE, json={'payload': signed})).status_code == 401
    assert len(requests) == 3
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 1
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 401


async def test_slow_key_fetch_and_concurrent_waiter_share_bounded_deadline(notified, monkeypatch):
    api = notified
    session = await login(api)
    original_client = httpx.AsyncClient
    fetching, hold = asyncio.Event(), asyncio.Event()
    requests = []

    async def transport(request):
        requests.append(str(request.url))
        fetching.set()
        await hold.wait()
        raise AssertionError('blocked fixture must be cancelled by the resolver deadline')

    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_client(**kw, transport=httpx.MockTransport(transport)))
    app = create_app(pool=api.pool, audience='com.quotadock.app', notification_audience=PRIMARY,
                     pseudonym_key='test-secret-' * 4, key_resolver=AppleKeys(), clock=lambda: api.now[0])
    body = notification(api)
    async with original_client(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        async with asyncio.timeout(7):
            first = asyncio.create_task(client.post(ROUTE, json=body))
            await fetching.wait()
            replies = await asyncio.gather(first, client.post(ROUTE, json=body))
    assert [(r.status_code, r.json()) for r in replies] == [
        (503, {'error': 'authentication_unavailable'})] * 2
    assert requests == ['https://appleid.apple.com/auth/keys']
    assert await api.pool.fetchval('SELECT count(*) FROM security_apple_notifications') == 0
    assert (await api.client.get('/v2/me', headers=auth(session))).status_code == 200


async def test_login_key_service_failure_is_retryable_and_recovery_still_verifies_identity(notified, monkeypatch):
    api = notified
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(api.private.public_key()))
    public.update(kid='local', alg='RS256', use='sig')
    elapsed, available = [100.0], [False]
    original_client = httpx.AsyncClient

    def transport(request):
        return httpx.Response(200, json={'keys': [public]}) if available[0] else httpx.Response(503)

    monkeypatch.setattr('quotadock.app.time', SimpleNamespace(monotonic=lambda: elapsed[0]))
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original_client(**kw, transport=httpx.MockTransport(transport)))
    app = create_app(pool=api.pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=AppleKeys(), clock=lambda: api.now[0])
    async with original_client(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        for signature, status in [('valid', 503), ('valid', 200), ('invalid', 401)]:
            challenge = (await client.post('/v2/auth/challenge', json={})).json()
            payload = dict(sub='owner', iss='https://appleid.apple.com', aud='com.quotadock.app',
                           iat=api.now[0] // 1000, exp=api.now[0] // 1000 + 300, nonce=challenge['nonce'])
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048) if signature == 'invalid' else api.private
            signed = jwt.encode(payload, key, algorithm='RS256', headers={'kid': 'local'})
            response = await client.post('/v2/auth/apple', json={
                'challengeId': challenge['challengeId'], 'identityToken': signed,
                'consent': {'quotaStorage': True, 'collectorProcessing': True}})
            assert response.status_code == status
            if status == 503:
                assert response.json() == {'error': 'authentication_unavailable'}
                assert await api.pool.fetchval('SELECT count(*) FROM users') == 0
                assert await api.pool.fetchval('SELECT count(*) FROM sessions') == 0
                elapsed[0], available[0] = 160.0, True
            elif status == 200:
                assert (await client.get('/v2/me', headers=auth(response.json()))).status_code == 200
            else:
                assert response.json() == {'error': 'invalid_identity'}
                assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 1
