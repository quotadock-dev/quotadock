"""Web HTTP/DB regressions. Run only in the isolated disposable-PG runner.

Provider calls are constructor-injected synthetic inspectors, never real APIs.
OTP expected values come from the independent RFC4226 helper in test_security.
"""
import asyncio
import base64
import json
import threading
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import pytest
import pytest_asyncio
from cryptography.fernet import Fernet

from quotadock.app import at, create_app, digest, wire
from quotadock.migrate import migrate
from quotadock.security import Security
from quotadock.server import web_config_from_env
from quotadock.web import ACCESS, REFRESH, Keyring, Passwords
from test_http import db
from test_security import otp, secret


ORIGIN = 'https://localhost:8443'
PASSWORD = 'correct horse battery staple'
NEW_PASSWORD = 'replacement horse battery staple'
TERMS = 'beta-test-v1'


@pytest_asyncio.fixture
async def web(db):
    pool, _ = db
    now = [1780000000123]
    controls = SimpleNamespace(failure=False, started=None, release=None, calls=[], metrics=None,
                               cancelled=False, suppress_cancellation=False)

    async def inspector(provider, key):
        controls.calls.append((provider, key))
        if controls.started:
            controls.started.set()
            try:
                await controls.release.wait()
            except asyncio.CancelledError:
                controls.cancelled = True
                if not controls.suppress_cancellation:
                    raise
        if controls.failure:
            raise RuntimeError('raw-provider-error-with-' + key)
        if controls.metrics is not None:
            return {'provider': provider, 'status': 'ready', 'checkedAt': wire(at(now[0])),
                    'modelCount': None, 'metricsState': 'available', 'metrics': controls.metrics}
        return {'provider': provider, 'status': 'ready', 'checkedAt': wire(at(now[0])),
                'modelCount': 7, 'metricsState': 'not_exposed', 'metrics': []}

    config = {'origin': ORIGIN, 'auth_secret': 'synthetic-web-secret-' * 3,
              'terms_version': TERMS, 'legal_ready': True, 'custody_ready': True,
              'provider_keys': {'test': base64.b64encode(b'k' * 32).decode()},
              'provider_current_key': 'test'}
    security = Security({'test': Fernet.generate_key()}, 'test')
    app = create_app(pool=pool, clock=lambda: now[0], security=security,
                     web_config=config, provider_inspector=inspector)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 43123)),
                                base_url=ORIGIN, headers={'Origin': ORIGIN}) as client:
        yield SimpleNamespace(pool=pool, now=now, config=config, controls=controls,
                              app=app, client=client, security=security)


def registration(name='alice'):
    return {'username': name, 'password': PASSWORD, 'termsVersion': TERMS,
            'quotaStorage': True, 'collectorProcessing': True,
            'termsAccepted': True, 'adultConfirmed': True}


async def register(api, name='alice'):
    response = await api.client.post('/v2/web/auth/register', json=registration(name))
    assert response.status_code == 200, response.text
    return response.json()


async def reauth(api, code=None):
    body = {'password': PASSWORD}
    if code:
        body['code'] = code
    response = await api.client.post('/v2/web/auth/reauth', json=body)
    assert response.status_code == 204, response.text


async def connection(api, label='primary', key='synthetic-provider-key-A'):
    response = await api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': label, 'key': key, 'custodyConsent': True})
    assert response.status_code == 200, response.text
    return response.json()


async def enroll(api):
    await reauth(api)
    response = await api.client.post('/v2/web/security/totp/enroll', json={})
    assert response.status_code == 200, response.text
    enrollment = response.json()
    key = secret(enrollment)
    response = await api.client.post('/v2/web/security/totp/confirm', json={
        'enrollmentToken': enrollment['enrollmentToken'], 'code': otp(key, at(api.now[0]))})
    assert response.status_code == 200, response.text
    return key, response.json()['recoveryCodes']


async def login(api, name='alice', plain=PASSWORD):
    response = await api.client.post('/v2/web/auth/login', json={'username': name, 'password': plain})
    assert response.status_code == 200, response.text
    return response.json()


def manual_report(api, provider='claude', remaining=0):
    windows = [{'label': 'fiveHour', 'remainingPercent': remaining,
                'resetText': '1970-01-01T00:00:00.000Z' if provider == 'claude' else '14:00'}]
    if provider == 'claude':
        windows.append({'label': 'sevenDay', 'remainingPercent': None, 'resetText': None})
    return {'provider': provider,
            'source': 'claude_code_statusline' if provider == 'claude' else 'official_status_copy',
            'identity': 'unverified', 'providerObservedAt': None,
            'receivedAt': wire(at(api.now[0])), 'plan': None, 'windows': windows}


async def test_manual_usage_anonymous_csrf_and_method_contracts(web):
    api = web
    path = '/v2/web/usage/claude'
    for method, target, body in [('GET', '/v2/web/usage', None),
                                 ('PUT', path, manual_report(api)), ('DELETE', path, {})]:
        result = await api.client.request(method, target, **({'json': body} if body is not None else {}))
        assert result.status_code == 401 and result.json() == {'error': 'unauthorized'}
    await register(api)
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}
    assert (await api.client.put(path, headers={'Origin': 'https://evil.test'}, json=manual_report(api))).status_code == 403
    assert (await api.client.put(path, headers={'Content-Type': 'text/plain'}, content='{}')).status_code == 415
    for method, target in [('POST', path), ('GET', path), ('PUT', '/v2/web/usage'),
                           ('DELETE', '/v2/web/usage')]:
        assert (await api.client.request(method, target, json={})).status_code == 405
    assert (await api.client.put('/v2/web/usage/gemini', json=manual_report(api))).status_code == 404
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}


async def test_manual_usage_ownership_reconnect_receipt_and_zero_unknown(web, db):
    api = web
    owner = await register(api)
    uid = UUID(owner['user']['id'])
    reports = []
    for provider, remaining in [('claude', 0), ('codex', 62)]:
        body = manual_report(api, provider, remaining)
        if provider == 'codex':
            body['plan'] = 'Plus'
        result = await api.client.put('/v2/web/usage/' + provider, json=body)
        assert result.status_code == 200, result.text
        assert result.json() == {**body, 'importedAt': wire(at(api.now[0]))}
        reports.append(result.json())
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': reports}
    assert not api.controls.calls  # Consumer quota is never inferred from an API key.
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1', uid) == 0
        assert await c.fetchval('SELECT count(*) FROM accounts WHERE user_id=$1', uid) == 0
    # Same idempotent migration used by deployment, with already-persisted rows.
    await migrate(db[1])
    await migrate(db[1])
    assert (await api.client.post('/v2/web/auth/logout', json={})).status_code == 204
    assert (await api.client.get('/v2/web/usage')).status_code == 401
    api.now[0] += 8 * 86400000
    await login(api)
    stale = (await api.client.get('/v2/web/usage')).json()
    assert stale == {'reports': reports}  # Neither receipt nor import is relabeled as fresh.
    assert stale['reports'][0]['windows'][0]['remainingPercent'] == 0
    assert stale['reports'][0]['windows'][1]['remainingPercent'] is None
    # Resubmitting an old manual receipt changes importedAt only.
    original = {k: v for k, v in reports[0].items() if k != 'importedAt'}
    refreshed = await api.client.put('/v2/web/usage/claude', json=original)
    assert refreshed.status_code == 200, refreshed.text
    reports[0] = {**original, 'importedAt': wire(at(api.now[0]))}
    assert refreshed.json() == reports[0]
    api.client.cookies.clear()
    other = await register(api, 'other')
    assert other['user']['id'] != owner['user']['id']
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}
    await reauth(api)
    # Provider routes implicitly address B's own row; no foreign row ID exists.
    assert (await api.client.put('/v2/web/usage/claude', json=manual_report(api, remaining=99))).status_code == 200
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}
    api.client.cookies.clear()
    await login(api)
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': reports}
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM web_usage_reports WHERE user_id=$1', uid) == 2


async def test_manual_usage_rejects_non_normalized_or_raw_input_without_overwriting(web):
    api = web
    await register(api)
    body = manual_report(api)
    path = '/v2/web/usage/claude'
    good = await api.client.put(path, json=body)
    assert good.status_code == 200, good.text
    future = await api.client.put(path, json={**body, 'receivedAt': wire(at(api.now[0] + 1))})
    assert future.status_code == 400 and future.json() == {'error': 'invalid_request'}
    bad = [[], {}, {**body, 'raw': 'synthetic-secret-export'},
           {**body, 'importedAt': body['receivedAt']},
           *[{k: v for k, v in body.items() if k != missing} for missing in body],
           *[{**body, **change} for change in [
               {'provider': 'codex'}, {'provider': []}, {'source': 'official_status_copy'},
               {'source': 'api_key'}, {'identity': 'verified'}, {'providerObservedAt': body['receivedAt']},
               {'receivedAt': None}, {'receivedAt': '2026-02-30T00:00:00.000Z'},
               {'receivedAt': body['receivedAt'].replace('Z', '+00:00')},
               {'receivedAt': body['receivedAt'].replace('.123Z', 'Z')},
               {'receivedAt': wire(at(api.now[0] + 86400000))}, {'plan': 'made-up'}, {'plan': []},
               {'windows': []}, {'windows': {}}, {'windows': [body['windows'][0]] * 2},
               {'windows': body['windows'] + [body['windows'][0]]},
               {'windows': [{'label': 'fiveHour', 'remainingPercent': None, 'resetText': None}]},
           ]]]
    first = body['windows'][0]
    for change in [
        {'remainingPercent': True}, {'remainingPercent': '0'}, {'remainingPercent': []},
        {'remainingPercent': -0.01}, {'remainingPercent': 100.01}, {'remainingPercent': 10 ** 400},
        {'label': 'Session'}, {'label': []}, {'resetText': 123}, {'resetText': 'x' * 81},
        *[{'resetText': 'reset' + c} for c in ('\n', '\t', '\x00', '\x7f', '\x85', '\u200b')],
        {'raw': 'synthetic-secret-export'},
    ]:
        bad.append({**body, 'windows': [{**first, **change}, body['windows'][1]]})
    bad.extend({**body, 'windows': [{k: v for k, v in first.items() if k != missing}]}
               for missing in first)
    bad.append({**body, 'windows': [None]})
    for index, payload in enumerate(bad):
        # Exercise validation, not the separate existing 60/minute user/IP budget.
        if index % 15 == 0:
            api.now[0] += 60000
        result = await api.client.put(path, json=payload)
        assert result.status_code == 400, (index, result.text)
        assert result.json() == {'error': 'invalid_request'}
        assert 'synthetic-secret-export' not in result.text
    raw = json.dumps(body)
    for payload in ('{"provider":"claude",' + raw[1:],
                    raw.replace('"remainingPercent": 0', '"remainingPercent": NaN'),
                    raw.replace('"remainingPercent": 0', '"remainingPercent": 1e999'),
                    raw.replace('"remainingPercent": 0', '"remainingPercent": -Infinity')):
        result = await api.client.put(path, content=payload, headers={'Content-Type': 'application/json'})
        assert result.status_code == 400, result.text
    assert (await api.client.put('/v2/web/usage/codex', json=body)).status_code == 400
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': [good.json()]}
    async with api.pool.acquire() as c:
        stored = await c.fetchval('SELECT report FROM web_usage_reports')
        assert stored == body and 'raw' not in stored


async def test_manual_usage_official_codex_plan_allowlist_and_reset_boundaries(web):
    api = web
    await register(api)
    for plan in (None, 'Free', 'Plus', 'Enterprise', 'Business',
                 'Go', 'Pro 100', 'Pro 500', 'Business Premium', 'Enterprise (Automation)',
                 'Edu', 'Pro 200'):
        body = manual_report(api, 'codex', remaining=100)
        body['plan'] = plan
        body['windows'] = [{'label': 'sevenDay', 'remainingPercent': 100, 'resetText': '12:59 PM on 29 Feb'},
                           {'label': 'fiveHour', 'remainingPercent': 0, 'resetText': None}]
        result = await api.client.put('/v2/web/usage/codex', json=body)
        assert result.status_code == 200, result.text
        assert result.json() == {**body, 'importedAt': wire(at(api.now[0]))}
    expected = {**body, 'importedAt': wire(at(api.now[0]))}
    assert expected['plan'] == 'Pro 200'
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': [expected]}
    invalid = await api.client.put('/v2/web/usage/codex', json={**body, 'plan': 'Arbitrary Premium Plan'})
    assert invalid.status_code == 400 and invalid.json() == {'error': 'invalid_request'}
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': [expected]}
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM web_usage_reports') == 1
        assert (await c.fetchval('SELECT report FROM web_usage_reports'))['plan'] == 'Pro 200'


@pytest.mark.parametrize('provider,valid_resets,invalid_resets,invalid_plans', [
    ('claude', [None, '1970-01-01T00:00:00.000Z', '2024-02-29T23:59:59.000Z',
                '+010000-01-01T00:00:00.000Z', '+275760-09-13T00:00:00.000Z',
                '8640000000001 Unix seconds', '9007199254740991 Unix seconds'],
     ['', 'in 2 hours', '14:00', 'synthetic-secret-export', '1969-12-31T23:59:59.000Z',
      '2023-02-29T00:00:00.000Z', '2024-04-31T00:00:00.000Z', '2024-01-01T24:00:00.000Z',
      '2024-01-01T00:00:00.001Z', '2024-01-01T00:00:00Z', '2024-01-01T00:00:00.000+00:00',
      '+001970-01-01T00:00:00.000Z', '+275760-09-13T00:00:01.000Z',
      '0 Unix seconds', '8640000000000 Unix seconds', '9007199254740992 Unix seconds',
      '08640000000001 Unix seconds', '-1 Unix seconds', '8640000000001.0 Unix seconds'],
     ['Free', 'Plus', 'Max', 'Pro 200']),
    ('codex', [None, '00:00', '23:59', '1:00 AM', '12:59 PM', '00:00 on 29 Feb',
               '11:00 PM on 30 Apr', '09:05 on 31 Dec'],
     ['', 'in 2 hours', 'synthetic-secret-export', '1970-01-01T00:00:00.000Z',
      '24:00', '12:60', '0:00 AM', '01:00 PM', '1:00 am', '14:00 on 30 Feb',
      '14:00 on 31 Apr', '14:00 on 31 Jun', '14:00 on 31 Sep', '14:00 on 31 Nov',
      '14:00 on 01 Jan', '14:00 on 0 Jan', '14:00 on 32 Jan', '14:00 on 1 JAN',
      '14:00 on 1 Jan 2026', '14:00 UTC', '14:00\n'],
     ['Pro', 'Max', 'Max 5x', 'Max 20x', 'ChatGPT Plus', 'ChatGPT Pro', 'Team',
      'Pro200', 'BusinessPremium', 'Enterprise(Automation)', 'Arbitrary Premium Plan']),
])
async def test_manual_usage_source_specific_shapes_preserve_saved_report(
        web, provider, valid_resets, invalid_resets, invalid_plans):
    api = web
    await register(api)
    path = '/v2/web/usage/' + provider
    body = manual_report(api, provider, 62.5 if provider == 'claude' else 62)
    for reset in valid_resets:
        body['windows'][0]['resetText'] = reset
        result = await api.client.put(path, json=body)
        assert result.status_code == 200, (reset, result.text)
        assert result.json() == {**body, 'importedAt': wire(at(api.now[0]))}
    expected = result.json()
    invalid = [{**body, 'plan': plan} for plan in invalid_plans]
    invalid.extend({**body, 'windows': [{**body['windows'][0], 'resetText': reset}]}
                   for reset in invalid_resets)
    if provider == 'codex':
        invalid.extend({**body, 'windows': [{**body['windows'][0], 'remainingPercent': value}]}
                       for value in (62.5, 0.1, 99.999, None, True))
    for index, payload in enumerate(invalid):
        if index % 10 == 0:
            api.now[0] += 60000
        rejected = await api.client.put(path, json=payload)
        assert rejected.status_code == 400, (index, rejected.text)
        assert rejected.json() == {'error': 'invalid_request'}
        assert (await api.client.get('/v2/web/usage')).json() == {'reports': [expected]}
        async with api.pool.acquire() as c:
            saved = await c.fetchrow('SELECT report,imported_at FROM web_usage_reports')
            assert saved['report'] == body and wire(saved['imported_at']) == expected['importedAt']


async def test_manual_usage_legal_closed_and_disabled_auth_preserve_erasure(web):
    api = web
    await register(api)
    body = manual_report(api)
    assert (await api.client.put('/v2/web/usage/claude', json=body)).status_code == 200
    await reauth(api)
    api.app.state.web.terms = 'next-version'
    for method, path in [('GET', '/v2/web/usage'), ('PUT', '/v2/web/usage/claude')]:
        result = await api.client.request(method, path, json=body)
        assert result.status_code == 403 and result.json() == {'error': 'consent_required'}
    api.app.state.web.legal = False
    assert (await api.client.get('/v2/web/usage')).status_code == 403
    assert (await api.client.put('/v2/web/usage/claude', json=body)).status_code == 403
    assert (await api.client.post('/v2/web/consent', json={
        'termsVersion': 'next-version', 'quotaStorage': True, 'collectorProcessing': True,
        'termsAccepted': True, 'adultConfirmed': True})).status_code == 503
    assert (await api.client.post('/v2/web/auth/register', json=registration('other'))).status_code == 503
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
    api.app.state.web.enabled = False
    for method, path in [('GET', '/v2/web/usage'), ('PUT', '/v2/web/usage/claude'), ('DELETE', '/v2/web/usage/claude')]:
        result = await api.client.request(method, path, json=body if method == 'PUT' else {})
        assert result.status_code == 503 and result.json() == {'error': 'authentication_unavailable'}


async def test_manual_usage_custody_stays_closed_and_sensitive_delete_requires_proof(web):
    api = web
    account = await register(api)
    uid = UUID(account['user']['id'])
    api.app.state.web.custody = False
    api.app.state.web.box = Keyring(None, None)
    report = manual_report(api)
    assert (await api.client.put('/v2/web/usage/claude', json=report)).status_code == 200
    assert (await api.client.get('/v2/web/usage')).json()['reports'][0]['identity'] == 'unverified'
    assert (await api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': 'no', 'key': 'synthetic-key', 'custodyConsent': True})).status_code == 403
    result = await api.client.request('DELETE', '/v2/web/usage/claude', json={})
    assert result.status_code == 403 and result.json() == {'error': 'password_reauthentication_required'}
    await reauth(api)
    api.now[0] += 300000
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 403
    await reauth(api)
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={'userId': str(uid)})).status_code == 400
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}
    for provider in ('claude', 'codex'):
        assert (await api.client.put('/v2/web/usage/' + provider, json=manual_report(api, provider))).status_code == 200
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 204
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM web_usage_reports WHERE user_id=$1', uid) == 0
    assert (await api.client.get('/v2/web/usage')).status_code == 401


async def test_manual_usage_mfa_proof_and_revoked_session_cannot_mutate(web):
    api = web
    await register(api)
    assert (await api.client.put('/v2/web/usage/claude', json=manual_report(api))).status_code == 200
    key, _ = await enroll(api)
    # Enrollment revokes the old authenticated family as before.
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 401
    api.now[0] += 30000
    challenge = await login(api)
    code = otp(key, at(api.now[0]))
    result = await api.client.post('/v2/web/auth/mfa', json={'challenge': challenge['challenge'], 'code': code})
    assert result.status_code == 200, result.text
    result = await api.client.request('DELETE', '/v2/web/usage/claude', json={})
    assert result.status_code == 403 and result.json() == {'error': 'password_reauthentication_required'}
    assert (await api.client.post('/v2/web/auth/reauth', json={'password': PASSWORD, 'code': code})).status_code == 401
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 204
    assert (await api.client.put('/v2/web/usage/claude', json=manual_report(api))).status_code == 200
    old_access = api.client.cookies[ACCESS]
    assert (await api.client.post('/v2/web/auth/refresh', json={})).status_code == 200
    assert (await api.client.request('DELETE', '/v2/web/usage/claude', json={})).status_code == 403
    for method, path in [('GET', '/v2/web/usage'), ('PUT', '/v2/web/usage/claude'), ('DELETE', '/v2/web/usage/claude')]:
        result = await api.client.request(method, path, headers={'Cookie': ACCESS + '=' + old_access},
                                          json=manual_report(api) if method == 'PUT' else {})
        assert result.status_code == 401, result.text
    assert len((await api.client.get('/v2/web/usage')).json()['reports']) == 1


async def test_api_key_metrics_never_create_consumer_usage_reports(web):
    api = web
    await register(api)
    api.controls.metrics = [{'kind': 'key_budget', 'currency': 'USD', 'remaining': 40,
                             'limit': 100, 'used': 60, 'resetPeriod': 'weekly'}]
    result = await api.client.post('/v2/web/connections', json={
        'provider': 'openrouter', 'label': 'API budget', 'key': 'synthetic-budget-key', 'custodyConsent': True})
    assert result.status_code == 200, result.text
    result = await api.client.post('/v2/web/connections/' + result.json()['id'] + '/refresh', json={})
    assert result.status_code == 200, result.text
    assert result.json()['metrics'] == api.controls.metrics
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}


async def test_web_migration_preserves_existing_apple_identity_and_bearer_session(db):
    pool, url = db
    uid, family = uuid4(), uuid4()
    now = 1780000000123
    credential = 'synthetic-existing-native-session-'.ljust(43, 'x')
    consent = {'quotaStorage': True, 'collectorProcessing': True}
    async with pool.acquire() as c:
        # Reproduce the old NOT NULL contract with an existing principal/session.
        await c.execute('ALTER TABLE users ALTER COLUMN apple_hash SET NOT NULL')
        await c.execute('INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,$3)', uid, 'existing-apple-subject-hash', consent)
        await c.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, uid, at(now + 86400000))
        await c.execute('INSERT INTO sessions(hash,user_id,expires_at,family_id) VALUES($1,$2,$3,$4)', digest(credential), uid, at(now + 3600000), family)
    await migrate(url)
    await migrate(url)
    app = create_app(pool=pool, clock=lambda: now)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 1)), base_url=ORIGIN) as client:
        response = await client.get('/v2/me', headers={'Authorization': 'Bearer ' + credential})
        assert response.status_code == 200
        assert response.json()['id'] == str(uid) and response.json()['consent'] == consent
    async with pool.acquire() as c:
        assert await c.fetchval('SELECT apple_hash FROM users WHERE id=$1', uid) == 'existing-apple-subject-hash'
        assert not await c.fetchval('SELECT count(*) FROM web_credentials WHERE user_id=$1', uid)
        # A genuine SQL NULL remains possible for a different web-only principal.
        await c.execute('INSERT INTO users(id,consent) VALUES($1,$2)', uuid4(), consent)


async def test_registration_cookie_identity_and_consent_persistence(web):
    api = web
    config = (await api.client.get('/v2/web/config')).json()
    assert config['enabled'] and config['legalReady'] and config['custodyReady']
    assert len(config['providers']) == 8  # Real parent's catalog, not a test override.
    response = await api.client.post('/v2/web/auth/register', json=registration('Alice'))
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {'user', 'recoveryCodes'}
    assert body['user']['username'] == 'alice' and len(body['recoveryCodes']) == 10
    for raw in response.headers.get_list('set-cookie'):
        assert 'Secure' in raw and 'HttpOnly' in raw and 'SameSite=strict' in raw
        assert 'Path=/' in raw and 'Domain=' not in raw
    uid = UUID(body['user']['id'])
    async with api.pool.acquire() as c:
        user = await c.fetchrow('SELECT * FROM users WHERE id=$1', uid)
        cred = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)
        assert user['apple_hash'] is None
        assert user['background_collection'] is False and user['history_storage'] is False
        for table in ('accounts', 'collectors', 'collector_pairs'):
            assert await c.fetchval('SELECT count(*) FROM '+table+' WHERE user_id=$1', uid) == 0
        assert cred['password_hash'].startswith('$argon2id$v=19$m=65536,t=3,p=1$')
        assert PASSWORD not in cred['password_hash']
        assert cred['accepted_at'] == at(api.now[0]) and cred['terms_version'] == TERMS
        assert cred['quota_storage'] and cred['collector_processing']
        assert user['consent'] == {'quotaStorage': True, 'collectorProcessing': True,
                                   'termsAccepted': True, 'adultConfirmed': True,
                                   'termsVersion': TERMS, 'acceptedAt': wire(at(api.now[0]))}
        codes = await c.fetch('SELECT hash FROM web_password_recovery WHERE user_id=$1', uid)
        assert {r['hash'] for r in codes} == {digest(x) for x in body['recoveryCodes']}
        assert not await c.fetchval('SELECT count(*) FROM security_apple_families')
        family = await c.fetchrow('SELECT * FROM web_families WHERE user_id=$1', uid)
        assert family['method'] == 'password' and family['authenticated_at'] == at(api.now[0])
    assert (await api.client.get('/v2/web/session')).json() == {
        'user': body['user'], 'termsVersion': TERMS, 'consentRequired': False}
    # Cookie credential is not a native bearer credential.
    assert (await api.client.get('/v2/me', headers={'Authorization': 'Bearer '+api.client.cookies[ACCESS]})).status_code == 401


@pytest.mark.parametrize('change', [{'termsVersion': 'stale'}, {'quotaStorage': False},
                                  {'collectorProcessing': 1}, {'quotaStorage': 'true'}])
async def test_false_or_stale_registration_consent_rejected(web, change):
    response = await web.client.post('/v2/web/auth/register', json={**registration(), **change})
    assert response.status_code == 400
    async with web.pool.acquire() as c:
        assert not await c.fetchval('SELECT count(*) FROM web_credentials')


@pytest.mark.parametrize('field', ['termsAccepted', 'adultConfirmed'])
@pytest.mark.parametrize('invalid', ['missing', False, None, 0, 1, 'true', [], {}])
@pytest.mark.parametrize('renewal', [False, True])
async def test_explicit_adult_and_terms_acceptance_are_strict_and_atomic(web, field, invalid, renewal):
    api = web
    if renewal:
        created = await register(api)
        api.app.state.web.terms = 'updated-policy'
        api.now[0] += 60000
    body = registration()
    if renewal:
        body = {k: v for k, v in body.items() if k not in ('username', 'password')}
        body['termsVersion'] = 'updated-policy'
    if invalid == 'missing':
        body.pop(field)
    else:
        body[field] = invalid
    path = '/v2/web/consent' if renewal else '/v2/web/auth/register'
    assert (await api.client.post(path, json=body)).status_code == 400
    async with api.pool.acquire() as c:
        if renewal:
            uid = UUID(created['user']['id'])
            credential = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)
            consent = await c.fetchval('SELECT consent FROM users WHERE id=$1', uid)
            assert credential['terms_version'] == consent['termsVersion'] == TERMS
            assert wire(credential['accepted_at']) == consent['acceptedAt'] == wire(at(api.now[0] - 60000))
        else:
            assert await c.fetchval('SELECT count(*) FROM users') == 0
            assert await c.fetchval('SELECT count(*) FROM web_credentials') == 0


async def test_csrf_json_method_and_get_have_no_domain_mutation(web):
    api = web
    for origin in ('https://evil.test', 'null', ORIGIN+'/', ORIGIN+'.evil.test'):
        assert (await api.client.post('/v2/web/auth/register', headers={'Origin': origin}, json=registration())).status_code == 403
    assert (await api.client.post('/v2/web/auth/register', headers={'Content-Type': 'text/plain'}, content=json.dumps(registration()))).status_code == 415
    assert (await api.client.patch('/v2/web/auth/register', json=registration())).status_code == 405
    await register(api)
    before = dict(api.client.cookies)
    assert (await api.client.get('/v2/web/auth/logout')).status_code == 404
    assert (await api.client.get('/v2/web/me')).status_code == 404
    assert (await api.client.get('/v2/web/session')).status_code == 200
    assert dict(api.client.cookies) == before
    result = await api.client.options('/v2/web/session', headers={'Origin': 'https://evil.test'})
    assert result.status_code == 405 and 'access-control-allow-origin' not in result.headers


async def test_login_dummy_hash_and_committed_username_budget(web):
    api = web
    await register(api)
    api.client.cookies.clear()
    wrong = await api.client.post('/v2/web/auth/login', json={'username': 'alice', 'password': NEW_PASSWORD})
    missing = await api.client.post('/v2/web/auth/login', json={'username': 'missing', 'password': NEW_PASSWORD})
    assert wrong.status_code == missing.status_code == 401
    assert wrong.json() == missing.json() == {'error': 'invalid_credentials'}
    assert api.app.state.web.passwords.dummy.startswith('$argon2id$')
    for _ in range(4):
        assert (await api.client.post('/v2/web/auth/login', json={'username': 'missing', 'password': NEW_PASSWORD})).status_code == 401
    assert (await api.client.post('/v2/web/auth/login', json={'username': 'missing', 'password': NEW_PASSWORD})).status_code == 429
    assert (await api.client.get('/v2/web/session')).status_code == 401


async def test_refresh_rotates_and_replay_revokes_family_without_primary_uplift(web):
    api = web
    created = await register(api)
    old_refresh, old_access = api.client.cookies[REFRESH], api.client.cookies[ACCESS]
    await reauth(api)
    api.now[0] += 360000
    result = await api.client.post('/v2/web/auth/refresh', json={})
    assert result.status_code == 200 and result.json() == {'user': created['user']}
    assert api.client.cookies[REFRESH] != old_refresh and api.client.cookies[ACCESS] != old_access
    async with api.pool.acquire() as c:
        family = await c.fetchrow('SELECT * FROM web_families')
        assert family['authenticated_at'] == at(api.now[0]-360000)
        assert not await c.fetchval('SELECT count(*) FROM web_proofs')
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 403
    assert (await api.client.post('/v2/web/auth/refresh', headers={'Cookie': REFRESH+'='+old_refresh}, json={})).status_code == 401
    assert (await api.client.get('/v2/web/session')).status_code == 401


async def test_terms_change_requires_new_explicit_server_timestamp(web):
    api = web
    created = await register(api)
    api.app.state.web.terms = 'beta-test-v2'
    session = await api.client.get('/v2/web/session')
    assert session.json()['consentRequired'] is True
    assert (await api.client.get('/v2/web/connections')).status_code == 403
    assert (await api.client.post('/v2/web/consent', json={k: v for k, v in registration().items() if k not in ('username', 'password')})).status_code == 400
    api.now[0] += 60000
    result = await api.client.post('/v2/web/consent', json={'termsVersion': 'beta-test-v2', 'quotaStorage': True, 'collectorProcessing': True, 'termsAccepted': True, 'adultConfirmed': True})
    assert result.status_code == 204
    async with api.pool.acquire() as c:
        row = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', UUID(created['user']['id']))
        assert row['accepted_at'] == at(api.now[0]) and row['terms_version'] == 'beta-test-v2'
        consent = await c.fetchval('SELECT consent FROM users WHERE id=$1', UUID(created['user']['id']))
        assert consent == {'quotaStorage': True, 'collectorProcessing': True,
                           'termsAccepted': True, 'adultConfirmed': True,
                           'termsVersion': 'beta-test-v2', 'acceptedAt': wire(at(api.now[0]))}
        assert await c.fetchval('SELECT background_collection FROM users WHERE id=$1', UUID(created['user']['id'])) is False
    assert (await api.client.get('/v2/web/session')).json()['consentRequired'] is False


async def test_legacy_same_version_consent_requires_explicit_adult_acceptance_without_losing_security(web):
    api = web
    created = await register(api)
    uid = UUID(created['user']['id'])
    async with api.pool.acquire() as c:
        await c.execute('UPDATE users SET consent=$2 WHERE id=$1', uid,
                        {'quotaStorage': True, 'collectorProcessing': True})
    assert (await api.client.get('/v2/web/session')).json()['consentRequired'] is True
    assert (await api.client.get('/v2/web/usage')).status_code == 403
    assert (await api.client.get('/v2/web/connections')).status_code == 403
    assert (await api.client.get('/v2/web/security')).status_code == 200
    await reauth(api)
    assert (await api.client.post('/v2/web/auth/recovery-codes', json={})).status_code == 200
    consent = {k: v for k, v in registration().items() if k not in ('username', 'password')}
    assert (await api.client.post('/v2/web/consent', json=consent)).status_code == 204
    assert (await api.client.get('/v2/web/session')).json()['consentRequired'] is False
    assert (await api.client.get('/v2/web/usage')).json() == {'reports': []}


async def test_key_custody_safe_dto_rotation_failure_retention_and_tenant_scope(web):
    api = web
    owner = await register(api)
    conn = await connection(api)
    assert set(conn) == {'id', 'provider', 'label', 'keyConfigured', 'status', 'version',
                         'checkedAt', 'modelCount', 'metricsState', 'metrics', 'lastError'}
    assert conn['status'] == 'unchecked' and conn['checkedAt'] is None
    async with api.pool.acquire() as c:
        stored = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1', UUID(conn['id']))
        assert 'synthetic-provider-key-A' not in stored['ciphertext']
        assert stored['custody_version'] == TERMS and stored['custody_accepted_at'] == at(api.now[0])
        assert not await c.fetchval('SELECT count(*) FROM accounts')
    response = await api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={})
    assert response.status_code == 200, response.text
    good = response.json()
    assert good['status'] == 'ready' and good['modelCount'] == 7
    assert good['metrics'] == [] and good['metricsState'] == 'not_exposed'
    api.now[0] += 31000
    api.controls.failure = True
    bad = await api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={})
    assert bad.status_code == 200, bad.text
    assert bad.json()['lastError'] == 'unavailable'
    assert bad.json()['checkedAt'] == good['checkedAt'] and bad.json()['modelCount'] == 7
    assert 'synthetic-provider-key-A' not in bad.text and 'raw-provider' not in bad.text
    assert (await api.client.put(f"/v2/web/connections/{conn['id']}", json={'key': 'new-secret', 'custodyConsent': True})).status_code == 403
    await reauth(api)
    rotated = await api.client.put(f"/v2/web/connections/{conn['id']}", json={'key': 'new-secret', 'custodyConsent': True})
    assert rotated.status_code == 200, rotated.text
    assert rotated.json()['version'] == 2 and rotated.json()['checkedAt'] is None and rotated.json()['modelCount'] is None
    assert rotated.json()['status'] == 'unchecked' and rotated.json()['metrics'] == []
    api.client.cookies.clear()
    await register(api, 'other')
    assert (await api.client.get('/v2/web/connections')).json() == {'connections': []}
    for method in ('PUT', 'DELETE'):
        body = {'key': 'foreign-secret', 'custodyConsent': True} if method == 'PUT' else {}
        assert (await api.client.request(method, f"/v2/web/connections/{conn['id']}", json=body)).status_code == 404
    assert (await api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={})).status_code == 404
    assert owner['user']['id'] != (await api.client.get('/v2/web/session')).json()['user']['id']


async def test_password_recovery_is_single_use_restricted_and_preserves_mfa(web):
    api = web
    account = await register(api)
    uid = UUID(account['user']['id'])
    key, mfa_codes = await enroll(api)
    api.now[0] += 60000
    pending = await login(api)
    assert pending['mfaRequired'] is True
    # Seed additional existing machine grants to prove global revocation.
    async with api.pool.acquire() as c:
        await c.execute('INSERT INTO collectors(id,hash,user_id,account_ids,expires_at) VALUES($1,$2,$3,$4,$5)', uuid4(), digest('collector'), uid, [], at(api.now[0]+600000))
        await c.execute('INSERT INTO collector_pairs(polling_hash,code_hash,expires_at,user_id) VALUES($1,$2,$3,$4)', digest('poll'), digest('pair'), at(api.now[0]+600000), uid)
        before = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', uid)
    result = await api.client.post('/v2/web/auth/recover', json={
        'username': 'alice', 'recoveryCode': account['recoveryCodes'][0], 'password': NEW_PASSWORD})
    assert result.status_code == 200 and result.json() == {'reauthenticate': True}
    assert (await api.client.get('/v2/web/session')).status_code == 401
    async with api.pool.acquire() as c:
        after = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', uid)
        assert before['secret'] == after['secret'] and before['generation'] == after['generation']
        assert before['last_counter'] == after['last_counter']
        assert after['pending'] is None
        for table in ('sessions', 'session_families', 'collectors', 'collector_pairs', 'web_login_challenges', 'security_login_challenges', 'security_assurance'):
            assert not await c.fetchval(f'SELECT count(*) FROM {table} WHERE user_id=$1', uid)
        assert await c.fetchval('SELECT count(*) FROM security_recovery_codes WHERE user_id=$1', uid) == len(mfa_codes)
    # Consumed password proof/challenge cannot mint a session after reset.
    assert (await api.client.post('/v2/web/auth/mfa', json={'challenge': pending['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 401
    api.now[0] += 60000
    replay = await api.client.post('/v2/web/auth/recover', json={
        'username': 'alice', 'recoveryCode': account['recoveryCodes'][0], 'password': PASSWORD})
    assert replay.status_code == 401
    challenge = await login(api, plain=NEW_PASSWORD)
    assert challenge['mfaRequired'] is True
    completed = await api.client.post('/v2/web/auth/mfa', json={'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))})
    assert completed.status_code == 200 and set(completed.json()) == {'user'}
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 403


async def test_mfa_replay_recent_password_proof_and_erasure(web):
    api = web
    account = await register(api)
    key, _ = await enroll(api)
    api.now[0] += 60000
    challenge = await login(api)
    assert (await api.client.get('/v2/web/session')).status_code == 401
    proof = {'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))}
    outcomes = await asyncio.gather(*(api.client.post('/v2/web/auth/mfa', json=proof) for _ in range(2)))
    assert sorted(x.status_code for x in outcomes) == [200, 401]
    # Login OTP cannot be replayed for sensitive reauth in the same counter.
    assert (await api.client.post('/v2/web/auth/reauth', json={'password': PASSWORD, 'code': proof['code']})).status_code == 401
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    assert (await api.client.post('/v2/web/auth/recovery-codes', json={})).status_code == 200
    api.now[0] += 300000
    assert (await api.client.request('DELETE', '/v2/web/me', json={})).status_code == 403
    await reauth(api, otp(key, at(api.now[0])))
    result = await api.client.request('DELETE', '/v2/web/me', json={})
    assert result.status_code == 204
    async with api.pool.acquire() as c:
        uid = UUID(account['user']['id'])
        assert not await c.fetchval('SELECT id FROM users WHERE id=$1', uid)
        assert not await c.fetchval('SELECT count(*) FROM web_credentials WHERE user_id=$1', uid)
        assert not await c.fetchval('SELECT count(*) FROM web_password_recovery WHERE user_id=$1', uid)


@pytest.mark.parametrize('action', ['rotate', 'delete', 'logout', 'recover', 'revoke', 'disabled', 'cancel'])
async def test_inspection_late_results_discarded_after_lifecycle_changes(web, action):
    api = web
    account = await register(api)
    conn = await connection(api)
    await reauth(api)
    api.controls.started, api.controls.release = asyncio.Event(), asyncio.Event()
    job = asyncio.create_task(api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={}))
    await asyncio.wait_for(api.controls.started.wait(), 5)
    # A simultaneous refresh cannot enter the inspector while the lease is held.
    overlap = await api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={})
    assert overlap.status_code == 409
    try:
        if action == 'rotate':
            result = await api.client.put(f"/v2/web/connections/{conn['id']}", json={'key': 'rotated-key', 'custodyConsent': True})
            assert result.status_code == 200, result.text
        elif action == 'delete':
            assert (await api.client.request('DELETE', f"/v2/web/connections/{conn['id']}", json={})).status_code == 204
        elif action == 'logout':
            assert (await api.client.post('/v2/web/auth/logout', json={})).status_code == 204
        elif action == 'recover':
            result = await api.client.post('/v2/web/auth/recover', json={'username': 'alice', 'recoveryCode': account['recoveryCodes'][0], 'password': NEW_PASSWORD})
            assert result.status_code == 200, result.text
        elif action == 'revoke':
            async with api.pool.acquire() as c, c.transaction():
                await api.security.locked(c, UUID(account['user']['id']))
                await api.security.revoke(c, UUID(account['user']['id']))
        elif action == 'disabled':
            # Leave credentials and lease intact to distinguish the disabled
            # publication guard from the administrator's separate revocation.
            await api.pool.execute('UPDATE users SET disabled=true WHERE id=$1', UUID(account['user']['id']))
        else:
            job.cancel()
        api.controls.release.set()
        if action == 'cancel':
            with pytest.raises(asyncio.CancelledError):
                await job
        else:
            response = await asyncio.wait_for(job, 5)
            assert response.status_code in (401, 409), response.text
        async with api.pool.acquire() as c:
            row = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1', UUID(conn['id']))
            if row:
                assert row['checked_at'] is None and row['model_count'] is None and row['metrics'] == []
    finally:
        api.controls.release.set()
        if not job.done():
            job.cancel()
            await asyncio.gather(job, return_exceptions=True)


async def test_ciphertext_row_swap_fails_before_provider_call(web):
    api = web
    await register(api)
    a, b = await connection(api, 'one'), await connection(api, 'two')
    async with api.pool.acquire() as c:
        ciphertext = await c.fetchval('SELECT ciphertext FROM web_connections WHERE id=$1', UUID(a['id']))
        await c.execute('UPDATE web_connections SET ciphertext=$2 WHERE id=$1', UUID(b['id']), ciphertext)
    result = await api.client.post(f"/v2/web/connections/{b['id']}/refresh", json={})
    assert result.status_code == 503 and result.json() == {'error': 'custody_unavailable'}
    assert not api.controls.calls


def test_keyring_binds_user_provider_kid_and_random_nonce():
    uid, cid = uuid4(), uuid4()
    # Same material under two IDs: a kid substitution is detected by AAD,
    # rather than merely failing because a different decryption key was used.
    ring = Keyring({'a': base64.b64encode(b'a'*32).decode(), 'b': base64.b64encode(b'a'*32).decode()}, 'a')
    first = ring.seal(uid, cid, 'openai', 'secret')
    assert first != ring.seal(uid, cid, 'openai', 'secret')
    assert ring.open(uid, cid, 'openai', first) == 'secret'
    for user, connection_id, provider, ciphertext in (
        (uuid4(), cid, 'openai', first), (uid, uuid4(), 'openai', first),
        (uid, cid, 'anthropic', first), (uid, cid, 'openai', 'b:'+first.split(':', 1)[1])):
        with pytest.raises(Exception) as error:
            ring.open(user, connection_id, provider, ciphertext)
        assert error.value.code == 'custody_unavailable'


async def test_missing_auth_keyring_and_legal_are_failclosed(web):
    api = web
    await register(api)
    api.app.state.web.box = Keyring(None, None)
    assert (await api.client.get('/v2/web/config')).json()['custodyReady'] is False
    assert (await api.client.post('/v2/web/connections', json={'provider': 'openai', 'label': 'one', 'key': 'key', 'custodyConsent': True})).status_code == 503
    api.app.state.web.legal = False
    assert (await api.client.post('/v2/web/auth/register', json=registration('newuser'))).status_code == 503
    assert (await api.client.get('/v2/web/session')).json()['consentRequired'] is True
    assert (await api.client.get('/v2/web/connections')).status_code == 403
    disabled = create_app(pool=api.pool, web_config={**api.config, 'auth_secret': None})
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=disabled, client=('127.0.0.1', 1)), base_url=ORIGIN) as client:
        assert (await client.get('/v2/web/config')).json()['enabled'] is False
        assert (await client.post('/v2/web/auth/login', json={'username': 'alice', 'password': PASSWORD})).status_code == 503


def test_production_legal_flags_cannot_activate_missing_owner_policy():
    config = web_config_from_env({'QUOTADOCK_WEB_LEGAL_READY': '1', 'QUOTADOCK_WEB_CUSTODY_READY': '1',
                                  'QUOTADOCK_TERMS_VERSION': TERMS})
    assert config['legal_ready'] is False and config['custody_ready'] is False


@pytest.mark.parametrize('provider,metrics', [
    ('deepseek', [{'kind': 'balance', 'currency': 'USD', 'remaining': -3.25},
                  {'kind': 'balance', 'currency': 'CNY', 'remaining': 0}]),
    ('openrouter', [{'kind': 'key_budget', 'currency': 'USD', 'remaining': -1.5,
                    'limit': 10, 'used': 987.25, 'resetPeriod': 'daily'}]),
    ('openrouter', [{'kind': 'key_budget', 'currency': 'USD', 'remaining': None,
                    'limit': None, 'used': 987.25, 'resetPeriod': None}]),
])
async def test_financial_metrics_preserve_negative_and_null_remaining_without_inference(web, provider, metrics):
    api = web
    await register(api)
    api.controls.metrics = metrics
    result = await api.client.post('/v2/web/connections', json={'provider': provider, 'label': 'credits',
                                  'key': 'synthetic-credit-key', 'custodyConsent': True})
    assert result.status_code == 200, result.text
    conn = result.json()
    result = await api.client.post(f"/v2/web/connections/{conn['id']}/refresh", json={})
    assert result.status_code == 200, result.text
    assert result.json()['status'] == 'ready' and result.json()['metrics'] == metrics
    async with api.pool.acquire() as c:
        assert await c.fetchval('SELECT metrics FROM web_connections WHERE id=$1', UUID(conn['id'])) == metrics


async def test_mfa_recovery_is_separate_restricted_factor_replacement(web):
    api = web
    account = await register(api)
    _, codes = await enroll(api)
    api.now[0] += 60000
    challenge = await login(api)
    # An account password code cannot act as an MFA lost-factor proof.
    bad = await api.client.post('/v2/web/auth/mfa/recover', json={
        'challenge': challenge['challenge'], 'recoveryCode': account['recoveryCodes'][0]})
    assert bad.status_code == 401
    result = await api.client.post('/v2/web/auth/mfa/recover', json={
        'challenge': challenge['challenge'], 'recoveryCode': codes[0]})
    assert result.status_code == 200, result.text
    grant = result.json()
    assert grant['restricted'] is True and not {'user', 'sessionToken', 'refreshToken'} & grant.keys()
    assert (await api.client.get('/v2/web/session')).status_code == 401
    assert (await api.client.post('/v2/web/auth/mfa/recover', json={
        'challenge': challenge['challenge'], 'recoveryCode': codes[0]})).status_code == 401
    async with api.pool.acquire() as c:
        uid = UUID(account['user']['id'])
        assert await c.fetchval('SELECT count(*) FROM security_recovery_codes WHERE user_id=$1 AND hash=$2', uid, digest(codes[0])) == 0
        assert await c.fetchval('SELECT count(*) FROM web_password_recovery WHERE user_id=$1', uid) == 10
    result = await api.client.post('/v2/web/security/totp/confirm', json={
        'enrollmentToken': grant['enrollmentToken'], 'code': otp(secret(grant), at(api.now[0]))})
    assert result.status_code == 200, result.text
    assert result.json()['reauthenticate'] is True
    assert (await api.client.get('/v2/web/session')).status_code == 401


async def test_recovery_code_regeneration_requires_strict_recency_and_preserves_code_domains(web):
    api = web
    account = await register(api)
    uid = UUID(account['user']['id'])
    key, old_mfa = await enroll(api)
    api.now[0] += 60000
    challenge = await login(api)
    assert (await api.client.post('/v2/web/auth/mfa', json={
        'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 200
    for path in ('/v2/web/auth/recovery-codes', '/v2/web/security/recovery-codes'):
        assert (await api.client.post(path, json={})).status_code == 403
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    password_codes = (await api.client.post('/v2/web/auth/recovery-codes', json={})).json()['recoveryCodes']
    async with api.pool.acquire() as c:
        assert {r['hash'] for r in await c.fetch('SELECT hash FROM web_password_recovery WHERE user_id=$1', uid)} == {digest(code) for code in password_codes}
        assert {r['hash'] for r in await c.fetch('SELECT hash FROM security_recovery_codes WHERE user_id=$1', uid)} == {digest(code) for code in old_mfa}
    api.now[0] += 299999
    mfa_codes = (await api.client.post('/v2/web/security/recovery-codes', json={})).json()['recoveryCodes']
    assert set(mfa_codes).isdisjoint(old_mfa + password_codes + account['recoveryCodes'])
    api.now[0] += 1
    for path in ('/v2/web/auth/recovery-codes', '/v2/web/security/recovery-codes'):
        assert (await api.client.post(path, json={})).status_code == 403
    async with api.pool.acquire() as c:
        assert {r['hash'] for r in await c.fetch('SELECT hash FROM security_recovery_codes WHERE user_id=$1', uid)} == {digest(code) for code in mfa_codes}
        assert {r['hash'] for r in await c.fetch('SELECT hash FROM web_password_recovery WHERE user_id=$1', uid)} == {digest(code) for code in password_codes}


async def test_password_hash_admission_is_bounded_and_eventloop_is_not_blocked():
    worker = Passwords()
    ticks = []
    running = True

    async def ticker():
        while running:
            ticks.append(1)
            await asyncio.sleep(0.005)

    tick = asyncio.create_task(ticker())
    try:
        results = await asyncio.gather(*(worker.run('synthetic-'+str(i)*20, hashing=True) for i in range(10)), return_exceptions=True)
    finally:
        running = False
        await tick
    assert sum(isinstance(x, str) and x.startswith('$argon2id$') for x in results) == 8
    assert sum(getattr(x, 'status', None) == 429 for x in results) == 2
    assert len(ticks) > 1 and worker.waiting == 0


async def test_repeated_hash_cancellation_retains_admission_until_worker_exits():
    worker = Passwords()
    started, release = threading.Event(), threading.Event()

    def blocked_hash(_):
        started.set()
        assert release.wait(3)
        return 'synthetic-hash-result'

    # A bounded deterministic stand-in only for the thread-lifetime boundary;
    # the preceding test exercises the real Argon2 implementation.
    worker.hasher = SimpleNamespace(hash=blocked_hash)
    task = asyncio.create_task(worker.run('synthetic-password', hashing=True))
    try:
        async with asyncio.timeout(2):
            while not started.is_set():
                await asyncio.sleep(0.005)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert worker.waiting == 1 and not task.done()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert worker.waiting == 0


@pytest.mark.parametrize('mode', ['normal', 'disconnect', 'disconnect-resistant-inspector', 'receive-error'])
async def test_asgi_disconnect_cancels_inspection_without_explicit_task_cancel_and_cleans_reader(web, mode):
    api = web
    await register(api)
    conn = await connection(api)
    api.controls.started, api.controls.release = asyncio.Event(), asyncio.Event()
    api.controls.suppress_cancellation = mode == 'disconnect-resistant-inspector'
    incoming, outgoing = asyncio.Queue(), []
    incoming.put_nowait({'type': 'http.request', 'body': b'{}', 'more_body': False})
    reads = SimpleNamespace(pending=0, maximum=0)

    async def receive():
        reads.pending += 1
        reads.maximum = max(reads.maximum, reads.pending)
        try:
            message = await incoming.get()
            if isinstance(message, Exception):
                raise message
            return message
        finally:
            reads.pending -= 1

    async def send(message):
        outgoing.append(message)

    path = f"/v2/web/connections/{conn['id']}/refresh"
    cookie = '; '.join(f'{name}={value}' for name, value in api.client.cookies.items())
    scope = {'type': 'http', 'asgi': {'version': '3.0', 'spec_version': '2.3'},
             'http_version': '1.1', 'method': 'POST', 'scheme': 'https', 'path': path,
             'raw_path': path.encode(), 'root_path': '', 'query_string': b'',
             'headers': [(b'host', b'localhost:8443'), (b'origin', ORIGIN.encode()),
                         (b'content-type', b'application/json'), (b'cookie', cookie.encode())],
             'client': ('127.0.0.1', 54321), 'server': ('localhost', 8443)}
    task = asyncio.create_task(api.app(scope, receive, send))
    try:
        await asyncio.wait_for(api.controls.started.wait(), 5)
        assert reads.pending == 1  # Sole post-body disconnect reader is waiting.
        if mode == 'normal':
            api.controls.release.set()
            await asyncio.wait_for(task, 5)
            assert not api.controls.cancelled
            assert [m['status'] for m in outgoing if m['type'] == 'http.response.start'] == [200]
            body = b''.join(m.get('body', b'') for m in outgoing if m['type'] == 'http.response.body')
            assert json.loads(body)['status'] == 'ready'
        else:
            # This is the only abort signal: do NOT call task.cancel(). The old
            # implementation waits forever here and fails with TimeoutError.
            incoming.put_nowait(RuntimeError('synthetic receive failure') if mode == 'receive-error'
                                else {'type': 'http.disconnect'})
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
            assert api.controls.cancelled
            assert not outgoing
        async with api.pool.acquire() as c:
            row = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1', UUID(conn['id']))
            if mode == 'normal':
                assert row['status'] == 'ready' and row['checked_at'] == at(api.now[0]) and row['model_count'] == 7
                assert row['lease'] is None
            else:
                assert row['status'] == 'unchecked' and row['checked_at'] is None
                assert row['model_count'] is None and row['metrics'] == [] and row['last_error'] is None
        assert reads.pending == 0 and reads.maximum == 1
        assert api.app.state.web.refresh_slots._value == 4
        assert not any(t.get_name() == 'allowmark-web-refresh-disconnect' for t in asyncio.all_tasks())
        assert len(api.controls.calls) == 1
    finally:
        api.controls.release.set()
        if not task.done():
            task.cancel()  # Cleanup only; never the abort signal under test.
        await asyncio.gather(task, return_exceptions=True)
