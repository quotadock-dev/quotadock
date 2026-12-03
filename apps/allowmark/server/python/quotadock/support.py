"""Support dispatch inside the caller's authenticated, owned transaction.

The caller must roll back on ANY exception. operator_authorize must lock/recheck
the active role and session-bound step-up on this same connection, until commit.
Text is plain text, never HTML/Markdown; clients must render it as text.
"""
import re
import unicodedata
from datetime import datetime, timezone
from uuid import UUID, uuid4


class SupportError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def invalid():
    raise SupportError(400, 'invalid_request')


def identifier(value):
    if not isinstance(value, (str, UUID)):
        invalid()
    try:
        result = UUID(str(value))
    except ValueError:
        invalid()
    if str(result) != str(value).lower():
        invalid()
    return result


def text(value, maximum, multiline=False):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        invalid()
    if any(unicodedata.category(ch).startswith('C') and not (multiline and ch in '\n\t') for ch in value):
        invalid()
    return value


def fields(body, allowed, required=()):
    if not isinstance(body, dict) or body.keys() - set(allowed) or set(required) - body.keys():
        invalid()


def ticket(row, staff):
    result = {key: str(row[column]) if column.endswith('_id') or column == 'id' else row[column]
              for key, column in [('id', 'id'), ('subject', 'subject'), ('category', 'category'), ('status', 'status')]}
    result.update(createdAt=row['created_at'].isoformat(), updatedAt=row['updated_at'].isoformat())
    if staff:
        result.update(ownerId=str(row['owner_id']), assigneeId=str(row['assignee_id']) if row['assignee_id'] else None)
    return result


class Support:
    async def handle(self, c, *, user_id, method, path, body, query, now, operator_authorize):
        user_id = identifier(user_id)
        if not c.is_in_transaction():
            raise RuntimeError('support requires caller transaction')
        if not await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', user_id):
            raise SupportError(404, 'not_found')
        if not isinstance(now, datetime):
            now = datetime.fromtimestamp(now / 1000, timezone.utc)
        staff = path.startswith('/v2/admin/')
        base = '/v2/admin/tickets' if staff else '/v2/support/tickets'
        page = path == base + '/page' and method == 'GET'
        match = re.fullmatch(re.escape(base) + r'(?:/([^/]+)(?:/(messages|status))?)?', path)
        special = staff and path in ('/v2/admin/metrics', '/v2/admin/operators') and method == 'GET'
        if not match and not special:
            raise SupportError(404, 'not_found')
        role = None
        if staff:
            role = await operator_authorize(c, user_id, 'manager' if special or method == 'PUT' else 'agent')
            if role not in ('agent', 'manager', 'admin') or ((special or method == 'PUT') and role == 'agent'):
                raise SupportError(403, 'forbidden')
        pairs = list(query.multi_items()) if hasattr(query, 'multi_items') else list(query.items())
        if len({k for k, _ in pairs}) != len(pairs):
            invalid()
        q = dict(pairs)
        if page:
            if set(q) - ({'limit', 'before', 'status'} if staff else {'limit', 'before'}):
                invalid()
        elif q and not (staff and path == base and method == 'GET' and set(q) == {'status'}):
            invalid()
        if 'status' in q and q['status'] not in ('open', 'waiting', 'resolved'):
            invalid()

        async def audit(action, row=None):
            await c.execute('INSERT INTO support_audit(actor_id,owner_id,action,ticket_id,created_at) VALUES($1,$2,$3,$4,$5)',
                            user_id, row['owner_id'] if row else None, action, row['id'] if row else None, now)

        async def replay(key):
            saved = await c.fetchrow('''SELECT i.*,t.owner_id FROM support_idempotency i
                JOIN support_tickets t ON t.id=i.ticket_id
                WHERE i.actor_id=$1 AND i.key=$2''', user_id, key)
            if saved:
                if not staff and saved['owner_id'] != user_id:
                    raise SupportError(404, 'not_found')
                if saved['operation'] != path or saved['request'] != body:
                    raise SupportError(409, 'idempotency_conflict')
                return saved['response']

        async def remember(key, tid, result):
            await c.execute('INSERT INTO support_idempotency VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)',
                            user_id, key, tid, path, body, result)
            return result

        if special:
            fields(body, ())
            await audit(path.rsplit('/', 1)[1])
            if path.endswith('/operators'):
                rows = await c.fetch('SELECT user_id,role,version FROM support_operators WHERE enabled ORDER BY user_id')
                return {'operators': [{'userId': str(r['user_id']), 'role': r['role'], 'enabled': True, 'version': r['version']} for r in rows]}
            result = {'users': await c.fetchval('SELECT count(*) FROM users')}
            for table, column, key, states in [
                ('accounts', 'provider', 'accountProviders', ('claude', 'codex', 'gemini', 'grok')),
                ('jobs', 'status', 'jobs', ('pending', 'completed', 'expired', 'cached')),
                ('support_tickets', 'status', 'support', ('open', 'waiting', 'resolved')),
            ]:
                rows = await c.fetch(f'SELECT {column} AS state,count(*) AS count FROM {table} GROUP BY {column}')
                result[key] = dict.fromkeys(states, 0) | {r['state']: r['count'] for r in rows}
            result['collectors'] = dict(await c.fetchrow('SELECT count(*) FILTER(WHERE expires_at>$1) AS active,count(*) FILTER(WHERE expires_at<=$1) AS expired FROM collectors', now))
            return result

        if page:
            fields(body, ())
            limit_text = q.get('limit', '50')
            if not isinstance(limit_text, str) or not re.fullmatch(r'(?:[1-9]|[1-4][0-9]|50)', limit_text):
                invalid()
            size = int(limit_text)
            before_time, before_id = None, None
            if 'before' in q:
                cursor = q['before']
                if not isinstance(cursor, str) or not re.fullmatch(
                    r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z\|'
                    r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', cursor
                ):
                    invalid()
                stamp, raw_cursor_id = cursor.split('|')
                try:
                    before_time = datetime.fromisoformat(stamp[:-1] + '+00:00')
                    before_id = UUID(raw_cursor_id)
                except ValueError:
                    invalid()
                if before_time.isoformat(timespec='microseconds').replace('+00:00', 'Z') != stamp or str(before_id) != raw_cursor_id:
                    invalid()
            # The cursor is a position, not an ID lookup; all visibility filters
            # apply independently, including when its ID belongs to another owner.
            rows = await c.fetch('''SELECT * FROM support_tickets WHERE
                ($1::boolean OR owner_id=$2) AND ($3::boolean OR assignee_id=$2)
                AND ($4::text IS NULL OR status=$4)
                AND ($5::timestamptz IS NULL OR (created_at,id)<($5,$6::uuid))
                ORDER BY created_at DESC,id DESC LIMIT $7''',
                staff, user_id, not staff or role != 'agent', q.get('status'), before_time, before_id, size + 1)
            more = len(rows) > size
            rows = rows[:size]
            if staff:
                await audit('list')
                for row in rows:
                    await audit('read', row)
            next_cursor = None
            if more:
                last = rows[-1]
                stamp = last['created_at'].astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
                next_cursor = stamp + '|' + str(last['id'])
            return {'tickets': [ticket(r, staff) for r in rows], 'nextCursor': next_cursor}

        raw_id, suffix = match.groups()
        if raw_id is None:
            if method == 'GET':
                fields(body, ())
                rows = await c.fetch('''SELECT * FROM support_tickets WHERE
                    ($1::boolean OR owner_id=$2) AND ($3::boolean OR assignee_id=$2)
                    AND ($4::text IS NULL OR status=$4) ORDER BY created_at DESC,id DESC LIMIT 50''',
                    staff, user_id, not staff or role != 'agent', q.get('status'))
                if staff:
                    await audit('list')
                    for row in rows:
                        await audit('read', row)
                return {'tickets': [ticket(r, staff) for r in rows]}
            if method != 'POST' or staff:
                raise SupportError(404, 'not_found')
            fields(body, ('subject', 'category', 'message', 'idempotencyKey'), ('subject', 'category', 'message', 'idempotencyKey'))
            key = identifier(body['idempotencyKey'])
            subject, category, message = text(body['subject'], 120), text(body['category'], 40), text(body['message'], 4000, True)
            saved = await replay(key)
            if saved is not None:
                return saved
            # The user lock above serializes admissions and actor-wide keys.
            counts = await c.fetchrow("SELECT count(*) AS total,count(*) FILTER(WHERE status!='resolved') AS active FROM support_tickets WHERE owner_id=$1", user_id)
            if counts['total'] >= 100 or counts['active'] >= 10:
                raise SupportError(409, 'ticket_limit')
            row = await c.fetchrow("INSERT INTO support_tickets(id,owner_id,subject,category,status,created_at,updated_at) VALUES($1,$2,$3,$4,'open',$5,$5) RETURNING *", uuid4(), user_id, subject, category, now)
            await self._message(c, row['id'], user_id, False, False, message, now)
            return await remember(key, row['id'], {'ticket': ticket(row, False)})

        tid = identifier(raw_id)
        row = await c.fetchrow('SELECT * FROM support_tickets WHERE id=$1 AND ($2::boolean OR owner_id=$3) FOR UPDATE', tid, staff, user_id)
        if not row or (staff and role == 'agent' and row['assignee_id'] != user_id):
            raise SupportError(404, 'not_found')
        if method == 'GET' and suffix is None:
            fields(body, ())
            messages = await c.fetch('SELECT * FROM support_messages WHERE ticket_id=$1 AND ($2::boolean OR NOT internal) ORDER BY id LIMIT 100', tid, staff)
            if staff:
                await audit('read', row)
            return {'ticket': ticket(row, staff), 'messages': [dict(id=m['id'], message=m['message'], staff=m['staff'], internal=m['internal'], createdAt=m['created_at'].isoformat()) for m in messages]}
        if method == 'POST' and suffix == 'messages':
            fields(body, ('message', 'internal', 'idempotencyKey') if staff else ('message', 'idempotencyKey'), ('message', 'idempotencyKey'))
            key = identifier(body['idempotencyKey'])
            message = text(body['message'], 4000, True)
            internal = body.get('internal', False)
            if type(internal) is not bool:
                invalid()
            saved = await replay(key)
            if saved is not None:
                return saved
            await self._message(c, tid, user_id, staff, internal, message, now)
            await c.execute('UPDATE support_tickets SET updated_at=$2 WHERE id=$1', tid, now)
            if staff:
                await audit('note' if internal else 'reply', row)
            return await remember(key, tid, {'ok': True})
        if method == 'PUT' and ((staff and suffix is None) or (not staff and suffix == 'status')):
            fields(body, ('status', 'assigneeId') if staff else ('status',))
            if not body:
                invalid()
            status = body.get('status', row['status'])
            if not isinstance(status, str) or status not in (('open', 'waiting', 'resolved') if staff else ('open', 'resolved')):
                invalid()
            assignee = row['assignee_id']
            if 'assigneeId' in body:
                assignee = None if body['assigneeId'] is None else identifier(body['assigneeId'])
                if assignee is not None and not await c.fetchval('SELECT user_id FROM support_operators WHERE user_id=$1 AND enabled FOR SHARE', assignee):
                    raise SupportError(400, 'invalid_assignee')
            if not staff and status == 'open' and row['status'] == 'resolved':
                count = await c.fetchval("SELECT count(*) FROM support_tickets WHERE owner_id=$1 AND status!='resolved'", user_id)
                if count >= 10:
                    raise SupportError(409, 'ticket_limit')
            row = await c.fetchrow('UPDATE support_tickets SET status=$2,assignee_id=$3,updated_at=$4 WHERE id=$1 RETURNING *', tid, status, assignee, now)
            if staff:
                await audit('update', row)
            return {'ticket': ticket(row, staff)}
        raise SupportError(404, 'not_found')

    async def _message(self, c, tid, user, staff, internal, message, now):
        if await c.fetchval('SELECT count(*) FROM support_messages WHERE ticket_id=$1', tid) >= 100:
            raise SupportError(409, 'message_limit')
        await c.execute('INSERT INTO support_messages(ticket_id,author_id,staff,internal,message,created_at) VALUES($1,$2,$3,$4,$5,$6)', tid, user, staff, internal, message, now)
