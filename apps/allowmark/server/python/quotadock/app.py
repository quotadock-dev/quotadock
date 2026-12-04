"""Native FastAPI implementation of the v2 PostgreSQL contract."""
import asyncio
import base64
import hashlib
import hmac
import inspect
import ipaddress
import json
import math
import re
import secrets
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from uuid import UUID, uuid4

import httpx
import jwt
from fastapi import FastAPI, Request
from starlette.responses import JSONResponse, Response

from . import validation as v
from .runtime import Readiness, acquire, transaction
from .subscriptions import Subscriptions, SubscriptionError
from .support import Support, SupportError
from .security import Security, SecurityError
from .operators import management_lock, set_operator


class Fault(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def fail(status, code):
    raise Fault(status, code)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def token():
    return secrets.token_urlsafe(32)


def at(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc)


def millis(value):
    return value.timestamp() * 1000


def day(ms):
    return (at(ms) + timedelta(hours=9)).date()


def wire(value):
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, dict) or hasattr(value, 'keys'):
        return {k: wire(value[k]) for k in value.keys()}
    if isinstance(value, (list, tuple)):
        return [wire(x) for x in value]
    return value


def parse(schema, body):
    try:
        return schema.model_validate(body).model_dump(exclude_unset=True)
    except (ValueError, TypeError):
        fail(400, 'invalid_request')


def identifier(value):
    try:
        return v.uuid(value)
    except ValueError:
        fail(400, 'invalid_request')


def policy(user, entitlement):
    from .benefits import account_limit
    tier = entitlement['tier']
    return {'accounts': account_limit(tier),
            'collectors': 1 if tier == 'free' else 3 if tier == 'plus' else 5,
            'autoMinutes': 120 if tier == 'free' else 60 if tier == 'plus' else user['auto_minutes'],
            'allowedAutoMinutes': [120] if tier == 'free' else [60] if tier == 'plus' else [20, 30, 60, 120],
            'earlyBatchesPerDay': 10 if tier == 'free' else None, 'live': tier != 'free'}


def public_job(job):
    return {'id': job['id'], 'status': job['status'], 'mode': job['mode'],
            'accountIds': job['account_ids'], 'expiresAt': job['expires_at'], 'debited': job['debited']}


class AppleKeysUnavailable(Exception):
    """Trusted signing keys could not be obtained; not an invalid credential."""


class AppleKeys:
    """TLS-validated, bounded online JWKS lookup with one in-flight fetch."""
    def __init__(self):
        self.keys, self.until = {}, 0
        self.next_fetch = 0
        self.lock = asyncio.Lock()

    async def __call__(self, header):
        kid = header.get('kid')
        if not isinstance(kid, str) or not 1 <= len(kid) <= 128 or header.get('alg') != 'RS256':
            raise ValueError('key')
        try:
            async with asyncio.timeout(5):
                async with self.lock:
                    now = time.monotonic()
                    if (now >= self.until or kid not in self.keys) and now >= self.next_fetch:
                        # Bound attacker-induced misses and failed fetches alike.
                        self.next_fetch = now + 60
                        try:
                            async with httpx.AsyncClient(timeout=4, trust_env=False, follow_redirects=False) as client:
                                async with client.stream('GET', 'https://appleid.apple.com/auth/keys') as response:
                                    response.raise_for_status()
                                    data = bytearray()
                                    async for chunk in response.aiter_bytes():
                                        data.extend(chunk)
                                        if len(data) > 65536:
                                            raise ValueError('keys')
                                keys = v.decode(data)['keys']
                                refreshed = {k['kid']: jwt.PyJWK.from_dict(k).key for k in keys
                                             if k.get('kty') == 'RSA' and k.get('alg') == 'RS256' and k.get('use') == 'sig'}
                                if not refreshed:
                                    raise ValueError('keys')
                        except Exception as error:
                            raise AppleKeysUnavailable from error
                        # Publish a complete successful set only; failures neither
                        # replace known keys nor extend their five-minute lifetime.
                        self.keys, self.until = refreshed, time.monotonic() + 300
                        return self.keys[kid]  # A fresh trusted set can reject a kid.
                    if now >= self.until or kid not in self.keys:
                        # During cooldown a miss may be a genuine key rotation.
                        raise AppleKeysUnavailable
                    return self.keys[kid]
        except TimeoutError as error:
            # The deadline includes single-flight lock waiting, not just HTTP.
            raise AppleKeysUnavailable from error


def create_app(*, pool, audience=None, pseudonym_key=None, key_resolver=None, apple=None,
               clock=lambda: time.time_ns() // 1_000_000, session_seconds=3600, trusted_proxy=None,
               security=None, notification_audience=None, web_config=None, provider_inspector=None,
               payment_config=None, payment_transport=None):
    if trusted_proxy is not None:
        if not isinstance(trusted_proxy, str) or '%' in trusted_proxy:
            raise TypeError('trusted_proxy must be one IP address')
        ipaddress.ip_address(trusted_proxy)
    def trusted(peer):
        if trusted_proxy is None:
            return False
        try:
            address, configured = ipaddress.ip_address(peer), ipaddress.ip_address(trusted_proxy)
            address = getattr(address, 'ipv4_mapped', None) or address
            configured = getattr(configured, 'ipv4_mapped', None) or configured
            return address == configured
        except ValueError:
            return False
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    subscriptions = Subscriptions(apple=apple, clock=clock)
    support = Support()
    security = security or Security()
    from .web import Web
    web = Web(pool, security, clock, web_config, provider_inspector)
    web.subscriptions = subscriptions
    from .payments import Payments
    web.payments = Payments(web, config=payment_config, transport=payment_transport)
    app.state.web = web
    keys = key_resolver or AppleKeys()
    secret = pseudonym_key.encode() if isinstance(pseudonym_key, str) and len(pseudonym_key) >= 32 else secrets.token_bytes(32)
    access_seconds = max(1, min(3600, math.floor(session_seconds)))
    probe = Readiness(pool)
    app.state.readiness = probe

    async def query(sql, *args, one=False):
        async with acquire(pool) as c:
            return await (c.fetchrow(sql, *args) if one else c.fetch(sql, *args))

    async def limit(key, maximum):
        key = hmac.new(secret, ('QuotaDock.rate.v1\0' + key).encode(), hashlib.sha256).hexdigest()
        result = await query("""INSERT INTO rate_limits(key,start_at,count) VALUES($1,$2,1)
          ON CONFLICT(key) DO UPDATE SET start_at=CASE WHEN rate_limits.start_at <= $2::timestamptz-interval '1 minute' THEN $2 ELSE rate_limits.start_at END,
          count=CASE WHEN rate_limits.start_at <= $2::timestamptz-interval '1 minute' THEN 1 ELSE rate_limits.count+1 END RETURNING count""", key, at(clock()), one=True)
        if result['count'] > maximum:
            fail(429, 'rate_limited')

    def configured():
        if not audience or not isinstance(pseudonym_key, str) or len(pseudonym_key) < 32:
            fail(503, 'authentication_unavailable')

    def bearer(q):
        match = re.fullmatch(r'Bearer ([A-Za-z0-9_-]{43})', q.headers.get('authorization', ''))
        if not match:
            fail(401, 'unauthorized')
        return digest(match[1])

    async def authorize(q, collector=False):
        credential = bearer(q)
        if collector:
            row = await query('SELECT user_id FROM collectors WHERE hash=$1 AND expires_at>$2', credential, at(clock()), one=True)
        else:
            row = await query('SELECT user_id FROM sessions WHERE hash=$1 AND expires_at>$2', credential, at(clock()), one=True)
        if not row:
            fail(401, 'unauthorized')
        q.state.user = row['user_id']
        q.state.credential, q.state.collector = credential, collector
        await limit(f"user:{q.state.user}", 60)

    @asynccontextmanager
    async def owned(q, *, management=False):
        async with transaction(pool) as c:
            if management:
                await management_lock(c)
            user = await c.fetchrow('SELECT * FROM users WHERE id=$1 FOR UPDATE', q.state.user)
            table = 'collectors' if q.state.collector else 'sessions'
            authority = await c.fetchrow(f'SELECT * FROM {table} WHERE hash=$1 AND user_id=$2 AND expires_at>$3', q.state.credential, q.state.user, at(clock()))
            if not user or user['disabled'] or not authority:
                fail(401, 'unauthorized')
            q.state.grant_ids = authority['account_ids'] if q.state.collector else None
            q.state.family_id = None if q.state.collector else authority['family_id']
            yield c, user, await subscriptions.active(c, q.state.user)

    async def expire_jobs(c, user, e):
        await c.execute("UPDATE jobs SET status='expired' WHERE user_id=$1 AND status='pending' AND expires_at<=$2", user, at(clock()))
        if e['tier'] == 'free':
            await c.execute("UPDATE jobs SET status='expired' WHERE user_id=$1 AND status='pending' AND mode='live'", user)

    def session_response(access, refresh, family, seconds, expiry):
        return {'sessionToken': access, 'expiresIn': seconds, 'expiresAt': expiry,
                'refreshToken': refresh, 'familyId': family['id'], 'refreshExpiresAt': family['expires_at']}

    async def apple_session(c, user_id, authenticated_at):
        access, refresh, family_id = token(), token(), str(uuid4())
        now = clock()
        family = {'id': family_id, 'expires_at': at(now + 30 * 86400000)}
        expiry = at(now + access_seconds * 1000)
        await c.execute('INSERT INTO session_families VALUES($1,$2,$3)', family_id, user_id, family['expires_at'])
        await c.execute('INSERT INTO sessions(hash,user_id,expires_at,family_id) VALUES($1,$2,$3,$4)', digest(access), user_id, expiry, family_id)
        await c.execute('INSERT INTO session_refresh_tokens(hash,family_id) VALUES($1,$2)', digest(refresh), family_id)
        await security.register_apple_family(c, user_id, family_id, authenticated_at)
        return session_response(access, refresh, family, access_seconds, expiry)

    async def security_limits(q, user_id, proof):
        # Each query commits before the operation transaction: bad proofs cannot
        # roll their attempt budget back, including across different workers.
        await limit(f'security-ip:{q.state.ip}', 5)
        await limit(f'security-user:{user_id}', 5)
        await limit(f'security-proof:{digest(proof)}', 5)

    async def sensitive(c, q):
        factor = await security.locked(c, q.state.user)
        if factor['secret']:
            await security.strong(c, q.state.user, q.state.credential, at(clock()), factor)

    async def refresh_lookup(c, hashed):
        return await c.fetchrow('SELECT t.*,f.id,f.user_id,f.expires_at FROM session_refresh_tokens t JOIN session_families f ON f.id=t.family_id WHERE t.hash=$1', hashed)

    def derived(kind, parent, idem):
        raw = hmac.new(pseudonym_key.encode(), f'QuotaDock.session.{kind}.v1\0{parent}\0{idem}'.encode(), hashlib.sha256).digest()
        return base64.urlsafe_b64encode(raw).decode().rstrip('=')

    async def dispatch(q, path, body):
        method = q.method
        if path.startswith('/v2/web/'):
            return await web.dispatch(q, path, body)
        if path.startswith('/v2/cli/'):
            from .web_cli import CLI
            return await CLI(web).dispatch(q, path, body)
        if path == '/v2/payments/toss/webhook' and method == 'POST':
            await limit(f'toss-webhook:{q.state.ip}', 30)
            return await web.payments.webhook(q, body)
        if path == '/v2/auth/apple/notifications' and method == 'POST':
            # The primary App ID for notifications may differ from a Services ID
            # used for login. Never infer it from the login audience.
            if (not isinstance(notification_audience, str) or not 1 <= len(notification_audience) <= 256
                    or not isinstance(pseudonym_key, str) or len(pseudonym_key) < 32):
                fail(503, 'authentication_unavailable')
            b = parse(v.AppleNotification, body)
            await limit(f'apple-notification:{q.state.ip}', 30)
            try:
                head, claims, _ = b['payload'].split('.')
                header = v.decode(jwt.utils.base64url_decode(head))
                if (not isinstance(header, dict) or header.get('alg') != 'RS256'
                        or not isinstance(header.get('kid'), str) or not 1 <= len(header['kid']) <= 128
                        or 'crit' in header):
                    raise ValueError('notification')
                key = keys(header) if callable(keys) else keys
                if inspect.isawaitable(key):
                    key = await key
                jwt.decode(b['payload'], key, algorithms=['RS256'], audience=notification_audience,
                           issuer='https://appleid.apple.com', options={
                               'require': ['iss', 'aud', 'iat', 'jti', 'events'], 'strict_aud': True,
                               'verify_exp': False, 'verify_iat': False, 'verify_nbf': False})
                # Reject duplicate signed JSON members instead of inheriting a
                # last-value-wins interpretation from the JWT decoder.
                payload = v.decode(jwt.utils.base64url_decode(claims))
                now = clock()
                for name in ('iat', 'exp', 'nbf'):
                    if name in payload and (type(payload[name]) not in (int, float)
                                            or not math.isfinite(payload[name]) or payload[name] < 0):
                        raise ValueError('notification')
                # Local profile, NOT an Apple delivery/retry SLA. Official
                # notification examples omit exp and nonce; exp is optional.
                expiry = min(payload['iat'] + 86400, payload.get('exp', payload['iat'] + 86400))
                expiry_ms = math.floor(expiry * 1000)
                if (payload['iat'] * 1000 > now + 5000 or expiry_ms <= now
                        or expiry <= payload['iat'] or payload.get('nbf', 0) * 1000 > now + 5000):
                    raise ValueError('notification')
                event = payload['events']
                if (not isinstance(event, dict) or not isinstance(event.get('type'), str)
                        or not 1 <= len(event['type']) <= 64 or not isinstance(event.get('sub'), str)
                        or not 1 <= len(event['sub']) <= 256
                        or type(event.get('event_time')) not in (int, float)
                        or not math.isfinite(event['event_time'])
                        or not 0 <= event['event_time'] <= payload['iat'] + 5
                        or not isinstance(payload['jti'], str) or not 1 <= len(payload['jti']) <= 256):
                    raise ValueError('notification')
                apple_hash = hmac.new(pseudonym_key.encode(), event['sub'].encode(), hashlib.sha256).hexdigest()
                replay_input = b'QuotaDock.apple-notification.v1\0' + json.dumps(
                    [notification_audience, payload['jti']], separators=(',', ':')).encode()
                replay_hash = hmac.new(pseudonym_key.encode(), replay_input, hashlib.sha256).hexdigest()
            except AppleKeysUnavailable:
                fail(503, 'authentication_unavailable')
            except Exception:
                fail(401, 'invalid_apple_notification')
            async with transaction(pool) as c:
                await security.apple_notification(c, apple_hash, replay_hash, at(expiry_ms), event['type'])
                # A unique-receipt/user lock may have waited past acceptance.
                # Roll back both receipt and revocation, never commit an expired
                # event after maintenance is entitled to remove its receipt.
                if expiry_ms <= clock():
                    fail(401, 'invalid_apple_notification')
            return Response(status_code=204)
        if path == '/v2/auth/challenge' and method == 'POST':
            configured(); parse(v.Empty, body)
            await limit(f'challenge:{q.state.ip}', 10)
            challenge_id, nonce = str(uuid4()), token()
            await query('INSERT INTO challenges VALUES($1,$2,$3)', challenge_id, digest(nonce), at(clock() + 300000))
            return {'challengeId': challenge_id, 'nonce': nonce, 'expiresIn': 300}
        if path == '/v2/auth/apple' and method == 'POST':
            configured(); b = parse(v.Auth, body)
            await limit(f'auth:{q.state.ip}', 10)
            challenge = await query('DELETE FROM challenges WHERE id=$1 RETURNING *', b['challengeId'], one=True)
            if not challenge or millis(challenge['expires_at']) <= clock():
                fail(401, 'invalid_identity')
            try:
                header = jwt.get_unverified_header(b['identityToken'])
                key = keys(header) if callable(keys) else keys
                if inspect.isawaitable(key):
                    key = await key
                payload = jwt.decode(b['identityToken'], key, algorithms=['RS256'], audience=audience,
                                     issuer='https://appleid.apple.com', options={'require': ['sub', 'iat', 'exp', 'nonce'], 'verify_exp': False, 'verify_iat': False, 'verify_nbf': False})
                now = clock()
                if not isinstance(payload['sub'], str) or not 1 <= len(payload['sub']) <= 256 or not isinstance(payload['nonce'], str) or digest(payload['nonce']) != challenge['nonce_hash']:
                    raise ValueError('identity')
                for claim in ('iat', 'exp', 'nbf'):
                    if claim in payload and (type(payload[claim]) not in (int, float) or not math.isfinite(payload[claim])):
                        raise ValueError('identity')
                if payload['iat'] * 1000 > now + 5000 or payload['iat'] < math.floor(now / 1000) - 300 or payload['exp'] * 1000 <= now or ('nbf' in payload and payload['nbf'] * 1000 > now + 5000):
                    raise ValueError('identity')
                apple_hash = hmac.new(pseudonym_key.encode(), payload['sub'].encode(), hashlib.sha256).hexdigest()
            except AppleKeysUnavailable:
                fail(503, 'authentication_unavailable')
            except Exception:
                fail(401, 'invalid_identity')
            async with transaction(pool) as c:
                user = await c.fetchrow('INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,$3) ON CONFLICT(apple_hash) DO UPDATE SET consent=EXCLUDED.consent RETURNING id', str(uuid4()), apple_hash, b['consent'])
                await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', user['id'])
                result = await security.apple_login(c, user['id'], at(clock()))
                if result['mfaRequired']:
                    return result
                return await apple_session(c, user['id'], at(clock()))
        if path in ('/v2/auth/mfa/verify', '/v2/auth/mfa/recover') and method == 'POST':
            configured()
            recovery = path.endswith('/recover')
            b = parse(v.MfaRecovery if recovery else v.MfaLogin, body)
            challenge = await query('SELECT user_id FROM security_login_challenges WHERE hash=$1', digest(b['challenge']), one=True)
            user_id = challenge['user_id'] if challenge else None
            await security_limits(q, user_id or 'unknown', b['challenge'])
            if user_id is None:
                fail(401, 'invalid_security_proof')
            async with transaction(pool) as c:
                if recovery:
                    return await security.recover(c, user_id, b['challenge'], b['recoveryCode'], at(clock()))
                verified = await security.consume_login(c, user_id, b['challenge'], b['code'], at(clock()))
                return await apple_session(c, user_id, verified['appleAuthenticatedAt'])
        if path == '/v2/security/totp/confirm' and method == 'POST':
            configured(); b = parse(v.TotpConfirmation, body)
            pending = identifier(b['enrollmentToken'].split('.')[0])
            factor = await query('SELECT user_id FROM security_factors WHERE pending_id=$1', pending, one=True)
            user_id = factor['user_id'] if factor else None
            await security_limits(q, user_id or 'unknown', b['enrollmentToken'])
            if user_id is None:
                fail(401, 'invalid_security_proof')
            async with transaction(pool) as c:
                return await security.confirm(c, user_id, b['enrollmentToken'], b['code'], at(clock()))
        if path in ('/v2/auth/refresh', '/v2/auth/revoke') and method == 'POST':
            configured(); refresh = path.endswith('/refresh')
            b = parse(v.SessionRefresh if refresh else v.SessionRevoke, body)
            name = 'session-refresh' if refresh else 'session-revoke'
            await limit(f'{name}:{q.state.ip}', 30)
            hashed = digest(b['refreshToken'])
            async with acquire(pool) as c:
                first = await refresh_lookup(c, hashed)
            if refresh and (not first or millis(first['expires_at']) <= clock()):
                fail(401, 'unauthorized')
            result = None
            if first:
                await limit(f"{name}-user:{first['user_id']}", 30)
                async with transaction(pool) as c:
                    user = await c.fetchrow('SELECT 1 FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', first['user_id'])
                    parent = await refresh_lookup(c, hashed) if user else None
                    if parent and parent['user_id'] == first['user_id']:
                        if not refresh:
                            await c.execute('DELETE FROM session_families WHERE id=$1', parent['id'])
                        elif millis(parent['expires_at']) > clock():
                            now = clock(); idem = b['idempotencyKey']
                            access, child_token = derived('access', hashed, idem), derived('refresh', hashed, idem)
                            if parent['rotated_at']:
                                child = await c.fetchrow('SELECT rotated_at FROM session_refresh_tokens WHERE hash=$1 AND family_id=$2', parent['successor_hash'], parent['id'])
                                same = str(parent['idem']) == idem and child is not None and child['rotated_at'] is None
                                if same and now < millis(parent['rotated_at']):
                                    fail(503, 'authentication_unavailable')
                                if same and now - millis(parent['rotated_at']) <= 60000:
                                    if digest(child_token) != parent['successor_hash']:
                                        fail(503, 'authentication_unavailable')
                                    result = session_response(access, child_token, parent, parent['expires_in'], parent['access_expires_at'])
                                else:
                                    await c.execute('DELETE FROM session_families WHERE id=$1', parent['id'])
                            else:
                                seconds = min(access_seconds, math.floor((millis(parent['expires_at']) - now) / 1000))
                                if seconds >= 1:
                                    expiry = at(now + seconds * 1000)
                                    await c.execute('INSERT INTO sessions(hash,user_id,expires_at,family_id) VALUES($1,$2,$3,$4)', digest(access), parent['user_id'], expiry, parent['id'])
                                    await c.execute('INSERT INTO session_refresh_tokens(hash,family_id) VALUES($1,$2)', digest(child_token), parent['id'])
                                    await c.execute('UPDATE session_refresh_tokens SET rotated_at=$2,idem=$3,successor_hash=$4,access_expires_at=$5,expires_in=$6 WHERE hash=$1', hashed, at(now), idem, digest(child_token), expiry, seconds)
                                    result = session_response(access, child_token, parent, seconds, expiry)
            if not refresh:
                return Response(status_code=204)
            if result is None:
                fail(401, 'unauthorized')
            return result
        if path == '/v2/subscriptions/notifications' and method == 'POST':
            decoded = await subscriptions.decode_notification(body)
            anchor = decoded.get('transaction')
            state = await subscriptions.current(anchor) if anchor else None
            async with transaction(pool) as c:
                await subscriptions.notification(c, decoded, state)
            return {'ok': True}
        if path == '/v2/collector/pair' and method == 'POST':
            configured(); parse(v.Empty, body)
            await limit(f'pair:{q.state.ip}', 5)
            code, polling = secrets.token_hex(4).upper(), token()
            await query('DELETE FROM collector_pairs WHERE expires_at<=$1', at(clock()))
            await query('INSERT INTO collector_pairs(polling_hash,code_hash,expires_at) VALUES($1,$2,$3)', digest(polling), digest(code), at(clock() + 300000))
            return {'code': code, 'pollingToken': polling, 'expiresIn': 300}
        if path == '/v2/collector/pair' and method == 'GET':
            hashed = bearer(q); await limit(f'poll:{hashed}', 30)
            async with transaction(pool) as c:
                p = await c.fetchrow('SELECT * FROM collector_pairs WHERE polling_hash=$1 AND expires_at>$2', hashed, at(clock()))
                if not p:
                    fail(401, 'unauthorized')
                if not p['user_id']:
                    return {'status': 'pending'}
                if not await c.fetchrow('SELECT 1 FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', p['user_id']):
                    fail(401, 'unauthorized')
                p = await c.fetchrow('SELECT * FROM collector_pairs WHERE polling_hash=$1 AND expires_at>$2 FOR UPDATE', hashed, at(clock()))
                if not p:
                    fail(401, 'unauthorized')
                accounts = await c.fetch('SELECT id,provider FROM accounts WHERE user_id=$1 AND id=ANY($2::uuid[]) ORDER BY id', p['user_id'], p['account_ids'])
                if len(accounts) != len(p['account_ids']):
                    fail(401, 'unauthorized')
                e = await subscriptions.active(c, p['user_id'])
                count = await c.fetchval('SELECT count(*) FROM collectors WHERE user_id=$1 AND expires_at>$2', p['user_id'], at(clock()))
                if count >= {'free': 1, 'plus': 3, 'pro': 5}[e['tier']]:
                    fail(409, 'collector_limit')
                credential = token()
                await c.execute('INSERT INTO collectors VALUES($1,$2,$3,$4,$5)', str(uuid4()), digest(credential), p['user_id'], p['account_ids'], at(clock() + 2592000000))
                await c.execute('DELETE FROM collector_pairs WHERE polling_hash=$1', hashed)
                return {'status': 'approved', 'collectorToken': credential, 'expiresIn': 2592000, 'accounts': accounts}

        collector = ((method == 'GET' and path == '/v2/collector/jobs/next') or
                     (method == 'POST' and (path == '/v2/collector/refresh' or re.fullmatch(r'/v2/collector/refresh/[A-Fa-f0-9-]+/complete', path))))
        if collector:
            path = path.replace('/v2/collector/', '/v2/', 1)
        if not path.startswith('/v2/'):
            fail(404, 'not_found')
        await authorize(q, collector)
        if path == '/v2/auth/revoke-all' and method == 'POST':
            parse(v.Empty, body)
            async with owned(q) as (c, _, e):
                await security.revoke(c, q.state.user)
                await security.audit(c, q.state.user, 'revoke_all', at(clock()))
            return Response(status_code=204)
        if path == '/v2/security' and method == 'GET':
            async with owned(q) as (c, _, e):
                return await security.status(c, q.state.user)
        security_action = {
            ('POST', '/v2/security/totp/enroll'): ('enroll', v.Empty),
            ('POST', '/v2/security/step-up'): ('step_up', v.TotpProof),
            ('POST', '/v2/security/recovery-codes/regenerate'): ('regenerate_codes', v.Empty),
            ('DELETE', '/v2/security/totp'): ('disable', v.Empty),
        }.get((method, path))
        if security_action:
            name, schema = security_action
            b = parse(schema, body)
            await security_limits(q, q.state.user, q.state.credential)
            async with owned(q) as (c, _, e):
                args = [c, q.state.user, q.state.credential]
                if name == 'step_up':
                    args.append(b['code'])
                return await getattr(security, name)(*args, at(clock()))
        operator = re.fullmatch(r'/v2/admin/operators/([^/]+)', path)
        if operator and method == 'GET':
            target = identifier(operator[1])
            async with owned(q) as (c, _, e):
                await security.operator_authorize(c, q.state.user, q.state.credential, 'admin', at(clock()))
                row = await c.fetchrow('SELECT * FROM support_operators WHERE user_id=$1', target)
                if not row:
                    fail(404, 'not_found')
                await c.execute("INSERT INTO support_audit(actor_id,action,created_at) VALUES($1,'operators',$2)", q.state.user, at(clock()))
                return {'userId': str(row['user_id']), 'role': row['role'], 'enabled': row['enabled'], 'version': row['version']}
        if operator and method == 'PUT':
            b = parse(v.OperatorGrant, body)
            target = identifier(operator[1])
            async with owned(q, management=True) as (c, _, e):
                return await set_operator(c, q.state.user, q.state.credential, target,
                                          b['role'], b['enabled'], b['expectedVersion'], at(clock()), security)
        if path.startswith(('/v2/support/', '/v2/admin/')):
            # Staff assignment may lock another operator. Serialize with web
            # management BEFORE actor locks to avoid mixed-transport cycles.
            async with owned(q, management=path.startswith('/v2/admin/')) as (c, _, e):
                async def operator_authorize(connection, user_id, required_role):
                    return await security.operator_authorize(connection, user_id, q.state.credential,
                                                             required_role, at(clock()))
                return await support.handle(c, user_id=q.state.user, method=method, path=path,
                                            body=body, query=q.query_params, now=at(clock()),
                                            operator_authorize=operator_authorize)
        if path == '/v2/subscriptions/verify' and method == 'POST':
            purchase = await subscriptions.verified_body(body)
            if purchase['appAccountToken'] != str(q.state.user):
                fail(400, 'invalid_purchase')
            state = await subscriptions.current(purchase)
            async with owned(q) as (c, _, e):
                await subscriptions.apply(c, q.state.user, state['transaction'], state)
                return await subscriptions.active(c, q.state.user)
        if path == '/v2/collector/approve' and method == 'POST':
            b = parse(v.Approve, body)
            await limit(f'approve:{q.state.user}', 5); await limit(f'approve-ip:{q.state.ip}', 10)
            async with owned(q) as (c, _, e):
                await sensitive(c, q)
                # Pending approvals reserve capacity until redeemed or expired.
                count = await c.fetchval('''SELECT
                  (SELECT count(*) FROM collectors WHERE user_id=$1 AND expires_at>$2) +
                  (SELECT count(*) FROM collector_pairs WHERE user_id=$1 AND expires_at>$2)''', q.state.user, at(clock()))
                if count >= {'free': 1, 'plus': 3, 'pro': 5}[e['tier']]:
                    fail(409, 'collector_limit')
                accounts = await c.fetch('SELECT id FROM accounts WHERE user_id=$1 AND id=ANY($2::uuid[])', q.state.user, b['accountIds'])
                if len(accounts) != len(b['accountIds']):
                    fail(404, 'not_found')
                p = await c.fetchrow('UPDATE collector_pairs SET user_id=$2,account_ids=$3 WHERE code_hash=$1 AND user_id IS NULL AND expires_at>$4 RETURNING polling_hash', digest(b['code']), q.state.user, b['accountIds'], at(clock()))
                if not p:
                    fail(404, 'not_found')
            return Response(status_code=204)
        if path == '/v2/collectors' and method == 'GET':
            async with owned(q) as (c, _, e):
                grants = await c.fetch('SELECT id,account_ids,expires_at,last_polled_at FROM collectors WHERE user_id=$1 AND expires_at>$2 ORDER BY id', q.state.user, at(clock()))
                return {'collectors': [{'id': g['id'], 'accountIds': g['account_ids'], 'expiresAt': g['expires_at'], 'lastPolledAt': g['last_polled_at']} for g in grants]}
        match = re.fullmatch(r'/v2/collectors/([^/]+)', path)
        if match and method == 'DELETE':
            parse(v.Empty, body); id = identifier(match[1])
            async with owned(q) as (c, _, e):
                if not await c.fetchrow('DELETE FROM collectors WHERE id=$1 AND user_id=$2 RETURNING id', id, q.state.user):
                    fail(404, 'not_found')
            return Response(status_code=204)
        if path == '/v2/history' and method in ('GET', 'PUT'):
            if q.query_params:
                fail(400, 'invalid_request')
            b = parse(v.History, body) if method == 'PUT' else None
            async with owned(q) as (c, u, e):
                enabled = u['history_storage']
                if b is not None:
                    await sensitive(c, q)
                    enabled = b['enabled']
                    await c.execute('UPDATE users SET history_storage=$2 WHERE id=$1', q.state.user, enabled)
                    if not enabled:
                        await c.execute('DELETE FROM quota_history WHERE account_id IN (SELECT id FROM accounts WHERE user_id=$1)', q.state.user)
                return {'enabled': enabled, 'retentionDays': 7, 'maximumSamplesPerAccount': 1000}
        match = re.fullmatch(r'/v2/accounts/([^/]+)/history/page', path)
        if match and method == 'GET':
            id = identifier(match[1])
            async with owned(q) as (c, u, e):
                account = await c.fetchrow('SELECT id,provider FROM accounts WHERE id=$1 AND user_id=$2', id, q.state.user)
                if not account:
                    fail(404, 'not_found')
                try:
                    before, size = v.history_page(q.query_params.multi_items())
                except ValueError:
                    fail(400, 'invalid_request')
                rows = []
                if u['history_storage']:
                    # Bound before the cursor; elapsed hours avoid DB-zone DST shifts.
                    rows = await c.fetch("""SELECT observed_at,snapshot FROM (
                      SELECT observed_at,snapshot FROM quota_history
                      WHERE account_id=$1 AND observed_at>=$2::timestamptz-interval '168 hours'
                        AND observed_at<=$2 ORDER BY observed_at DESC LIMIT 1000
                      ) AS recent WHERE ($3::timestamptz IS NULL OR observed_at<$3)
                      ORDER BY observed_at DESC LIMIT $4""", id, at(clock()), before, size + 1)
                return {'accountId': account['id'], 'provider': account['provider'],
                        'enabled': u['history_storage'], 'retentionDays': 7,
                        'maximumSamplesPerAccount': 1000,
                        'observations': [row['snapshot'] for row in rows[:size]],
                        'nextCursor': rows[size - 1]['observed_at'] if len(rows) > size else None}
        if path == '/v2/me' and method == 'GET':
            async with owned(q) as (c, u, e):
                usage = await c.fetchval('SELECT early_batches FROM daily_usage WHERE user_id=$1 AND day=$2', q.state.user, day(clock()))
                budget_key = f"plus:{e['periodId']}" if e['tier'] == 'plus' else f'pro:{day(clock())}'
                live = await c.fetchval('SELECT used FROM live_usage WHERE user_id=$1 AND budget_key=$2', q.state.user, budget_key)
                active = None if e['tier'] == 'free' else await c.fetchrow('SELECT account_ids,started_at,deadline FROM live_sessions WHERE user_id=$1 AND NOT stopped AND (deadline IS NULL OR deadline>$2)', q.state.user, at(clock()))
                return {'id': u['id'], 'appAccountToken': u['id'], 'tier': e['tier'], 'consent': u['consent'], 'limits': policy(u, e), 'autoMinutes': policy(u, e)['autoMinutes'], 'backgroundCollection': u['background_collection'], 'earlyBatchesUsed': usage or 0, 'budgetDay': str(day(clock())), 'liveSessionsUsed': live or 0, 'liveSessionsLimit': 0 if e['tier'] == 'free' else 5, 'liveSession': {'accountIds': active['account_ids'], 'startedAt': active['started_at'], 'deadline': active['deadline']} if active else None, 'purchasesAvailable': subscriptions.available}
        if ((path == '/v2/me' and method == 'DELETE') or (path in ('/v2/auth/logout', '/v2/live/stop') and method == 'POST') or (path in ('/v2/settings', '/v2/consent') and method == 'PUT')):
            b = parse(v.Settings if path == '/v2/settings' else v.Consent if path == '/v2/consent' else v.Empty, body)
            erasing = path == '/v2/me' or (path == '/v2/consent' and not all(b.values()))
            async with owned(q, management=erasing) as (c, u, e):
                if path == '/v2/settings':
                    if b['autoMinutes'] not in policy(u, e)['allowedAutoMinutes']:
                        fail(403, 'auto_interval_unavailable')
                    await c.execute('UPDATE users SET auto_minutes=$2 WHERE id=$1', q.state.user, b['autoMinutes'])
                    if 'backgroundCollection' in b:
                        await c.execute('UPDATE users SET background_collection=$2 WHERE id=$1', q.state.user, b['backgroundCollection'])
                elif path == '/v2/live/stop':
                    await c.execute('UPDATE live_sessions SET stopped=true WHERE user_id=$1 AND NOT stopped', q.state.user)
                    await c.execute("UPDATE jobs SET status='expired' WHERE user_id=$1 AND mode='live' AND status='pending'", q.state.user)
                elif path == '/v2/auth/logout':
                    if q.state.family_id:
                        await c.execute('DELETE FROM session_families WHERE id=$1', q.state.family_id)
                    else:
                        await c.execute('DELETE FROM sessions WHERE hash=$1', q.state.credential)
                elif path == '/v2/consent' and b['quotaStorage'] and b['collectorProcessing']:
                    await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', q.state.user)
                    await c.execute('UPDATE users SET consent=$2 WHERE id=$1', q.state.user, b)
                else:
                    await sensitive(c, q)
                    if await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators WHERE user_id=$1 AND enabled AND role='admin')", q.state.user):
                        if not await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators o JOIN users u ON u.id=o.user_id WHERE o.enabled AND o.role='admin' AND NOT u.disabled AND o.user_id<>$1)", q.state.user):
                            fail(409, 'last_admin_required')
                    await c.execute('DELETE FROM users WHERE id=$1', q.state.user)
            return Response(status_code=204)
        if path == '/v2/accounts' and method == 'POST':
            b = parse(v.Account, body)
            async with owned(q) as (c, u, e):
                count = await c.fetchval('SELECT count(*) FROM accounts WHERE user_id=$1', q.state.user)
                cap = policy(u, e)['accounts']
                if cap is not None and count >= cap:
                    fail(409, 'account_limit')
                id = str(uuid4())
                await c.execute('INSERT INTO accounts(id,user_id,provider) VALUES($1,$2,$3)', id, q.state.user, b['provider'])
            return JSONResponse({'id': id, 'provider': b['provider']}, status_code=201)
        match = re.fullmatch(r'/v2/accounts/([^/]+)', path)
        if match and method == 'DELETE':
            parse(v.Empty, body); id = identifier(match[1])
            async with owned(q) as (c, _, e):
                if not await c.fetchrow('DELETE FROM accounts WHERE id=$1 AND user_id=$2 RETURNING id', id, q.state.user):
                    fail(404, 'not_found')
                await c.execute('DELETE FROM collectors WHERE user_id=$1 AND $2=ANY(account_ids)', q.state.user, id)
                await c.execute('DELETE FROM collector_pairs WHERE user_id=$1 AND $2=ANY(account_ids)', q.state.user, id)
                await c.execute("UPDATE jobs SET status='expired' WHERE user_id=$1 AND $2=ANY(account_ids) AND status='pending'", q.state.user, id)
            return Response(status_code=204)
        if path == '/v2/collection-health/page' and method == 'GET':
            async with owned(q) as (c, _, e):
                try:
                    after, size = v.page(q.query_params.multi_items())
                except ValueError:
                    fail(400, 'invalid_request')
                rows = await c.fetch("""SELECT a.id,a.provider,a.observed_at,a.last_error,
                  (SELECT MAX(j.completed_at) FROM jobs j WHERE j.user_id=a.user_id
                    AND a.id=ANY(j.account_ids) AND j.status='completed'
                    AND j.created_at >= $4::timestamptz-interval '90 days'
                    AND j.completed_at <= $4) AS last_report_at
                  FROM accounts a WHERE a.user_id=$1 AND ($2::uuid IS NULL OR a.id>$2::uuid)
                  ORDER BY a.id LIMIT $3""", q.state.user, after, size + 1, at(clock()))
                safe_errors = ('Provider lookup failed. Check CodexBar locally.', 'No fresh measured quota is available.')
                return {'accounts': [{'accountId': a['id'], 'provider': a['provider'],
                                      'observedAt': a['observed_at'], 'lastReportAt': a['last_report_at'],
                                      'lastError': a['last_error'] if a['last_error'] in safe_errors else None}
                                     for a in rows[:size]],
                        'nextCursor': rows[size - 1]['id'] if len(rows) > size else None,
                        'reportRetentionDays': 90}
        if path in ('/v2/accounts', '/v2/snapshot', '/v2/accounts/page', '/v2/snapshot/page') and method == 'GET':
            paged = path.endswith('/page'); snapshot = '/snapshot' in path
            async with owned(q) as (c, _, e):
                if paged:
                    try:
                        after, size = v.page(q.query_params.multi_items())
                    except ValueError:
                        fail(400, 'invalid_request')
                    rows = await c.fetch('SELECT id,provider,snapshot,observed_at,last_error FROM accounts WHERE user_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3', q.state.user, after, size + 1)
                    cursor = rows[size - 1]['id'] if len(rows) > size else None
                    rows = rows[:size]
                else:
                    rows = await c.fetch('SELECT id,provider,snapshot,observed_at,last_error FROM accounts WHERE user_id=$1 ORDER BY id', q.state.user)
                accounts = []
                for a in rows:
                    if snapshot:
                        accounts.append({'accountId': a['id'], 'provider': a['provider'], 'name': v.providers[a['provider']], **(a['snapshot'] or {'plan': None, 'state': 'unavailable', 'source': 'codexbar', 'observedAt': None, 'windows': []}), 'lastError': a['last_error']})
                    else:
                        accounts.append({'id': a['id'], 'provider': a['provider']})
                result = {'accounts': accounts}
                if snapshot:
                    result.update(schemaVersion=2, generatedAt=at(clock()), demo=False)
                if paged:
                    result['nextCursor'] = cursor
                return result
        if path == '/v2/refresh' and method == 'POST':
            b = parse(v.Refresh, body)
            async with owned(q) as (c, u, e):
                grant = q.state.grant_ids
                if grant is not None:
                    if b['mode'] != 'auto' or not set(b['accountIds']) <= {str(x) for x in grant}:
                        fail(403, 'collector_scope')
                    if not u['background_collection']:
                        fail(403, 'background_collection_disabled')
                now = clock()
                await c.execute("UPDATE jobs SET status='expired' WHERE user_id=$1 AND status='pending' AND expires_at<=$2", q.state.user, at(now))
                previous = await c.fetchrow('SELECT * FROM jobs WHERE user_id=$1 AND idem=$2', q.state.user, b['idempotencyKey'])
                if previous:
                    if previous['mode'] != b['mode'] or sorted(map(str, previous['request_ids'])) != sorted(b['accountIds']):
                        fail(409, 'idempotency_conflict')
                    return public_job(previous)
                accounts = await c.fetch('SELECT * FROM accounts WHERE user_id=$1 AND id=ANY($2::uuid[])', q.state.user, b['accountIds'])
                if len(accounts) != len(b['accountIds']):
                    fail(404, 'not_found')
                live = None
                if b['mode'] == 'live':
                    if e['tier'] == 'free':
                        fail(403, 'live_unavailable')
                    await c.execute('UPDATE live_sessions SET stopped=true WHERE user_id=$1 AND NOT stopped AND deadline<=$2', q.state.user, at(now))
                    live = await c.fetchrow('SELECT * FROM live_sessions WHERE user_id=$1 AND NOT stopped FOR UPDATE', q.state.user)
                    if live and sorted(map(str, live['account_ids'])) != sorted(b['accountIds']):
                        fail(409, 'live_slot_conflict')
                    if not live:
                        key = f"plus:{e['periodId']}" if e['tier'] == 'plus' else f'pro:{day(now)}'
                        await c.execute('INSERT INTO live_usage(user_id,budget_key) VALUES($1,$2) ON CONFLICT DO NOTHING', q.state.user, key)
                        if await c.fetchval('SELECT used FROM live_usage WHERE user_id=$1 AND budget_key=$2', q.state.user, key) >= 5:
                            fail(429, 'live_budget_exhausted')
                        live = await c.fetchrow('INSERT INTO live_sessions(id,user_id,account_ids,budget_key,created_at) VALUES($1,$2,$3,$4,$5) RETURNING *', str(uuid4()), q.state.user, b['accountIds'], key, at(now))
                due = [a for a in accounts if not a['observed_at'] or now - millis(a['observed_at']) >= policy(u, e)['autoMinutes'] * 60000]
                targets = due if b['mode'] == 'auto' else accounts
                early = e['tier'] == 'free' and b['mode'] == 'force' and len(due) != len(accounts)
                if targets:
                    if await c.fetchrow("SELECT 1 FROM jobs WHERE user_id=$1 AND status='pending'", q.state.user):
                        fail(409, 'refresh_in_progress')
                    if await c.fetchrow("SELECT 1 FROM jobs WHERE user_id=$1 AND status IN ('pending','completed','expired') AND created_at>$2", q.state.user, at(now - 60000)):
                        fail(429, 'refresh_too_soon')
                    if early:
                        await c.execute('INSERT INTO daily_usage(user_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING', q.state.user, day(now))
                        used = await c.fetchval('SELECT early_batches FROM daily_usage WHERE user_id=$1 AND day=$2 FOR UPDATE', q.state.user, day(now))
                        reservations = await c.fetchval("SELECT count(*) FROM jobs WHERE user_id=$1 AND budget_day=$2 AND status='pending' AND early", q.state.user, day(now))
                        if used + reservations >= 10:
                            fail(429, 'early_budget_exhausted')
                job = await c.fetchrow('INSERT INTO jobs(id,user_id,idem,mode,account_ids,request_ids,status,early,budget_day,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *', str(uuid4()), q.state.user, b['idempotencyKey'], b['mode'], [a['id'] for a in targets], b['accountIds'], 'pending' if targets else 'cached', early, day(now), at(now), at(now + 300000))
                if live:
                    job = await c.fetchrow('UPDATE jobs SET live_session_id=$2,expires_at=LEAST(expires_at,COALESCE($3,expires_at)) WHERE id=$1 RETURNING *', job['id'], live['id'], live['deadline'])
                return public_job(job)
        if method == 'GET' and (path == '/v2/jobs/next' or re.fullmatch(r'/v2/jobs/(?:request/)?[^/]+', path)):
            async with owned(q) as (c, _, e):
                await expire_jobs(c, q.state.user, e)
                if path == '/v2/jobs/next':
                    if q.state.collector:
                        if q.query_params:
                            fail(400, 'invalid_request')
                        await c.execute('UPDATE collectors SET last_polled_at=GREATEST(last_polled_at,$3) WHERE hash=$1 AND user_id=$2', q.state.credential, q.state.user, at(clock()))
                    job = await c.fetchrow("SELECT * FROM jobs WHERE user_id=$1 AND status='pending' ORDER BY created_at LIMIT 1", q.state.user)
                    if not job or (q.state.grant_ids is not None and not set(job['account_ids']) <= set(q.state.grant_ids)):
                        return {'job': None}
                    accounts = await c.fetch('SELECT id,provider FROM accounts WHERE user_id=$1 AND id=ANY($2::uuid[])', q.state.user, job['account_ids'])
                    return {'job': {**public_job(job), 'createdAt': job['created_at'], 'accounts': accounts}}
                key = identifier(path.rsplit('/', 1)[1]); by_request = '/request/' in path
                column = 'idem' if by_request else 'id'
                job = await c.fetchrow(f'SELECT * FROM jobs WHERE {column}=$1 AND user_id=$2', key, q.state.user)
                if by_request:
                    return {'job': public_job(job) if job else None}
                if not job:
                    fail(404, 'not_found')
                return public_job(job)
        match = re.fullmatch(r'/v2/refresh/([^/]+)/complete', path)
        if match and method == 'POST':
            id = identifier(match[1]); b = parse(v.Complete, body)
            async with owned(q) as (c, u, e):
                j = await c.fetchrow('SELECT * FROM jobs WHERE id=$1 AND user_id=$2 FOR UPDATE', id, q.state.user)
                if not j or (q.state.grant_ids is not None and not set(j['account_ids']) <= set(q.state.grant_ids)):
                    fail(404, 'not_found')
                accounts = await c.fetch('SELECT * FROM accounts WHERE user_id=$1 AND id=ANY($2::uuid[])', q.state.user, j['account_ids'])
                observations = {o['accountId']: o for o in b['observations']}
                for o in b['observations']:
                    a = next((a for a in accounts if str(a['id']) == o['accountId']), None)
                    if not a or a['provider'] != o['provider'] or (o['observedAt'] and millis(v.date_time(o['observedAt'])) > clock()):
                        fail(400, 'invalid_observation')
                if j['status'] == 'completed':
                    return public_job(j)
                if j['status'] != 'pending' or millis(j['expires_at']) <= clock():
                    fail(409, 'lease_expired')
                live = None
                if j['mode'] == 'live':
                    if e['tier'] == 'free':
                        fail(403, 'live_unavailable')
                    live = await c.fetchrow('SELECT * FROM live_sessions WHERE id=$1 FOR UPDATE', j['live_session_id'])
                    if not live or live['stopped'] or (live['deadline'] and millis(live['deadline']) <= clock()):
                        fail(409, 'live_expired')
                success = False
                for a in accounts:
                    o = observations.get(str(a['id']))
                    measured = o and o['state'] == 'available' and o['observedAt'] and any(w['remainingPercent'] is not None for w in o['windows'])
                    observed = v.date_time(o['observedAt']) if measured else None
                    fresh = measured and observed >= j['created_at'] and (not a['observed_at'] or observed > a['observed_at'])
                    if fresh:
                        snapshot = {k: val for k, val in o.items() if k not in ('accountId', 'provider')}
                        await c.execute('UPDATE accounts SET snapshot=$3,observed_at=$4,last_error=NULL WHERE id=$1 AND user_id=$2', a['id'], q.state.user, snapshot, observed)
                        if u['history_storage']:
                            await c.execute('INSERT INTO quota_history(account_id,observed_at,snapshot) VALUES($1,$2,$3)', a['id'], observed, snapshot)
                            await c.execute("""DELETE FROM quota_history WHERE account_id=$1 AND
                              (observed_at<$2::timestamptz-interval '168 hours' OR observed_at IN
                                (SELECT observed_at FROM quota_history WHERE account_id=$1
                                 ORDER BY observed_at DESC OFFSET 1000))""", a['id'], at(clock()))
                        success = True
                    else:
                        error = 'Provider lookup failed. Check CodexBar locally.' if o and o['state'] == 'error' else 'No fresh measured quota is available.'
                        await c.execute('UPDATE accounts SET last_error=$3 WHERE id=$1 AND user_id=$2', a['id'], q.state.user, error)
                debit = success and j['early']; live_debit = success and live is not None and not live['started_at']
                if debit:
                    await c.execute('UPDATE daily_usage SET early_batches=early_batches+1 WHERE user_id=$1 AND day=$2', q.state.user, j['budget_day'])
                if live_debit:
                    await c.execute('UPDATE live_usage SET used=used+1 WHERE user_id=$1 AND budget_key=$2', q.state.user, live['budget_key'])
                    await c.execute("UPDATE live_sessions SET started_at=$2,deadline=$2::timestamptz+interval '30 minutes' WHERE id=$1", live['id'], at(clock()))
                done = await c.fetchrow("UPDATE jobs SET status='completed',completed_at=$2,debited=$3 WHERE id=$1 RETURNING *", id, at(clock()), bool(debit or live_debit))
                return public_job(done)
        fail(404, 'not_found')

    async def respond(q: Request, path: str):
        try:
            path = '/' + path
            if probe.stopping:
                return JSONResponse({'ok': False}, status_code=503, headers={'Connection': 'close'})
            if path == '/healthz' and q.method == 'GET':
                result = {'ok': True}
            elif path == '/readyz' and q.method == 'GET':
                ok = await probe()
                return JSONResponse({'ok': ok}, status_code=200 if ok else 503, headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
            else:
                peer = q.client.host if q.client else ''
                # Exactly one trusted peer. Walk XFF right-to-left, never trust the
                # first arbitrary caller-controlled entry or a proxy subnet.
                if trusted(peer):
                    forwarded = [x.strip() for x in q.headers.get('x-forwarded-for', '').split(',') if x.strip()]
                    for candidate in reversed(forwarded):
                        peer = candidate
                        if not trusted(candidate):
                            break
                try:
                    if '%' in peer:
                        raise ValueError('address')
                    ipaddress.ip_address(peer)
                except ValueError:
                    fail(400, 'invalid_request')
                q.state.ip = peer
                await limit(f'ip:{peer}', 120)
                body = {}
                async with asyncio.timeout(15):
                    data = bytearray()
                    async for chunk in q.stream():
                        data.extend(chunk)
                        if len(data) > 32768:
                            fail(413, 'body_too_large')
                if data and q.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
                    fail(415, 'json_required')
                if data:
                    try:
                        body = v.decode(data)
                        if not isinstance(body, (dict, list)):
                            raise ValueError('object')
                    except (ValueError, UnicodeError):
                        fail(400, 'invalid_request')
                if path == '/v2/payments/toss/webhook':
                    # Verify the signed bytes, never a re-serialized JSON object.
                    q.state.raw_body = bytes(data)
                result = await dispatch(q, path, body)
            response = result if isinstance(result, Response) else JSONResponse(wire(result))
        except (Fault, SubscriptionError, SupportError, SecurityError) as error:
            response = JSONResponse({'error': getattr(error, 'code', str(error))}, status_code=error.status)
        except Exception:
            response = JSONResponse({'error': 'service_unavailable'}, status_code=503)
        response.headers['Cache-Control'] = 'no-store'
        response.headers['X-Content-Type-Options'] = 'nosniff'
        return response

    @app.api_route('/{path:path}', methods=['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'])
    async def endpoint(q: Request, path: str):
        if path != 'v2/payments/toss/webhook':
            return await respond(q, path)
        try:
            # Include rate admission and body streaming, not just reconciliation.
            # General pool cleanup is bounded by another 3s after cancellation.
            async with asyncio.timeout(6):
                return await respond(q, path)
        except TimeoutError:
            return JSONResponse({'error': 'payment_reconciliation_unavailable'}, status_code=503,
                                headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

    return app
