"""Cookie-only management boundary; no bearer or Apple assurance substitution.

Web.dispatch delegates only after its Origin/JSON/IP admission checks. Every
request owns one management-locked transaction and rechecks the operator row.
"""
import re
from datetime import datetime, timezone
from uuid import UUID, uuid4

from . import benefits
from .app import Fault, fail, wire
from .operators import set_operator_web_authorized
from .security import SecurityError
from .support import Support, fields, identifier, text


BASE = '/v2/web/admin'
RANK = {'agent': 0, 'manager': 1, 'admin': 2}


def version(value, minimum=1):
    if type(value) is not int or not minimum <= value <= 2147483647:
        fail(400, 'invalid_request')
    return value


def query_values(request, allowed):
    pairs = list(request.query_params.multi_items())
    if len(pairs) != len({k for k, _ in pairs}) or set(k for k, _ in pairs) - set(allowed):
        fail(400, 'invalid_request')
    return dict(pairs)


def page_size(q):
    raw = q.get('limit', '25')
    if not re.fullmatch(r'(?:[1-9]|[1-4][0-9]|50)', raw):
        fail(400, 'invalid_request')
    return int(raw)


def user_cursor(raw):
    if raw is None:
        return None, None
    if not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|[0-9a-f-]{36}', raw):
        fail(400, 'invalid_request')
    stamp, uid = raw.split('|')
    try:
        moment = datetime.fromisoformat(stamp[:-1] + '+00:00')
    except ValueError:
        fail(400, 'invalid_request')
    return moment, identifier(uid)


def cursor(row):
    return row['created_at'].astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z') + '|' + str(row['id'])


class WebAdmin:
    def __init__(self, web):
        self.web = web
        self.support = Support()

    async def authorize(self, c, user, required='agent'):
        row = await c.fetchrow('SELECT role,enabled FROM support_operators WHERE user_id=$1 FOR UPDATE', user)
        if not row or not row['enabled'] or RANK[row['role']] < RANK[required]:
            fail(403, 'forbidden')
        return row['role']

    async def proof(self, c, row, hashed):
        f = await self.web.security.locked(c, row['user_id'])
        if not f['secret'] or f['replacement'] or f['last_counter'] < 0:
            fail(403, 'operator_mfa_required')
        await self.web.strong(c, row, hashed)

    async def audit(self, c, actor, action, target=None, reason=None):
        await c.execute('INSERT INTO web_admin_audit(actor_id,target_id,action,reason,created_at) VALUES($1,$2,$3,$4,$5)',
                        actor, target, action, reason, self.web.now())

    async def dispatch(self, request, path, body):
        web = self.web
        method = request.method
        async with web.owned(request, consent=False, management=True) as (c, actor, hashed):
            uid = actor['user_id']
            role = await self.authorize(c, uid)
            if path == BASE + '/session' and method == 'GET':
                fields(body, ())
                query_values(request, ())
                needs = False
                try:
                    await self.proof(c, actor, hashed)
                except (Fault, SecurityError) as error:
                    if error.status != 403:
                        raise
                    needs = True
                await self.audit(c, uid, 'session')
                return {'user': web.user(actor), 'role': role, 'reauthRequired': needs}
            await self.proof(c, actor, hashed)

            # Support keeps assigned-only agents, manager-wide access, ticket
            # audit and idempotency semantics. Only its authorizer is replaced.
            if path.startswith(BASE + '/tickets') or path == BASE + '/operators' and method == 'GET':
                translated = path.replace(BASE, '/v2/admin', 1)
                if translated.endswith('/status') and method == 'PUT':
                    translated = translated[:-7]

                async def authorize(conn, user, required):
                    await self.proof(conn, actor, hashed)
                    return await self.authorize(conn, user, required)

                return await self.support.handle(c, user_id=uid, method=method, path=translated,
                    body=body, query=request.query_params, now=web.now(), operator_authorize=authorize)

            required = 'manager' if method == 'GET' and (path in (BASE + '/overview', BASE + '/plans') or path.startswith(BASE + '/users/')) else 'admin'
            await self.authorize(c, uid, required)
            if path == BASE + '/plans' and method == 'GET':
                fields(body, ())
                query_values(request, ())
                await self.audit(c, uid, 'plans_read')
                return {'plans': await benefits.catalog(c)}
            plan = re.fullmatch(re.escape(BASE) + r'/plans/(free|plus|pro)', path)
            if plan and method == 'PUT':
                query_values(request, ())
                fields(body, ('monthlyPrice', 'annualPrice', 'enabled', 'expectedVersion', 'reason'),
                       ('monthlyPrice', 'annualPrice', 'enabled', 'expectedVersion', 'reason'))
                reason = self.benefit_reason(body['reason'])
                version(body['expectedVersion'])
                for name in ('monthlyPrice', 'annualPrice'):
                    version(body[name], 0)
                if type(body['enabled']) is not bool or plan[1] == 'free' and (body['monthlyPrice'] or body['annualPrice']):
                    fail(400, 'invalid_request')
                updated = await c.fetchval('''UPDATE benefit_plans SET monthly_price=$2,annual_price=$3,
                    enabled=$4,version=version+1 WHERE tier=$1 AND version=$5 RETURNING version''',
                    plan[1], body['monthlyPrice'], body['annualPrice'], body['enabled'], body['expectedVersion'])
                if not updated:
                    fail(409, 'plan_version_conflict')
                await c.execute('''INSERT INTO benefit_plan_audit(tier,version,monthly_price,annual_price,enabled,actor_id,reason,created_at)
                    VALUES($1,$2,$3,$4,$5,$6,$7,$8)''', plan[1], updated, body['monthlyPrice'],
                    body['annualPrice'], body['enabled'], uid, reason, web.now())
                await self.audit(c, uid, 'plan_update', reason=reason)
                return {'plans': await benefits.catalog(c)}
            benefit = re.fullmatch(re.escape(BASE) + r'/users/([^/]+)/benefits(?:/([^/]+)/revoke)?', path)
            if benefit:
                query_values(request, ())
                return await self.user_benefits(c, uid, identifier(benefit[1]), benefit[2], method, body)
            if path == BASE + '/overview' and method == 'GET':
                fields(body, ())
                query_values(request, ())
                result = await self.overview(c)
                await self.audit(c, uid, 'overview')
                return result
            if path == BASE + '/users/page' and method == 'GET':
                fields(body, ())
                q = query_values(request, ('limit', 'before', 'q'))
                size = page_size(q)
                before, before_id = user_cursor(q.get('before'))
                search = text(q['q'], 64) if 'q' in q else None
                search_id = None
                if search:
                    try:
                        search_id = UUID(search)
                    except ValueError:
                        pass
                rows = await c.fetch('''SELECT u.*,w.username FROM users u
                    LEFT JOIN web_credentials w ON w.user_id=u.id
                    WHERE ($1::timestamptz IS NULL OR (u.created_at,u.id)<($1,$2::uuid))
                    AND ($3::text IS NULL OR strpos(lower(w.username),lower($3))>0 OR u.id=$4::uuid)
                    ORDER BY u.created_at DESC,u.id DESC LIMIT $5''', before, before_id, search, search_id, size+1)
                more, rows = len(rows) > size, rows[:size]
                result = {'users': [await self.user(c, row) for row in rows],
                          'nextCursor': cursor(rows[-1]) if more else None}
                await self.audit(c, uid, 'users_page')
                return result
            if path == BASE + '/audit/page' and method == 'GET':
                fields(body, ())
                q = query_values(request, ('limit', 'before'))
                size, before = page_size(q), None
                if 'before' in q:
                    if not re.fullmatch(r'[1-9][0-9]{0,18}', q['before']) or int(q['before']) > 9223372036854775807:
                        fail(400, 'invalid_request')
                    before = int(q['before'])
                rows = await c.fetch('SELECT id,actor_id,target_id,action,reason,created_at FROM web_admin_audit WHERE ($1::bigint IS NULL OR id<$1) ORDER BY id DESC LIMIT $2', before, size+1)
                more, rows = len(rows) > size, rows[:size]
                result = {'events': [{'id': str(r['id']), 'actorId': str(r['actor_id']) if r['actor_id'] else None,
                    'targetId': str(r['target_id']) if r['target_id'] else None, 'action': r['action'],
                    'reason': r['reason'], 'createdAt': wire(r['created_at'])} for r in rows],
                    'nextCursor': str(rows[-1]['id']) if more else None}
                await self.audit(c, uid, 'audit_page')
                return result
            match = re.fullmatch(re.escape(BASE) + r'/operators/([^/]+)', path)
            if match and method == 'PUT':
                query_values(request, ())
                fields(body, ('role', 'enabled', 'expectedVersion', 'reason'), ('role', 'enabled', 'expectedVersion', 'reason'))
                target, reason = identifier(match[1]), text(body['reason'], 500)
                version(body['expectedVersion'], 0)
                result = await set_operator_web_authorized(c, uid, target, body['role'], body['enabled'],
                    body['expectedVersion'], web.now(), web.security)
                await self.audit(c, uid, 'operator_set', target, reason)
                return result
            match = re.fullmatch(re.escape(BASE) + r'/users/([^/]+)(?:/(status|revoke|sessions|connections)(?:/([^/]+))?)?', path)
            if not match:
                fail(404, 'not_found')
            target, operation, resource = identifier(match[1]), match[2], match[3]
            query_values(request, ())
            row = await c.fetchrow('SELECT u.*,w.username FROM users u LEFT JOIN web_credentials w ON w.user_id=u.id WHERE u.id=$1 FOR UPDATE OF u', target)
            if not row:
                fail(404, 'not_found')
            if method == 'GET' and operation is None:
                fields(body, ())
                result = await self.detail(c, row)
                await self.audit(c, uid, 'user_read', target)
                return result
            if method == 'PUT' and operation == 'status' and resource is None:
                fields(body, ('disabled', 'expectedVersion', 'reason'), ('disabled', 'expectedVersion', 'reason'))
                reason = text(body['reason'], 500)
                version(body['expectedVersion'])
                if type(body['disabled']) is not bool:
                    fail(400, 'invalid_request')
                if row['version'] != body['expectedVersion']:
                    fail(409, 'user_version_conflict')
                if body['disabled'] and target == uid:
                    fail(403, 'self_disable_forbidden')
                if body['disabled'] and not row['disabled']:
                    op = await c.fetchrow('SELECT role,enabled FROM support_operators WHERE user_id=$1 FOR UPDATE', target)
                    if op and op['enabled'] and op['role'] == 'admin' and not await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators o JOIN users u ON u.id=o.user_id WHERE o.enabled AND o.role='admin' AND NOT u.disabled AND u.id<>$1)", target):
                        fail(409, 'last_admin_required')
                if row['disabled'] != body['disabled']:
                    await c.execute('UPDATE users SET disabled=$2,version=version+1 WHERE id=$1', target, body['disabled'])
                    if body['disabled']:
                        await web.security.revoke(c, target)
                await self.audit(c, uid, 'user_status', target, reason)
            elif method == 'POST' and operation == 'revoke' and resource is None:
                fields(body, ('reason',), ('reason',))
                reason = text(body['reason'], 500)
                await web.security.revoke(c, target)
                await self.audit(c, uid, 'user_revoke', target, reason)
            elif method == 'DELETE' and operation == 'sessions' and resource:
                fields(body, ('reason',), ('reason',))
                reason = text(body['reason'], 500)
                family = identifier(resource)
                deleted = await c.fetchval('DELETE FROM session_families WHERE id=$1 AND user_id=$2 RETURNING id', family, target)
                if not deleted:
                    fail(404, 'not_found')
                # FK cascades delete native assurance and web proofs/refresh.
                await self.audit(c, uid, 'session_delete', target, reason)
            elif method == 'DELETE' and operation == 'connections' and resource:
                fields(body, ('reason', 'expectedVersion'), ('reason', 'expectedVersion'))
                reason = text(body['reason'], 500)
                expected = version(body['expectedVersion'])
                connection = identifier(resource)
                found = await c.fetchrow('SELECT version FROM web_connections WHERE id=$1 AND user_id=$2 FOR UPDATE', connection, target)
                if not found:
                    fail(404, 'not_found')
                if found['version'] != expected:
                    fail(409, 'connection_version_conflict')
                await c.execute('DELETE FROM web_connections WHERE id=$1 AND user_id=$2', connection, target)
                await self.audit(c, uid, 'connection_delete', target, reason)
            else:
                fail(404, 'not_found')
            return web.response(status=204)

    @staticmethod
    def benefit_reason(value):
        value = text(value, 500)
        if len(value.strip()) < 3:
            fail(400, 'invalid_request')
        return value

    async def benefit_result(self, c, target):
        return {'grants': await benefits.grants(c, target, self.web.now()),
                'plans': await benefits.catalog(c)}

    async def user_benefits(self, c, actor, target, raw_grant, method, body):
        # owned(management=True), operator authorization and confirmed recent MFA
        # are already held. Recheck the target under its row lock before writes.
        row = await c.fetchrow('SELECT id,disabled FROM users WHERE id=$1 FOR UPDATE', target)
        if not row:
            fail(404, 'not_found')
        if method == 'GET' and raw_grant is None:
            fields(body, ())
            await self.audit(c, actor, 'benefits_read', target)
            return await self.benefit_result(c, target)
        if method != 'POST':
            fail(404, 'not_found')
        allowed = ('reason', 'idempotencyKey') if raw_grant else ('tier', 'months', 'reason', 'idempotencyKey')
        fields(body, allowed, allowed)
        key, reason = identifier(body['idempotencyKey']), self.benefit_reason(body['reason'])
        grant = identifier(raw_grant) if raw_grant else None
        operation = 'revoke:' + str(grant) if grant else 'grant'
        if not grant:
            if body['tier'] not in ('plus', 'pro') or type(body['months']) is not int or not 1 <= body['months'] <= 12:
                fail(400, 'invalid_request')
            if actor == target:
                fail(403, 'self_grant_forbidden')
        saved = await c.fetchrow('SELECT * FROM benefit_idempotency WHERE actor_id=$1 AND key=$2', actor, key)
        if saved:
            if saved['target_id'] != target or saved['operation'] != operation or saved['request'] != body:
                fail(409, 'idempotency_conflict')
            return saved['response']
        now = self.web.now()
        if grant:
            found = await c.fetchrow('SELECT * FROM benefit_grants WHERE id=$1 AND user_id=$2 FOR UPDATE', grant, target)
            if not found:
                fail(404, 'not_found')
            if found['source'] == 'web_payment':
                fail(409, 'payment_refund_required')
            if found['revoked_at'] is None:
                await c.execute('UPDATE benefit_grants SET revoked_at=$2,revoked_by=$3,revoke_reason=$4 WHERE id=$1',
                                grant, now, actor, reason)
                await self.audit(c, actor, 'benefit_revoke', target, reason)
        else:
            if row['disabled']:
                fail(409, 'user_disabled')
            await c.execute('''INSERT INTO benefit_grants(id,user_id,source,tier,starts_at,expires_at,created_at,created_by,reason)
                VALUES($1,$2,'admin',$3,$4,$5,$4,$6,$7)''', uuid4(), target, body['tier'], now,
                benefits.calendar_end(now, body['months']), actor, reason)
            await self.audit(c, actor, 'benefit_grant', target, reason)
        result = await self.benefit_result(c, target)
        await c.execute('''INSERT INTO benefit_idempotency(actor_id,key,target_id,operation,request,response)
            VALUES($1,$2,$3,$4,$5,$6)''', actor, key, target, operation, body, result)
        return result

    async def entitlement(self, c, user):
        # Parent wires the existing native Subscriptions instance onto Web.
        # Fail closed rather than inventing paid grants or reading Apple secrets.
        subscriptions = getattr(self.web, 'subscriptions', None)
        if subscriptions is None:
            fail(503, 'subscription_state_unavailable')
        return await subscriptions.active(c, user)

    async def user(self, c, row):
        uid, now = row['id'], self.web.now()
        factor = await c.fetchrow("SELECT (secret IS NOT NULL AND secret<>'') AS active,replacement,last_counter FROM security_factors WHERE user_id=$1", uid)
        operator = await c.fetchrow('SELECT role,enabled,version FROM support_operators WHERE user_id=$1', uid)
        e = await self.entitlement(c, uid)
        return {'id': str(uid), 'username': row['username'], 'createdAt': wire(row['created_at']),
            'disabled': row['disabled'], 'version': row['version'],
            'mfaEnabled': bool(factor and factor['active'] and not factor['replacement'] and factor['last_counter'] >= 0),
            'connections': await c.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1', uid),
            'sessions': await c.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1 AND expires_at>$2', uid, now),
            'collectors': await c.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1 AND expires_at>$2', uid, now),
            'tier': e['tier'], 'operator': dict(operator) if operator else None}

    async def detail(self, c, row):
        uid, now = row['id'], self.web.now()
        connections = await c.fetch('SELECT id,provider,label,status,version,checked_at,metrics_state,last_error FROM web_connections WHERE user_id=$1 ORDER BY created_at,id', uid)
        sessions = await c.fetch('SELECT id,expires_at FROM session_families WHERE user_id=$1 AND expires_at>$2 ORDER BY id', uid, now)
        collectors = await c.fetch('SELECT id,expires_at,last_polled_at,cardinality(account_ids) AS account_count FROM collectors WHERE user_id=$1 AND expires_at>$2 ORDER BY id', uid, now)
        e = await self.entitlement(c, uid)
        errors = ('invalid_key', 'permission_denied', 'rate_limited', 'unavailable')
        return {'user': await self.user(c, row),
            'connections': [{'id': str(r['id']), 'provider': r['provider'], 'label': r['label'], 'keyConfigured': True,
                'status': r['status'], 'version': r['version'], 'checkedAt': wire(r['checked_at']),
                'metricsState': r['metrics_state'], 'lastError': r['last_error'] if r['last_error'] in errors else None} for r in connections],
            'sessions': [{'id': str(r['id']), 'expiresAt': wire(r['expires_at'])} for r in sessions],
            'collectors': [{'id': str(r['id']), 'expiresAt': wire(r['expires_at']), 'lastPolledAt': wire(r['last_polled_at']), 'accountCount': r['account_count']} for r in collectors],
            'subscription': {'tier': e['tier'], 'status': 'active' if e['tier'] != 'free' else 'free',
                'source': e['source'], 'expiresAt': wire(e['expiresAt'])}}

    async def overview(self, c):
        now = self.web.now()
        users = dict(await c.fetchrow('SELECT count(*) AS total,count(*) FILTER(WHERE NOT disabled) AS active,count(*) FILTER(WHERE disabled) AS suspended FROM users'))
        providers = await c.fetch('SELECT provider,count(*) AS n FROM web_connections GROUP BY provider')
        statuses = await c.fetch('SELECT status,count(*) AS n FROM web_connections GROUP BY status')
        tickets = dict.fromkeys(('open', 'waiting', 'resolved'), 0)
        tickets.update({r['status']: r['n'] for r in await c.fetch('SELECT status,count(*) AS n FROM support_tickets GROUP BY status')})
        return {'users': users, 'connections': {'total': sum(r['n'] for r in providers),
            'byProvider': {r['provider']: r['n'] for r in providers}, 'byStatus': {r['status']: r['n'] for r in statuses}},
            'sessions': {'active': await c.fetchval('SELECT count(*) FROM sessions WHERE expires_at>$1', now),
                'collectors': await c.fetchval('SELECT count(*) FROM collectors WHERE expires_at>$1', now)},
            'tickets': tickets, 'readiness': {'webEnabled': self.web.enabled, 'legalReady': self.web.legal,
                'custodyReady': bool(self.web.custody and self.web.box.keys)},
                'billing': {'mode': 'test' if self.web.payments.enabled else 'not_enabled'}}
