"""Real disposable PostgreSQL service tests; callback is NOT real MFA proof."""
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
import pytest_asyncio

from test_http import db  # disposable database creation/deletion only
from quotadock.support import Support, SupportError
from quotadock.security import SecurityError


def request(**content):
    return dict(idempotencyKey=str(uuid4()), **content)


@pytest_asyncio.fixture
async def support(db):
    pool, _ = db
    ids = [uuid4() for _ in range(6)]
    async with pool.acquire() as c:
        await c.execute((Path(__file__).parents[2] / 'support.sql').read_text())
        for uid in ids:
            await c.execute("INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,'{}')", uid, str(uid))
        for uid, role in zip(ids[2:], ['agent', 'agent', 'manager', 'admin']):
            await c.execute('INSERT INTO support_operators(user_id,role) VALUES($1,$2)', uid, role)
    stepped_up = set(ids[2:])
    calls = []

    async def authorize(c, uid, required):
        calls.append(uid)
        row = await c.fetchrow('SELECT role FROM support_operators WHERE user_id=$1 AND enabled FOR SHARE', uid)
        if not row or uid not in stepped_up or (required == 'manager' and row['role'] == 'agent'):
            raise SecurityError(403, 'forbidden')
        return row['role']

    service = Support()
    async def call(uid, method='GET', path='/v2/support/tickets', body=None, query=None, connection=None):
        kwargs = dict(user_id=uid, method=method, path=path, body={} if body is None else body,
                      query={} if query is None else query, now=datetime(2026, 1, 1, tzinfo=timezone.utc), operator_authorize=authorize)
        if connection:
            return await service.handle(connection, **kwargs)
        async with pool.acquire() as c, c.transaction():
            await c.execute('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid)
            return await service.handle(c, **kwargs)

    async def create():
        return (await call(ids[0], 'POST', body=request(subject='Private subject', category='billing', message='Private customer message')))['ticket']['id']
    return SimpleNamespace(pool=pool, owner=ids[0], stranger=ids[1], agent=ids[2], other=ids[3], manager=ids[4], admin=ids[5],
                           call=call, create=create, calls=calls, stepped_up=stepped_up)


async def fails(code, awaitable):
    with pytest.raises((SupportError, SecurityError)) as exc:
        await awaitable
    assert exc.value.code == code


async def test_ownership_roles_and_public_internal_conversation(support):
    s = support
    tid = await s.create()
    customer, admin = '/v2/support/tickets/' + tid, '/v2/admin/tickets/' + tid
    assert s.calls == []
    for method, suffix, body in [('GET', '', {}), ('POST', '/messages', {'message': 'intrude'}), ('PUT', '/status', {'status': 'resolved'})]:
        await fails('not_found', s.call(s.stranger, method, customer + suffix, body))
    assert s.calls == []
    assert (await s.call(s.stranger)) == {'tickets': []}
    await fails('not_found', s.call(s.agent, path=admin))
    await s.call(s.manager, 'PUT', admin, {'assigneeId': str(s.agent), 'status': 'waiting'})
    assert len((await s.call(s.agent, path='/v2/admin/tickets'))['tickets']) == 1
    assert (await s.call(s.other, path='/v2/admin/tickets')) == {'tickets': []}
    await fails('not_found', s.call(s.other, 'POST', admin + '/messages', {'message': 'no'}))
    await fails('forbidden', s.call(s.agent, 'PUT', admin, {'status': 'resolved'}))
    await s.call(s.agent, 'POST', admin + '/messages', request(message='Internal secret', internal=True))
    await s.call(s.agent, 'POST', admin + '/messages', request(message='Public answer', internal=False))
    await s.call(s.owner, 'POST', customer + '/messages', request(message='Thank you\nNext line'))
    detail = await s.call(s.owner, path=customer)
    assert [m['message'] for m in detail['messages']] == ['Private customer message', 'Public answer', 'Thank you\nNext line']
    assert 'assigneeId' not in detail['ticket']
    assert len((await s.call(s.agent, path=admin))['messages']) == 4
    for status in ['resolved', 'open']:
        assert (await s.call(s.owner, 'PUT', customer + '/status', {'status': status}))['ticket']['status'] == status
    s.stepped_up.remove(s.agent)
    await fails('forbidden', s.call(s.agent, path=admin))
    assert (await s.call(s.admin, path=admin))['ticket']['ownerId'] == str(s.owner)
    before = len(s.calls)
    await fails('not_found', s.call(s.admin, path=customer))
    assert len(s.calls) == before  # no operator bypass on customer routes


async def test_assignments_erasure_and_audit_atomicity(support):
    s = support
    tid = await s.create()
    path = '/v2/admin/tickets/' + tid
    for assignee in [str(s.owner), str(uuid4())]:
        await fails('invalid_assignee', s.call(s.manager, 'PUT', path, {'assigneeId': assignee}))
    await s.pool.execute('UPDATE support_operators SET enabled=false WHERE user_id=$1', s.other)
    await fails('invalid_assignee', s.call(s.manager, 'PUT', path, {'assigneeId': str(s.other)}))
    await s.call(s.manager, 'PUT', path, {'assigneeId': str(s.agent)})
    before = await s.pool.fetchval('SELECT count(*) FROM support_audit')
    async with s.pool.acquire() as c:
        with pytest.raises(RuntimeError):
            async with c.transaction():
                await s.call(s.agent, 'POST', path + '/messages', request(message='rolled back'), connection=c)
                raise RuntimeError('caller abort')
    assert await s.pool.fetchval('SELECT count(*) FROM support_audit') == before
    assert await s.pool.fetchval('SELECT count(*) FROM support_messages') == 1
    # A failed audit also prevents the message from committing.
    await s.pool.execute("ALTER TABLE support_audit ADD CONSTRAINT test_no_reply CHECK(action!='reply')")
    with pytest.raises(Exception) as exc:
        await s.call(s.agent, 'POST', path + '/messages', request(message='audit failure'))
    assert 'test_no_reply' in str(exc.value)
    assert await s.pool.fetchval('SELECT count(*) FROM support_messages') == 1
    await s.pool.execute('ALTER TABLE support_audit DROP CONSTRAINT test_no_reply')
    await s.pool.execute('DELETE FROM users WHERE id=$1', s.agent)
    assert (await s.call(s.manager, path=path))['ticket']['assigneeId'] is None
    await s.pool.execute('DELETE FROM users WHERE id=$1', s.owner)
    for table in ['support_tickets', 'support_messages']:
        assert await s.pool.fetchval(f'SELECT count(*) FROM {table}') == 0
    assert await s.pool.fetchval('SELECT count(*) FROM support_audit WHERE ticket_id=$1 OR owner_id=$2', UUID(tid), s.owner) == 0


async def test_strict_input_bounds_and_aggregate_privacy(support):
    s = support
    for changes in [{'subject': 'x' * 121}, {'category': ''}, {'message': 'x' * 4001}, {'message': 'a\x00b'}, {'message': '\ud800'}, {'subject': 'a\nb'}, {'ownerId': str(s.stranger)}, {'message': 4}]:
        body = request(subject='subject', category='general', message='hello') | changes
        await fails('invalid_request', s.call(s.owner, 'POST', body=body))
    tid = await s.create()
    cp, ap = '/v2/support/tickets/' + tid, '/v2/admin/tickets/' + tid
    await fails('invalid_request', s.call(s.owner, 'POST', cp + '/messages', {'message': 'x', 'internal': True}))
    await fails('invalid_request', s.call(s.manager, 'POST', ap + '/messages', {'message': 'x', 'internal': 1}))
    await fails('invalid_request', s.call(s.owner, path='/v2/support/tickets/not-uuid'))
    await fails('invalid_request', s.call(s.manager, path='/v2/admin/tickets', query={'status': 'bogus'}))
    await fails('not_found', s.call(s.owner, path='/v2/support/unknown'))
    for _ in range(99):
        await s.call(s.owner, 'POST', cp + '/messages', request(message='x'))
    await fails('message_limit', s.call(s.owner, 'POST', cp + '/messages', request(message='x')))
    assert len((await s.call(s.owner, path=cp))['messages']) == 100
    for _ in range(9):
        await s.create()
    await fails('ticket_limit', s.create())
    await s.call(s.owner, 'PUT', cp + '/status', {'status': 'resolved'})
    await s.create()
    await fails('ticket_limit', s.call(s.owner, 'PUT', cp + '/status', {'status': 'open'}))
    metrics = await s.call(s.manager, path='/v2/admin/metrics')
    assert metrics['users'] == 6 and metrics['support'] == {'open': 10, 'waiting': 0, 'resolved': 1}
    assert set(metrics) == {'users', 'accountProviders', 'collectors', 'jobs', 'support'}
    assert 'Private' not in str(metrics) and str(s.owner) not in str(metrics)
    operators = (await s.call(s.manager, path='/v2/admin/operators'))['operators']
    assert len(operators) == 4 and all(set(o) == {'userId', 'role', 'enabled', 'version'} for o in operators)
    assert all(o['enabled'] and o['version'] == 1 for o in operators)
    await fails('forbidden', s.call(s.agent, path='/v2/admin/metrics'))
    # Exercise the total admission ceiling and bounded newest list via public calls.
    for _ in range(89):
        latest = (await s.call(s.manager, path='/v2/admin/tickets', query={'status': 'open'}))['tickets'][0]['id']
        await s.call(s.owner, 'PUT', '/v2/support/tickets/' + latest + '/status', {'status': 'resolved'})
        await s.create()
    assert len((await s.call(s.owner))['tickets']) == 50
    latest = (await s.call(s.manager, path='/v2/admin/tickets', query={'status': 'open'}))['tickets'][0]['id']
    await s.call(s.owner, 'PUT', '/v2/support/tickets/' + latest + '/status', {'status': 'resolved'})
    await fails('ticket_limit', s.create())


async def test_idempotency_replays_conflicts_and_authorization(support):
    import asyncio
    s = support
    body = request(subject='Subject', category='general', message='hello')
    first, second = await asyncio.gather(*[s.call(s.owner, 'POST', body=body) for _ in range(2)])
    assert first == second
    tid = first['ticket']['id']
    cp, ap = '/v2/support/tickets/' + tid, '/v2/admin/tickets/' + tid
    await s.call(s.owner, 'PUT', cp + '/status', {'status': 'resolved'})
    assert await s.call(s.owner, 'POST', body=body) == first
    await fails('idempotency_conflict', s.call(s.owner, 'POST', body=body | {'subject': 'changed'}))
    for bad in [None, 'not-uuid', 7]:
        await fails('invalid_request', s.call(s.owner, 'POST', body=body | {'idempotencyKey': bad}))
    await fails('invalid_request', s.call(s.owner, 'POST', body={k: v for k, v in body.items() if k != 'idempotencyKey'}))
    msg = request(message='reply')
    assert await s.call(s.owner, 'POST', cp + '/messages', msg) == {'ok': True}
    assert await s.call(s.owner, 'POST', cp + '/messages', msg) == {'ok': True}
    await fails('idempotency_conflict', s.call(s.owner, 'POST', cp + '/messages', msg | {'message': 'different'}))
    await fails('not_found', s.call(s.stranger, 'POST', cp + '/messages', msg))
    await s.call(s.manager, 'PUT', ap, {'assigneeId': str(s.agent)})
    note = request(message='private', internal=True)
    before = await s.pool.fetchval('SELECT count(*) FROM support_audit')
    await s.call(s.agent, 'POST', ap + '/messages', note)
    await s.call(s.agent, 'POST', ap + '/messages', note)
    assert await s.pool.fetchval('SELECT count(*) FROM support_audit') == before + 1
    await fails('idempotency_conflict', s.call(s.agent, 'POST', ap + '/messages', note | {'internal': False}))
    s.stepped_up.remove(s.agent)
    with pytest.raises(SecurityError):
        await s.call(s.agent, 'POST', ap + '/messages', note)
    s.stepped_up.add(s.agent)
    await s.call(s.manager, 'PUT', ap, {'assigneeId': None})
    await fails('not_found', s.call(s.agent, 'POST', ap + '/messages', note))
    assert await s.pool.fetchval('SELECT count(*) FROM support_messages') == 3


async def pagination_rows(s):
    """Deliberately scramble insertion, UUID and time order; no production helpers."""
    from datetime import timedelta
    rows = []
    base = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for i in range(66):
        rows.append(dict(id=UUID(int=1000 + (i * 23) % 67),
                         owner=s.owner if i < 63 else s.stranger,
                         assignee=[s.agent, s.other, None][i % 3],
                         status=['open', 'waiting', 'resolved'][i % 3],
                         created=base + timedelta(seconds=(i * 7) % 11,
                                                  microseconds=[123001, 123999, 123001][i % 3])))
    async with s.pool.acquire() as c:
        await c.executemany('''INSERT INTO support_tickets
            (id,owner_id,assignee_id,subject,category,status,created_at,updated_at)
            VALUES($1,$2,$3,'Pagination fixture','general',$4,$5,$5)''',
            [(r['id'], r['owner'], r['assignee'], r['status'], r['created']) for r in rows])
    return sorted(rows, key=lambda r: (r['created'], r['id'].int), reverse=True)


async def assert_ticket_pages(s, actor, path, expected, limit, status=None):
    seen, before = [], None
    # A finite bound makes a repeated cursor fail rather than hanging the suite.
    for offset in range(0, max(len(expected), 1), limit):
        query = {'limit': str(limit)}
        if status is not None:
            query['status'] = status
        if before is not None:
            query['before'] = before
        audit_start = await s.pool.fetchval('SELECT coalesce(max(id),0) FROM support_audit')
        page = await s.call(actor, path=path, query=query)
        assert set(page) == {'tickets', 'nextCursor'}
        chunk = expected[offset:offset + limit]
        ids = [str(r['id']) for r in chunk]
        assert [r['id'] for r in page['tickets']] == ids
        for actual, fixture in zip(page['tickets'], chunk):
            assert datetime.fromisoformat(actual['createdAt'].replace('Z', '+00:00')) == fixture['created']
            if path.startswith('/v2/support/'):
                assert 'ownerId' not in actual and 'assigneeId' not in actual
        more = offset + limit < len(expected)
        before = (chunk[-1]['created'].strftime('%Y-%m-%dT%H:%M:%S.%fZ') + '|' + ids[-1]) if more else None
        assert page['nextCursor'] == before
        seen.extend(ids)
        audits = await s.pool.fetch('SELECT action,ticket_id FROM support_audit WHERE id>$1 AND actor_id=$2', audit_start, actor)
        if path.startswith('/v2/admin/'):
            assert [r['action'] for r in audits].count('list') == 1
            assert sorted(str(r['ticket_id']) for r in audits if r['action'] == 'read') == sorted(ids)
            assert len(audits) == 1 + len(ids)  # no audit read of lookahead row
        else:
            assert not audits
    assert seen == [str(r['id']) for r in expected]


async def test_ticket_pages_order_visibility_filters_and_legacy_shape(support):
    s = support
    rows = await pagination_rows(s)
    customer, staff = '/v2/support/tickets/page', '/v2/admin/tickets/page'
    owned = [r for r in rows if r['owner'] == s.owner]
    for limit in (1, 7, 50):
        await assert_ticket_pages(s, s.owner, customer, owned, limit)
    for actor in (s.manager, s.admin):
        await assert_ticket_pages(s, actor, staff, rows, 7)
    for actor in (s.agent, s.other):
        await assert_ticket_pages(s, actor, staff, [r for r in rows if r['assignee'] == actor], 2)
    for status in ('open', 'waiting', 'resolved'):
        await assert_ticket_pages(s, s.manager, staff, [r for r in rows if r['status'] == status], 3, status)
    await assert_ticket_pages(s, s.agent, staff, [], 1, 'waiting')
    for actor, path, expected in ((s.owner, customer, owned), (s.manager, staff, rows)):
        default = await s.call(actor, path=path)
        assert set(default) == {'tickets', 'nextCursor'}
        assert [r['id'] for r in default['tickets']] == [str(r['id']) for r in expected[:50]]
        assert default['nextCursor'] == expected[49]['created'].strftime('%Y-%m-%dT%H:%M:%S.%fZ') + '|' + str(expected[49]['id'])
        old = await s.call(actor, path=path.removesuffix('/page'))
        assert set(old) == {'tickets'} and old['tickets'] == default['tickets']
        oldest = expected[-1]
        cursor = oldest['created'].strftime('%Y-%m-%dT%H:%M:%S.%fZ') + '|' + str(oldest['id'])
        assert await s.call(actor, path=path, query={'before': cursor}) == {'tickets': [], 'nextCursor': None}


async def test_ticket_pages_recheck_role_assignment_and_step_up(support):
    s = support
    rows = await pagination_rows(s)
    path = '/v2/admin/tickets/page'
    first = await s.call(s.manager, path=path, query={'limit': '1'})
    query = {'limit': '50', 'before': first['nextCursor']}
    s.stepped_up.remove(s.manager)
    await fails('forbidden', s.call(s.manager, path=path, query=query))
    s.stepped_up.add(s.manager)
    await s.pool.execute("UPDATE support_operators SET role='agent' WHERE user_id=$1", s.manager)
    assert await s.call(s.manager, path=path, query=query) == {'tickets': [], 'nextCursor': None}
    eligible = next(r for r in rows[1:] if r['assignee'] == s.agent)
    await s.pool.execute('UPDATE support_tickets SET assignee_id=$2 WHERE id=$1', eligible['id'], s.manager)
    page = await s.call(s.manager, path=path, query=query)
    assert [r['id'] for r in page['tickets']] == [str(eligible['id'])]
    assert page['nextCursor'] is None
    await s.pool.execute('UPDATE support_operators SET enabled=false WHERE user_id=$1', s.manager)
    await fails('forbidden', s.call(s.manager, path=path, query=query))
    await fails('forbidden', s.call(s.owner, path=path))


async def test_ticket_pages_strict_admin_and_customer_queries(support):
    from httpx import QueryParams

    s = support
    cursor = '2026-01-01T00:00:00.123001Z|00000000-0000-0000-0000-00000000abcd'
    invalid = [
        'unknown=1', 'limit=1&limit=1', 'before=' + cursor + '&before=' + cursor,
        'limit=', 'limit=0', 'limit=51', 'limit=01', 'limit=%2B1', 'limit=1.0',
        'before=', 'before=invalid', 'before=' + cursor.upper(),
        'before=' + cursor.replace('.123001Z', '.123Z'),
        'before=' + cursor.replace('.123001Z', '.1230011Z'),
        'before=' + cursor.replace('Z|', '%2B00:00|'),
        'before=' + cursor.replace('2026-01-01', '2026-02-30'),
        'before=' + cursor.replace('abcd', '{abcd}'),
    ]
    for actor, path in ((s.owner, '/v2/support/tickets/page'), (s.manager, '/v2/admin/tickets/page')):
        for query in invalid:
            with pytest.raises(SupportError) as exc:
                await s.call(actor, path=path, query=QueryParams(query))
            assert (exc.value.status, exc.value.code) == (400, 'invalid_request'), query
    for query in ('status=', 'status=OPEN', 'status=bogus', 'status=open&status=open'):
        await fails('invalid_request', s.call(s.manager, path='/v2/admin/tickets/page', query=QueryParams(query)))
    await fails('invalid_request', s.call(s.owner, path='/v2/support/tickets/page', query={'status': 'open'}))
