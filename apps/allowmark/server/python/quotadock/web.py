"""Same-origin web authentication and dedicated encrypted API-key custody.

No Apple assertion is manufactured by this module. Password recovery and MFA
recovery are deliberately distinct grants. All secrets leave HTTP only as secure
cookies or the once-displayed account recovery codes.
"""
import asyncio
import base64
import hashlib
import hmac
import json
import math
import re
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from argon2 import PasswordHasher, Type
from argon2.exceptions import VerificationError, InvalidHashError
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from starlette.responses import JSONResponse, Response

from .runtime import acquire, transaction
from .app import at, digest, fail, token, wire
from .operators import management_lock


ACCESS = '__Host-allowmark_access'
REFRESH = '__Host-allowmark_refresh'
TOKEN = r'[A-Za-z0-9_-]{43}'


class Passwords:
    """Bound memory-hard jobs AND their queue; cancellation cannot free a worker."""
    def __init__(self):
        self.hasher = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=1, type=Type.ID)
        self.slots = asyncio.Semaphore(2)
        self.waiting = 0
        self.dummy = None

    async def run(self, password, encoded=None, *, hashing=False):
        if self.waiting >= 8:
            fail(429, 'authentication_busy')
        self.waiting += 1
        try:
            async with self.slots:
                def work():
                    if hashing:
                        return self.hasher.hash(password)
                    if self.dummy is None:
                        self.dummy = self.hasher.hash('Allowmark dummy credential, never an account')
                    try:
                        return self.hasher.verify(encoded or self.dummy, password) and encoded is not None
                    except (VerificationError, InvalidHashError):
                        return False
                # An executor Future (not a second Task) also survives the
                # event loop's cancel-all-tasks graceful-shutdown phase.
                job = asyncio.get_running_loop().run_in_executor(None, work)
                cancelled = False
                while True:
                    try:
                        result = await asyncio.shield(job)
                        break
                    except asyncio.CancelledError:
                        # Repeated disconnect/shutdown cancellation must not
                        # release memory admission while the thread still runs.
                        cancelled = True
                if cancelled:
                    raise asyncio.CancelledError()
                return result
        finally:
            self.waiting -= 1


class Keyring:
    def __init__(self, keys, current):
        self.keys, self.current = {}, current
        try:
            if not isinstance(keys, dict) or not 1 <= len(keys) <= 8:
                raise ValueError()
            for kid, key in keys.items():
                if not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', kid):
                    raise ValueError()
                raw = base64.b64decode(key, validate=True)
                if len(raw) != 32:
                    raise ValueError()
                self.keys[kid] = AESGCM(raw)
            if current not in self.keys:
                raise ValueError()
        except (ValueError, TypeError):
            self.keys = {}

    def configured(self):
        if not self.keys:
            fail(503, 'custody_unavailable')

    def aad(self, kid, user, connection, provider):
        return json.dumps(['Allowmark.provider.v1', kid, str(UUID(str(user))),
                           str(UUID(str(connection))), provider], separators=(',', ':')).encode()

    def seal(self, user, connection, provider, key):
        self.configured()
        nonce = secrets.token_bytes(12)
        encrypted = self.keys[self.current].encrypt(nonce, key.encode(), self.aad(self.current, user, connection, provider))
        return self.current + ':' + base64.b64encode(nonce + encrypted).decode()

    def open(self, user, connection, provider, value):
        self.configured()
        try:
            kid, data = value.split(':', 1)
            raw = base64.b64decode(data, validate=True)
            return self.keys[kid].decrypt(raw[:12], raw[12:], self.aad(kid, user, connection, provider)).decode()
        except Exception:
            fail(503, 'custody_unavailable')


def fields(body, required, optional=()):
    if not isinstance(body, dict) or set(body) - set(required) - set(optional) or not set(required) <= set(body):
        fail(400, 'invalid_request')


def text(value, minimum, maximum):
    if not isinstance(value, str) or not minimum <= len(value) <= maximum or any(ord(c) < 32 or ord(c) == 127 for c in value):
        fail(400, 'invalid_request')
    return value


def username(value):
    value = text(value, 3, 32).lower()
    if not re.fullmatch(r'[a-z0-9][a-z0-9_.-]{2,31}', value, re.ASCII):
        fail(400, 'invalid_request')
    return value


def password(value):
    return text(value, 12, 256)


def safe(row):
    return {'id': str(row['id']), 'provider': row['provider'], 'label': row['label'],
            'keyConfigured': True, 'status': row['status'], 'version': row['version'],
            'checkedAt': wire(row['checked_at']), 'modelCount': row['model_count'],
            'metricsState': row['metrics_state'], 'metrics': row['metrics'], 'lastError': row['last_error']}


def usage_reset(value, provider):
    """Match the sanitized export grammar, not the claimed origin or truth."""
    if value is None:
        return
    if not isinstance(value, str) or len(value) > 80 or not value.isprintable():
        fail(400, 'invalid_request')
    if provider == 'codex':
        match = re.fullmatch(r'(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|(?:[1-9]|1[0-2]):[0-5][0-9] (?:AM|PM))(?: on ([1-9]|[12][0-9]|3[01]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))?', value)
        days = dict(zip(('Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'),
                        (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)))
        if not match or (match[1] and int(match[1]) > days[match[2]]):
            fail(400, 'invalid_request')
        return
    seconds = re.fullmatch(r'(0|[1-9][0-9]{0,15}) Unix seconds', value)
    if seconds:
        if not 8640000000000 < int(seconds[1]) <= 9007199254740991:
            fail(400, 'invalid_request')
        return
    stamp = re.fullmatch(r'([0-9]{4}|\+[0-9]{6})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.000Z', value)
    if not stamp:
        fail(400, 'invalid_request')
    year, month, day, hour, minute, second = map(int, stamp.groups())
    if not 1970 <= year <= 275760 or (stamp[1].startswith('+') and year < 10000) or not 1 <= month <= 12 or hour > 23 or minute > 59 or second > 59:
        fail(400, 'invalid_request')
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    months = (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
    if not 1 <= day <= months[month - 1]:
        fail(400, 'invalid_request')
    # Proleptic Gregorian arithmetic also covers JS Date's expanded years,
    # beyond datetime's year 9999, without rounding the original Unix seconds.
    previous = year - 1
    days = 365 * previous + previous // 4 - previous // 100 + previous // 400
    days += sum(months[:month - 1]) + day - 1 - 719162
    seconds = days * 86400 + hour * 3600 + minute * 60 + second
    if not 0 <= seconds <= 8640000000000:
        fail(400, 'invalid_request')


def usage_report(body, provider, now):
    """Accept only normalized manual quota fields; never retain a raw CLI body.

    receivedAt is the original manual receipt, NOT a provider observation or
    evidence that this web user owns the provider account.
    """
    fields(body, ('provider', 'source', 'identity', 'providerObservedAt', 'receivedAt', 'plan', 'windows'))
    source = {'claude': 'claude_code_statusline', 'codex': 'official_status_copy'}[provider]
    if body['provider'] != provider or body['source'] != source or body['identity'] != 'unverified' or body['providerObservedAt'] is not None:
        fail(400, 'invalid_request')
    received = body['receivedAt']
    if not isinstance(received, str) or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', received):
        fail(400, 'invalid_request')
    try:
        parsed = datetime.fromisoformat(received.replace('Z', '+00:00'))
    except ValueError:
        fail(400, 'invalid_request')
    if parsed > now or wire(parsed) != received:
        fail(400, 'invalid_request')
    plan = body['plan']
    if plan is not None and (provider == 'claude' or not isinstance(plan, str) or plan not in (
            'Free', 'Go', 'Plus', 'Pro 100', 'Pro 200', 'Pro 500', 'Business',
            'Business Premium', 'Enterprise', 'Enterprise (Automation)', 'Edu')):
        fail(400, 'invalid_request')
    windows = body['windows']
    if not isinstance(windows, list) or not 1 <= len(windows) <= 2:
        fail(400, 'invalid_request')
    cleaned, seen, numeric = [], set(), False
    for window in windows:
        fields(window, ('label', 'remainingPercent', 'resetText'))
        label, value, reset = window['label'], window['remainingPercent'], window['resetText']
        if not isinstance(label, str) or label not in ('fiveHour', 'sevenDay') or label in seen:
            fail(400, 'invalid_request')
        seen.add(label)
        if value is not None:
            if type(value) not in (int, float) or not 0 <= value <= 100 or not math.isfinite(value):
                fail(400, 'invalid_request')
            numeric = True
        if provider == 'codex' and (value is None or value % 1 != 0):
            fail(400, 'invalid_request')
        usage_reset(reset, provider)
        cleaned.append({'label': label, 'remainingPercent': value, 'resetText': reset})
    if not numeric:
        fail(400, 'invalid_request')
    return {'provider': provider, 'source': source, 'identity': 'unverified',
            'providerObservedAt': None, 'receivedAt': received, 'plan': plan, 'windows': cleaned}


class Web:
    def __init__(self, pool, security, clock, config=None, provider_inspector=None):
        self.pool, self.security, self.clock = pool, security, clock
        self.config = config or {}
        self.inspector = provider_inspector
        self.origin = self.config.get('origin', '')
        parsed = urlsplit(self.origin)
        valid_origin = parsed.scheme == 'https' and bool(parsed.netloc) and parsed.path == '' and not parsed.query and not parsed.fragment and not parsed.username
        auth_secret = self.config.get('auth_secret')
        self.secret = auth_secret.encode() if isinstance(auth_secret, str) and len(auth_secret) >= 32 else None
        self.enabled = bool(self.secret and valid_origin and self.config.get('enabled', True))
        self.terms = self.config.get('terms_version', '')
        valid_terms = isinstance(self.terms, str) and bool(re.fullmatch(r'[A-Za-z0-9._-]{1,64}', self.terms))
        self.legal = self.config.get('legal_ready') is True and valid_terms
        self.custody = self.config.get('custody_ready') is True and self.legal
        self.box = Keyring(self.config.get('provider_keys'), self.config.get('provider_current_key'))
        self.passwords = Passwords()
        self.refresh_slots = asyncio.Semaphore(4)

    @property
    def cli_ready(self):
        return bool(self.enabled and self.legal and self.config.get('cli_ready') is True)

    def now(self):
        return at(self.clock())

    def registry(self):
        try:
            from .providers import PROVIDER_CATALOG, PROVIDER_IDS, inspect_provider
            return PROVIDER_CATALOG, PROVIDER_IDS, self.inspector or inspect_provider
        except ImportError:
            return (), frozenset(), None

    async def query(self, sql, *args):
        async with acquire(self.pool) as c:
            return await c.fetchrow(sql, *args)

    async def budget(self, kind, value, maximum):
        hashed = hmac.new(self.secret, ('Allowmark.web.rate.v1\0'+kind+'\0'+value).encode(), hashlib.sha256).hexdigest()
        row = await self.query("""INSERT INTO rate_limits(key,start_at,count) VALUES($1,$2,1)
          ON CONFLICT(key) DO UPDATE SET start_at=CASE WHEN rate_limits.start_at<=$2::timestamptz-interval '1 minute' THEN $2 ELSE rate_limits.start_at END,
          count=CASE WHEN rate_limits.start_at<=$2::timestamptz-interval '1 minute' THEN 1 ELSE rate_limits.count+1 END RETURNING count""", hashed, self.now())
        if row['count'] > maximum:
            fail(429, 'rate_limited')

    def consent(self, body):
        if not self.legal:
            fail(503, 'legal_not_ready')
        if (body.get('termsVersion') != self.terms or body.get('quotaStorage') is not True
                or body.get('collectorProcessing') is not True or body.get('termsAccepted') is not True
                or body.get('adultConfirmed') is not True):
            fail(400, 'consent_required')

    def consent_record(self, accepted_at):
        # Existing consent storage records explicit adult/terms acceptance, not
        # a provider identity, automatic collection grant, or API-key custody.
        return {'quotaStorage': True, 'collectorProcessing': True,
                'termsAccepted': True, 'adultConfirmed': True,
                'termsVersion': self.terms, 'acceptedAt': wire(accepted_at)}

    def has_consent(self, row):
        consent = row['web_consent']
        return (self.legal and row['terms_version'] == self.terms and row['accepted_at'] is not None
                and row['quota_storage'] is True and row['collector_processing'] is True
                and isinstance(consent, dict) and consent.get('quotaStorage') is True
                and consent.get('collectorProcessing') is True
                and consent.get('termsAccepted') is True
                and consent.get('adultConfirmed') is True and consent.get('termsVersion') == self.terms
                and consent.get('acceptedAt') == wire(row['accepted_at']))

    def cookie_hash(self, request, name):
        value = request.cookies.get(name, '')
        if not re.fullmatch(TOKEN, value, re.ASCII):
            fail(401, 'unauthorized')
        return self.session_hash(value, name)

    def session_hash(self, value, purpose):
        # Domain separation also prevents cookie credentials being replayed to
        # the existing SHA256 bearer API. Secret loss/rotation revokes web auth.
        return hmac.new(self.secret, ('Allowmark.web.session.v1\0'+purpose+'\0'+value).encode(), hashlib.sha256).hexdigest()

    def response(self, value=None, *, access=None, refresh=None, clear=False, status=200):
        result = Response(status_code=status) if status == 204 else JSONResponse(wire(value), status_code=status)
        for name, val, age in ((ACCESS, access, 3600), (REFRESH, refresh, 2592000)):
            if clear:
                result.delete_cookie(name, path='/', secure=True, httponly=True, samesite='strict')
            elif val:
                result.set_cookie(name, val, max_age=age, secure=True, httponly=True, samesite='strict', path='/')
        return result

    def user(self, row):
        return {'id': str(row['user_id']), 'username': row['username']}

    async def mint(self, c, user, authenticated_at, *, family=None):
        now = self.now()
        if not await c.fetchval('SELECT id FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', user['user_id']):
            fail(401, 'unauthorized')
        if family is None:
            family = uuid4()
            await c.execute('INSERT INTO session_families(id,user_id,expires_at) VALUES($1,$2,$3)', family, user['user_id'], now+timedelta(days=30))
            await c.execute("INSERT INTO web_families VALUES($1,$2,$3,'password',$4)", family, user['user_id'], user['generation'], authenticated_at)
        access, refresh = token(), token()
        expiry = min(now+timedelta(hours=1), await c.fetchval('SELECT expires_at FROM session_families WHERE id=$1', family))
        await c.execute('INSERT INTO sessions(hash,user_id,expires_at,family_id) VALUES($1,$2,$3,$4)', self.session_hash(access, ACCESS), user['user_id'], expiry, family)
        await c.execute('INSERT INTO web_refresh(hash,family_id) VALUES($1,$2)', self.session_hash(refresh, REFRESH), family)
        return access, refresh

    @asynccontextmanager
    async def owned(self, request, *, consent=True, management=False):
        hashed = self.cookie_hash(request, ACCESS)
        first = await self.query('SELECT user_id FROM sessions WHERE hash=$1', hashed)
        if not first:
            fail(401, 'unauthorized')
        await self.budget('user', str(first['user_id']), 60)
        async with transaction(self.pool) as c:
            if management:
                await management_lock(c)
            if not await c.fetchval('SELECT id FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', first['user_id']):
                fail(401, 'unauthorized')
            row = await c.fetchrow('''SELECT w.*,u.consent AS web_consent,s.family_id,f.authenticated_at FROM web_credentials w
              JOIN users u ON u.id=w.user_id
              JOIN sessions s ON s.user_id=w.user_id JOIN web_families f ON f.family_id=s.family_id
              JOIN session_families sf ON sf.id=f.family_id
              WHERE s.hash=$1 AND s.expires_at>$2 AND sf.expires_at>$2 AND f.generation=w.generation''', hashed, self.now())
            if not row:
                fail(401, 'unauthorized')
            if consent and not self.has_consent(row):
                fail(403, 'consent_required')
            yield c, row, hashed

    async def strong(self, c, row, hashed):
        proof = await c.fetchrow('SELECT * FROM web_proofs WHERE credential_hash=$1', hashed)
        factor = await self.security.locked(c, row['user_id'])
        if not proof or proof['generation'] != row['generation'] or not timedelta(0) <= self.now()-proof['verified_at'] < timedelta(minutes=5):
            fail(403, 'password_reauthentication_required')
        if factor['secret'] and (factor['replacement'] or proof['mfa_generation'] != factor['generation']):
            fail(403, 'step_up_required')
        if factor['secret']:
            self.security.open(row['user_id'], 'active:'+str(factor['generation']), factor['secret'])

    async def revoke(self, c, user):
        await self.security.revoke(c, user)

    async def dispatch(self, request, path, body):
        method = request.method
        if path == '/v2/web/config' and method == 'GET':
            catalog, _, _ = self.registry()
            return {'enabled': self.enabled, 'termsVersion': self.terms, 'legalReady': self.legal,
                    'custodyReady': bool(self.custody and self.box.keys), 'providers': list(catalog),
                    'cliReady': self.cli_ready,
                    'limits': {'connections': 3, 'passwordMinLength': 12, 'passwordMaxLength': 256}}
        if not self.enabled:
            fail(503, 'authentication_unavailable')
        if method not in ('GET', 'POST', 'PUT', 'DELETE'):
            fail(405, 'method_not_allowed')
        if method != 'GET':
            if request.headers.get('origin') != self.origin:
                fail(403, 'origin_required')
            if request.headers.get('content-type', '').split(';')[0].strip().lower() != 'application/json':
                fail(415, 'json_required')
            if not isinstance(body, dict):
                fail(400, 'invalid_request')
        await self.budget('ip', request.state.ip, 60)
        if path.startswith('/v2/web/admin/payments/') or path in ('/v2/web/billing/payments', '/v2/web/billing/orders', '/v2/web/billing/confirm') or path.startswith('/v2/web/billing/orders/'):
            return await self.payments.handle(request, path, body)
        if path.startswith('/v2/web/admin/'):
            from .web_admin import WebAdmin
            return await WebAdmin(self).dispatch(request, path, body)
        if path == '/v2/web/auth/register' and method == 'POST':
            fields(body, ('username', 'password', 'termsVersion', 'quotaStorage', 'collectorProcessing', 'termsAccepted', 'adultConfirmed'))
            name, plain = username(body['username']), password(body['password'])
            self.consent(body)
            await self.budget('register-ip', request.state.ip, 5)
            await self.budget('username', name, 5)
            encoded = await self.passwords.run(plain, hashing=True)
            codes = [secrets.token_urlsafe(24) for _ in range(10)]
            async with transaction(self.pool) as c:
                # Serialize registration names without retaining a clear-text rate key.
                await c.execute('SELECT pg_advisory_xact_lock(hashtextextended($1,734642102))', name)
                if await c.fetchval('SELECT user_id FROM web_credentials WHERE username=$1', name):
                    fail(400, 'registration_unavailable')
                user_id, generation = uuid4(), uuid4()
                accepted_at = self.now()
                await c.execute('INSERT INTO users(id,consent,background_collection) VALUES($1,$2,false)', user_id, self.consent_record(accepted_at))
                user = await c.fetchrow('''INSERT INTO web_credentials VALUES($1,$2,$3,$4,$5,$6,true,true) RETURNING *''', user_id, name, encoded, generation, self.terms, accepted_at)
                from .benefits import issue_welcome
                await issue_welcome(c, user_id, accepted_at)
                await c.executemany('INSERT INTO web_password_recovery VALUES($1,$2)', [(user_id, digest(code)) for code in codes])
                access, refresh = await self.mint(c, user, self.now())
            return self.response({'user': self.user(user), 'recoveryCodes': codes}, access=access, refresh=refresh)
        if path == '/v2/web/auth/login' and method == 'POST':
            fields(body, ('username', 'password'))
            name, plain = username(body['username']), password(body['password'])
            await self.budget('login-ip', request.state.ip, 10)
            await self.budget('username', name, 5)
            first = await self.query('SELECT * FROM web_credentials WHERE username=$1', name)
            valid = await self.passwords.run(plain, first['password_hash'] if first else None)
            if not valid:
                fail(401, 'invalid_credentials')
            async with transaction(self.pool) as c:
                await c.fetchrow('SELECT id FROM users WHERE id=$1 FOR UPDATE', first['user_id'])
                user = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', first['user_id'])
                if not user or user['generation'] != first['generation'] or user['password_hash'] != first['password_hash']:
                    fail(401, 'invalid_credentials')
                f = await self.security.locked(c, user['user_id'])
                if f['secret']:
                    self.security.configured()
                    challenge = token()
                    await c.execute('DELETE FROM web_login_challenges WHERE user_id=$1 AND expires_at<=$2', user['user_id'], self.now())
                    await c.execute('INSERT INTO web_login_challenges VALUES($1,$2,$3,$4,$5,$6)', digest(challenge), user['user_id'], user['generation'], f['generation'], self.now(), self.now()+timedelta(minutes=5))
                    return {'mfaRequired': True, 'challenge': challenge, 'expiresAt': wire(self.now()+timedelta(minutes=5))}
                access, refresh = await self.mint(c, user, self.now())
            return self.response({'user': self.user(user)}, access=access, refresh=refresh)
        if path == '/v2/web/auth/mfa' and method == 'POST':
            fields(body, ('challenge', 'code'))
            challenge = text(body['challenge'], 43, 43)
            await self.budget('mfa-ip', request.state.ip, 5)
            await self.budget('challenge', challenge, 5)
            first = await self.query('SELECT * FROM web_login_challenges WHERE hash=$1', digest(challenge))
            if not first:
                fail(401, 'invalid_credentials')
            await self.budget('mfa-user', str(first['user_id']), 5)
            async with transaction(self.pool) as c:
                f = await self.security.locked(c, first['user_id'])
                user = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', first['user_id'])
                grant = await c.fetchrow('DELETE FROM web_login_challenges WHERE hash=$1 RETURNING *', digest(challenge))
                if not grant or not user or grant['generation'] != user['generation'] or grant['mfa_generation'] != f['generation'] or not grant['authenticated_at'] <= self.now() < grant['expires_at'] or f['replacement']:
                    fail(401, 'invalid_credentials')
                await self.security.otp(c, user['user_id'], f, body['code'], self.now())
                access, refresh = await self.mint(c, user, grant['authenticated_at'])
            return self.response({'user': self.user(user)}, access=access, refresh=refresh)
        if path == '/v2/web/auth/mfa/recover' and method == 'POST':
            fields(body, ('challenge', 'recoveryCode'))
            challenge = text(body['challenge'], 43, 43)
            code = text(body['recoveryCode'], 32, 32)
            await self.budget('mfa-ip', request.state.ip, 5)
            await self.budget('challenge', challenge, 5)
            first = await self.query('SELECT * FROM web_login_challenges WHERE hash=$1', digest(challenge))
            if not first:
                fail(401, 'invalid_credentials')
            await self.budget('mfa-user', str(first['user_id']), 5)
            async with transaction(self.pool) as c:
                f = await self.security.locked(c, first['user_id'])
                user = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', first['user_id'])
                grant = await c.fetchrow('SELECT * FROM web_login_challenges WHERE hash=$1', digest(challenge))
                if not grant or not user or grant['generation'] != user['generation'] or grant['mfa_generation'] != f['generation'] or not grant['authenticated_at'] <= self.now() < grant['expires_at']:
                    fail(401, 'invalid_credentials')
                used = await c.fetchval('DELETE FROM security_recovery_codes WHERE user_id=$1 AND hash=$2 RETURNING hash', user['user_id'], digest(code))
                if not used:
                    fail(401, 'invalid_credentials')
                await self.revoke(c, user['user_id'])
                await self.security.audit(c, user['user_id'], 'recover', self.now())
                return await self.security.begin(c, user['user_id'], self.now(), replacement=True)
        if path == '/v2/web/security/totp/confirm' and method == 'POST':
            fields(body, ('enrollmentToken', 'code'))
            enrollment = text(body['enrollmentToken'], 80, 80)
            try:
                pending = UUID(enrollment.split('.')[0])
            except ValueError:
                fail(400, 'invalid_request')
            await self.budget('security-ip', request.state.ip, 5)
            await self.budget('enrollment', enrollment, 5)
            first = await self.query('SELECT user_id FROM security_factors WHERE pending_id=$1', pending)
            if not first:
                fail(401, 'invalid_credentials')
            await self.budget('security-user', str(first['user_id']), 5)
            async with transaction(self.pool) as c:
                return await self.security.confirm(c, first['user_id'], enrollment, body['code'], self.now())
        if path == '/v2/web/auth/recover' and method == 'POST':
            fields(body, ('username', 'recoveryCode', 'password'))
            name, plain = username(body['username']), password(body['password'])
            code = text(body['recoveryCode'], 32, 32)
            await self.budget('recover-ip', request.state.ip, 5)
            await self.budget('username', name, 5)
            # Always pay the same bounded hash cost, including missing accounts.
            encoded = await self.passwords.run(plain, hashing=True)
            first = await self.query('SELECT * FROM web_credentials WHERE username=$1', name)
            if not first:
                fail(401, 'invalid_credentials')
            async with transaction(self.pool) as c:
                if not await c.fetchval('SELECT id FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', first['user_id']):
                    fail(401, 'invalid_credentials')
                used = await c.fetchval('DELETE FROM web_password_recovery WHERE user_id=$1 AND hash=$2 RETURNING hash', first['user_id'], digest(code))
                if not used:
                    fail(401, 'invalid_credentials')
                await c.execute('UPDATE web_credentials SET password_hash=$2,generation=$3 WHERE user_id=$1', first['user_id'], encoded, uuid4())
                await self.revoke(c, first['user_id'])
            return self.response({'reauthenticate': True}, clear=True)
        if path == '/v2/web/auth/refresh' and method == 'POST':
            fields(body, ())
            hashed = self.cookie_hash(request, REFRESH)
            first = await self.query('''SELECT f.user_id FROM web_refresh r JOIN web_families f ON f.family_id=r.family_id WHERE r.hash=$1''', hashed)
            if not first:
                fail(401, 'unauthorized')
            await self.budget('session-refresh-ip', request.state.ip, 20)
            await self.budget('session-refresh-user', str(first['user_id']), 10)
            invalid = False
            async with transaction(self.pool) as c:
                await c.fetchrow('SELECT id FROM users WHERE id=$1 FOR UPDATE', first['user_id'])
                row = await c.fetchrow('''SELECT r.*,f.generation,f.authenticated_at,sf.expires_at FROM web_refresh r
                  JOIN web_families f ON f.family_id=r.family_id JOIN session_families sf ON sf.id=f.family_id WHERE r.hash=$1''', hashed)
                user = await c.fetchrow('SELECT * FROM web_credentials WHERE user_id=$1', first['user_id'])
                if not row or not user or row['consumed'] or row['expires_at'] <= self.now() or row['generation'] != user['generation']:
                    if row:
                        await c.execute('DELETE FROM session_families WHERE id=$1', row['family_id'])
                    invalid = True
                else:
                    await c.execute('UPDATE web_refresh SET consumed=true WHERE hash=$1', hashed)
                    await c.execute('DELETE FROM sessions WHERE family_id=$1', row['family_id'])
                    access, refresh = await self.mint(c, user, row['authenticated_at'], family=row['family_id'])
            if invalid:
                fail(401, 'unauthorized')
            return self.response({'user': self.user(user)}, access=access, refresh=refresh)
        if path == '/v2/web/auth/logout' and method == 'POST':
            fields(body, ())
            # Refresh cookie still permits logout after access expiry.
            hashed = self.cookie_hash(request, REFRESH)
            first = await self.query('SELECT f.user_id,r.family_id FROM web_refresh r JOIN web_families f ON f.family_id=r.family_id WHERE r.hash=$1', hashed)
            if first:
                async with transaction(self.pool) as c:
                    await c.fetchrow('SELECT id FROM users WHERE id=$1 FOR UPDATE', first['user_id'])
                    await c.execute('DELETE FROM session_families WHERE id=$1', first['family_id'])
                    await c.execute('UPDATE web_connections SET lease=NULL,lease_until=NULL WHERE user_id=$1', first['user_id'])
            return self.response(clear=True, status=204)
        if path == '/v2/web/auth/reauth' and method == 'POST':
            fields(body, ('password',), ('code',))
            plain = password(body['password'])
            await self.budget('reauth-ip', request.state.ip, 5)
            # Do not hold the database lock during Argon2.
            async with self.owned(request, consent=False) as (_, first, _):
                first = dict(first)
            await self.budget('reauth-user', str(first['user_id']), 5)
            if not await self.passwords.run(plain, first['password_hash']):
                fail(401, 'invalid_credentials')
            async with self.owned(request, consent=False) as (c, user, hashed):
                if user['generation'] != first['generation']:
                    fail(401, 'invalid_credentials')
                f = await self.security.locked(c, user['user_id'])
                if f['secret']:
                    if f['replacement']:
                        fail(403, 'factor_replacement_required')
                    await self.security.step_up(c, user['user_id'], hashed, body.get('code'), self.now())
                await c.execute('INSERT INTO web_proofs VALUES($1,$2,$3,$4) ON CONFLICT(credential_hash) DO UPDATE SET generation=$2,verified_at=$3,mfa_generation=$4', hashed, user['generation'], self.now(), f['generation'] if f['secret'] else None)
            return self.response(status=204)
        if path.startswith('/v2/web/connections'):
            return await self.connections(request, path, body)
        if path == '/v2/web/cli-connections' or path.startswith('/v2/web/cli-connections/'):
            from .web_cli import CLI
            return await CLI(self).connections(request, path, body)
        if path == '/v2/web/usage' or path.startswith('/v2/web/usage/'):
            return await self.usage(request, path, body)
        if path == '/v2/web/billing' or path.startswith('/v2/web/billing/coupons/'):
            return await self.billing(request, path, body)
        async with self.owned(request, consent=False, management=path == '/v2/web/me' and method == 'DELETE') as (c, user, hashed):
            if path == '/v2/web/session' and method == 'GET':
                return {'user': self.user(user), 'termsVersion': user['terms_version'], 'consentRequired': not self.has_consent(user)}
            if path == '/v2/web/consent' and method == 'POST':
                fields(body, ('termsVersion', 'quotaStorage', 'collectorProcessing', 'termsAccepted', 'adultConfirmed'))
                self.consent(body)
                accepted_at = self.now()
                await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', user['user_id'])
                await c.execute('UPDATE web_credentials SET terms_version=$2,accepted_at=$3,quota_storage=true,collector_processing=true WHERE user_id=$1', user['user_id'], self.terms, accepted_at)
                await c.execute('UPDATE users SET consent=consent || $2::jsonb,background_collection=false WHERE id=$1', user['user_id'], self.consent_record(accepted_at))
                return self.response(status=204)
            if path == '/v2/web/me' and method == 'DELETE':
                fields(body, ())
                await self.strong(c, user, hashed)
                if await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators WHERE user_id=$1 AND enabled AND role='admin')", user['user_id']):
                    if not await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators o JOIN users u ON u.id=o.user_id WHERE o.enabled AND o.role='admin' AND NOT u.disabled AND o.user_id<>$1)", user['user_id']):
                        fail(409, 'last_admin_required')
                await c.execute('DELETE FROM users WHERE id=$1', user['user_id'])
                return self.response(clear=True, status=204)
            if path == '/v2/web/auth/recovery-codes' and method == 'POST':
                fields(body, ())
                await self.strong(c, user, hashed)
                codes = [secrets.token_urlsafe(24) for _ in range(10)]
                await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', user['user_id'])
                await c.execute('DELETE FROM web_password_recovery WHERE user_id=$1', user['user_id'])
                await c.executemany('INSERT INTO web_password_recovery VALUES($1,$2)', [(user['user_id'], digest(code)) for code in codes])
                return {'recoveryCodes': codes}
            # Web counterparts retain the existing TOTP implementation and replay rules.
            if path == '/v2/web/security' and method == 'GET':
                f = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1', user['user_id'])
                return {'enabled': bool(f and f['secret']), 'replacementRequired': bool(f and f['replacement'])}
            if path.startswith('/v2/web/security/') and method == 'POST':
                await self.budget('security-ip', request.state.ip, 5)
                await self.budget('security-user', str(user['user_id']), 5)
                await self.strong(c, user, hashed)
                if path == '/v2/web/security/totp/enroll':
                    fields(body, ())
                    self.security.configured()
                    await self.security.locked(c, user['user_id'])
                    await self.security.audit(c, user['user_id'], 'enroll', self.now())
                    return await self.security.begin(c, user['user_id'], self.now())
                if path == '/v2/web/security/recovery-codes':
                    fields(body, ())
                    f = await self.security.locked(c, user['user_id'])
                    if not f['secret'] or f['replacement']:
                        fail(403, 'factor_required')
                    return {'recoveryCodes': await self.security.codes(c, user['user_id'])}
                if path == '/v2/web/security/totp/disable':
                    fields(body, ())
                    operator = await c.fetchrow('SELECT * FROM support_operators WHERE user_id=$1 FOR UPDATE', user['user_id'])
                    if operator and operator['enabled']:
                        fail(403, 'operator_mfa_required')
                    await c.execute('DELETE FROM security_recovery_codes WHERE user_id=$1', user['user_id'])
                    await c.execute('DELETE FROM security_factors WHERE user_id=$1', user['user_id'])
                    await self.revoke(c, user['user_id'])
                    await self.security.audit(c, user['user_id'], 'disable', self.now())
                    return self.response({'reauthenticate': True}, clear=True)
            fail(404, 'not_found')

    async def usage(self, request, path, body):
        match = re.fullmatch(r'/v2/web/usage(?:/(claude|codex))?', path)
        if not match:
            fail(404, 'not_found')
        provider, method = match[1], request.method
        if (provider is None and method != 'GET') or (provider is not None and method not in ('PUT', 'DELETE')):
            fail(405, 'method_not_allowed')
        # Erasure remains available when legal acceptance expires, but has the
        # same password/MFA proof requirement as other sensitive deletions.
        async with self.owned(request, consent=method != 'DELETE') as (c, user, hashed):
            uid = user['user_id']
            if method == 'GET':
                rows = await c.fetch('SELECT report,imported_at,delivery FROM web_usage_reports WHERE user_id=$1 ORDER BY provider', uid)
                return {'reports': [{**row['report'], 'importedAt': wire(row['imported_at']),
                                     **({'delivery': 'cli'} if row['delivery'] == 'cli' else {})} for row in rows]}
            if method == 'DELETE':
                fields(body, ())
                await self.strong(c, user, hashed)
                if provider == 'claude':
                    # owned holds the same users row lock as pairing/upload:
                    # whichever wins, no pre-erasure grant can recreate data.
                    await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', uid)
                await c.execute('DELETE FROM web_usage_reports WHERE user_id=$1 AND provider=$2', uid, provider)
                return self.response(status=204)
            now = self.now()
            report = usage_report(body, provider, now)
            await c.execute('''INSERT INTO web_usage_reports(user_id,provider,report,imported_at) VALUES($1,$2,$3,$4)
              ON CONFLICT(user_id,provider) DO UPDATE SET report=$3,imported_at=$4,delivery='manual' ''', uid, provider, report, now)
            return {**report, 'importedAt': wire(now)}

    async def billing(self, request, path, body):
        from . import benefits
        match = re.fullmatch(r'/v2/web/billing/coupons/([0-9a-f-]{36})/redeem', path)
        async with self.owned(request) as (c, user, hashed):
            fields(body, ())
            if request.query_params:
                fail(400, 'invalid_request')
            available = bool(self.custody and self.box.keys)
            if path == '/v2/web/billing' and request.method == 'GET':
                result = await benefits.snapshot(c, user['user_id'], self.now(), available)
            elif match and request.method == 'POST':
                try:
                    coupon = UUID(match[1])
                except ValueError:
                    fail(400, 'invalid_request')
                result = await benefits.redeem(c, user['user_id'], coupon, self.now(), available)
            else:
                fail(404, 'not_found')
            entitlement = await self.subscriptions.active(c, user['user_id'])
            return {**result, 'subscription': {'tier': entitlement['tier'],
                'source': entitlement.get('source', 'apple' if entitlement['tier'] != 'free' else 'none'),
                'expiresAt': wire(entitlement['expiresAt'])}}

    async def connections(self, request, path, body):
        method = request.method
        match = re.fullmatch(r'/v2/web/connections(?:/([0-9a-f-]{36})(/refresh)?)?', path)
        if not match:
            fail(404, 'not_found')
        try:
            connection = UUID(match[1]) if match[1] else None
        except ValueError:
            fail(400, 'invalid_request')
        refreshing = bool(match[2])
        if refreshing and (not connection or method != 'POST'):
            fail(405, 'method_not_allowed')
        if refreshing:
            return await self.refresh(request, connection, body)
        async with self.owned(request) as (c, user, hashed):
            uid = user['user_id']
            if not connection and method == 'GET':
                rows = await c.fetch('SELECT * FROM web_connections WHERE user_id=$1 ORDER BY created_at,id', uid)
                return {'connections': [safe(row) for row in rows]}
            if connection:
                row = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1 AND user_id=$2 FOR UPDATE', connection, uid)
                if not row:
                    fail(404, 'not_found')
                if method == 'DELETE':
                    fields(body, ())
                    await self.strong(c, user, hashed)
                    await c.execute('DELETE FROM web_connections WHERE id=$1 AND user_id=$2', connection, uid)
                    return self.response(status=204)
            if (not connection and method == 'POST') or (connection and method == 'PUT'):
                fields(body, ('key', 'custodyConsent') if connection else ('provider', 'label', 'key', 'custodyConsent'))
                if not self.custody or body['custodyConsent'] is not True:
                    fail(403, 'custody_consent_required')
                self.box.configured()
                key = text(body['key'], 1, 4096)
                if key.strip() != key:
                    fail(400, 'invalid_request')
                _, ids, _ = self.registry()
                provider = row['provider'] if connection else body['provider']
                if not isinstance(provider, str) or provider not in ids:
                    fail(400, 'invalid_provider')
                if connection:
                    await self.strong(c, user, hashed)
                else:
                    from .benefits import account_limit
                    entitlement = await self.subscriptions.active(c, uid)
                    if await c.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1', uid) >= account_limit(entitlement['tier']):
                        fail(409, 'connection_limit')
                    connection = uuid4()
                    label = text(body['label'], 1, 80)
                    await c.execute('''INSERT INTO web_connections(id,user_id,provider,label,ciphertext,custody_version,custody_accepted_at,created_at)
                      VALUES($1,$2,$3,$4,$5,$6,$7,$7)''', connection, uid, provider, label, self.box.seal(uid, connection, provider, key), self.terms, self.now())
                    return safe(await c.fetchrow('SELECT * FROM web_connections WHERE id=$1', connection))
                row = await c.fetchrow("""UPDATE web_connections SET ciphertext=$3,version=version+1,custody_version=$4,custody_accepted_at=$5,
                  status='unchecked',checked_at=NULL,model_count=NULL,metrics_state='unavailable',metrics='[]'::jsonb,last_error=NULL,lease=NULL,lease_until=NULL
                  WHERE id=$1 AND user_id=$2 RETURNING *""", connection, uid, self.box.seal(uid, connection, provider, key), self.terms, self.now())
                return safe(row)
            fail(405, 'method_not_allowed')

    async def refresh(self, request, connection, body):
        # app.endpoint has fully consumed request.stream() before dispatch. This
        # is the sole receive reader from here until this refresh finishes;
        # ordinary JSON responses do not otherwise watch ASGI disconnects.
        owner = asyncio.current_task()
        disconnected = asyncio.Event()

        async def watch_disconnect():
            while True:
                try:
                    message = await request.receive()
                except Exception:
                    # Losing the receive channel cannot authorize publication.
                    disconnected.set()
                    owner.cancel()
                    return
                if message['type'] == 'http.disconnect':
                    disconnected.set()
                    owner.cancel()
                    return

        watcher = asyncio.create_task(watch_disconnect(), name='allowmark-web-refresh-disconnect')
        try:
            return await self._refresh(request, connection, body, disconnected)
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)

    async def _refresh(self, request, connection, body, disconnected):
        fields(body, ())
        if not self.custody:
            fail(403, 'custody_consent_required')
        self.box.configured()
        if self.refresh_slots.locked():
            fail(429, 'refresh_busy')
        async with self.refresh_slots:
            async with self.owned(request) as (c, user, hashed):
                uid, generation = user['user_id'], user['generation']
                await self.budget('refresh-user', str(uid), 10)
                row = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1 AND user_id=$2 FOR UPDATE', connection, uid)
                if not row:
                    fail(404, 'not_found')
                if row['lease_until'] and row['lease_until'] > self.now():
                    fail(409, 'refresh_in_progress')
                if row['refresh_after'] and row['refresh_after'] > self.now():
                    fail(429, 'refresh_too_soon')
                if await c.fetchval('SELECT count(*) FROM web_connections WHERE user_id=$1 AND lease_until>$2', uid, self.now()) >= 2:
                    fail(429, 'refresh_busy')
                key = self.box.open(uid, connection, row['provider'], row['ciphertext'])
                lease, version, provider = uuid4(), row['version'], row['provider']
                await c.execute("UPDATE web_connections SET lease=$2,lease_until=$3,refresh_after=$4 WHERE id=$1", connection, lease, self.now()+timedelta(seconds=20), self.now()+timedelta(seconds=30))
            # No transaction/DB connection is held across provider I/O.
            result = None
            try:
                _, _, inspector = self.registry()
                if inspector is not None:
                    async with asyncio.timeout(12):
                        result = await inspector(provider, key)
                    result = self.valid_result(result, provider)
            except asyncio.CancelledError:
                # No response/update; lease expires. A replacement lease cannot
                # be overwritten by this abandoned request.
                raise
            except Exception:
                result = None
            finally:
                key = None
            if disconnected.is_set():
                raise asyncio.CancelledError()
            async with self.owned(request) as (c, user, current_hash):
                row = await c.fetchrow('SELECT * FROM web_connections WHERE id=$1 AND user_id=$2 FOR UPDATE', connection, uid)
                if not row or user['generation'] != generation or current_hash != hashed or row['version'] != version or row['lease'] != lease or row['lease_until'] <= self.now():
                    fail(409, 'refresh_discarded')
                if disconnected.is_set():
                    raise asyncio.CancelledError()
                status = result['status'] if result else 'unavailable'
                if result and status == 'ready':
                    row = await c.fetchrow('''UPDATE web_connections SET status=$3,checked_at=$4,model_count=$5,metrics_state=$6,metrics=$7,last_error=NULL,lease=NULL,lease_until=NULL WHERE id=$1 AND user_id=$2 RETURNING *''', connection, uid, status, result['checkedAt'], result['modelCount'], result['metricsState'], result['metrics'])
                else:
                    row = await c.fetchrow('''UPDATE web_connections SET status=$3,metrics_state='unavailable',last_error=$3,lease=NULL,lease_until=NULL WHERE id=$1 AND user_id=$2 RETURNING *''', connection, uid, status)
                if disconnected.is_set():
                    raise asyncio.CancelledError()
                return safe(row)

    def valid_result(self, result, provider):
        """Allowlist provider output: never persist raw exceptions or API payloads."""
        from .validation import date_time
        if not isinstance(result, dict) or result.get('provider') != provider or result.get('status') not in ('ready', 'invalid_key', 'permission_denied', 'rate_limited', 'unavailable'):
            raise ValueError('result')
        if not isinstance(result['checkedAt'], str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', result['checkedAt']):
            raise ValueError('checkedAt')
        checked = date_time(result['checkedAt'])
        count = result['modelCount']
        if count is not None and (type(count) is not int or not 0 <= count <= 1000000):
            raise ValueError('count')
        state, metrics = result['metricsState'], result['metrics']
        if state not in ('available', 'not_exposed', 'unavailable') or not isinstance(metrics, list) or len(metrics) > 10:
            raise ValueError('metrics')
        cleaned = []
        for m in metrics:
            if not isinstance(m, dict):
                raise ValueError('metric')
            kind = m.get('kind')
            allowed = {'kind', 'currency', 'remaining'} if kind == 'balance' else {'kind', 'currency', 'remaining', 'limit', 'used', 'resetPeriod'}
            if kind not in ('balance', 'key_budget') or set(m) != allowed or m['currency'] not in (('USD', 'CNY') if kind == 'balance' else ('USD',)):
                raise ValueError('metric')
            for field in allowed - {'kind', 'currency', 'resetPeriod'}:
                value = m[field]
                if value is None and kind == 'key_budget' and field in ('remaining', 'limit'):
                    continue
                if type(value) not in (float, int) or not math.isfinite(value) or abs(value) > 1e15:
                    raise ValueError('number')
                if field in ('used', 'limit') and value < 0:
                    raise ValueError('number')
            if kind == 'key_budget' and m['resetPeriod'] is not None and m['resetPeriod'] not in ('daily', 'weekly', 'monthly'):
                raise ValueError('period')
            cleaned.append(dict(m))
        return {**result, 'checkedAt': checked, 'metrics': cleaned}
