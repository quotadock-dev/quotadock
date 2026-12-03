import asyncio
import json
import socket
from datetime import timedelta
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import asyncpg
import httpx
import pytest
import uvicorn
from cryptography.fernet import Fernet

from quotadock.app import at, day
from quotadock.migrate import migrate
from quotadock.runtime import Readiness, acquire, create_pool, transaction
from quotadock.security import Security
from quotadock.server import BoundedHTTP, production_app
from quotadock.worker import maintain
from test_http import db, api, login, auth, account, refresh, complete, observation


async def test_acquisition_query_deadlines_and_no_replay(db):
    _, url = db
    pool = await create_pool(url, max_size=1)
    try:
        async with acquire(pool):
            with pytest.raises(TimeoutError):
                async with acquire(pool, .05):
                    pass
        async with acquire(pool) as c:
            with pytest.raises(asyncpg.QueryCanceledError):
                await c.execute('SELECT pg_sleep(10)')
        async with transaction(pool) as c:
            await c.execute('CREATE TABLE test_once(n int)')
            await c.execute('INSERT INTO test_once VALUES(1)')
        assert await pool.fetchval('SELECT count(*) FROM test_once') == 1
        assert await pool.fetchval('SELECT 1') == 1
    finally:
        await pool.close()


async def test_readiness_single_flight_and_stopping(db):
    pool, _ = db
    probe = Readiness(pool)
    assert all(await asyncio.gather(*(probe() for _ in range(20))))
    probe.stopping = True
    assert not await probe()


async def test_cancelled_owner_lock_request_preserves_tenants_and_pool(api):
    s = await login(api); other = await login(api, 'other')
    id = await account(api, s); other_id = await account(api, other)
    initial = await refresh(api, s, [id])
    assert (await complete(api, s, initial, [observation(api, id)])).status_code == 200
    api.now[0] += 60000  # A successful force refresh now reserves early budget.
    before = (await api.client.get('/v2/me', headers=auth(s))).json()
    other_before = (await api.client.get('/v2/snapshot', headers=auth(other))).json()
    other_me = (await api.client.get('/v2/me', headers=auth(other))).json()
    idem = str(uuid4())
    request = None
    async with api.pool.acquire() as locker:
        await locker.execute('BEGIN')
        try:
            await locker.execute('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', before['id'])
            request = asyncio.create_task(api.client.post('/v2/refresh', headers=auth(s), json={
                'accountIds': [id], 'mode': 'force', 'idempotencyKey': idem}))
            for _ in range(100):
                waiter = await api.pool.fetchval(
                    "SELECT pid FROM pg_stat_activity WHERE datname=current_database() "
                    "AND $1::int=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock' "
                    "AND query LIKE 'SELECT * FROM users%'", locker.get_server_pid())
                if waiter:
                    break
                await asyncio.sleep(.01)
            else:
                pytest.fail('authenticated request never blocked on its owner lock')
            request.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(request, 1)
            # asyncpg shields pool reset; cancellation can finish before that reset.
            async with asyncio.timeout(1):
                while await api.pool.fetchval(
                    'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 '
                    'AND pid<>pg_backend_pid() AND xact_start IS NOT NULL)', waiter):
                    await asyncio.sleep(.01)
            # A different tenant remains usable even while the first owner is locked.
            assert (await api.client.get('/v2/snapshot', headers=auth(other))).json() == other_before
            assert (await api.client.get('/v2/me', headers=auth(other))).json() == other_me
            assert await api.pool.fetchval('SELECT count(*) FROM jobs WHERE idem=$1', idem) == 0
            assert await api.pool.fetchval('SELECT count(*) FROM daily_usage') == 0
            assert await api.pool.fetchval('SELECT count(*) FROM live_usage') == 0
            assert await api.pool.fetchval('SELECT count(*) FROM live_sessions') == 0
        finally:
            if request is not None and not request.done():
                request.cancel()
                await asyncio.gather(request, return_exceptions=True)
            await locker.execute('ROLLBACK')
    assert (await api.client.get('/v2/me', headers=auth(s))).json() == before
    assert (await api.client.get('/v2/jobs/request/' + idem, headers=auth(s))).json() == {'job': None}
    # Same public request succeeds after cancellation and lock release, exactly once.
    job = await refresh(api, s, [id], idem=idem)
    assert job['status'] == 'pending'
    assert (await complete(api, s, job, [observation(api, id)])).json()['debited'] is True
    assert (await api.client.get('/v2/me', headers=auth(s))).json()['earlyBatchesUsed'] == 1
    assert await api.pool.fetchval('SELECT count(*) FROM jobs WHERE idem=$1', idem) == 1
    assert (await api.client.get('/v2/me', headers=auth(other))).json() == other_me
    assert (await api.client.get('/v2/snapshot', headers=auth(other))).json() == other_before
    assert await api.pool.fetchval('SELECT count(*) FROM jobs WHERE user_id=$1', other_me['id']) == 0
    assert other_id != id


async def test_cancelled_transaction_rolls_back_write_and_reuses_connection(db):
    observer, url = db
    pool = await create_pool(url, max_size=1)
    await observer.execute('CREATE TABLE cancellation_probe(n int PRIMARY KEY)')
    written = asyncio.Event()
    pid = None

    async def work():
        nonlocal pid
        async with transaction(pool) as c:
            pid = c.get_server_pid()
            await c.execute('INSERT INTO cancellation_probe VALUES(1)')
            written.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(work())
    try:
        await asyncio.wait_for(written.wait(), 2)
        assert await observer.fetchval('SELECT count(*) FROM cancellation_probe') == 0
        assert await observer.fetchval('SELECT xact_start IS NOT NULL FROM pg_stat_activity WHERE pid=$1', pid)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 1)
        assert await observer.fetchval('SELECT count(*) FROM cancellation_probe') == 0
        async with transaction(pool) as c:
            assert c.get_server_pid() == pid
            await c.execute("SET LOCAL lock_timeout='200ms'")
            await c.execute('INSERT INTO cancellation_probe VALUES(1)')
        assert await observer.fetchval('SELECT count(*) FROM cancellation_probe') == 1
        assert not await observer.fetchval('SELECT xact_start IS NOT NULL FROM pg_stat_activity WHERE pid=$1', pid)
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await pool.close()


async def test_idempotent_migration_restricted_role(db):
    _, url = db
    await migrate(url, 'a' * 64)
    await migrate(url, 'a' * 64)
    parts = urlsplit(url)
    host = f'[{parts.hostname}]' if ':' in parts.hostname else parts.hostname
    app_url = urlunsplit(parts._replace(netloc=f"quotadock_app:{'a' * 64}@{host}:{parts.port or 5432}"))
    c = await asyncpg.connect(app_url)
    try:
        assert await c.fetchval('SELECT count(*) FROM users') == 0
        uid, tid = uuid4(), uuid4()
        await c.execute("INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,'{}')", uid, str(uid))
        await c.execute("INSERT INTO support_tickets(id,owner_id,subject,category,status,created_at,updated_at) VALUES($1,$2,'Connection','general','open',now(),now())", tid, uid)
        assert await c.fetchval("INSERT INTO support_messages(ticket_id,author_id,staff,internal,message,created_at) VALUES($1,$2,false,false,'Help',now()) RETURNING id", tid, uid) > 0
        assert await c.fetchval("INSERT INTO security_audit(user_id,action,created_at) VALUES($1,'enroll',now()) RETURNING id", uid) > 0
        with pytest.raises(asyncpg.InsufficientPrivilegeError):
            await c.execute('CREATE TABLE forbidden(n int)')
        assert await c.fetchval("SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) FROM pg_roles WHERE rolname=current_user")
    finally:
        await c.close()


async def test_maintenance_expiry_no_accounting_mutation(api):
    s = await login(api); id = await account(api, s); job = await refresh(api, s, [id])
    await maintain(api.pool, api.now[0] + 300000)
    assert (await api.client.get('/v2/jobs/' + job['id'], headers=auth(s))).json()['status'] == 'expired'
    assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 1
    await maintain(api.pool, api.now[0] + 3600000)
    assert await api.pool.fetchval('SELECT count(*) FROM sessions') == 0
    assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 1
    assert await api.pool.fetchval('SELECT count(*) FROM daily_usage') == 0
    await maintain(api.pool, api.now[0] + 30 * 86400000)
    assert await api.pool.fetchval('SELECT count(*) FROM session_families') == 0


async def test_maintenance_audit_retention_boundary_and_existing_foreign_keys(db):
    pool, _ = db
    now_ms = 1780000000123
    now = at(now_ms)
    actor, owner, ticket = uuid4(), uuid4(), uuid4()
    for user in (actor, owner):
        await pool.execute("INSERT INTO users(id,consent) VALUES($1,'{}')", user)
    await pool.execute("INSERT INTO support_operators(user_id,role) VALUES($1,'agent')", actor)
    await pool.execute("INSERT INTO support_tickets VALUES($1,$2,$3,'Help','general','open',$4,$4)",
                       ticket, owner, actor, now-timedelta(days=100))
    await pool.execute("INSERT INTO support_messages(ticket_id,author_id,staff,message,created_at) VALUES($1,$2,true,'Keep support content',$3)", ticket, actor, now-timedelta(days=100))
    await pool.execute("INSERT INTO support_idempotency VALUES($1,$2,$3,'reply','{}','{}')", actor, uuid4(), ticket)
    inserts = {
        'security_audit': ("INSERT INTO security_audit(user_id,action,created_at) VALUES($1,'enroll',$2) RETURNING id", (actor,)),
        'support_audit': ("INSERT INTO support_audit(actor_id,owner_id,action,ticket_id,created_at) VALUES($1,$2,'read',$3,$4) RETURNING id", (actor, owner, ticket)),
        'support_operator_audit': ("INSERT INTO support_operator_audit(user_id,actor_id,action,role,enabled,version,created_at) VALUES($1,$2,'set','agent',true,1,$3) RETURNING id", (owner, actor)),
        'web_admin_audit': ("INSERT INTO web_admin_audit(actor_id,target_id,action,reason,created_at) VALUES($1,$2,'user_read','Synthetic reason',$3) RETURNING id", (actor, owner)),
    }
    expected = {}
    for table, (sql, args) in inserts.items():
        for offset in (-1, 0, 1):
            row_id = await pool.fetchval(sql, *args, now-timedelta(days=90)+timedelta(milliseconds=offset))
            if offset == 1:
                expected[table] = await pool.fetch('SELECT * FROM '+table+' WHERE id=$1', row_id)
    preserved_tables = ('users', 'support_operators', 'support_tickets', 'support_messages', 'support_idempotency')
    before = {table: await pool.fetch('SELECT * FROM '+table+' ORDER BY 1') for table in preserved_tables}
    await maintain(pool, now_ms)
    for table, rows in expected.items():
        assert await pool.fetch('SELECT * FROM '+table) == rows
    for table, rows in before.items():
        assert await pool.fetch('SELECT * FROM '+table+' ORDER BY 1') == rows
    # A repeated pass does not erase the still-retained audit or support data.
    await maintain(pool, now_ms)
    for table, rows in expected.items():
        assert await pool.fetch('SELECT * FROM '+table) == rows
    # Existing erasure semantics remain distinct from the new time-based TTL.
    await pool.execute('DELETE FROM users WHERE id=$1', actor)
    assert await pool.fetchval('SELECT user_id IS NULL FROM security_audit')
    assert await pool.fetchval('SELECT actor_id IS NULL AND owner_id=$1 AND ticket_id=$2 FROM support_audit', owner, ticket)
    assert await pool.fetchval('SELECT actor_id IS NULL AND user_id=$1 FROM support_operator_audit', owner)
    assert await pool.fetchval('SELECT actor_id IS NULL AND target_id=$1 FROM web_admin_audit', owner)
    assert await pool.fetchval('SELECT assignee_id IS NULL FROM support_tickets')
    assert await pool.fetchval('SELECT author_id IS NULL FROM support_messages')
    await pool.execute('DELETE FROM users WHERE id=$1', owner)
    assert await pool.fetchval('SELECT count(*) FROM support_audit') == 0
    assert await pool.fetchval('SELECT count(*) FROM support_tickets') == 0
    assert await pool.fetchval('SELECT count(*) FROM support_messages') == 0
    assert await pool.fetchval('SELECT user_id IS NULL AND actor_id IS NULL FROM support_operator_audit')
    assert await pool.fetchval('SELECT target_id IS NULL AND actor_id IS NULL FROM web_admin_audit')
    await maintain(pool, now_ms+1)
    for table in inserts:
        assert await pool.fetchval('SELECT count(*) FROM '+table) == 0


@pytest.mark.parametrize('offset', (-1, 0, 1))
@pytest.mark.parametrize('active,replacement', ((False, False), (True, False), (True, True)))
async def test_maintenance_auth_expiry_boundary_preserves_credentials_and_reports(db, offset, active, replacement):
    pool, _ = db
    now_ms = 1780000000123
    now = at(now_ms)
    expiry = now+timedelta(milliseconds=offset)
    user, generation, family, account_id = uuid4(), uuid4(), uuid4(), uuid4()
    service = Security({'test': Fernet.generate_key()}, 'test')
    secret = service.seal(user, 'active:'+str(generation), 'JBSWY3DPEHPK3PXP') if active else None
    await pool.execute("INSERT INTO users(id,consent) VALUES($1,'{}')", user)
    await pool.execute('INSERT INTO security_factors(user_id,generation,secret,last_counter,replacement) VALUES($1,$2,$3,42,$4)', user, generation, secret, replacement)
    async with transaction(pool) as c:
        # Create genuine encrypted pending material; the three boundary times
        # correspond to a setup just under / at / just over five minutes old.
        await service.begin(c, user, expiry-timedelta(minutes=5), replacement=replacement)
        await service.codes(c, user)
    await pool.execute("INSERT INTO web_password_recovery VALUES($1,'synthetic-password-recovery-hash')", user)
    await pool.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, user, now+timedelta(days=30))
    await pool.execute("INSERT INTO sessions VALUES('current-access',$1,$2,$3)", user, now+timedelta(hours=1), family)
    await pool.execute("INSERT INTO web_credentials VALUES($1,'synthetic-user','synthetic-password-hash',$2,'test-v1',$3,true,true)", user, generation, now)
    await pool.execute("INSERT INTO web_families VALUES($1,$2,$3,'password',$4)", family, user, generation, now)
    await pool.execute("INSERT INTO web_refresh(hash,family_id) VALUES('current-refresh',$1)", family)
    await pool.execute('INSERT INTO security_apple_families VALUES($1,$2,$3)', family, user, now)
    await pool.execute("INSERT INTO accounts(id,user_id,provider,snapshot,observed_at) VALUES($1,$2,'codex',$3,$4)", account_id, user, {'state': 'available', 'remainingPercent': 42}, now-timedelta(days=100))
    await pool.execute("INSERT INTO web_usage_reports VALUES($1,'codex',$2,$3)", user, {'provider': 'codex', 'windows': []}, now-timedelta(days=100))
    await pool.execute("INSERT INTO security_login_challenges VALUES('apple-challenge',$1,$2,$3,$4)", user, generation, expiry-timedelta(minutes=5), expiry)
    await pool.execute("INSERT INTO web_login_challenges VALUES('web-challenge',$1,$2,$2,$3,$4)", user, generation, expiry-timedelta(minutes=5), expiry)
    await pool.execute("INSERT INTO security_assurance VALUES('current-access',$1,$2,$3,$4)", user, generation, expiry-timedelta(minutes=5), expiry)
    await pool.execute("INSERT INTO web_proofs VALUES('current-access',$1,$2,$1)", generation, expiry-timedelta(minutes=5))
    expiring = ('security_login_challenges', 'web_login_challenges', 'security_assurance', 'web_proofs')
    preserved = ('users', 'web_credentials', 'security_recovery_codes', 'web_password_recovery',
                 'session_families', 'sessions', 'web_families', 'web_refresh', 'security_apple_families',
                 'accounts', 'web_usage_reports')
    before = {table: await pool.fetch('SELECT * FROM '+table+' ORDER BY 1,2') for table in expiring+preserved}
    factor = dict(await pool.fetchrow('SELECT * FROM security_factors'))
    if offset <= 0:
        factor.update(pending=None, pending_id=None, pending_at=None, pending_until=None)
    for _ in range(2):
        await maintain(pool, now_ms)
        for table in expiring:
            assert await pool.fetch('SELECT * FROM '+table+' ORDER BY 1,2') == (before[table] if offset > 0 else [])
        for table in preserved:
            assert await pool.fetch('SELECT * FROM '+table+' ORDER BY 1,2') == before[table]
        assert dict(await pool.fetchrow('SELECT * FROM security_factors')) == factor


async def test_maintenance_rechecks_pending_deadline_after_concurrent_reset(db):
    pool, url = db
    worker_pool = await create_pool(url, max_size=1)
    now_ms = 1780000000123
    now = at(now_ms)
    user, generation = uuid4(), uuid4()
    service = Security({'test': Fernet.generate_key()}, 'test')
    await pool.execute("INSERT INTO users(id,consent) VALUES($1,'{}')", user)
    await pool.execute('INSERT INTO security_factors(user_id,generation) VALUES($1,$2)', user, generation)
    async with transaction(pool) as c:
        await service.begin(c, user, now-timedelta(minutes=5))
    task = None
    try:
        async with transaction(pool) as c:
            await service.locked(c, user)
            # The original setup expires at this pass's clock. Its replacement
            # starts 1ms before that boundary and commits while cleanup waits.
            await service.begin(c, user, now-timedelta(milliseconds=1))
            expected = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', user)
            task = asyncio.create_task(maintain(worker_pool, now_ms))
            for _ in range(100):
                blocked = await pool.fetchval(
                    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() "
                    "AND $1::int=ANY(pg_blocking_pids(pid)) AND wait_event_type='Lock' "
                    "AND query LIKE 'UPDATE security_factors%')", c.get_server_pid())
                if blocked:
                    break
                await asyncio.sleep(.01)
            else:
                pytest.fail('maintenance did not contend with pending reset')
        await asyncio.wait_for(task, 3)
        assert await pool.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', user) == expected
        await maintain(worker_pool, now_ms)
        assert await pool.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', user) == expected
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await worker_pool.close()


def test_seoul_budget_boundary():
    assert str(day(1780066799999)) != str(day(1780066800000))


async def test_ambiguous_commit_is_never_replayed(db):
    pool, _ = db
    await pool.execute('CREATE TABLE once_only(n int)')
    statements = []
    class LostResponse:
        def __init__(self, c):
            self.connection = c
        async def execute(self, sql, *args, **kwargs):
            statements.append(sql)
            result = await self.connection.execute(sql, *args, **kwargs)
            if sql == 'COMMIT':
                raise TimeoutError('lost response after durable commit')
            return result
        def terminate(self):
            self.connection.terminate()
    class Adapter:
        async def acquire(self, **kwargs):
            return LostResponse(await pool.acquire(**kwargs))
        async def release(self, c, **kwargs):
            await pool.release(c.connection, **kwargs)
    with pytest.raises(TimeoutError):
        async with transaction(Adapter()) as c:
            await c.execute('INSERT INTO once_only VALUES(1)')
    assert statements == ['BEGIN', 'INSERT INTO once_only VALUES(1)', 'COMMIT']
    assert await pool.fetchval('SELECT count(*) FROM once_only') == 1


async def test_production_startup_and_tcp_upload_header_bounds(db):
    _, url = db
    app = await production_app({'DATABASE_URL': url, 'APPLE_AUDIENCE': 'com.quotadock.app', 'PSEUDONYM_KEY': 'x' * 32})
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0)); sock.setblocking(False)
    port = sock.getsockname()[1]
    config = uvicorn.Config(app, http=BoundedHTTP, ws='none', proxy_headers=False, access_log=False,
                            log_level='critical', h11_max_incomplete_event_size=8192, timeout_graceful_shutdown=1)
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve(sockets=[sock]))
    streams = []
    try:
        for _ in range(100):
            if server.started:
                break
            await asyncio.sleep(.01)
        assert server.started
        async with httpx.AsyncClient(base_url=f'http://127.0.0.1:{port}') as c:
            assert (await c.get('/healthz')).json() == {'ok': True}
            assert (await c.get('/readyz')).json() == {'ok': True}
            assert (await c.post('/v2/auth/challenge', content=b'{}' + b' ' * 32766, headers={'Content-Type': 'application/json'})).status_code == 200
            assert (await c.post('/v2/auth/challenge', content=b' ' * 32769, headers={'Content-Type': 'application/json'})).status_code == 413

        async def pipeline(size, newline=b'\r\n', early_response=False):
            reader, writer = await asyncio.open_connection('127.0.0.1', port)
            streams.append(writer)
            first = b'GET /healthz HTTP/1.1\r\nHost: test\r\n'
            if early_response:
                writer.write(first + b'Content-Length: 1024\r\n\r\n'); await writer.drain()
                headers = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 2)
                assert headers.startswith(b'HTTP/1.1 200 ')
                length = int(next(line.split(b':', 1)[1] for line in headers.split(b'\r\n') if line.lower().startswith(b'content-length:')))
                assert json.loads(await asyncio.wait_for(reader.readexactly(length), 2)) == {'ok': True}
                first = b'x' * 1024
            else:
                first += b'\r\n'
            prefix = newline.join([b'GET /healthz HTTP/1.1', b'Host: test', b'Connection: close', b'X-Pad: '])
            request = prefix + b'x' * (size - len(prefix) - 2 * len(newline)) + newline * 2
            writer.write(first + request); await writer.drain()
            response = await asyncio.wait_for(reader.read(), 2)
            successful = response.count(b'HTTP/1.1 200 OK')
            assert successful == (0 if early_response else 1) + (size <= 8192)
            if size > 8192:
                assert b'HTTP/1.1 400 ' in response or b'HTTP/1.1 431 ' in response

        for newline in (b'\r\n', b'\n'):
            for size in (8192, 8193):
                await pipeline(size, newline)
        for size in (8192, 8193):
            await pipeline(size, early_response=True)
        header_reader, header_writer = await asyncio.open_connection('127.0.0.1', port)
        upload_reader, upload_writer = await asyncio.open_connection('127.0.0.1', port)
        streams.extend((header_writer, upload_writer))
        header_writer.write(b'GET /healthz HTTP/1.1\r\nHost: test\r\n')
        upload_writer.write(b'POST /v2/auth/challenge HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{')
        await header_writer.drain(); await upload_writer.drain()
        started = asyncio.get_running_loop().time()
        async def eof(reader, lower, upper):
            data = await asyncio.wait_for(reader.read(), upper)
            elapsed = asyncio.get_running_loop().time() - started
            assert data == b'' and lower <= elapsed <= upper
        await asyncio.gather(eof(header_reader, 9, 12), eof(upload_reader, 14, 17))
    finally:
        for stream in streams:
            stream.close()
            await stream.wait_closed()
        server.should_exit = True
        await asyncio.wait_for(task, 3)
