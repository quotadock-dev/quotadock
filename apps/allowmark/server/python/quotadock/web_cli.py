"""Narrow Claude statusline grants, never general web/native credentials.

Lock order is users -> grant/report, shared with Web.owned and Security.revoke.
No external I/O occurs while a user lock is held. Raw secrets are returned only
by creation/consumption, never by a DTO or persisted JSON report.
"""
import hashlib
import hmac
import re
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from .app import fail, token, wire
from .runtime import transaction
from .web import TOKEN, fields, text, usage_report


def safe(row):
    return {'id': str(row['id']), 'label': row['label'],
            'state': 'pending' if row['pairing_hash'] is not None else 'connected',
            'createdAt': wire(row['created_at']), 'expiresAt': wire(row['expires_at']),
            'lastReceivedAt': wire(row['last_received_at'])}


class CLI:
    def __init__(self, web):
        self.web = web

    def hashed(self, purpose, value):
        if not self.web.secret:
            fail(503, 'authentication_unavailable')
        return hmac.new(self.web.secret,
                        ('Allowmark.cli.claude.v1\0' + purpose + '\0' + value).encode(),
                        hashlib.sha256).hexdigest()

    def gate(self):
        if not self.web.cli_ready:
            fail(503, 'cli_unavailable')

    async def prune(self, c, user, now):
        # A key rotation must not leave invisible grants consuming all slots.
        await c.execute('''DELETE FROM web_cli_connections WHERE user_id=$1 AND
            (expires_at<=$2 OR last_seen_at>$2 OR generation<>$3 OR
             terms_version<>$4 OR secret_tag<>$5)''', user['user_id'], now,
                        user['generation'], self.web.terms, self.hashed('key', ''))

    async def connections(self, request, path, body):
        match = re.fullmatch(r'/v2/web/cli-connections(?:/([0-9a-f-]{36}))?', path)
        if not match:
            fail(404, 'not_found')
        try:
            cid = UUID(match[1]) if match[1] else None
        except ValueError:
            fail(400, 'invalid_request')
        method, w = request.method, self.web
        if request.query_params:
            fail(400, 'invalid_request')
        if (cid is not None and method != 'DELETE') or (cid is None and method not in ('GET', 'POST')):
            fail(405, 'method_not_allowed')
        async with w.owned(request, consent=method == 'POST') as (c, user, hashed):
            uid, now = user['user_id'], w.now()
            if method == 'GET':
                # Persist observed expiry/rollback, not merely hide it until a
                # clock adjustment. No quota report or new authority is made.
                await self.prune(c, user, now)
                rows = await c.fetch('''SELECT * FROM web_cli_connections WHERE user_id=$1
                    AND created_at<=$2 AND expires_at>$2 AND last_seen_at<=$2
                    AND generation=$3 AND secret_tag=$4 AND terms_version=$5
                    ORDER BY created_at,id''', uid, now, user['generation'],
                                     self.hashed('key', ''), w.terms)
                return {'enabled': w.cli_ready, 'connections': [safe(row) for row in rows]}
            await w.strong(c, user, hashed)
            if method == 'DELETE':
                fields(body, ())
                deleted = await c.fetchval('DELETE FROM web_cli_connections WHERE id=$1 AND user_id=$2 RETURNING id', cid, uid)
                if not deleted:
                    fail(404, 'not_found')
                return w.response(status=204)
            self.gate()
            fields(body, ('label', 'termsVersion', 'allowAutomaticUpload'))
            label = text(body['label'], 1, 80)
            if not label.strip() or label != label.strip():
                fail(400, 'invalid_request')
            if body['termsVersion'] != w.terms or body['allowAutomaticUpload'] is not True:
                fail(400, 'consent_required')
            await w.budget('cli-create-user', str(uid), 5)
            await self.prune(c, user, now)
            if await c.fetchval('SELECT count(*) FROM web_cli_connections WHERE user_id=$1', uid) >= 3:
                fail(409, 'connection_limit')
            raw = token()
            row = await c.fetchrow('''INSERT INTO web_cli_connections
                (id,user_id,generation,terms_version,label,secret_tag,pairing_hash,created_at,expires_at,last_seen_at)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$8) RETURNING *''',
                uuid4(), uid, user['generation'], w.terms, label, self.hashed('key', ''),
                self.hashed('pairing', raw), now, now + timedelta(minutes=5))
            return {'connection': safe(row), 'pairingCode': raw}

    def client(self, request):
        # Header presence, not truthiness: even an empty Cookie/Origin rejects.
        if 'cookie' in request.headers or 'origin' in request.headers:
            fail(403, 'cli_client_required')
        if request.query_params:
            fail(400, 'invalid_request')

    def credential(self, value):
        if not isinstance(value, str) or not re.fullmatch(TOKEN, value, re.ASCII):
            fail(401, 'unauthorized')
        return value

    async def dispatch(self, request, path, body):
        self.client(request)
        method, w = request.method, self.web
        if (path, method) not in (('/v2/cli/connect', 'POST'),
                                  ('/v2/cli/usage/claude', 'PUT'),
                                  ('/v2/cli/connection', 'DELETE')):
            fail(404, 'not_found')
        if method != 'DELETE':
            self.gate()
            if request.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
                fail(415, 'json_required')
        if not w.secret:
            fail(503, 'authentication_unavailable')
        await w.budget('cli-ip', request.state.ip, 60)
        if path == '/v2/cli/connect':
            if 'authorization' in request.headers:
                fail(400, 'invalid_request')
            fields(body, ('pairingCode',))
            code = self.credential(body['pairingCode'])
            await w.budget('cli-connect-ip', request.state.ip, 10)
            return await self.consume(code)
        headers = request.headers.getlist('authorization')
        match = re.fullmatch(r'Bearer ([A-Za-z0-9_-]{43})', headers[0]) if len(headers) == 1 else None
        if not match:
            fail(401, 'unauthorized')
        hashed = self.hashed('upload', match[1])
        if method == 'DELETE':
            fields(body, ())
        return await self.upload(hashed, body, disconnect=method == 'DELETE')

    async def owner(self, c, uid):
        # Disabled users cannot upload or consume; deletion alone is harmless
        # and intentionally still possible with their exact bearer grant.
        return await c.fetchrow('''SELECT w.*,u.consent AS web_consent,u.disabled
            FROM users u LEFT JOIN web_credentials w ON w.user_id=u.id
            WHERE u.id=$1 FOR UPDATE OF u''', uid)

    def valid(self, grant, user, now):
        return bool(self.web.cli_ready and grant and user and not user['disabled'] and
                    user['generation'] == grant['generation'] and
                    grant['terms_version'] == self.web.terms and self.web.has_consent(user) and
                    grant['secret_tag'] == self.hashed('key', '') and
                    grant['created_at'] <= grant['last_seen_at'] <= now < grant['expires_at'])

    async def consume(self, code):
        w, hashed = self.web, self.hashed('pairing', code)
        first = await w.query('SELECT user_id FROM web_cli_connections WHERE pairing_hash=$1', hashed)
        if not first:
            fail(401, 'unauthorized')
        await w.budget('cli-connect-user', str(first['user_id']), 10)
        result = None
        async with transaction(w.pool) as c:
            user = await self.owner(c, first['user_id'])
            row = await c.fetchrow('SELECT * FROM web_cli_connections WHERE pairing_hash=$1 FOR UPDATE', hashed)
            now = w.now()
            if self.valid(row, user, now):
                raw, expiry = token(), now + timedelta(days=30)
                # User lock serializes double consumption, revoke and upload.
                await c.execute('''UPDATE web_cli_connections SET pairing_hash=NULL,
                    token_hash=$2,expires_at=$3,last_seen_at=$4 WHERE id=$1''',
                    row['id'], self.hashed('upload', raw), expiry, now)
                result = {'connectionId': str(row['id']), 'token': raw, 'expiresAt': wire(expiry)}
            elif row:
                await c.execute('DELETE FROM web_cli_connections WHERE id=$1', row['id'])
        # Invalid expiry/rollback/lifecycle observations commit their revocation
        # before returning failure: a later clock rollback cannot revive them.
        if result is None:
            fail(401, 'unauthorized')
        return result

    async def upload(self, hashed, body, *, disconnect=False):
        w = self.web
        first = await w.query('SELECT user_id FROM web_cli_connections WHERE token_hash=$1', hashed)
        if not first:
            fail(401, 'unauthorized')
        await w.budget('cli-upload-user', str(first['user_id']), 60)
        result, invalid, replay = None, False, False
        async with transaction(w.pool) as c:
            user = await self.owner(c, first['user_id'])
            row = await c.fetchrow('SELECT * FROM web_cli_connections WHERE token_hash=$1 FOR UPDATE', hashed)
            now = w.now()
            if disconnect:
                if row:
                    await c.execute('DELETE FROM web_cli_connections WHERE id=$1', row['id'])
                else:
                    invalid = True
            elif not self.valid(row, user, now):
                if row:
                    await c.execute('DELETE FROM web_cli_connections WHERE id=$1', row['id'])
                invalid = True
            else:
                report = usage_report(body, 'claude', now)
                received = datetime.fromisoformat(report['receivedAt'].replace('Z', '+00:00'))
                current = await c.fetchrow("SELECT report,imported_at FROM web_usage_reports WHERE user_id=$1 AND provider='claude'", first['user_id'])
                # Reject duplicate/out-of-order receipts across every connection,
                # not only this token. The same user lock protects the snapshot.
                previous = datetime.fromisoformat(current['report']['receivedAt'].replace('Z', '+00:00')) if current else None
                replay = bool((row['last_report_at'] and received <= row['last_report_at']) or
                              (previous and received <= previous))
                if current and current['imported_at'] > now:
                    await c.execute('DELETE FROM web_cli_connections WHERE id=$1', row['id'])
                    invalid = True
                elif not replay:
                    await c.execute('''INSERT INTO web_usage_reports(user_id,provider,report,imported_at,delivery)
                        VALUES($1,'claude',$2,$3,'cli') ON CONFLICT(user_id,provider)
                        DO UPDATE SET report=$2,imported_at=$3,delivery='cli' ''', first['user_id'], report, now)
                    await c.execute('''UPDATE web_cli_connections SET last_received_at=$2,
                        last_seen_at=$2,last_report_at=$3 WHERE id=$1''', row['id'], now, received)
                    result = {**report, 'importedAt': wire(now), 'delivery': 'cli'}
        if invalid:
            fail(401, 'unauthorized')
        if replay:
            fail(409, 'report_replayed')
        return w.response(status=204) if disconnect else result
