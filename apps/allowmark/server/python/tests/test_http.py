"""Public contracts over ASGI, real RSA signatures and disposable PostgreSQL.

QUOTADOCK_TEST_DATABASE_URL must point to a disposable local PostgreSQL cluster;
each case creates and drops its own database, never truncates an existing one.
"""
import asyncio
import os
from types import SimpleNamespace
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import asyncpg
from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
import jwt
import pytest
import pytest_asyncio

from quotadock.app import at, create_app, digest, wire
from quotadock.migrate import migrate
from quotadock.runtime import create_pool


@pytest_asyncio.fixture
async def db():
    url = os.environ.get('QUOTADOCK_TEST_DATABASE_URL')
    if not url:
        pytest.skip('requires disposable local PostgreSQL')
    parts = urlsplit(url)
    if parts.hostname not in ('127.0.0.1', 'localhost', '::1'):
        pytest.fail('test database must be local and disposable')
    admin = await asyncpg.connect(url)
    name = 'qd_test_' + uuid4().hex
    await admin.execute(f'CREATE DATABASE "{name}"')
    test_url = urlunsplit(parts._replace(path='/' + name))
    pool = None
    try:
        await migrate(test_url)
        pool = await create_pool(test_url)
        yield pool, test_url
    finally:
        if pool:
            await pool.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


@pytest_asyncio.fixture
async def api(db):
    pool, _ = db
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = [1780000000123]
    app = create_app(pool=pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=private.public_key(), clock=lambda: now[0])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 43123)), base_url='http://test') as client:
        yield SimpleNamespace(pool=pool, private=private, now=now, app=app, client=client)


def auth(session):
    return {'Authorization': 'Bearer ' + session['sessionToken']}


async def login(api, subject='owner', **claims):
    c = (await api.client.post('/v2/auth/challenge', json={})).json()
    payload = dict(sub=subject, iss='https://appleid.apple.com', aud='com.quotadock.app',
                   iat=api.now[0] // 1000, exp=api.now[0] // 1000 + 300, nonce=c['nonce'])
    payload.update(claims)
    signed = jwt.encode(payload, api.private, algorithm='RS256')
    response = await api.client.post('/v2/auth/apple', json=dict(challengeId=c['challengeId'], identityToken=signed, consent=dict(quotaStorage=True, collectorProcessing=True)))
    assert response.status_code == 200, response.text
    return response.json()


async def account(api, session, provider='codex'):
    response = await api.client.post('/v2/accounts', headers=auth(session), json={'provider': provider})
    assert response.status_code == 201, response.text
    return response.json()['id']


async def refresh(api, session, ids, mode='force', idem=None, prefix='/v2'):
    response = await api.client.post(prefix + '/refresh', headers=auth(session), json={'accountIds': ids, 'mode': mode, 'idempotencyKey': idem or str(uuid4())})
    assert response.status_code == 200, response.text
    return response.json()


def observation(api, id, state='available', observed=None):
    return {'accountId': id, 'provider': 'codex', 'plan': None, 'state': state,
            'source': 'codexbar', 'observedAt': wire(at(api.now[0])) if observed is None else observed,
            'windows': [{'id': 'primary', 'label': 'Session', 'remainingPercent': 42 if state == 'available' else None, 'resetsAt': None}]}


async def complete(api, session, job, obs, prefix='/v2'):
    return await api.client.post(f"{prefix}/refresh/{job['id']}/complete", headers=auth(session), json={'observations': obs})


async def test_history_opt_in_keeps_only_new_measurements_and_disable_erases(api):
    s = await login(api); id = await account(api, s)
    path = f'/v2/accounts/{id}/history/page'
    config = {'enabled': False, 'retentionDays': 7, 'maximumSamplesPerAccount': 1000}
    response = await api.client.get('/v2/history', headers=auth(s))
    assert response.status_code == 200 and response.json() == config
    job = await refresh(api, s, [id])
    assert (await complete(api, s, job, [observation(api, id)])).status_code == 200
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history') == 0
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).json() == config | {'enabled': True}
    assert (await api.client.get(path, headers=auth(s))).json() == {
        'accountId': id, 'provider': 'codex', **config, 'enabled': True,
        'observations': [], 'nextCursor': None}
    stored = []
    for percent in (52.75, 0):
        api.now[0] += 60000
        job = await refresh(api, s, [id])
        obs = observation(api, id, observed=wire(at(api.now[0])).replace('.123Z', '.123999Z'))
        obs['plan'] = 'ChatGPT Plus'
        obs['windows'] = [
            {'id': 'primary', 'label': 'Session', 'remainingPercent': percent, 'resetsAt': wire(at(api.now[0] - 30000))},
            {'id': 'secondary', 'label': 'Weekly', 'remainingPercent': None, 'resetsAt': None}]
        response = await complete(api, s, job, [obs])
        assert response.status_code == 200 and response.json()['debited'] is True
        stored.append({k: value for k, value in obs.items() if k not in ('accountId', 'provider')})
    cursor = wire(at(api.now[0]))
    # Replays, all-unknown/unavailable reports and older/equal measurements add no history.
    assert (await complete(api, s, job, [obs])).status_code == 200
    for kind in ('unavailable', 'all-null', 'equal', 'old'):
        api.now[0] += 60000
        job = await refresh(api, s, [id])
        report = observation(api, id, state='unavailable' if kind == 'unavailable' else 'available')
        if kind == 'all-null':
            report['windows'][0]['remainingPercent'] = None
        elif kind in ('equal', 'old'):
            report['observedAt'] = cursor if kind == 'equal' else wire(at(api.now[0] - 1))
        response = await complete(api, s, job, [report])
        assert response.status_code == 200 and response.json()['debited'] is False
    health = (await api.client.get('/v2/collection-health/page', headers=auth(s))).json()
    me = (await api.client.get('/v2/me', headers=auth(s))).json()
    assert me['earlyBatchesUsed'] == 2
    page = (await api.client.get(path + '?limit=1', headers=auth(s))).json()
    assert page == {'accountId': id, 'provider': 'codex', **config, 'enabled': True,
                    'observations': [stored[1]], 'nextCursor': cursor}
    page = (await api.client.get(path, params={'limit': 1, 'before': cursor}, headers=auth(s))).json()
    assert page['observations'] == [stored[0]] and page['nextCursor'] is None
    assert (await api.client.get('/v2/me', headers=auth(s))).json() == me
    assert (await api.client.get('/v2/collection-health/page', headers=auth(s))).json() == health
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history') == 2
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': False})).json() == config
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history') == 0
    assert (await api.client.get(path, headers=auth(s))).json() == {
        'accountId': id, 'provider': 'codex', **config, 'observations': [], 'nextCursor': None}
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).status_code == 200
    assert (await api.client.get(path, headers=auth(s))).json()['observations'] == []


async def test_disabling_history_erases_an_in_flight_measurement_without_losing_current_quota(api):
    s = await login(api); id = await account(api, s)
    path = f'/v2/accounts/{id}/history/page'
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).status_code == 200
    job = await refresh(api, s, [id])
    assert (await complete(api, s, job, [observation(api, id)])).status_code == 200
    assert len((await api.client.get(path, headers=auth(s))).json()['observations']) == 1
    api.now[0] += 60000
    job = await refresh(api, s, [id])
    obs = observation(api, id)
    obs['windows'][0]['remainingPercent'] = 0

    # Pause an actual insertion, not an HTTP mock: disabling must overlap the
    # in-flight completion rather than accidentally testing a sequential erase.
    await api.pool.execute('''
        CREATE FUNCTION pause_history_insert_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            PERFORM pg_advisory_xact_lock(7362419);
            RETURN NEW;
        END $$;
        CREATE TRIGGER pause_history_insert_fixture BEFORE INSERT ON quota_history
        FOR EACH ROW EXECUTE FUNCTION pause_history_insert_fixture();
    ''')
    pending = []
    async with api.pool.acquire() as barrier:
        await barrier.execute('SELECT pg_advisory_lock(7362419)')
        barrier_pid = await barrier.fetchval('SELECT pg_backend_pid()')
        try:
            async with asyncio.timeout(5):
                pending.append(asyncio.create_task(complete(api, s, job, [obs])))
                while (ingestion_pid := await api.pool.fetchval('''
                    SELECT pid FROM pg_stat_activity WHERE datname=current_database()
                    AND $1::integer=ANY(pg_blocking_pids(pid))
                ''', barrier_pid)) is None:
                    await asyncio.sleep(.01)
                pending.append(asyncio.create_task(api.client.put(
                    '/v2/history', headers=auth(s), json={'enabled': False})))
                # Accept either serialization or an early response here; only
                # the public no-resurrection result below determines correctness.
                while not pending[1].done() and not await api.pool.fetchval('''
                    SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                    AND $1::integer=ANY(pg_blocking_pids(pid)))
                ''', ingestion_pid):
                    await asyncio.sleep(.01)
        finally:
            await barrier.execute('SELECT pg_advisory_unlock(7362419)')
            responses = await asyncio.wait_for(asyncio.gather(*pending), timeout=5)

    assert [response.status_code for response in responses] == [200, 200]
    assert responses[0].json()['debited'] is True
    assert responses[1].json()['enabled'] is False
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).status_code == 200
    page = (await api.client.get(path, headers=auth(s))).json()
    assert page['enabled'] is True and page['observations'] == [] and page['nextCursor'] is None
    snapshot = (await api.client.get('/v2/snapshot', headers=auth(s))).json()
    assert snapshot['accounts'][0]['windows'] == obs['windows']
    assert snapshot['accounts'][0]['observedAt'] == obs['observedAt']


async def test_history_retention_pagination_cap_and_erasure(api):
    from datetime import datetime, timezone
    from quotadock.worker import maintain
    # Seven days means 168 elapsed hours, even across DST in a non-UTC DB.
    api.now[0] = int(datetime(2026, 3, 10, 12, tzinfo=timezone.utc).timestamp() * 1000) + 123
    name = await api.pool.fetchval('SELECT current_database()')
    await api.pool.execute(f'ALTER DATABASE "{name}" SET timezone=\'America/New_York\'')
    await api.pool.expire_connections()
    assert await api.pool.fetchval('SHOW TimeZone') == 'America/New_York'
    s = await login(api); id = await account(api, s); boundary_id = await account(api, s)
    age_id = await account(api, s)
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).status_code == 200
    path = f'/v2/accounts/{id}/history/page'
    # Seed many synthetic measurements rather than issuing 1,002 collection jobs.
    rows = [(id, at(api.now[0] - n), {'observedAt': wire(at(api.now[0] - n)), 'marker': n}) for n in range(1, 1003)]
    cutoff = api.now[0] - 7 * 86400000
    rows += [(boundary_id, at(t), {'observedAt': wire(at(t))}) for t in (cutoff - 1, cutoff, api.now[0] + 1)]
    rows += [(age_id, at(t), {'observedAt': wire(at(t))}) for t in (cutoff - 1, cutoff)]
    await api.pool.executemany('INSERT INTO quota_history VALUES($1,$2,$3)', rows)
    assert len((await api.client.get(path, headers=auth(s))).json()['observations']) == 50
    seen, cursor = [], None
    for _ in range(4):
        params = {'limit': 250} | ({'before': cursor} if cursor else {})
        response = await api.client.get(path, params=params, headers=auth(s))
        assert response.status_code == 200
        page = response.json()
        seen.extend(point['marker'] for point in page['observations'])
        cursor = page['nextCursor']
    assert seen == list(range(1, 1001)) and cursor is None
    beyond = await api.client.get(path, params={'before': wire(at(api.now[0] - 1000))}, headers=auth(s))
    assert beyond.json()['observations'] == [] and beyond.json()['nextCursor'] is None
    boundary = await api.client.get(f'/v2/accounts/{boundary_id}/history/page', headers=auth(s))
    assert boundary.json()['observations'] == [{'observedAt': wire(at(cutoff))}]
    # Actual completions enforce physical count and age limits independently.
    job = await refresh(api, s, [id, age_id])
    assert (await complete(api, s, job, [observation(api, id), observation(api, age_id)])).status_code == 200
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history WHERE account_id=$1', id) == 1000
    assert await api.pool.fetchval('SELECT min(observed_at) FROM quota_history WHERE account_id=$1', id) == at(api.now[0] - 999)
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history WHERE account_id=$1', age_id) == 2
    assert await api.pool.fetchval('SELECT min(observed_at) FROM quota_history WHERE account_id=$1', age_id) == at(cutoff)
    await maintain(api.pool, api.now[0])
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history WHERE account_id=$1', boundary_id) == 2
    assert (await api.client.delete('/v2/accounts/' + id, headers=auth(s))).status_code == 204
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history WHERE account_id=$1', id) == 0
    assert (await api.client.get(path, headers=auth(s))).status_code == 404
    assert (await api.client.put('/v2/consent', headers=auth(s), json={'quotaStorage': False, 'collectorProcessing': True})).status_code == 204
    assert await api.pool.fetchval('SELECT count(*) FROM quota_history') == 0
    assert (await api.client.get('/v2/history', headers=auth(s))).status_code == 401


async def test_history_is_strict_and_requires_owned_live_session(api):
    s = await login(api); other = await login(api, 'outsider'); id = await account(api, s)
    path = f'/v2/accounts/{id}/history/page'
    assert (await api.client.get('/v2/history')).status_code == 401
    assert (await api.client.get(path, headers=auth(other))).status_code == 404
    assert (await api.client.get(f'/v2/accounts/{uuid4()}/history/page', headers=auth(s))).status_code == 404
    for body in ({}, {'enabled': 1}, {'enabled': 'true'}, {'enabled': None}, {'enabled': True, 'tier': 'pro'}):
        assert (await api.client.put('/v2/history', headers=auth(s), json=body)).status_code == 400
    duplicate = await api.client.put('/v2/history', headers=auth(s) | {'Content-Type': 'application/json'},
                                     content='{"enabled":true,"enabled":false}')
    assert duplicate.status_code == 400
    for method in ('GET', 'PUT'):
        response = await api.client.request(method, '/v2/history?enabled=true', headers=auth(s),
                                            **({'json': {'enabled': True}} if method == 'PUT' else {}))
        assert response.status_code == 400
    for query in ('limit=0', 'limit=251', 'limit=01', 'limit=2&limit=2', 'foo=1',
                  'before=2026-02-30T00:00:00.000Z', 'before=0000-01-01T00:00:00.000Z',
                  'before=2026-01-01T00:00:60.000Z', 'before=2026-01-01T00:00:00Z',
                  'before=2026-01-01T00:00:00.0000Z', 'before=2026-01-01T00:00:00.000%2B00:00',
                  'before=2026-01-01T00:00:00.000Z&before=2026-01-01T00:00:00.000Z'):
        assert (await api.client.get(path + '?' + query, headers=auth(s))).status_code == 400
    pair = (await api.client.post('/v2/collector/pair', json={})).json()
    assert (await api.client.post('/v2/collector/approve', headers=auth(s), json={'code': pair['code'], 'accountIds': [id]})).status_code == 204
    collector = (await api.client.get('/v2/collector/pair', headers={'Authorization': 'Bearer ' + pair['pollingToken']})).json()['collectorToken']
    headers = {'Authorization': 'Bearer ' + collector}
    assert (await api.client.get('/v2/history', headers=headers)).status_code == 401
    assert (await api.client.get(path, headers=headers)).status_code == 401
    assert (await api.client.put('/v2/history', headers=headers, json={'enabled': True})).status_code == 401
    assert (await api.client.post('/v2/auth/logout', headers=auth(s), json={})).status_code == 204
    assert (await api.client.get(path, headers=auth(s))).status_code == 401
    assert (await api.client.put('/v2/history', headers=auth(s), json={'enabled': True})).status_code == 401


async def test_completion_millisecond_precision_preserves_free_budget(api):
    s = await login(api); id = await account(api, s)
    job = await refresh(api, s, [id])
    api.now[0] += 60000
    original = observation(api, id)
    assert (await complete(api, s, job, [original])).status_code == 200
    job = await refresh(api, s, [id])
    api.now[0] += 1
    same_millisecond = dict(original, observedAt=original['observedAt'].replace('.123Z', '.123999Z'))
    response = await complete(api, s, job, [same_millisecond])
    assert response.status_code == 200 and response.json()['debited'] is False
    snapshot = (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]
    assert snapshot['observedAt'] == original['observedAt']
    assert snapshot['windows'] == original['windows']
    assert (await api.client.get('/v2/me', headers=auth(s))).json()['earlyBatchesUsed'] == 0


@pytest.mark.parametrize('offset', ['Z', '+00:00', '-00:00', '+23:59', '-23:59'])
async def test_completion_fractional_dates_and_valid_offsets(api, offset):
    s = await login(api); id = await account(api, s)
    job = await refresh(api, s, [id])
    # Express the same instant with a valid offset, retaining the wire text.
    from datetime import timedelta
    minutes = 0 if offset == 'Z' else (int(offset[1:3]) * 60 + int(offset[4:])) * (1 if offset[0] == '+' else -1)
    text = (at(api.now[0]) + timedelta(minutes=minutes)).strftime('%Y-%m-%dT%H:%M:%S') + '.123999' + offset
    response = await complete(api, s, job, [observation(api, id, observed=text)])
    assert response.status_code == 200 and response.json()['debited'] is False
    assert await api.pool.fetchval('SELECT observed_at FROM accounts WHERE id=$1', id) == at(api.now[0])
    assert (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]['observedAt'] == text


@pytest.mark.parametrize('offset', ['+00:60', '-00:60', '+24:00', '-24:00'])
async def test_completion_rejects_invalid_timezone_components(api, offset):
    s = await login(api); id = await account(api, s)
    job = await refresh(api, s, [id])
    text = wire(at(api.now[0])).replace('Z', offset)
    for field in ('observedAt', 'resetsAt'):
        obs = observation(api, id)
        if field == 'observedAt':
            obs[field] = text
        else:
            obs['windows'][0][field] = text
        response = await complete(api, s, job, [obs])
        assert response.status_code == 400 and response.json() == {'error': 'invalid_request'}
    assert (await api.client.get('/v2/jobs/' + job['id'], headers=auth(s))).json()['status'] == 'pending'


async def test_authentication_strict_and_native_contract(api):
    assert (await api.client.get('/v2/me')).status_code == 401
    assert (await api.client.get('/healthz')).json() == {'ok': True}
    assert (await api.client.get('/readyz')).json() == {'ok': True}
    for content in ('{"x":1}', '[]', 'null', '{"x":1,"x":2}', '{'):
        r = await api.client.post('/v2/auth/challenge', content=content, headers={'Content-Type': 'application/json'})
        assert r.status_code == 400 and r.json() == {'error': 'invalid_request'}
    r = await api.client.post('/v2/auth/challenge', content=b' ' * 32769, headers={'Content-Type': 'application/json'})
    assert r.status_code == 413 and r.json() == {'error': 'body_too_large'}
    s = await login(api, nbf=api.now[0] / 1000)
    assert s['expiresAt'].endswith('.123Z') and len(s['sessionToken']) == 43
    assert s['refreshExpiresAt'] == wire(at(api.now[0] + 30 * 86400000))
    me = await api.client.get('/v2/me', headers=auth(s))
    assert me.json()['tier'] == 'free' and me.json()['liveSession'] is None
    assert me.json()['autoMinutes'] == 120 and me.json()['purchasesAvailable'] is False
    assert me.headers['cache-control'] == 'no-store'
    assert await api.pool.fetchval('SELECT hash FROM sessions') == digest(s['sessionToken'])
    assert (await api.client.put('/v2/settings', headers=auth(s), json={'autoMinutes': True})).status_code == 400
    assert (await api.client.put('/v2/settings', headers=auth(s), json={'autoMinutes': 120, 'backgroundCollection': None})).status_code == 400
    assert (await api.client.put('/v2/settings', headers=auth(s), json={'autoMinutes': 20})).json() == {'error': 'auto_interval_unavailable'}
    assert (await api.client.post('/v2/auth/logout', headers=auth(s), json={})).status_code == 204
    assert (await api.client.get('/v2/snapshot', headers=auth(s))).status_code == 401


@pytest.mark.parametrize('changes', [
    {'nonce': 'wrong'}, {'aud': 'other'}, {'iss': 'other'}, {'iat': 0}, {'exp': 0},
    {'nbf': False}, {'nbf': float('nan')}, {'nbf': float('-inf')}, {'sub': '\ud800'},
])
async def test_invalid_identity_consumes_challenge(api, changes):
    challenge = (await api.client.post('/v2/auth/challenge', json={})).json()
    p = {'sub': 'owner', 'iss': 'https://appleid.apple.com', 'aud': 'com.quotadock.app', 'iat': api.now[0] // 1000, 'exp': api.now[0] // 1000 + 300, 'nonce': challenge['nonce']}
    p.update(changes)
    b = {'challengeId': challenge['challengeId'], 'identityToken': jwt.encode(p, api.private, algorithm='RS256'), 'consent': {'quotaStorage': True, 'collectorProcessing': True}}
    r = await api.client.post('/v2/auth/apple', json=b)
    assert r.status_code == 401 and r.json() == {'error': 'invalid_identity'}
    assert await api.pool.fetchval('SELECT count(*) FROM challenges') == 0


async def test_collection_health_reports_and_contact(api):
    s = await login(api); id = await account(api, s)
    pair = (await api.client.post('/v2/collector/pair', json={})).json()
    assert (await api.client.post('/v2/collector/approve', headers=auth(s), json={'code': pair['code'], 'accountIds': [id]})).status_code == 204
    grant = (await api.client.get('/v2/collector/pair', headers={'Authorization': 'Bearer ' + pair['pollingToken']})).json()
    collector = {'sessionToken': grant['collectorToken']}

    async def health():
        r = await api.client.get('/v2/collection-health/page', headers=auth(s))
        assert r.status_code == 200, r.text
        return r.json()

    async def contact():
        return (await api.client.get('/v2/collectors', headers=auth(s))).json()['collectors'][0]['lastPolledAt']

    assert await health() == {'accounts': [{'accountId': id, 'provider': 'codex', 'observedAt': None, 'lastReportAt': None, 'lastError': None}], 'nextCursor': None, 'reportRetentionDays': 90}
    assert await contact() is None
    assert (await api.client.get('/v2/collection-health/page', headers=auth(collector))).status_code == 401
    assert (await api.client.get('/v2/collection-health/page')).status_code == 401
    assert (await api.client.get('/v2/jobs/next', headers=auth(s))).status_code == 200
    assert (await api.client.get('/v2/collector/jobs/next?bad=1', headers=auth(collector))).status_code == 400
    assert await contact() is None
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).json() == {'job': None}
    polled = await contact()
    api.now[0] -= 1
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).status_code == 200
    assert await contact() == polled
    api.now[0] += 2
    job = await refresh(api, s, [id])
    observed = observation(api, id)
    assert (await complete(api, s, job, [observed])).status_code == 200
    first = (await health())['accounts'][0]
    assert first['observedAt'] == first['lastReportAt'] == observed['observedAt']
    api.now[0] += 60001
    cached = await refresh(api, s, [id], 'auto')
    assert cached['status'] == 'cached'
    assert (await health())['accounts'][0] == first
    job = await refresh(api, s, [id])
    empty = dict(observation(api, id, 'unavailable'), observedAt=None, windows=[])
    assert (await complete(api, s, job, [empty])).status_code == 200
    later = (await health())['accounts'][0]
    assert later['observedAt'] == first['observedAt'] and later['lastReportAt'] == wire(at(api.now[0]))
    assert later['lastError'] == 'No fresh measured quota is available.'
    api.now[0] += 1000
    assert (await complete(api, s, job, [empty])).status_code == 200
    assert (await health())['accounts'][0] == later
    assert await contact() == polled
    assert (await api.client.get('/v2/me', headers=auth(s))).json()['earlyBatchesUsed'] == 0
    api.now[0] += 60001
    unscoped = await account(api, s, 'claude')
    await refresh(api, s, [unscoped])
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).json() == {'job': None}
    polled = await contact()
    assert polled == wire(at(api.now[0]))
    await api.pool.execute('UPDATE collectors SET expires_at=$1', at(api.now[0]))
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).status_code == 401
    assert wire(await api.pool.fetchval('SELECT last_polled_at FROM collectors')) == polled
    await api.pool.execute('DELETE FROM collectors')
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).status_code == 401


async def test_collection_health_pagination_retention_and_owner(api):
    s = await login(api); other = await login(api, 'other')
    ids = [await account(api, s, p) for p in ('grok', 'claude', 'codex')]
    foreign = await account(api, other)
    owner = await api.pool.fetchval('SELECT user_id FROM accounts WHERE id=$1', ids[0])
    stranger = await api.pool.fetchval('SELECT user_id FROM accounts WHERE id=$1', foreign)
    cutoff = api.now[0] - 90 * 86400000
    # Include the exact creation cutoff, not completion age. Exclude future,
    # cached, other-owner and just-outside-retention rows even if newer.
    for user, created, completed, status in ((owner, cutoff, api.now[0]-1000, 'completed'),
            (owner, cutoff-1, api.now[0], 'completed'), (owner, cutoff, api.now[0]+1, 'completed'),
            (owner, cutoff, api.now[0], 'cached'), (stranger, cutoff, api.now[0], 'completed')):
        await api.pool.execute("INSERT INTO jobs(id,user_id,idem,mode,account_ids,request_ids,status,budget_day,created_at,expires_at,completed_at) VALUES($1,$2,$3,'auto',$4,$4,$5,$6,$7,$8,$9)", str(uuid4()), user, str(uuid4()), [ids[0]], status, at(api.now[0]).date(), at(created), at(api.now[0]+10000), at(completed))
    await api.pool.execute('UPDATE accounts SET last_error=$2 WHERE id=$1', ids[1], 'secret diagnostic')
    first = (await api.client.get('/v2/collection-health/page?limit=1', headers=auth(s))).json()
    second = (await api.client.get('/v2/collection-health/page?limit=250&after=' + first['nextCursor'], headers=auth(s))).json()
    rows = first['accounts'] + second['accounts']
    assert [r['accountId'] for r in rows] == sorted(ids)
    assert {r['provider'] for r in rows} == {'grok', 'claude', 'codex'}
    assert second['nextCursor'] is None
    assert next(r for r in rows if r['accountId'] == ids[0])['lastReportAt'] == wire(at(api.now[0]-1000))
    assert all(r['observedAt'] is None and r['lastError'] is None for r in rows)
    assert all(r['lastReportAt'] is None for r in rows if r['accountId'] != ids[0])
    for query in ('limit=2&limit=2', 'foo=1', 'limit=01', 'limit=0', 'limit=251', 'after=invalid', 'after='+ids[0]+'&after='+ids[0]):
        assert (await api.client.get('/v2/collection-health/page?' + query, headers=auth(s))).status_code == 400
    assert len((await api.client.get('/v2/collection-health/page', headers=auth(other))).json()['accounts']) == 1


async def test_cross_tenant_pagination_and_account_cap(api):
    s = await login(api); other = await login(api, 'other')
    ids = [await account(api, s) for _ in range(3)]
    assert (await api.client.post('/v2/accounts', headers=auth(s), json={'provider': 'codex'})).json() == {'error': 'account_limit'}
    assert (await api.client.delete('/v2/accounts/' + ids[0], headers=auth(other))).status_code == 404
    response = await api.client.post('/v2/refresh', headers=auth(other), json={'accountIds': ids, 'mode': 'force', 'idempotencyKey': str(uuid4())})
    assert response.status_code == 404
    first = (await api.client.get('/v2/accounts/page?limit=2', headers=auth(s))).json()
    second = (await api.client.get('/v2/accounts/page?limit=2&after=' + first['nextCursor'], headers=auth(s))).json()
    assert [a['id'] for a in first['accounts'] + second['accounts']] == sorted(ids)
    assert second['nextCursor'] is None
    for query in ('limit=2&limit=2', 'foo=1', 'limit=01', 'after=invalid'):
        assert (await api.client.get('/v2/accounts/page?' + query, headers=auth(s))).status_code == 400


async def test_refresh_rotation_concurrent_recovery_and_committed_replay(api):
    s = await login(api)
    b = {'refreshToken': s['refreshToken'], 'idempotencyKey': str(uuid4())}
    responses = await asyncio.gather(*(api.client.post('/v2/auth/refresh', json=b) for _ in range(4)))
    assert all(r.status_code == 200 for r in responses)
    assert all(r.json() == responses[0].json() for r in responses)
    child = responses[0].json()
    assert child['familyId'] == s['familyId'] and child['refreshExpiresAt'] == s['refreshExpiresAt']
    api.now[0] += 60000
    assert (await api.client.post('/v2/auth/refresh', json=b)).json() == child
    api.now[0] += 1
    assert (await api.client.post('/v2/auth/refresh', json=b)).status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 0
    assert (await api.client.get('/v2/me', headers=auth(child))).status_code == 401


async def test_immediate_child_only_and_access_exact_expiry(api):
    s = await login(api)
    b = {'refreshToken': s['refreshToken'], 'idempotencyKey': str(uuid4())}
    child = (await api.client.post('/v2/auth/refresh', json=b)).json()
    grandson = (await api.client.post('/v2/auth/refresh', json={'refreshToken': child['refreshToken'], 'idempotencyKey': str(uuid4())})).json()
    assert (await api.client.post('/v2/auth/refresh', json=b)).status_code == 401
    assert (await api.client.get('/v2/me', headers=auth(grandson))).status_code == 401
    s = await login(api)
    api.now[0] += 3600000
    assert (await api.client.get('/v2/me', headers=auth(s))).status_code == 401
    assert (await api.client.post('/v2/auth/refresh', json={'refreshToken': s['refreshToken'], 'idempotencyKey': str(uuid4())})).status_code == 200


async def test_collector_scope_success_only_free_budget_and_preserved_snapshot(api):
    s = await login(api); id = await account(api, s)
    pair = (await api.client.post('/v2/collector/pair', json={})).json()
    polling = {'Authorization': 'Bearer ' + pair['pollingToken']}
    assert (await api.client.get('/v2/collector/pair', headers=polling)).json() == {'status': 'pending'}
    assert (await api.client.post('/v2/collector/approve', headers=auth(s), json={'code': pair['code'], 'accountIds': [id]})).status_code == 204
    grant = (await api.client.get('/v2/collector/pair', headers=polling)).json()
    collector = {'sessionToken': grant['collectorToken']}
    assert (await api.client.get('/v2/snapshot', headers=auth(collector))).status_code == 401
    assert (await api.client.post('/v2/collector/refresh', headers=auth(collector), json={'mode': 'force', 'accountIds': [id], 'idempotencyKey': str(uuid4())})).json() == {'error': 'collector_scope'}
    job = await refresh(api, collector, [id], 'auto', prefix='/v2/collector')
    assert (await api.client.get('/v2/collector/jobs/next', headers=auth(collector))).json()['job']['id'] == job['id']
    done = await complete(api, collector, job, [observation(api, id)], prefix='/v2/collector')
    assert done.status_code == 200 and done.json()['debited'] is False
    original = (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]
    api.now[0] += 60000
    job = await refresh(api, s, [id]); failed = await complete(api, s, job, [observation(api, id, 'error')])
    assert failed.json()['debited'] is False
    snapshot = (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]
    assert snapshot['observedAt'] == original['observedAt'] and snapshot['windows'] == original['windows']
    assert snapshot['lastError'] == 'Provider lookup failed. Check CodexBar locally.'
    assert (await api.client.get('/v2/me', headers=auth(s))).json()['earlyBatchesUsed'] == 0
    api.now[0] += 60000
    job = await refresh(api, s, [id]); done = await complete(api, s, job, [observation(api, id)])
    assert done.json()['debited'] is True
    again = await complete(api, s, job, [observation(api, id)])
    assert again.json() == done.json()
    assert (await api.client.get('/v2/me', headers=auth(s))).json()['earlyBatchesUsed'] == 1
    cached = await refresh(api, collector, [id], 'auto', prefix='/v2/collector')
    assert cached['status'] == 'cached' and cached['accountIds'] == []


async def test_job_idempotency_concurrency_exact_lease_and_safe_errors(api):
    s = await login(api); id = await account(api, s); idem = str(uuid4())
    jobs = await asyncio.gather(*(refresh(api, s, [id], idem=idem) for _ in range(3)))
    assert all(j == jobs[0] for j in jobs)
    assert (await api.client.get('/v2/jobs/request/' + idem, headers=auth(s))).json() == {'job': jobs[0]}
    r = await api.client.post('/v2/refresh', headers=auth(s), json={'accountIds': [id], 'mode': 'auto', 'idempotencyKey': idem})
    assert r.status_code == 409 and r.json() == {'error': 'idempotency_conflict'}
    api.now[0] += 300000
    r = await complete(api, s, jobs[0], [observation(api, id)])
    assert r.status_code == 409 and r.json() == {'error': 'lease_expired'}
    assert (await api.client.get('/v2/jobs/' + jobs[0]['id'], headers=auth(s))).json()['status'] == 'expired'
    await api.pool.execute('ALTER TABLE accounts RENAME TO accounts_unavailable')
    r = await api.client.get('/v2/accounts', headers=auth(s))
    assert r.status_code == 503 and r.json() == {'error': 'service_unavailable'}


async def test_read_reauthorizes_after_waiting_for_owner_lock(api):
    s = await login(api)
    user = (await api.client.get('/v2/me', headers=auth(s))).json()['id']
    async with api.pool.acquire() as c:
        await c.execute('BEGIN')
        await c.execute('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', user)
        request = asyncio.create_task(api.client.get('/v2/snapshot', headers=auth(s)))
        # Observe the actual lock waiter, not just a timing assumption.
        for _ in range(100):
            if await api.pool.fetchval("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT * FROM users%'"):
                break
            await asyncio.sleep(.01)
        else:
            pytest.fail('request did not take owner lock')
        await c.execute('DELETE FROM session_families WHERE id=$1', s['familyId'])
        await c.execute('COMMIT')
    assert (await request).status_code == 401


async def test_live_success_only_budget_exact_deadline_and_stop(api):
    # Factory-only Apple verifier uses real RSA signatures; no environment tier.
    class Verifier:
        def verify_and_decode_signed_transaction(self, signed):
            return jwt.decode(signed, api.private.public_key(), algorithms=['RS256'])
    apple = {'verifier': Verifier(), 'bundleId': 'com.quotadock.app', 'environment': 'Sandbox', 'appAppleId': 123}
    app = create_app(pool=api.pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=api.private.public_key(), apple=apple, clock=lambda: api.now[0])
    api.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 43124)), base_url='http://test')
    try:
        s = await login(api); id = await account(api, s)
        user = (await api.client.get('/v2/me', headers=auth(s))).json()['id']
        t = {'bundleId': 'com.quotadock.app', 'environment': 'Sandbox', 'productId': 'com.quotadock.app.plus.monthly',
             'type': 'Auto-Renewable Subscription', 'inAppOwnershipType': 'PURCHASED', 'originalTransactionId': '100',
             'transactionId': '101', 'appAccountToken': user, 'purchaseDate': api.now[0] - 1000,
             'expiresDate': api.now[0] + 86400000, 'signedDate': api.now[0]}
        r = await api.client.post('/v2/subscriptions/verify', headers=auth(s), json={'signedTransactionInfo': jwt.encode(t, api.private, algorithm='RS256')})
        assert r.status_code == 200 and r.json()['tier'] == 'plus'
        job = await refresh(api, s, [id], 'live')
        failed = await complete(api, s, job, [observation(api, id, 'error')])
        assert failed.json()['debited'] is False
        me = (await api.client.get('/v2/me', headers=auth(s))).json()
        assert me['liveSessionsUsed'] == 0 and me['liveSession']['startedAt'] is None and me['liveSession']['deadline'] is None
        api.now[0] += 60000
        job = await refresh(api, s, [id], 'live')
        done = await complete(api, s, job, [observation(api, id)])
        assert done.json()['debited'] is True
        assert (await complete(api, s, job, [observation(api, id)])).json() == done.json()
        me = (await api.client.get('/v2/me', headers=auth(s))).json()
        assert me['liveSessionsUsed'] == 1 and me['liveSession']['deadline'] == wire(at(api.now[0] + 1800000))
        api.now[0] += 1799999
        leased = await refresh(api, s, [id], 'live')
        assert leased['expiresAt'] == me['liveSession']['deadline']
        api.now[0] += 1
        assert (await complete(api, s, leased, [observation(api, id)])).json() == {'error': 'lease_expired'}
        assert (await api.client.get('/v2/me', headers=auth(s))).json()['liveSession'] is None
        api.now[0] += 60000
        for n in range(4):
            job = await refresh(api, s, [id], 'live')
            assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
            assert (await api.client.post('/v2/live/stop', headers=auth(s), json={})).status_code == 204
            api.now[0] += 60000
        r = await api.client.post('/v2/refresh', headers=auth(s), json={'mode': 'live', 'accountIds': [id], 'idempotencyKey': str(uuid4())})
        assert r.status_code == 429 and r.json() == {'error': 'live_budget_exhausted'}
    finally:
        await api.client.aclose()


async def test_due_boundary_stale_measurement_and_free_budget_exhaustion(api):
    s = await login(api); id = await account(api, s)
    job = await refresh(api, s, [id])
    original = observation(api, id)
    assert (await complete(api, s, job, [original])).status_code == 200
    for n in range(10):
        api.now[0] += 60000
        job = await refresh(api, s, [id])
        assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
    api.now[0] += 60000
    r = await api.client.post('/v2/refresh', headers=auth(s), json={'mode': 'force', 'accountIds': [id], 'idempotencyKey': str(uuid4())})
    assert r.status_code == 429 and r.json() == {'error': 'early_budget_exhausted'}
    latest = (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]['observedAt']
    api.now[0] += 120 * 60000 - 60000 - 1
    # Renew expired access authority while retaining the same fixed family.
    s = (await api.client.post('/v2/auth/refresh', json={'refreshToken': s['refreshToken'], 'idempotencyKey': str(uuid4())})).json()
    assert (await refresh(api, s, [id], 'auto'))['status'] == 'cached'
    api.now[0] += 1
    job = await refresh(api, s, [id], 'auto')
    assert job['status'] == 'pending'
    assert (await complete(api, s, job, [original])).json()['debited'] is False
    assert (await api.client.get('/v2/snapshot', headers=auth(s))).json()['accounts'][0]['observedAt'] == latest


async def test_exact_trusted_proxy_and_independent_rate_budgets(api):
    app = create_app(pool=api.pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=api.private.public_key(), clock=lambda: api.now[0], trusted_proxy='127.0.0.2')
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.2', 1)), base_url='http://test') as c:
        # Rightmost untrusted hop wins; spoofing the left entry cannot evade limits.
        for n in range(11):
            r = await c.post('/v2/auth/challenge', json={}, headers={'X-Forwarded-For': f'192.0.2.{n}, 192.0.2.250'})
        assert r.status_code == 429 and r.json() == {'error': 'rate_limited'}
        assert (await c.post('/v2/auth/challenge', json={}, headers={'X-Forwarded-For': 'invalid'})).status_code == 400
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.3', 1)), base_url='http://test') as c:
        # An untrusted peer's invalid XFF is ignored, not treated as authority.
        assert (await c.post('/v2/auth/challenge', json={}, headers={'X-Forwarded-For': 'invalid'})).status_code == 200


async def test_completion_charges_reserved_seoul_day_not_completion_day(api):
    api.now[0] = 1780066800000 - 120000
    s = await login(api); id = await account(api, s)
    job = await refresh(api, s, [id])
    assert (await complete(api, s, job, [observation(api, id)])).status_code == 200
    api.now[0] += 60000
    reserved_day = (await api.client.get('/v2/me', headers=auth(s))).json()['budgetDay']
    job = await refresh(api, s, [id])
    api.now[0] += 60000
    assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
    me = (await api.client.get('/v2/me', headers=auth(s))).json()
    assert me['budgetDay'] != reserved_day and me['earlyBatchesUsed'] == 0
    assert await api.pool.fetchval('SELECT early_batches FROM daily_usage WHERE day=$1', at(api.now[0] - 60000).date()) == 1


@pytest.mark.parametrize('tier,cycle,cap,collectors', [
    ('free', None, 3, 1), ('plus', 'monthly', 10, 3), ('plus', 'annual', 10, 3),
    ('pro', 'monthly', 25, 5), ('pro', 'annual', 25, 5)])
async def test_public_plan_caps_and_concurrent_reservations(api, tier, cycle, cap, collectors):
    class Verifier:
        def verify_and_decode_signed_transaction(self, signed):
            return jwt.decode(signed, api.private.public_key(), algorithms=['RS256'])
    apple = dict(verifier=Verifier(), bundleId='com.quotadock.app', environment='Sandbox', appAppleId=123)
    app = create_app(pool=api.pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=api.private.public_key(), apple=apple, clock=lambda: api.now[0])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        api.client = client
        s = await login(api)
        user = (await client.get('/v2/me', headers=auth(s))).json()['id']
        if cycle:
            t = dict(bundleId='com.quotadock.app', environment='Sandbox', productId=f'com.quotadock.app.{tier}.{cycle}',
                     type='Auto-Renewable Subscription', inAppOwnershipType='PURCHASED', originalTransactionId='100',
                     transactionId='101', appAccountToken=user, purchaseDate=api.now[0] - 1000,
                     expiresDate=api.now[0] + (366 if cycle == 'annual' else 1) * 86400000, signedDate=api.now[0])
            trial = dict(t, offerType=1, offerDiscountType='FREE_TRIAL', offerPeriod='P1M')
            r = await client.post('/v2/subscriptions/verify', headers=auth(s), json={'signedTransactionInfo': jwt.encode(trial, api.private, algorithm='RS256')})
            assert r.status_code == 400 and r.json() == {'error': 'invalid_purchase'}
            assert (await client.get('/v2/me', headers=auth(s))).json()['tier'] == 'free'
            assert await api.pool.fetchval('SELECT count(*) FROM apple_transactions') == 0
            assert await api.pool.fetchval('SELECT count(*) FROM apple_subscription_owners') == 0
            r = await client.post('/v2/subscriptions/verify', headers=auth(s), json={'signedTransactionInfo': jwt.encode(t, api.private, algorithm='RS256')})
            assert r.status_code == 200 and r.json()['tier'] == tier
        for _ in range(cap - 1):
            await account(api, s)
        results = await asyncio.gather(*(client.post('/v2/accounts', headers=auth(s), json={'provider': 'codex'}) for _ in range(2)))
        assert sorted(r.status_code for r in results) == [201, 409]
        id = (await client.get('/v2/accounts', headers=auth(s))).json()['accounts'][0]['id']
        pairs = []
        for _ in range(collectors + 1):
            pairs.append((await client.post('/v2/collector/pair', json={})).json())
            # Pairing endpoint has its own intentional five-per-minute budget.
            api.now[0] += 15000
        for pair in pairs[:collectors - 1]:
            assert (await client.post('/v2/collector/approve', headers=auth(s), json={'code': pair['code'], 'accountIds': [id]})).status_code == 204
        api.now[0] += 61000
        results = await asyncio.gather(*(client.post('/v2/collector/approve', headers=auth(s), json={'code': p['code'], 'accountIds': [id]}) for p in pairs[collectors - 1:]))
        assert sorted(r.status_code for r in results) == [204, 409]
        approved = pairs[:collectors - 1] + [p for p, r in zip(pairs[collectors - 1:], results) if r.status_code == 204]
        grants = await asyncio.gather(*(client.get('/v2/collector/pair', headers={'Authorization': 'Bearer ' + p['pollingToken']}) for p in approved))
        assert all(r.status_code == 200 and r.json()['status'] == 'approved' for r in grants)
        assert await api.pool.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1', user) == collectors
        me = (await client.get('/v2/me', headers=auth(s))).json()
        assert me['limits']['accounts'] == cap and me['limits']['collectors'] == collectors
        if tier == 'plus' and cycle == 'annual':
            job = await refresh(api, s, [id], 'live')
            assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
            assert (await client.get('/v2/me', headers=auth(s))).json()['liveSessionsUsed'] == 1
            assert (await client.post('/v2/live/stop', headers=auth(s), json={})).status_code == 204
            api.now[0] += 32 * 86400000
            s = await login(api)
            assert (await client.get('/v2/me', headers=auth(s))).json()['liveSessionsUsed'] == 0
            job = await refresh(api, s, [id], 'live')
            assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
            assert (await client.get('/v2/me', headers=auth(s))).json()['liveSessionsUsed'] == 1
            assert await api.pool.fetchval('SELECT sum(used) FROM live_usage WHERE user_id=$1', user) == 2
        if cycle:
            refunded = dict(t, signedDate=api.now[0], revocationDate=api.now[0])
            r = await client.post('/v2/subscriptions/verify', headers=auth(s), json={'signedTransactionInfo': jwt.encode(refunded, api.private, algorithm='RS256')})
            assert r.status_code == 200 and r.json()['tier'] == 'free'
            assert len((await client.get('/v2/accounts', headers=auth(s))).json()['accounts']) == cap
            assert await api.pool.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1', user) == collectors
            assert (await client.post('/v2/accounts', headers=auth(s), json={'provider': 'codex'})).json() == {'error': 'account_limit'}


async def test_support_ticket_http_pages_owned_session_and_strict_input(api):
    from datetime import datetime, timedelta, timezone
    from uuid import UUID

    session = await login(api)
    foreign_session = await login(api, 'foreign-support-owner')
    owner = UUID((await api.client.get('/v2/me', headers=auth(session))).json()['id'])
    foreign = UUID((await api.client.get('/v2/me', headers=auth(foreign_session))).json()['id'])
    base = datetime(2026, 2, 3, 4, 5, 6, tzinfo=timezone.utc)
    fixtures = [(UUID(int=5000 + (i * 17) % 61),
                 base + timedelta(seconds=(i * 5) % 9, microseconds=[456001, 456999, 456001][i % 3]))
                for i in range(57)]
    await api.pool.executemany('''INSERT INTO support_tickets
        (id,owner_id,subject,category,status,created_at,updated_at)
        VALUES($1,$2,'Synthetic support','general','resolved',$3,$3)''',
        [(id, owner, created) for id, created in fixtures] + [(uuid4(), foreign, base + timedelta(days=1))])
    expected = sorted(fixtures, key=lambda r: (r[1], r[0].int), reverse=True)
    path = '/v2/support/tickets/page'
    response = await api.client.get(path, headers=auth(session))
    assert response.status_code == 200, response.text
    default = response.json()
    assert set(default) == {'tickets', 'nextCursor'}
    assert [r['id'] for r in default['tickets']] == [str(id) for id, _ in expected[:50]]
    assert default['nextCursor'] == expected[49][1].strftime('%Y-%m-%dT%H:%M:%S.%fZ') + '|' + str(expected[49][0])
    legacy = await api.client.get('/v2/support/tickets', headers=auth(session))
    assert legacy.status_code == 200 and legacy.json() == {'tickets': default['tickets']}
    seen, cursor = [], None
    for offset in range(0, len(expected), 4):
        params = {'limit': '4'}
        if cursor is not None:
            params['before'] = cursor
        response = await api.client.get(path, params=params, headers=auth(session))
        assert response.status_code == 200, response.text
        page = response.json()
        assert set(page) == {'tickets', 'nextCursor'}
        chunk = expected[offset:offset + 4]
        assert [r['id'] for r in page['tickets']] == [str(id) for id, _ in chunk]
        for actual, (_, created) in zip(page['tickets'], chunk):
            assert datetime.fromisoformat(actual['createdAt'].replace('Z', '+00:00')) == created
            assert 'ownerId' not in actual and 'assigneeId' not in actual
        cursor = chunk[-1][1].strftime('%Y-%m-%dT%H:%M:%S.%fZ') + '|' + str(chunk[-1][0]) if offset + 4 < len(expected) else None
        assert page['nextCursor'] == cursor
        seen.extend(r['id'] for r in page['tickets'])
    assert seen == [str(id) for id, _ in expected]
    foreign_page = (await api.client.get(path, headers=auth(foreign_session))).json()
    assert len(foreign_page['tickets']) == 1 and foreign_page['nextCursor'] is None
    assert foreign_page['tickets'][0]['id'] not in seen
    # Keep validation checks independent of the intentional 60/min owner budget.
    api.now[0] += 61000
    valid = '2026-02-03T04:05:06.456001Z|00000000-0000-0000-0000-00000000abcd'
    bad_queries = ['unknown=1', 'status=open', 'limit=2&limit=2', 'before=' + valid + '&before=' + valid]
    bad_queries += ['limit=' + value for value in ('', '0', '51', '-1', '%2B1', '01', '1.0', '1e1', '%201', '1%20', 'true', '１')]
    bad_cursors = [
        '', 'garbage', valid.replace('2026-02-03', '2026-02-30'), valid.replace('2026-', '0000-'),
        valid.replace(':06.', ':60.'), valid.replace('.456001Z', 'Z'),
        valid.replace('.456001Z', '.456Z'), valid.replace('.456001Z', '.4560010Z'),
        valid.replace('Z|', '%2B00:00|'), valid.replace('Z|', '-00:00|'),
        valid.replace('T', 't'), valid.replace('Z|', 'z|'), valid.upper(),
        valid.replace('-', '', 1), valid.replace('abcd', 'not-a-uuid'),
        valid.replace('|', ''), valid + '|extra', valid + '%20',
    ]
    bad_queries += ['before=' + value for value in bad_cursors]
    for query in bad_queries:
        response = await api.client.get(path + '?' + query, headers=auth(session))
        assert response.status_code == 400 and response.json() == {'error': 'invalid_request'}, (query, response.text)
    id = await account(api, session)
    pair = (await api.client.post('/v2/collector/pair', json={})).json()
    assert (await api.client.post('/v2/collector/approve', headers=auth(session), json={'code': pair['code'], 'accountIds': [id]})).status_code == 204
    grant = (await api.client.get('/v2/collector/pair', headers={'Authorization': 'Bearer ' + pair['pollingToken']})).json()
    for endpoint in (path, '/v2/admin/tickets/page'):
        assert (await api.client.get(endpoint)).status_code == 401
        assert (await api.client.get(endpoint, headers={'Authorization': 'Bearer ' + grant['collectorToken']})).status_code == 401
    # This fixture intentionally has no MFA encryption keys: staff access must
    # fail closed as unavailable. Configured MFA is exercised in security HTTP tests.
    unavailable = await api.client.get('/v2/admin/tickets/page', headers=auth(session))
    assert unavailable.status_code == 503 and unavailable.json() == {'error': 'security_unavailable'}
    assert (await api.client.post('/v2/auth/logout', headers=auth(session), json={})).status_code == 204
    assert (await api.client.get(path, headers=auth(session))).status_code == 401
