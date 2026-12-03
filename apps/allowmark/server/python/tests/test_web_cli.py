"""Real HTTP/disposable-PG CLI grant regressions; parent isolated runner only.

No official CLI, real account, external service or workstation execution is used.
"""
import asyncio
import hashlib
import hmac
import json
import re
from datetime import timedelta
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio

from quotadock.app import at, digest, wire
from quotadock.migrate import migrate
from quotadock.server import web_config_from_env
from quotadock.worker import maintain
from test_http import db
from test_security import otp
from test_web import (ACCESS, ORIGIN, NEW_PASSWORD, TERMS, web,
                      register, registration, reauth, login, enroll, manual_report)


BASE = '/v2/web/cli-connections'
UPLOAD = '/v2/cli/usage/claude'
DTO = {'id', 'label', 'state', 'createdAt', 'expiresAt', 'lastReceivedAt'}


@pytest_asyncio.fixture
async def cli(web):
    web.app.state.web.config['cli_ready'] = True
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=web.app,
            client=('127.0.0.1', 43124)), base_url=ORIGIN) as machine:
        web.machine = machine  # Deliberately no browser Origin or cookies.
        yield web


def consent(api):
    return {'label': 'Workstation', 'termsVersion': api.app.state.web.terms,
            'allowAutomaticUpload': True}


async def pending(api, label='Workstation'):
    response = await api.client.post(BASE, json={**consent(api), 'label': label})
    assert response.status_code == 200, response.text
    return response.json()


async def connected(api):
    pair = await pending(api)
    response = await api.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})
    assert response.status_code == 200, response.text
    return response.json()


def auth(grant):
    return {'Authorization': 'Bearer ' + grant['token']}


async def test_cli_default_gate_and_explicit_env_legal_admission(web):
    a = web
    assert (await a.client.get('/v2/web/config')).json()['cliReady'] is False
    await register(a)
    await reauth(a)
    assert (await a.client.get(BASE)).json() == {'enabled': False, 'connections': []}
    assert (await a.client.post(BASE, json=consent(a))).status_code == 503
    a.app.state.web.config['cli_ready'] = True
    for attr in ('legal', 'enabled'):
        setattr(a.app.state.web, attr, False)
        assert (await a.client.get('/v2/web/config')).json()['cliReady'] is False
        setattr(a.app.state.web, attr, True)
    assert (await a.client.get('/v2/web/config')).json()['cliReady'] is True
    env = {'QUOTADOCK_CLAUDE_CLI_READY': '1', 'QUOTADOCK_WEB_LEGAL_READY': '1',
           'QUOTADOCK_TERMS_VERSION': TERMS}
    assert web_config_from_env(env)['cli_ready'] is False
    env.update(QUOTADOCK_OPERATOR_NAME='Synthetic operator',
               QUOTADOCK_SUPPORT_EMAIL='support@synthetic.test',
               QUOTADOCK_BACKUP_RESTORE_POLICY='Synthetic offline restore policy')
    assert web_config_from_env(env)['cli_ready'] is True
    for flag in ('', '0', 'true', 'yes'):
        assert web_config_from_env({**env, 'QUOTADOCK_CLAUDE_CLI_READY': flag})['cli_ready'] is False


async def test_cli_once_only_pairing_safe_dto_hashes_and_manual_wire(cli):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    pair = await pending(a)
    assert set(pair) == {'connection', 'pairingCode'}
    dto, code = pair['connection'], pair['pairingCode']
    assert set(dto) == DTO and dto['state'] == 'pending' and dto['lastReceivedAt'] is None
    assert dto['expiresAt'] == wire(at(a.now[0]) + timedelta(minutes=5))
    assert re.fullmatch(r'[A-Za-z0-9_-]{43}', code)
    stored = await a.pool.fetchrow('SELECT * FROM web_cli_connections WHERE user_id=$1', uid)
    expected = hmac.new(a.config['auth_secret'].encode(),
                        ('Allowmark.cli.claude.v1\0pairing\0' + code).encode(), hashlib.sha256).hexdigest()
    assert stored['pairing_hash'] == expected and stored['token_hash'] is None
    assert code not in str(dict(stored)) and digest(code) != expected
    listed = await a.client.get(BASE)
    assert listed.json() == {'enabled': True, 'connections': [dto]}
    assert code not in listed.text and 'hash' not in listed.text
    responses = await asyncio.gather(*(a.machine.post('/v2/cli/connect', json={'pairingCode': code}) for _ in range(2)))
    assert sorted(r.status_code for r in responses) == [200, 401]
    grant = next(r.json() for r in responses if r.status_code == 200)
    assert set(grant) == {'connectionId', 'token', 'expiresAt'} and grant['connectionId'] == dto['id']
    assert re.fullmatch(r'[A-Za-z0-9_-]{43}', grant['token']) and grant['token'] != code
    assert grant['expiresAt'] == wire(at(a.now[0]) + timedelta(days=30))
    stored = await a.pool.fetchrow('SELECT * FROM web_cli_connections WHERE user_id=$1', uid)
    assert stored['pairing_hash'] is None and stored['token_hash'] != digest(grant['token'])
    assert grant['token'] not in str(dict(stored)) and code not in str(dict(stored))
    body = manual_report(a, remaining=37.5)
    result = await a.machine.put(UPLOAD, headers=auth(grant), json=body)
    expected = {**body, 'importedAt': wire(at(a.now[0])), 'delivery': 'cli'}
    assert result.status_code == 200 and result.json() == expected
    assert (await a.client.get('/v2/web/usage')).json() == {'reports': [expected]}
    assert await a.pool.fetchval('SELECT delivery FROM web_usage_reports WHERE user_id=$1', uid) == 'cli'
    listed = await a.client.get(BASE)
    assert listed.json()['connections'] == [{**dto, 'state': 'connected',
        'expiresAt': grant['expiresAt'], 'lastReceivedAt': wire(at(a.now[0]))}]
    assert code not in listed.text and grant['token'] not in listed.text and 'hash' not in listed.text
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=body)).status_code == 409
    # Manual uploads retain the old wire (no delivery) and reset stored delivery.
    a.now[0] += 1
    manual = manual_report(a, remaining=0)
    result = await a.client.put('/v2/web/usage/claude', json=manual)
    assert result.json() == {**manual, 'importedAt': wire(at(a.now[0]))}
    assert await a.pool.fetchval('SELECT delivery FROM web_usage_reports WHERE user_id=$1', uid) == 'manual'
    assert (await a.client.get('/v2/web/usage')).json() == {'reports': [result.json()]}


async def test_cli_creation_exact_consent_strong_and_combined_limit(cli):
    a = cli
    await register(a)
    assert (await a.client.post(BASE, json=consent(a))).status_code == 403
    await reauth(a)
    for body in ({}, {**consent(a), 'raw': 'no'}, {**consent(a), 'allowAutomaticUpload': 1},
                 {**consent(a), 'allowAutomaticUpload': False}, {**consent(a), 'termsVersion': 'old'},
                 {**consent(a), 'label': ''}, {**consent(a), 'label': 'x\ny'},
                 {**consent(a), 'label': 'x' * 81}):
        assert (await a.client.post(BASE, json=body)).status_code == 400
    grants = [await connected(a), await pending(a), await pending(a)]
    assert (await a.client.post(BASE, json=consent(a))).status_code == 409
    assert (await a.client.request('DELETE', BASE+'/'+grants[1]['connection']['id'], json={})).status_code == 204
    await pending(a)
    # Attempts, including rolled-back limit failures, spend a committed budget.
    assert (await a.client.post(BASE, json=consent(a))).status_code == 429
    a.now[0] += 300000
    assert (await a.client.post(BASE, json=consent(a))).status_code == 403
    await reauth(a)
    await pending(a)  # Expired pending slots no longer count; active still does.


async def test_cli_tenant_scope_and_credentials_cannot_cross_namespaces(cli):
    a = cli
    owner = await register(a)
    await reauth(a)
    grant = await connected(a)
    code = (await pending(a))['pairingCode']
    cookie = a.client.cookies[ACCESS]
    a.client.cookies.clear()
    await register(a, 'other')
    await reauth(a)
    assert (await a.client.get(BASE)).json()['connections'] == []
    assert (await a.client.request('DELETE', BASE+'/'+grant['connectionId'], json={})).status_code == 404
    assert (await a.client.get('/v2/web/usage')).json() == {'reports': []}
    for value in (grant['token'], code, cookie, 'N' * 43):
        assert (await a.machine.get('/v2/me', headers={'Authorization': 'Bearer '+value})).status_code == 401
    for value in (code, cookie, 'N' * 43):
        assert (await a.machine.put(UPLOAD, headers={'Authorization': 'Bearer '+value}, json=manual_report(a))).status_code == 401
    assert (await a.machine.get('/v2/web/session', headers=auth(grant))).status_code == 401
    assert (await a.machine.get('/v2/web/session', headers={'Cookie': ACCESS+'='+grant['token']})).status_code == 401
    assert (await a.machine.get('/v2/collector/jobs/next', headers=auth(grant))).status_code == 401
    for method, path in [('PUT', '/v2/cli/usage/codex'), ('GET', UPLOAD),
                         ('POST', '/v2/cli/connection'), ('PUT', '/v2/cli/usage/claude/extra')]:
        assert (await a.machine.request(method, path, headers=auth(grant), json={})).status_code == 404
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 200
    assert (await a.client.get('/v2/web/usage')).json() == {'reports': []}
    assert await a.pool.fetchval('SELECT user_id FROM web_usage_reports') == UUID(owner['user']['id'])


async def test_cli_browser_headers_and_exact_connect_or_bearer_rejected(cli):
    a = cli
    await register(a)
    await reauth(a)
    pair = await pending(a)
    for headers in ({'Origin': ORIGIN}, {'Origin': ''}, {'Origin': 'null'},
                    {'Cookie': ''}, {'Cookie': ACCESS+'=synthetic'}, {'Authorization': 'Bearer '+'N'*43}):
        result = await a.machine.post('/v2/cli/connect', headers=headers, json={'pairingCode': pair['pairingCode']})
        assert result.status_code == (400 if 'Authorization' in headers else 403)
    for body in ({}, {'pairingCode': pair['pairingCode'], 'userId': str(uuid4())}):
        assert (await a.machine.post('/v2/cli/connect', json=body)).status_code == 400
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': '123456'})).status_code == 401
    result = await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})
    assert result.status_code == 200, result.text
    grant = result.json()
    for headers in ({'Origin': ORIGIN}, {'Origin': ''}, {'Cookie': ''}, {'Cookie': 'unknown=1'}):
        for method, path in [('PUT', UPLOAD), ('DELETE', '/v2/cli/connection')]:
            result = await a.machine.request(method, path, headers={**auth(grant), **headers},
                json=manual_report(a) if method == 'PUT' else {})
            assert result.status_code == 403
    for headers in ({}, {'Authorization': 'bearer '+grant['token']},
                    [('Authorization', 'Bearer '+grant['token']), ('Authorization', 'Bearer '+grant['token'])]):
        assert (await a.machine.put(UPLOAD, headers=headers, json=manual_report(a))).status_code == 401
    assert (await a.machine.put(UPLOAD+'?token='+grant['token'], headers=auth(grant), json=manual_report(a))).status_code == 400
    assert (await a.machine.put(UPLOAD, headers={**auth(grant), 'Content-Type': 'text/plain'}, content='{}')).status_code == 415
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 200


async def test_cli_payload_allowlist_never_saves_raw_empty_numeric_or_future(cli):
    a = cli
    await register(a)
    await reauth(a)
    grant = await connected(a)
    report = manual_report(a)
    good = await a.machine.put(UPLOAD, headers=auth(grant), json=report)
    assert good.status_code == 200
    invalid = [{**report, key: 'synthetic-secret'} for key in
               ('raw', 'credentials', 'apiKey', 'delivery', 'importedAt', 'userId')]
    invalid += [{k: v for k, v in report.items() if k != missing} for missing in report]
    invalid += [{**report, **change} for change in (
        {'provider': 'codex'}, {'provider': []}, {'source': 'official_status_copy'},
        {'identity': 'verified'}, {'plan': 'Max'}, {'providerObservedAt': report['receivedAt']},
        {'receivedAt': wire(at(a.now[0]+86400000))}, {'receivedAt': '2026-02-30T00:00:00.000Z'},
        {'windows': []}, {'windows': [{'label': 'fiveHour', 'remainingPercent': None, 'resetText': None}]},
        {'windows': [{'label': 'fiveHour', 'remainingPercent': True, 'resetText': None}]},
        {'windows': [{'label': 'fiveHour', 'remainingPercent': -1, 'resetText': None}]},
        {'windows': [{'label': 'fiveHour', 'remainingPercent': 101, 'resetText': None}]},
        {'windows': [{'label': 'fiveHour', 'remainingPercent': 5, 'resetText': None, 'raw': 'synthetic-secret'}]},
    )]
    for index, payload in enumerate(invalid):
        if index % 12 == 0:
            a.now[0] += 60000
        result = await a.machine.put(UPLOAD, headers=auth(grant), json=payload)
        assert result.status_code == 400, (index, result.text)
        assert result.json() == {'error': 'invalid_request'}
        assert (await a.client.get('/v2/web/usage')).json() == {'reports': [good.json()]}
    for raw in ('{"provider":"claude",'+json.dumps(report)[1:],
                json.dumps(report).replace('"remainingPercent": 0', '"remainingPercent": NaN')):
        result = await a.machine.put(UPLOAD, headers={**auth(grant), 'Content-Type': 'application/json'}, content=raw)
        assert result.status_code == 400
    assert await a.pool.fetchval('SELECT report FROM web_usage_reports') == report


@pytest.mark.parametrize('kind', ['pending-expiry', 'pending-rollback', 'active-expiry', 'active-rollback', 'seen-rollback'])
async def test_cli_expiry_and_clock_rollback_are_durable_not_revivable(cli, kind):
    a = cli
    await register(a)
    await reauth(a)
    original = a.now[0]
    if kind.startswith('pending'):
        pair = await pending(a)
        a.now[0] += 300000 if kind == 'pending-expiry' else -1
        request = lambda: a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})
    else:
        grant = await connected(a)
        if kind == 'seen-rollback':
            a.now[0] += 60000
            assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 200
            a.now[0] -= 1
        else:
            a.now[0] += 30*86400000 if kind == 'active-expiry' else -1
        request = lambda: a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))
    assert (await request()).status_code == 401
    a.now[0] = original + 1
    assert (await request()).status_code == 401
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections') == 0


@pytest.mark.parametrize('closed', ['gate', 'legal', 'enabled', 'terms', 'consent', 'disabled'])
async def test_cli_disconnect_works_when_admission_is_closed(cli, closed):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    grant = await connected(a)
    if closed == 'gate':
        a.app.state.web.config['cli_ready'] = False
    elif closed in ('legal', 'enabled'):
        setattr(a.app.state.web, closed, False)
    elif closed == 'terms':
        a.app.state.web.terms = 'next'
    elif closed == 'consent':
        await a.pool.execute("UPDATE users SET consent='{}' WHERE id=$1", uid)
    else:
        # Intact credentials deliberately distinguish safe deletion admission.
        await a.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    result = await a.machine.request('DELETE', '/v2/cli/connection', headers=auth(grant))
    assert result.status_code == 204 and result.content == b''
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections WHERE user_id=$1', uid) == 0


@pytest.mark.parametrize('action', ['revoke', 'recover', 'password-codes', 'mfa-confirm',
                                  'consent', 'terms', 'generation', 'disabled', 'erase', 'secret'])
async def test_cli_lifecycle_revokes_pending_and_active_without_resurrection(cli, action):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    if action == 'revoke':
        async with a.pool.acquire() as c, c.transaction():
            await a.security.locked(c, uid)
            await a.security.revoke(c, uid)
    elif action == 'recover':
        result = await a.client.post('/v2/web/auth/recover', json={
            'username': 'alice', 'recoveryCode': account['recoveryCodes'][0], 'password': NEW_PASSWORD})
        assert result.status_code == 200, result.text
    elif action == 'password-codes':
        assert (await a.client.post('/v2/web/auth/recovery-codes', json={})).status_code == 200
    elif action == 'mfa-confirm':
        await enroll(a)
    elif action == 'consent':
        body = {k: v for k, v in registration().items() if k not in ('username', 'password')}
        assert (await a.client.post('/v2/web/consent', json=body)).status_code == 204
    elif action == 'terms':
        a.app.state.web.terms = 'new-terms'
    elif action == 'generation':
        await a.pool.execute('UPDATE web_credentials SET generation=$2 WHERE user_id=$1', uid, uuid4())
    elif action == 'disabled':
        await a.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    elif action == 'erase':
        assert (await a.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    else:
        a.app.state.web.secret = b'rotated-synthetic-secret-' * 3
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 401
    if action == 'disabled':
        await a.pool.execute('UPDATE users SET disabled=false WHERE id=$1', uid)
        assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    assert await a.pool.fetchval('SELECT count(*) FROM web_usage_reports WHERE user_id=$1', uid) == 0


@pytest.mark.parametrize('action', ['codes', 'recover', 'disable'])
async def test_cli_mfa_rotation_recovery_and_disable_revoke_all_grants(cli, action):
    a = cli
    await register(a)
    key, codes = await enroll(a)
    a.now[0] += 30000
    challenge = await login(a)
    assert (await a.client.post('/v2/web/auth/mfa', json={
        'challenge': challenge['challenge'], 'code': otp(key, at(a.now[0]))})).status_code == 200
    a.now[0] += 30000
    await reauth(a, otp(key, at(a.now[0])))
    grant, pair = await connected(a), await pending(a)
    if action == 'codes':
        assert (await a.client.post('/v2/web/security/recovery-codes', json={})).status_code == 200
    elif action == 'disable':
        assert (await a.client.post('/v2/web/security/totp/disable', json={})).status_code == 200
    else:
        a.now[0] += 60000
        challenge = await login(a)
        result = await a.client.post('/v2/web/auth/mfa/recover', json={
            'challenge': challenge['challenge'], 'recoveryCode': codes[0]})
        assert result.status_code == 200 and result.json()['restricted'] is True
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections') == 0
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 401


@pytest.mark.parametrize('operation', ['disable-restore', 'revoke'])
async def test_cli_administrator_total_revoke_and_suspension_restore(cli, operation):
    from test_web_admin import principal
    a = cli
    target = await register(a, 'target')
    uid = UUID(target['user']['id'])
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    await principal(a, 'operator', 'admin')
    route = '/v2/web/admin/users/'+str(uid)
    if operation == 'revoke':
        assert (await a.client.post(route+'/revoke', json={'reason': 'Synthetic review'})).status_code == 204
    else:
        assert (await a.client.put(route+'/status', json={
            'disabled': True, 'expectedVersion': 1, 'reason': 'Synthetic review'})).status_code == 204
        assert (await a.client.put(route+'/status', json={
            'disabled': False, 'expectedVersion': 2, 'reason': 'Synthetic restore'})).status_code == 204
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections WHERE user_id=$1', uid) == 0
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 401


async def test_cli_report_erasure_serializes_upload_pairing_and_preserves_codex(cli):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    assert (await a.client.put('/v2/web/usage/codex', json=manual_report(a, 'codex'))).status_code == 200
    # All three contend on the real user lock; whichever upload/pairing wins,
    # successful erasure must remove the report and every pre-erasure grant.
    results = await asyncio.gather(
        a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a)),
        a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']}),
        a.client.request('DELETE', '/v2/web/usage/claude', json={}))
    assert results[0].status_code in (200, 401) and results[1].status_code in (200, 401)
    assert results[2].status_code == 204
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections WHERE user_id=$1', uid) == 0
    assert [r['provider'] for r in (await a.client.get('/v2/web/usage')).json()['reports']] == ['codex']
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    if results[1].status_code == 200:
        assert (await a.machine.put(UPLOAD, headers=auth(results[1].json()), json=manual_report(a))).status_code == 401
    # Deleting Codex must not revoke an unrelated fresh Claude connection.
    fresh = await connected(a)
    assert (await a.client.request('DELETE', '/v2/web/usage/codex', json={})).status_code == 204
    assert (await a.machine.put(UPLOAD, headers=auth(fresh), json=manual_report(a))).status_code == 200


async def test_cli_explicit_migration_and_maintenance_preserve_report_and_live_grant(cli, db):
    a = cli
    _, url = db
    await register(a)
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 200
    before = await a.pool.fetchrow('SELECT * FROM web_usage_reports')
    await migrate(url)
    await migrate(url)
    assert await a.pool.fetchrow('SELECT * FROM web_usage_reports') == before
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections') == 2
    a.now[0] += 300000
    await maintain(a.pool, a.now[0])
    assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections') == 1
    assert await a.pool.fetchrow('SELECT * FROM web_usage_reports') == before
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 401
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 200


@pytest.mark.parametrize('operation', ['upload', 'connect'])
async def test_cli_lookup_before_erasure_cannot_publish_after_erasure(cli, monkeypatch, operation):
    a = cli
    await register(a)
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    started, release = asyncio.Event(), asyncio.Event()
    original = a.app.state.web.query

    async def paused(sql, *args):
        result = await original(sql, *args)
        if sql.startswith('SELECT user_id FROM web_cli_connections'):
            started.set()
            await release.wait()
        return result

    # Pause only after the genuine PostgreSQL lookup, not a synthetic auth result.
    monkeypatch.setattr(a.app.state.web, 'query', paused)
    request = (a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a)) if operation == 'upload'
               else a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']}))
    task = asyncio.create_task(request)
    try:
        await asyncio.wait_for(started.wait(), 5)
        assert (await a.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
        release.set()
        result = await asyncio.wait_for(task, 5)
        assert result.status_code == 401, result.text
        assert await a.pool.fetchval('SELECT count(*) FROM web_usage_reports') == 0
        assert await a.pool.fetchval('SELECT count(*) FROM web_cli_connections') == 0
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_cli_closed_gate_blocks_connect_upload_but_not_owned_management(cli):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    a.app.state.web.config['cli_ready'] = False
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 503
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 503
    listed = await a.client.get(BASE)
    assert listed.status_code == 200 and listed.json()['enabled'] is False
    assert len(listed.json()['connections']) == 2
    await a.pool.execute("UPDATE users SET consent='{}' WHERE id=$1", uid)
    assert (await a.client.get(BASE)).status_code == 200
    assert (await a.client.post(BASE, json=consent(a))).status_code == 403
    assert (await a.client.request('DELETE', BASE+'/'+pair['connection']['id'], json={})).status_code == 204
    a.app.state.web.config['cli_ready'] = True
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401


@pytest.mark.parametrize('field', ['quotaStorage', 'collectorProcessing', 'termsAccepted', 'adultConfirmed'])
async def test_cli_current_consent_checks_all_explicit_permissions(cli, field):
    a = cli
    account = await register(a)
    uid = UUID(account['user']['id'])
    await reauth(a)
    grant, pair = await connected(a), await pending(a)
    await a.pool.execute('UPDATE users SET consent=jsonb_set(consent,ARRAY[$2::text],\'false\'::jsonb) WHERE id=$1', uid, field)
    assert (await a.client.post(BASE, json=consent(a))).status_code == 403
    assert (await a.machine.put(UPLOAD, headers=auth(grant), json=manual_report(a))).status_code == 401
    assert (await a.machine.post('/v2/cli/connect', json={'pairingCode': pair['pairingCode']})).status_code == 401
