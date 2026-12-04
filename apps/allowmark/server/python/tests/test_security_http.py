"""Security and support through public HTTP, real signatures and disposable DB."""
import asyncio
from types import SimpleNamespace
from uuid import uuid4

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
import pytest_asyncio

from quotadock.app import at, create_app
from quotadock.security import Security
from test_http import account, auth, db, login
from test_security import otp, secret


@pytest_asyncio.fixture
async def secured(db):
    pool, _ = db
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = [1780000000123]
    app = create_app(pool=pool, audience='com.quotadock.app', pseudonym_key='test-secret-' * 4,
                     key_resolver=private.public_key(), clock=lambda: now[0],
                     security=Security({'test': Fernet.generate_key()}, 'test'))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 43123)), base_url='http://test') as client:
        yield SimpleNamespace(pool=pool, private=private, now=now, app=app, client=client)


async def enroll(api, session):
    response = await api.client.post('/v2/security/totp/enroll', headers=auth(session), json={})
    assert response.status_code == 200, response.text
    pending = response.json()
    response = await api.client.post('/v2/security/totp/confirm', json={
        'enrollmentToken': pending['enrollmentToken'], 'code': otp(secret(pending), at(api.now[0]))})
    assert response.status_code == 200, response.text
    return secret(pending), response.json()['recoveryCodes']


async def mfa_login(api, key, subject='owner'):
    challenge = await login(api, subject)
    assert challenge['mfaRequired'] is True
    assert not {'sessionToken', 'refreshToken'} & challenge.keys()
    response = await api.client.post('/v2/auth/mfa/verify', json={
        'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))})
    assert response.status_code == 200, response.text
    return response.json()


async def test_http_history_consent_requires_current_optional_mfa_step_up(secured):
    api = secured
    key, _ = await enroll(api, await login(api))
    api.now[0] += 60000
    session = await mfa_login(api, key)
    for enabled in (True, False):
        assert (await api.client.put('/v2/history', headers=auth(session), json={'enabled': enabled})).status_code == 403
    assert (await api.client.get('/v2/history', headers=auth(session))).json()['enabled'] is False
    api.now[0] += 30000
    elevated = await api.client.post('/v2/security/step-up', headers=auth(session), json={'code': otp(key, at(api.now[0]))})
    assert elevated.status_code == 200
    assert (await api.client.put('/v2/history', headers=auth(session), json={'enabled': True})).status_code == 200
    api.now[0] += 300000
    assert (await api.client.put('/v2/history', headers=auth(session), json={'enabled': False})).status_code == 403
    assert (await api.client.get('/v2/history', headers=auth(session))).json()['enabled'] is True
    elevated = await api.client.post('/v2/security/step-up', headers=auth(session), json={'code': otp(key, at(api.now[0]))})
    assert elevated.status_code == 200
    # An OTP alone cannot refresh the separate five-minute Apple assertion.
    expired = await api.client.put('/v2/history', headers=auth(session), json={'enabled': False})
    assert expired.status_code == 403 and expired.json() == {'error': 'apple_reauthentication_required'}
    api.now[0] += 30000
    session = await mfa_login(api, key)
    api.now[0] += 30000
    assert (await api.client.post('/v2/security/step-up', headers=auth(session), json={'code': otp(key, at(api.now[0]))})).status_code == 200
    assert (await api.client.put('/v2/history', headers=auth(session), json={'enabled': False})).json()['enabled'] is False


async def test_http_mfa_is_login_gate_and_recovery_revokes_every_credential(secured):
    api = secured
    initial = await login(api)
    aid = await account(api, initial)
    pairing = (await api.client.post('/v2/collector/pair', json={})).json()
    assert (await api.client.post('/v2/collector/approve', headers=auth(initial), json={
        'code': pairing['code'], 'accountIds': [aid]})).status_code == 204
    collector = (await api.client.get('/v2/collector/pair', headers={
        'Authorization': 'Bearer ' + pairing['pollingToken']})).json()['collectorToken']
    key, codes = await enroll(api, initial)
    assert (await api.client.get('/v2/me', headers=auth(initial))).status_code == 401
    assert (await api.client.post('/v2/auth/refresh', json={
        'refreshToken': initial['refreshToken'], 'idempotencyKey': str(uuid4())})).status_code == 401
    assert (await api.client.get('/v2/collector/jobs/next', headers={
        'Authorization': 'Bearer ' + collector})).status_code == 401
    api.now[0] += 60000
    challenge = await login(api)
    proof = {'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))}
    results = await asyncio.gather(*(api.client.post('/v2/auth/mfa/verify', json=proof) for _ in range(2)))
    assert sorted(r.status_code for r in results) == [200, 401]
    active = next(r.json() for r in results if r.status_code == 200)
    assert (await api.client.get('/v2/me', headers=auth(active))).status_code == 200
    api.now[0] += 60000
    challenge = await login(api)
    recovery = await api.client.post('/v2/auth/mfa/recover', json={
        'challenge': challenge['challenge'], 'recoveryCode': codes[0]})
    assert recovery.status_code == 200, recovery.text
    replacement = recovery.json()
    assert replacement['restricted'] is True and 'sessionToken' not in replacement
    assert (await api.client.get('/v2/me', headers=auth(active))).status_code == 401
    confirm = await api.client.post('/v2/security/totp/confirm', json={
        'enrollmentToken': replacement['enrollmentToken'],
        'code': otp(secret(replacement), at(api.now[0]))})
    assert confirm.status_code == 200 and confirm.json()['reauthenticate'] is True
    assert set(confirm.json()['recoveryCodes']).isdisjoint(codes)
    api.now[0] += 60000
    new_session = await mfa_login(api, secret(replacement))
    assert (await api.client.get('/v2/me', headers=auth(new_session))).status_code == 200


async def test_http_bad_proofs_keep_rate_budget_after_rollback(secured):
    api = secured
    initial = await login(api)
    key, _ = await enroll(api, initial)
    api.now[0] += 60000
    challenge = await login(api)
    valid = otp(key, at(api.now[0]))
    wrong = '000000' if valid != '000000' else '999999'
    for _ in range(5):
        response = await api.client.post('/v2/auth/mfa/verify', json={
            'challenge': challenge['challenge'], 'code': wrong})
        assert response.status_code == 401
    limited = await api.client.post('/v2/auth/mfa/verify', json={
        'challenge': challenge['challenge'], 'code': valid})
    assert limited.status_code == 429
    api.now[0] += 60000
    response = await api.client.post('/v2/auth/mfa/verify', json={
        'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))})
    assert response.status_code == 200


async def test_http_support_ownership_staff_mfa_and_private_notes(secured):
    api = secured
    customer, outsider, operator = await login(api, 'customer'), await login(api, 'outsider'), await login(api, 'operator')
    create = dict(subject='Collector offline', category='collector', message='My computer sleeps.', idempotencyKey=str(uuid4()))
    result = await api.client.post('/v2/support/tickets', headers=auth(customer), json=create)
    assert result.status_code in (200, 201), result.text
    tid = result.json()['ticket']['id']
    retry = await api.client.post('/v2/support/tickets', headers=auth(customer), json=create)
    assert retry.status_code == result.status_code and retry.json() == result.json()
    conflict = await api.client.post('/v2/support/tickets', headers=auth(customer), json=create | {'subject': 'Different'})
    assert conflict.status_code == 409
    another = await api.client.post('/v2/support/tickets', headers=auth(customer), json=create | {
        'subject': 'A separate question', 'idempotencyKey': str(uuid4())})
    assert another.status_code == result.status_code
    expected_ids = sorted([tid, another.json()['ticket']['id']], reverse=True)
    assert (await api.client.get('/v2/support/tickets/'+tid, headers=auth(outsider))).status_code == 404
    assert (await api.client.get('/v2/admin/tickets', headers=auth(customer))).status_code == 403
    assert (await api.client.get('/v2/admin/tickets/page', headers=auth(customer))).status_code == 403
    key, _ = await enroll(api, operator)
    api.now[0] += 60000
    operator = await mfa_login(api, key, 'operator')
    uid = (await api.client.get('/v2/me', headers=auth(operator))).json()['id']
    # Explicit provisioning is local fixture setup, never an HTTP role grant.
    await api.pool.execute("INSERT INTO support_operators VALUES($1,'manager',true)", uid)
    assert (await api.client.get('/v2/admin/tickets', headers=auth(operator))).status_code == 403
    api.now[0] += 30000
    elevated = await api.client.post('/v2/security/step-up', headers=auth(operator), json={'code': otp(key, at(api.now[0]))})
    assert elevated.status_code == 200, elevated.text
    assert (await api.client.get('/v2/admin/tickets', headers=auth(operator))).status_code == 200
    first = await api.client.get('/v2/admin/tickets/page', params={'limit': 1}, headers=auth(operator))
    assert first.status_code == 200 and set(first.json()) == {'tickets', 'nextCursor'}
    assert [row['id'] for row in first.json()['tickets']] == expected_ids[:1]
    cursor = first.json()['nextCursor']
    assert isinstance(cursor, str)
    second = await api.client.get('/v2/admin/tickets/page', params={'limit': 1, 'before': cursor}, headers=auth(operator))
    assert second.status_code == 200 and second.json()['nextCursor'] is None
    assert [row['id'] for row in second.json()['tickets']] == expected_ids[1:]
    note = await api.client.post('/v2/admin/tickets/'+tid+'/messages', headers=auth(operator), json={
        'message': 'Private triage note', 'internal': True, 'idempotencyKey': str(uuid4())})
    assert note.status_code == 200, note.text
    detail = await api.client.get('/v2/support/tickets/'+tid, headers=auth(customer))
    assert [m['message'] for m in detail.json()['messages']] == ['My computer sleeps.']
    api.now[0] += 300000
    assert (await api.client.get('/v2/admin/metrics', headers=auth(operator))).status_code == 403
    assert (await api.client.get('/v2/admin/tickets/page', params={'before': cursor}, headers=auth(operator))).status_code == 403
    non_json = await api.client.post('/v2/auth/logout', headers=auth(customer), content='not-json')
    assert non_json.status_code == 415
    assert (await api.client.get('/v2/me', headers=auth(customer))).status_code == 200


async def test_http_operator_grants_version_revocation_and_last_admin(secured):
    api = secured
    actor, target = await login(api, 'admin'), await login(api, 'agent')
    actor_id = (await api.client.get('/v2/me', headers=auth(actor))).json()['id']
    target_id = (await api.client.get('/v2/me', headers=auth(target))).json()['id']
    actor_key, _ = await enroll(api, actor)
    api.now[0] += 60000
    target_key, _ = await enroll(api, target)
    api.now[0] += 60000
    actor = await mfa_login(api, actor_key, 'admin')
    target = await mfa_login(api, target_key, 'agent')
    await api.pool.execute("INSERT INTO support_operators(user_id,role) VALUES($1,'admin')", actor_id)
    route = '/v2/admin/operators/' + target_id
    grant = {'role': 'agent', 'enabled': True, 'expectedVersion': 0}
    assert (await api.client.put(route, headers=auth(actor), json=grant)).status_code == 403
    api.now[0] += 30000
    assert (await api.client.post('/v2/security/step-up', headers=auth(actor), json={
        'code': otp(actor_key, at(api.now[0]))})).status_code == 200
    created = await api.client.put(route, headers=auth(actor), json=grant)
    assert created.status_code == 200, created.text
    assert created.json() == {'userId': target_id, 'role': 'agent', 'enabled': True, 'version': 1}
    assert (await api.client.get(route, headers=auth(actor))).json() == created.json()
    assert (await api.client.get('/v2/me', headers=auth(target))).status_code == 401
    stale = await api.client.put(route, headers=auth(actor), json=grant)
    assert stale.status_code == 409
    self_change = await api.client.put('/v2/admin/operators/'+actor_id, headers=auth(actor), json={
        'role': 'agent', 'enabled': False, 'expectedVersion': 1})
    assert self_change.status_code == 403
    deletion = await api.client.delete('/v2/me', headers=auth(actor))
    assert deletion.status_code == 409 and deletion.json() == {'error': 'last_admin_required'}
    promoted = await api.client.put(route, headers=auth(actor), json={
        'role': 'admin', 'enabled': True, 'expectedVersion': 1})
    assert promoted.status_code == 200 and promoted.json()['version'] == 2
    listing = await api.client.get('/v2/admin/operators', headers=auth(actor))
    assert {o['userId']: o['version'] for o in listing.json()['operators']} == {actor_id: 1, target_id: 2}
    assert (await api.client.delete('/v2/me', headers=auth(actor))).status_code == 204


async def test_http_revoke_all_cancels_unfinished_factor_enrollment(secured):
    api = secured
    session = await login(api)
    pending = await api.client.post('/v2/security/totp/enroll', headers=auth(session), json={})
    assert pending.status_code == 200
    assert (await api.client.post('/v2/auth/revoke-all', headers=auth(session), json={})).status_code == 204
    confirmation = await api.client.post('/v2/security/totp/confirm', json={
        'enrollmentToken': pending.json()['enrollmentToken'],
        'code': otp(secret(pending.json()), at(api.now[0]))})
    assert confirmation.status_code == 401
    new_session = await login(api)
    assert (await api.client.get('/v2/security', headers=auth(new_session))).json()['enabled'] is False
