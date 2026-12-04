"""Actual HTTP/PostgreSQL management regressions; isolated parent runner only.

SQL below is fixture setup / persistence assertions, not mocked authorization.
Every exercised management operation enters through the public cookie API.
"""
import asyncio
from contextlib import nullcontext
from datetime import timedelta
import getpass as password_input
import io
import sys
from uuid import UUID, uuid4

import asyncpg
import pytest
from cryptography.fernet import Fernet

from quotadock import owner_enrollment
from quotadock.app import at, digest
from quotadock.migrate import migrate
from quotadock.operators import bootstrap
from quotadock.owner_enrollment import prepare_owner
from quotadock.security import Security, SecurityError
from test_http import db
from test_web import PASSWORD, web, register, registration, reauth, enroll, login, connection
from test_security import otp


BASE = '/v2/web/admin'


def cookies(api, saved):
    api.client.cookies.clear()
    api.client.cookies.update(saved)


async def principal(api, name, role=None, proof=True):
    api.client.cookies.clear()
    account = await register(api, name)
    uid = UUID(account['user']['id'])
    key, _ = await enroll(api)
    api.now[0] += 30000
    challenge = await login(api, name)
    result = await api.client.post('/v2/web/auth/mfa', json={
        'challenge': challenge['challenge'], 'code': otp(key, at(api.now[0]))})
    assert result.status_code == 200, result.text
    if role:
        await api.pool.execute('INSERT INTO support_operators(user_id,role) VALUES($1,$2)', uid, role)
    if proof:
        api.now[0] += 30000
        await reauth(api, otp(key, at(api.now[0])))
    return uid, dict(api.client.cookies), key


async def test_cookie_operator_and_confirmed_proof_boundary(web):
    api = web
    assert (await api.client.get(BASE+'/session')).status_code == 401
    account = await register(api)
    uid = UUID(account['user']['id'])
    assert (await api.client.get(BASE+'/session')).status_code == 403
    await api.pool.execute("INSERT INTO support_operators(user_id,role) VALUES($1,'admin')", uid)
    # Password-only proof is never an administrator assurance level.
    await reauth(api)
    result = await api.client.get(BASE+'/session')
    assert result.json() == {'user': account['user'], 'role': 'admin', 'reauthRequired': True}
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    key, _ = await enroll(api)
    api.now[0] += 30000
    grant = await login(api)
    assert (await api.client.post('/v2/web/auth/mfa', json={
        'challenge': grant['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 200
    assert (await api.client.get(BASE+'/session')).json()['reauthRequired'] is True
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    assert (await api.client.get(BASE+'/session')).json()['reauthRequired'] is False
    assert (await api.client.get(BASE+'/overview')).status_code == 200
    await api.pool.execute('UPDATE security_factors SET replacement=true WHERE user_id=$1', uid)
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    await api.pool.execute('UPDATE security_factors SET replacement=false,last_counter=-1 WHERE user_id=$1', uid)
    assert (await api.client.get(BASE+'/overview')).status_code == 403


@pytest.mark.parametrize('role', ['agent', 'manager', 'admin'])
async def test_role_matrix_and_per_request_demotion(web, role):
    api = web
    uid, _, _ = await principal(api, 'operator', role)
    for route in ('/overview', '/users/page', '/operators'):
        response = await api.client.get(BASE+route)
        assert response.status_code == (403 if role == 'agent' else 200), response.text
    response = await api.client.get(BASE+'/audit/page')
    assert response.status_code == (200 if role == 'admin' else 403), response.text
    response = await api.client.post(BASE+f'/users/{uuid4()}/revoke', json={'reason': 'reviewed'})
    assert response.status_code == (404 if role == 'admin' else 403), response.text
    # Valid proof does not retain access after an out-of-band role disable.
    await api.pool.execute('UPDATE support_operators SET enabled=false WHERE user_id=$1', uid)
    assert (await api.client.get(BASE+'/session')).status_code == 403


async def test_management_recent_proof_expires_and_reauth_restores(web):
    api = web
    _, _, key = await principal(api, 'operator', 'admin')
    api.now[0] += 300000
    session = await api.client.get(BASE+'/session')
    assert session.status_code == 200 and session.json()['reauthRequired'] is True
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    await reauth(api, otp(key, at(api.now[0])))
    assert (await api.client.get(BASE+'/overview')).status_code == 200


async def test_user_metadata_cursor_and_strict_queries(web):
    api = web
    target = await register(api, 'target')
    tid = UUID(target['user']['id'])
    conn = await connection(api)
    await api.pool.execute("UPDATE web_connections SET metrics='[{\"synthetic\":\"private-metrics\"}]',last_error='raw-private-error' WHERE id=$1", UUID(conn['id']))
    uid, _, _ = await principal(api, 'operator', 'admin')
    result = await api.client.get(BASE+f'/users/{tid}')
    assert result.status_code == 200, result.text
    detail = result.json()
    assert set(detail['user']) == {'id', 'username', 'createdAt', 'disabled', 'version', 'mfaEnabled', 'connections', 'sessions', 'collectors', 'tier', 'operator'}
    assert set(detail['connections'][0]) == {'id', 'provider', 'label', 'keyConfigured', 'status', 'version', 'checkedAt', 'metricsState', 'lastError'}
    assert detail['connections'][0]['lastError'] is None
    assert set(detail['sessions'][0]) == {'id', 'expiresAt'}
    assert detail['subscription'] == {'tier': 'free', 'status': 'free', 'source': 'none', 'expiresAt': None}
    for forbidden in ('ciphertext', 'password_hash', 'credential_hash', 'private-metrics', 'raw-private-error', 'synthetic-provider-key-A'):
        assert forbidden not in result.text
    first = await api.client.get(BASE+'/users/page?limit=1')
    assert first.status_code == 200, first.text
    second = await api.client.get(BASE+'/users/page', params={'limit': '1', 'before': first.json()['nextCursor']})
    assert second.status_code == 200, second.text
    assert {first.json()['users'][0]['id'], second.json()['users'][0]['id']} == {str(uid), str(tid)}
    assert second.json()['nextCursor'] is None
    for search in ('TARGET', str(tid)):
        found = await api.client.get(BASE+'/users/page', params={'q': search})
        assert [u['id'] for u in found.json()['users']] == [str(tid)]
    for query in ('limit=0', 'limit=51', 'limit=1&limit=2', 'before=bad', 'extra=x', 'q='+'x'*65):
        assert (await api.client.get(BASE+'/users/page?'+query)).status_code == 400


async def test_status_version_noop_revocation_restore_and_audit(web):
    api = web
    target = await register(api, 'target')
    tid, target_cookies = UUID(target['user']['id']), dict(api.client.cookies)
    await api.pool.execute('INSERT INTO collectors(id,hash,user_id,account_ids,expires_at) VALUES($1,$2,$3,$4,$5)', uuid4(), digest('synthetic-collector'), tid, [], at(api.now[0]+3600000))
    uid, admin_cookies, _ = await principal(api, 'operator', 'admin')
    route = BASE+f'/users/{tid}/status'
    body = {'disabled': False, 'expectedVersion': 1, 'reason': 'reviewed'}
    assert (await api.client.put(route, json=body)).status_code == 204
    assert await api.pool.fetchval('SELECT version FROM users WHERE id=$1', tid) == 1
    assert await api.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', tid) == 1
    assert (await api.client.put(route, json=body | {'expectedVersion': 2})).status_code == 409
    assert (await api.client.put(BASE+f'/users/{uid}/status', json=body | {'disabled': True})).status_code == 403
    assert (await api.client.put(route, json=body | {'disabled': True})).status_code == 204
    assert await api.pool.fetchval('SELECT version FROM users WHERE id=$1', tid) == 2
    assert await api.pool.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1', tid) == 0
    cookies(api, target_cookies)
    assert (await api.client.get('/v2/web/session')).status_code == 401
    cookies(api, admin_cookies)
    assert (await api.client.put(route, json=body | {'expectedVersion': 2})).status_code == 204
    cookies(api, target_cookies)
    assert (await api.client.get('/v2/web/session')).status_code == 401
    cookies(api, admin_cookies)
    audit = await api.client.get(BASE+'/audit/page?limit=1')
    assert audit.status_code == 200, audit.text
    event = audit.json()['events'][0]
    assert set(event) == {'id', 'actorId', 'targetId', 'action', 'reason', 'createdAt'}
    assert event['targetId'] == str(tid) and event['reason'] == 'reviewed'
    page = await api.client.get(BASE+'/audit/page', params={'before': audit.json()['nextCursor'], 'limit': 1})
    assert int(page.json()['events'][0]['id']) < int(event['id'])
    # Permanent erasure is deliberately absent from the management API.
    assert (await api.client.request('DELETE', BASE+f'/users/{tid}', json={'reason': 'reviewed'})).status_code == 404
    await api.pool.execute('DELETE FROM users WHERE id=$1', tid)
    assert await api.pool.fetchval("SELECT count(*) FROM web_admin_audit WHERE action='user_status' AND target_id IS NULL") == 3


async def test_family_scoped_and_total_revoke_connection_owner_and_version(web):
    api = web
    target = await register(api, 'target')
    tid = UUID(target['user']['id'])
    conn = await connection(api)
    await reauth(api)
    await login(api, 'target')  # Second real password family; first retains proof.
    uid, _, _ = await principal(api, 'operator', 'admin')
    detail = (await api.client.get(BASE+f'/users/{tid}')).json()
    families = detail['sessions']
    assert len(families) == 2
    family = families[0]['id']
    assert (await api.client.request('DELETE', BASE+f'/users/{uid}/sessions/{family}', json={'reason': 'reviewed'})).status_code == 404
    assert (await api.client.request('DELETE', BASE+f'/users/{tid}/sessions/{family}', json={'reason': 'reviewed'})).status_code == 204
    assert await api.pool.fetchval('SELECT count(*) FROM session_families WHERE user_id=$1', tid) == 1
    assert not await api.pool.fetchval('SELECT count(*) FROM sessions WHERE family_id=$1', UUID(family))
    path = BASE+f"/users/{tid}/connections/{conn['id']}"
    body = {'reason': 'reviewed', 'expectedVersion': 2}
    assert (await api.client.request('DELETE', path, json=body)).status_code == 409
    assert (await api.client.request('DELETE', BASE+f"/users/{uid}/connections/{conn['id']}", json=body)).status_code == 404
    assert (await api.client.request('DELETE', path, json=body | {'expectedVersion': 1})).status_code == 204
    assert not await api.pool.fetchval('SELECT count(*) FROM web_connections WHERE id=$1', UUID(conn['id']))
    # Legacy, non-family session can only be removed by total revoke.
    await api.pool.execute('INSERT INTO sessions(hash,user_id,expires_at) VALUES($1,$2,$3)', digest('legacy'), tid, at(api.now[0]+3600000))
    assert (await api.client.post(BASE+f'/users/{tid}/revoke', json={'reason': 'reviewed'})).status_code == 204
    assert not await api.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', tid)


async def test_management_audit_failure_rolls_back_disable_and_revocation(web):
    api = web
    target = await register(api, 'target')
    tid = UUID(target['user']['id'])
    await principal(api, 'operator', 'admin')
    await api.pool.execute("ALTER TABLE web_admin_audit ADD CONSTRAINT deny_status CHECK(action!='user_status') NOT VALID")
    try:
        response = await api.client.put(BASE+f'/users/{tid}/status', json={
            'disabled': True, 'expectedVersion': 1, 'reason': 'reviewed'})
        assert response.status_code == 503, response.text
        row = await api.pool.fetchrow('SELECT disabled,version FROM users WHERE id=$1', tid)
        assert not row['disabled'] and row['version'] == 1
        assert await api.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', tid) == 1
    finally:
        await api.pool.execute('ALTER TABLE web_admin_audit DROP CONSTRAINT deny_status')


async def test_operator_mutations_noop_conflict_mfa_and_self(web):
    api = web
    tid, target_cookies, _ = await principal(api, 'target', 'agent')
    uid, _, _ = await principal(api, 'operator', 'admin')
    body = {'role': 'agent', 'enabled': True, 'expectedVersion': 1, 'reason': 'reviewed'}
    path = BASE+f'/operators/{tid}'
    response = await api.client.put(path, json=body)
    assert response.status_code == 200 and response.json()['version'] == 1
    assert await api.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', tid) == 1
    assert (await api.client.put(path, json=body | {'expectedVersion': 0})).status_code == 409
    assert (await api.client.put(BASE+f'/operators/{uid}', json=body)).status_code == 403
    await api.pool.execute('UPDATE security_factors SET replacement=true WHERE user_id=$1', tid)
    assert (await api.client.put(path, json=body | {'role': 'manager'})).status_code == 409
    await api.pool.execute('UPDATE security_factors SET replacement=false WHERE user_id=$1', tid)
    result = await api.client.put(path, json=body | {'role': 'manager'})
    assert result.status_code == 200 and result.json()['version'] == 2
    assert not await api.pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', tid)
    cookies(api, target_cookies)
    assert (await api.client.get(BASE+'/session')).status_code == 401


async def test_concurrent_admin_cross_disable_preserves_active_admin(web):
    api = web
    a, ac, _ = await principal(api, 'first', 'admin')
    b, bc, _ = await principal(api, 'second', 'admin')
    body = {'disabled': True, 'expectedVersion': 1, 'reason': 'reviewed'}

    async def disable(target, saved):
        cookie = '; '.join(k+'='+v for k, v in saved.items())
        return await api.client.put(BASE+f'/users/{target}/status', headers={'Cookie': cookie}, json=body)

    responses = await asyncio.gather(disable(b, ac), disable(a, bc))
    assert sorted(r.status_code for r in responses) == [204, 401]
    assert await api.pool.fetchval("SELECT count(*) FROM support_operators o JOIN users u ON u.id=o.user_id WHERE o.role='admin' AND o.enabled AND NOT u.disabled") == 1


async def test_support_assignment_messages_status_and_paging(web):
    api = web
    owner = await register(api, 'owner')
    aid, agent_cookies, _ = await principal(api, 'agent', 'agent')
    mid, manager_cookies, _ = await principal(api, 'manager', 'manager')
    assigned, other = uuid4(), uuid4()
    for tid, assignee in ((assigned, aid), (other, None)):
        await api.pool.execute("INSERT INTO support_tickets(id,owner_id,assignee_id,subject,category,status,created_at,updated_at) VALUES($1,$2,$3,'subject','general','open',$4,$4)", tid, UUID(owner['user']['id']), assignee, at(api.now[0]))
    cookies(api, agent_cookies)
    result = await api.client.get(BASE+'/tickets/page?limit=1')
    assert result.status_code == 200, result.text
    assert [t['id'] for t in result.json()['tickets']] == [str(assigned)]
    assert (await api.client.get(BASE+f'/tickets/{other}')).status_code == 404
    assert (await api.client.post(BASE+f'/tickets/{assigned}/messages', json={'message': 'plain note', 'internal': True, 'idempotencyKey': str(uuid4())})).status_code == 200
    assert (await api.client.put(BASE+f'/tickets/{assigned}/status', json={'status': 'resolved'})).status_code == 403
    cookies(api, manager_cookies)
    first = await api.client.get(BASE+'/tickets/page?limit=1')
    second = await api.client.get(BASE+'/tickets/page', params={'limit': 1, 'before': first.json()['nextCursor']})
    assert {first.json()['tickets'][0]['id'], second.json()['tickets'][0]['id']} == {str(assigned), str(other)}
    result = await api.client.put(BASE+f'/tickets/{assigned}/status', json={'status': 'resolved'})
    assert result.status_code == 200 and result.json()['ticket']['status'] == 'resolved'
    assert await api.pool.fetchval("SELECT count(*) FROM support_audit WHERE actor_id=$1 AND action='update'", mid) == 1


@pytest.mark.parametrize('body', [
    {'disabled': 'false', 'expectedVersion': 1, 'reason': 'reviewed'},
    {'disabled': True, 'expectedVersion': True, 'reason': 'reviewed'},
    {'disabled': True, 'expectedVersion': 1, 'reason': ''},
    {'disabled': True, 'expectedVersion': 1, 'reason': 'x'*501},
    {'disabled': True, 'expectedVersion': 1, 'reason': 'reviewed', 'extra': True},
])
async def test_write_fields_strict(web, body):
    uid, _, _ = await principal(web, 'operator', 'admin')
    response = await web.client.put(BASE+f'/users/{uid}/status', json=body)
    assert response.status_code == 400, response.text


async def test_admin_password_mfa_proof_does_not_transfer_to_another_cookie_session(web):
    api = web
    _, first, key = await principal(api, 'operator', 'admin')
    api.now[0] += 31000
    pending = await login(api, 'operator')
    assert (await api.client.post('/v2/web/auth/mfa', json={
        'challenge': pending['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 200
    assert (await api.client.get(BASE+'/session')).json()['reauthRequired'] is True
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    cookies(api, first)
    assert (await api.client.get(BASE+'/overview')).status_code == 200


async def test_native_assignment_and_web_user_read_share_management_lock_order(web):
    api = web
    admin, saved, _ = await principal(api, 'admin', 'admin')
    manager, _, key = await principal(api, 'manager', 'manager')
    api.now[0] += 31000
    now, family, bearer = at(api.now[0]), uuid4(), 'N'*43
    async with api.pool.acquire() as c, c.transaction():
        await c.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, manager, now+timedelta(days=1))
        await c.execute('INSERT INTO sessions VALUES($1,$2,$3,$4)', digest(bearer), manager, now+timedelta(hours=1), family)
        await api.security.register_apple_family(c, manager, family, now)
        await api.security.step_up(c, manager, digest(bearer), otp(key, now), now)
    tid = uuid4()
    await api.pool.execute("INSERT INTO support_tickets VALUES($1,$2,NULL,'Cross transport locks','general','open',$3,$3)", tid, manager, now)
    cookies(api, saved)

    async def blocked_by(pid):
        # Observe actual PostgreSQL row/advisory waits, not mocked call order.
        for _ in range(100):
            waiter = await api.pool.fetchval("SELECT pid FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1", pid)
            if waiter:
                return waiter
            await asyncio.sleep(.005)
        raise AssertionError('Expected PostgreSQL lock barrier was not reached')

    async with api.pool.acquire() as gate:
        tx = gate.transaction()
        await tx.start()
        native = web_read = None
        try:
            try:
                gate_pid = await gate.fetchval('SELECT pg_backend_pid()')
                await gate.fetchrow('SELECT id FROM support_tickets WHERE id=$1 FOR UPDATE', tid)
                native = asyncio.create_task(api.client.put('/v2/admin/tickets/'+str(tid),
                    headers={'Authorization': 'Bearer '+bearer}, json={'assigneeId': str(admin)}))
                native_pid = await blocked_by(gate_pid)
                web_read = asyncio.create_task(api.client.get(BASE+'/users/'+str(manager)))
                await blocked_by(native_pid)
            finally:
                await tx.rollback()
            responses = await asyncio.wait_for(asyncio.gather(native, web_read), 5)
            assert [r.status_code for r in responses] == [200, 200]
            assert await api.pool.fetchval('SELECT assignee_id FROM support_tickets WHERE id=$1', tid) == admin
        finally:
            for job in (native, web_read):
                if job is not None and not job.done():
                    job.cancel()
            await asyncio.gather(*(job for job in (native, web_read) if job is not None), return_exceptions=True)


async def test_owner_consent_migration_preserves_accepted_credentials(web, db):
    api = web
    _, url = db
    account = await register(api, 'accepted')
    uid = UUID(account['user']['id'])
    before = await api.pool.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)
    # Reproduce the old restrictive contract, rather than only testing fresh DDL.
    await api.pool.execute('''ALTER TABLE web_credentials DROP CONSTRAINT web_credentials_consent_state_check;
        ALTER TABLE web_credentials ALTER COLUMN accepted_at SET NOT NULL;
        ALTER TABLE web_credentials ADD CONSTRAINT web_credentials_quota_storage_check CHECK(quota_storage);
        ALTER TABLE web_credentials ADD CONSTRAINT web_credentials_collector_processing_check CHECK(collector_processing)''')
    await migrate(url)
    pending = uuid4()
    await api.pool.execute("INSERT INTO users(id,consent) VALUES($1,'{}')", pending)
    await api.pool.execute("INSERT INTO web_credentials VALUES($1,'pending','synthetic-hash',$2,'',NULL,false,false)", pending, uuid4())
    await migrate(url)
    assert dict(await api.pool.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)) == dict(before)
    assert await api.pool.fetchval('SELECT accepted_at FROM web_credentials WHERE user_id=$1', pending) is None
    for change in ("accepted_at=now()", "quota_storage=true", "collector_processing=true", "terms_version='unaccepted'"):
        with pytest.raises(asyncpg.CheckViolationError):
            await api.pool.execute('UPDATE web_credentials SET '+change+' WHERE user_id=$1', pending)
    with pytest.raises(asyncpg.CheckViolationError):
        await api.pool.execute('UPDATE web_credentials SET accepted_at=NULL WHERE user_id=$1', uid)
    # The real registration path still uses the same eight positional columns.
    assert (await register(api, 'after_migration'))['user']['username'] == 'after_migration'


async def test_owner_preparation_atomic_empty_installation_and_single_winner(web):
    api = web
    with pytest.raises(SecurityError, match='security_unavailable'):
        await prepare_owner(api.pool, 'owner', PASSWORD, Security({}, 'missing'))
    await api.pool.execute('ALTER TABLE web_password_recovery ADD CONSTRAINT deny_owner_recovery CHECK(false)')
    with pytest.raises(asyncpg.CheckViolationError, match='deny_owner_recovery'):
        await prepare_owner(api.pool, 'owner', PASSWORD, api.security)
    assert await api.pool.fetchval('SELECT count(*) FROM users') == 0
    assert await api.pool.fetchval('SELECT count(*) FROM web_credentials') == 0
    assert await api.pool.fetchval('SELECT count(*) FROM web_password_recovery') == 0
    await api.pool.execute('ALTER TABLE web_password_recovery DROP CONSTRAINT deny_owner_recovery')
    outcomes = await asyncio.gather(
        prepare_owner(api.pool, 'first_owner', PASSWORD, api.security),
        prepare_owner(api.pool, 'other_owner', PASSWORD, api.security), return_exceptions=True)
    assert sum(isinstance(result, tuple) for result in outcomes) == 1
    assert sum(isinstance(result, ValueError) for result in outcomes) == 1
    original = dict(await api.pool.fetchrow('SELECT * FROM web_credentials'))
    for name in (original['username'], 'another_owner'):
        with pytest.raises(ValueError, match='unused empty installation'):
            await prepare_owner(api.pool, name, PASSWORD, api.security)
    assert dict(await api.pool.fetchrow('SELECT * FROM web_credentials')) == original
    assert await api.pool.fetchval('SELECT count(*) FROM users') == 1
    assert await api.pool.fetchval('SELECT count(*) FROM web_password_recovery') == 10
    assert await api.pool.fetchval('SELECT count(*) FROM support_operators') == 0
    assert await api.pool.fetchval('SELECT count(*) FROM sessions') == 0
    # Erasing an old principal must not turn the tool into a rebootstrap/reset.
    await api.pool.execute('DELETE FROM users')
    await api.pool.execute("INSERT INTO support_operator_audit(action) VALUES('bootstrap')")
    with pytest.raises(ValueError, match='unused empty installation'):
        await prepare_owner(api.pool, 'new_owner', PASSWORD, api.security)
    assert await api.pool.fetchval('SELECT count(*) FROM users') == 0


async def test_owner_preparation_waits_for_ordinary_identity_writer(web):
    api = web
    ordinary = uuid4()
    preparing = None
    try:
        async with api.pool.acquire() as writer:
            async with writer.transaction():
                pid = await writer.fetchval('SELECT pg_backend_pid()')
                # No management advisory lock: this is an ordinary identity INSERT.
                await writer.execute("INSERT INTO users(id,consent) VALUES($1,'{}')", ordinary)
                assert await writer.fetchval('''SELECT EXISTS(SELECT 1 FROM pg_locks
                    WHERE pid=pg_backend_pid() AND relation='users'::regclass
                    AND mode='RowExclusiveLock' AND granted)''')
                preparing = asyncio.create_task(prepare_owner(api.pool, 'owner', PASSWORD, api.security))
                waiting = None
                for _ in range(200):
                    waiting = await api.pool.fetchval('''SELECT pid FROM pg_locks
                        WHERE relation='users'::regclass AND mode='ShareRowExclusiveLock'
                        AND NOT granted AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1''', pid)
                    if waiting or preparing.done():
                        break
                    await asyncio.sleep(.005)
                assert waiting is not None, 'owner preparation did not wait for the ordinary writer'
                assert not preparing.done()
            # Commit the ordinary user before allowing preparation to check emptiness.
        with pytest.raises(ValueError, match='unused empty installation'):
            await asyncio.wait_for(preparing, 3)
    finally:
        if preparing is not None:
            if not preparing.done():
                preparing.cancel()
            await asyncio.gather(preparing, return_exceptions=True)
    assert [r['id'] for r in await api.pool.fetch('SELECT id FROM users')] == [ordinary]
    for table in ('web_credentials', 'web_password_recovery', 'support_operators'):
        assert await api.pool.fetchval('SELECT count(*) FROM '+table) == 0


@pytest.mark.parametrize('failure', ['no_tty', 'echo_fallback'])
def test_owner_cli_refuses_unsafe_input_before_database_access(monkeypatch, capsys, failure):
    class PrivateOutput(io.StringIO):
        reads = 0

        def isatty(self):
            return True

        def readline(self, *args):
            self.reads += 1
            raise AssertionError('password fallback must never read input')

    terminal = PrivateOutput()
    database_calls = []

    def open_terminal(*args, **kwargs):
        if failure == 'no_tty':
            raise OSError('synthetic private terminal failure')
        return nullcontext(terminal)

    def database_forbidden(*args, **kwargs):
        database_calls.append(True)
        raise AssertionError('database entry must not be reached')

    monkeypatch.setattr(owner_enrollment, 'open', open_terminal, raising=False)
    monkeypatch.setattr(owner_enrollment, 'run', database_forbidden)
    security = Security({'test': Fernet.generate_key()}, 'test')
    monkeypatch.setattr(owner_enrollment, 'Security', lambda: security)
    monkeypatch.setenv('DATABASE_URL', 'synthetic-never-connect')
    # Exercise stdlib's real echo-fallback warning, not a fake successful getpass.
    monkeypatch.setattr(owner_enrollment, 'getpass', password_input.fallback_getpass)
    inherited_stdin = sys.stdin
    assert owner_enrollment.main(['owner']) == 1
    assert sys.stdin is inherited_stdin
    assert not database_calls and terminal.reads == 0 and terminal.getvalue() == ''
    captured = capsys.readouterr()
    assert captured.out == ''
    assert captured.err == '소유자 후보 준비를 완료하지 못했습니다. 다시 시도하기 전에 비공개로 상태를 확인하세요.\n'


@pytest.mark.skipif(sys.platform != 'linux', reason='Linux controlling-TTY contract')
def test_owner_cli_private_pty_no_echo_and_recovery_output_separation(tmp_path):
    import errno
    import os
    import pty
    import select
    import subprocess
    import termios
    import time

    # Real CLI/getpass/TTY transport; replace only DB preparation with synthetic
    # results. The separate HTTP/PG regressions exercise actual persistence.
    child = '''
import fcntl, json, os, sys, termios
from uuid import UUID
from cryptography.fernet import Fernet
from quotadock import owner_enrollment
fcntl.ioctl(sys.stdin.fileno(), termios.TIOCSCTTY, 0)
os.environ.update(DATABASE_URL='synthetic-never-connect',
    QUOTADOCK_MFA_KEYS=json.dumps({'test': Fernet.generate_key().decode()}),
    QUOTADOCK_MFA_CURRENT_KEY='test')
async def synthetic_prepare(url, name, plain, security):
    assert url == 'synthetic-never-connect' and name == 'owner'
    assert plain == 'Synthetic-PTY-password-2026'
    security.configured()
    return UUID('00000000-0000-0000-0000-000000000001'), ['R'*30+f'{n:02d}' for n in range(10)]
owner_enrollment.run = synthetic_prepare
raise SystemExit(owner_enrollment.main(['owner']))
'''
    env = {'PATH': os.defpath, 'HOME': str(tmp_path), 'TMPDIR': str(tmp_path),
           'PYTHONPATH': os.environ.get('PYTHONPATH', ''), 'PYTHONDONTWRITEBYTECODE': '1'}
    master, slave = pty.openpty()
    process = None
    transcript = bytearray()
    try:
        process = subprocess.Popen([sys.executable, '-c', child], stdin=slave,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=True)
        os.close(slave)
        slave = None
        deadline = time.monotonic()+10
        for text in ('소유자 비밀번호: ', '소유자 비밀번호 확인: '):
            prompt = text.encode('utf-8')
            while prompt not in transcript:
                remaining = deadline-time.monotonic()
                assert remaining > 0 and select.select([master], [], [], remaining)[0], 'private prompt timed out'
                transcript.extend(os.read(master, 4096))
            assert not termios.tcgetattr(master)[3] & termios.ECHO
            os.write(master, b'Synthetic-PTY-password-2026\n')
        stdout, stderr = process.communicate(timeout=10)
        while select.select([master], [], [], 0)[0]:
            try:
                data = os.read(master, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not data:
                break
            transcript.extend(data)
        assert process.returncode == 0
        assert stdout == '소유자 후보 준비 완료: 00000000-0000-0000-0000-000000000001 (관리자 권한 없음).\n'.encode('utf-8')
        assert stderr == b''
        assert '비밀번호 복구 코드'.encode('utf-8') in transcript
        assert '/admin에서 로그인하고 본인 인증 앱의 MFA를 확인'.encode('utf-8') in transcript
        assert b'Synthetic-PTY-password-2026' not in transcript+stdout+stderr
        for n in range(10):
            code = ('R'*30+f'{n:02d}').encode()
            assert transcript.count(code) == 1 and code not in stdout+stderr
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=3)
        os.close(master)
        if slave is not None:
            os.close(slave)


async def test_offline_owner_real_mfa_and_admin_proof_with_public_gates_closed(web):
    api = web
    api.app.state.web.legal = False
    api.app.state.web.custody = False
    api.app.state.web.terms = ''
    uid, recovery = await prepare_owner(api.pool, 'Owner', PASSWORD, api.security)
    user = await api.pool.fetchrow('SELECT * FROM users WHERE id=$1', uid)
    credential = await api.pool.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)
    stored_codes = await api.pool.fetch('SELECT hash FROM web_password_recovery WHERE user_id=$1', uid)
    assert user['apple_hash'] is None and not user['disabled']
    assert user['consent'] == {'quotaStorage': False, 'collectorProcessing': False}
    assert not user['background_collection'] and not user['history_storage']
    assert credential['username'] == 'owner' and credential['terms_version'] == ''
    assert credential['accepted_at'] is None and not credential['quota_storage'] and not credential['collector_processing']
    assert credential['password_hash'].startswith('$argon2id$')
    assert await api.app.state.web.passwords.run(PASSWORD, credential['password_hash'])
    assert len(set(recovery)) == 10 and {r['hash'] for r in stored_codes} == {digest(code) for code in recovery}
    stored = repr((dict(user), dict(credential), [dict(r) for r in stored_codes]))
    assert all(value not in stored for value in [PASSWORD, *recovery])
    for table in ('support_operators', 'security_factors', 'sessions', 'accounts', 'web_connections', 'collectors'):
        assert await api.pool.fetchval('SELECT count(*) FROM '+table) == 0
    assert (await api.client.post('/v2/web/auth/register', json=registration('public_user'))).status_code == 503
    assert (await login(api, 'owner'))['user']['id'] == str(uid)
    assert (await api.client.get(BASE+'/session')).status_code == 403
    assert (await api.client.get('/v2/web/session')).json() == {
        'user': {'id': str(uid), 'username': 'owner'}, 'termsVersion': '', 'consentRequired': True}
    with pytest.raises(ValueError, match='confirmed non-replacement'):
        async with api.pool.acquire() as c, c.transaction():
            await bootstrap(c, uid, api.security)
    # Existing HTTP enrollment confirms a real independent OTP, never a seeded factor.
    key, mfa_recovery = await enroll(api)
    assert (await api.client.get('/v2/web/session')).status_code == 401
    factor = await api.pool.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', uid)
    assert factor['last_counter'] >= 0 and not factor['replacement'] and key not in factor['secret']
    assert api.security.open(uid, 'active:'+str(factor['generation']), factor['secret']) == key
    assert {r['hash'] for r in await api.pool.fetch('SELECT hash FROM security_recovery_codes WHERE user_id=$1', uid)} == {digest(code) for code in mfa_recovery}
    api.now[0] += 30000
    grant = await login(api, 'owner')
    assert (await api.client.post('/v2/web/auth/mfa', json={
        'challenge': grant['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 200
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    # Elevation and session revocation must both roll back if its audit fails.
    await api.pool.execute("ALTER TABLE support_operator_audit ADD CONSTRAINT deny_owner_bootstrap CHECK(action!='bootstrap')")
    with pytest.raises(asyncpg.CheckViolationError, match='deny_owner_bootstrap'):
        async with api.pool.acquire() as c, c.transaction():
            await bootstrap(c, uid, api.security)
    assert await api.pool.fetchval('SELECT count(*) FROM support_operators') == 0
    assert (await api.client.get('/v2/web/session')).status_code == 200
    assert await api.pool.fetchval('SELECT count(*) FROM web_proofs') == 1
    await api.pool.execute('ALTER TABLE support_operator_audit DROP CONSTRAINT deny_owner_bootstrap')
    async with api.pool.acquire() as c, c.transaction():
        await bootstrap(c, uid, api.security)
    assert (await api.client.get('/v2/web/session')).status_code == 401
    assert (await api.client.post('/v2/web/auth/refresh', json={})).status_code == 401
    assert await api.pool.fetchval('SELECT count(*) FROM web_proofs') == 0
    assert await api.pool.fetchval("SELECT count(*) FROM support_operators WHERE role='admin' AND enabled") == 1
    assert await api.pool.fetchval("SELECT count(*) FROM support_operator_audit WHERE action='bootstrap'") == 1
    api.now[0] += 30000
    grant = await login(api, 'owner')
    assert grant['mfaRequired'] is True
    assert (await api.client.post('/v2/web/auth/mfa', json={
        'challenge': grant['challenge'], 'code': otp(key, at(api.now[0]))})).status_code == 200
    assert (await api.client.get(BASE+'/session')).json()['reauthRequired'] is True
    assert (await api.client.get(BASE+'/overview')).status_code == 403
    api.now[0] += 30000
    await reauth(api, otp(key, at(api.now[0])))
    overview = await api.client.get(BASE+'/overview')
    assert overview.status_code == 200, overview.text
    assert overview.json()['readiness'] == {'webEnabled': True, 'legalReady': False, 'custodyReady': False}
    assert overview.json()['billing'] == {'mode': 'not_enabled'}
    assert (await api.client.post('/v2/web/auth/register', json=registration('still_closed'))).status_code == 503
    assert (await api.client.post('/v2/web/consent', json={
        'termsVersion': '', 'termsAccepted': True, 'adultConfirmed': True,
        'quotaStorage': True, 'collectorProcessing': True})).status_code == 503
    assert (await api.client.get('/v2/web/connections')).status_code == 403
    assert (await api.client.post('/v2/web/connections', json={
        'provider': 'openai', 'label': 'closed', 'key': 'synthetic-key', 'custodyConsent': True})).status_code == 403
    final = await api.pool.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', uid)
    assert final['terms_version'] == '' and final['accepted_at'] is None
    assert not final['quota_storage'] and not final['collector_processing']
    assert not api.controls.calls
