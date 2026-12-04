"""Disabled admission regression; all state is disposable synthetic PostgreSQL."""
from datetime import timedelta
from uuid import UUID, uuid4

import jwt
import pytest

from quotadock.app import at, digest
from test_http import api, auth, account, complete, db, login, observation, refresh
from test_web import PASSWORD, NEW_PASSWORD, connection, enroll, login as web_login, reauth, register, web
from test_security import otp, secret


async def test_disabled_web_cannot_read_refresh_login_or_recover_with_intact_credentials(web):
    a = web
    registered = await register(a)
    uid = UUID(registered['user']['id'])
    await connection(a)
    # Deliberately do not revoke: admission must enforce the persisted flag too.
    await a.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    assert (await a.client.get('/v2/web/session')).status_code == 401
    assert (await a.client.get('/v2/web/connections')).status_code == 401
    assert (await a.client.post('/v2/web/auth/refresh', json={})).status_code == 401
    assert (await a.client.post('/v2/web/auth/login', json={
        'username': 'alice', 'password': PASSWORD})).status_code == 401
    assert (await a.client.post('/v2/web/auth/recover', json={
        'username': 'alice', 'recoveryCode': registered['recoveryCodes'][0],
        'password': NEW_PASSWORD})).status_code == 401
    assert await a.pool.fetchval('SELECT count(*) FROM web_password_recovery WHERE user_id=$1', uid) == 10
    # A restore may permit new authentication, but must not have changed password
    # or consumed recovery material while disabled.
    await a.pool.execute('UPDATE users SET disabled=false WHERE id=$1', uid)
    assert (await a.client.post('/v2/web/auth/login', json={
        'username': 'alice', 'password': PASSWORD})).status_code == 200


@pytest.mark.parametrize('operation', ['mfa', 'mfa/recover', 'confirm'])
async def test_disabled_account_cannot_finish_pending_factor_or_login_grants(web, operation):
    a = web
    registered = await register(a)
    uid = UUID(registered['user']['id'])
    if operation == 'confirm':
        await reauth(a)
        enrollment = (await a.client.post('/v2/web/security/totp/enroll', json={})).json()
        path = '/v2/web/security/totp/confirm'
        body = {'enrollmentToken': enrollment['enrollmentToken'], 'code': otp(secret(enrollment), at(a.now[0]))}
    else:
        key, recovery = await enroll(a)
        a.now[0] += 31000
        pending = await web_login(a)
        path = '/v2/web/auth/'+operation
        body = {'challenge': pending['challenge']}
        body.update({'code': otp(key, at(a.now[0]))} if operation == 'mfa' else {'recoveryCode': recovery[0]})
    await a.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    assert (await a.client.post(path, json=body)).status_code == 401
    assert await a.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', uid) == (1 if operation == 'confirm' else 0)


async def test_disabled_native_collector_refresh_and_apple_readmission_are_denied(api):
    a = api
    session = await login(a)
    aid = await account(a, session)
    job = await refresh(a, session, [aid])
    uid = await a.pool.fetchval('SELECT user_id FROM sessions WHERE hash=$1', digest(session['sessionToken']))
    collector = 'C' * 43
    await a.pool.execute('INSERT INTO collectors(id,hash,user_id,account_ids,expires_at) VALUES($1,$2,$3,$4,$5)',
                         uuid4(), digest(collector), uid, [UUID(aid)], at(a.now[0])+timedelta(days=1))
    await a.pool.execute('UPDATE users SET disabled=true WHERE id=$1', uid)
    assert (await a.client.get('/v2/me', headers=auth(session))).status_code == 401
    assert (await a.client.get('/v2/collector/jobs/next', headers={'Authorization': 'Bearer '+collector})).status_code == 401
    assert (await complete(a, session, job, [observation(a, aid)])).status_code == 401
    assert await a.pool.fetchval('SELECT observed_at FROM accounts WHERE id=$1', UUID(aid)) is None
    assert (await a.client.post('/v2/auth/refresh', json={
        'refreshToken': session['refreshToken'], 'idempotencyKey': str(uuid4())})).status_code == 401
    challenge = (await a.client.post('/v2/auth/challenge', json={})).json()
    signed = jwt.encode({'sub': 'owner', 'iss': 'https://appleid.apple.com', 'aud': 'com.quotadock.app',
                         'iat': a.now[0]//1000, 'exp': a.now[0]//1000+300,
                         'nonce': challenge['nonce']}, a.private, algorithm='RS256')
    assert (await a.client.post('/v2/auth/apple', json={
        'challengeId': challenge['challengeId'], 'identityToken': signed,
        'consent': {'quotaStorage': True, 'collectorProcessing': True}})).status_code == 401
    await a.pool.execute('UPDATE users SET disabled=false WHERE id=$1', uid)
    assert (await a.client.get('/v2/me', headers=auth(session))).status_code == 200


async def test_disabled_other_admin_cannot_authorize_last_active_admin_self_erasure(web):
    from test_web_admin import cookies, principal
    first, saved, _ = await principal(web, 'first', 'admin')
    second, _, _ = await principal(web, 'second', 'admin')
    await web.pool.execute('UPDATE users SET disabled=true WHERE id=$1', second)
    cookies(web, saved)
    response = await web.client.request('DELETE', '/v2/web/me', json={})
    assert response.status_code == 409 and response.json() == {'error': 'last_admin_required'}
    assert await web.pool.fetchval('SELECT id FROM users WHERE id=$1', first) == first
