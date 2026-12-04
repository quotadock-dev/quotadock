"""Apple-only MFA service. All times are aware UTC datetimes.

Integration contract (mandatory): every call uses a caller-owned transaction;
commit successful calls, roll back SecurityError. BEFORE opening that transaction
reserve independently committed rate budgets per IP/user/challenge (5/min each
for OTP/recovery/enrollment). Rolled-back counters are NOT attempt budgets.
Never log request bodies, returned enrollment URIs, recovery codes or challenges.

After a verified, consumed nonce-bound Apple assertion call apple_login BEFORE
minting anything: a restricted challenge grants NO session/API/operator access.
Only consume_login permits ordinary login; recovery permits ONLY confirm with
its enrollment token. Confirmation/disable revoke sessions: require new Apple
login, never reuse refresh tokens or extend a family on elevation. Register new
ordinary families with register_apple_family only after that Apple assertion
(including MFA completion), passing consume_login's appleAuthenticatedAt rather
than the later session-mint time. Never register on refresh/infer session age.
Existing full sessions require owned() authentication; enrollment/destructive
calls additionally check explicit Apple recency and exact-credential assurance.
No endpoint may expose a self-service role grant or email/support factor reset.
Apply security.sql after schema.sql, and support.sql before operator methods.

QUOTADOCK_MFA_KEYS is a JSON object {key_id: Fernet_key}, current ID is
QUOTADOCK_MFA_CURRENT_KEY. Dedicated keys only; retain old keys for rotation.
Reads validate user/purpose binding; successful OTP writes rotate to current key.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import timedelta
from uuid import uuid4

import pyotp
from cryptography.fernet import Fernet, MultiFernet, InvalidToken


class SecurityError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def fail(code='invalid_security_proof', status=401):
    raise SecurityError(status, code)


def digest(value):
    return hashlib.sha256(value.encode('ascii')).hexdigest()


def bounded(value, pattern):
    if not isinstance(value, str) or not re.fullmatch(pattern, value, re.ASCII):
        fail('invalid_request', 400)
    return value


class Security:
    def __init__(self, keys=None, current=None):
        self.box = None
        try:
            keys = json.loads(os.environ.get('QUOTADOCK_MFA_KEYS', '{}')) if keys is None else keys
            self.current = current or os.environ.get('QUOTADOCK_MFA_CURRENT_KEY')
            if not isinstance(keys, dict) or not 1 <= len(keys) <= 8:
                raise ValueError()
            for name in keys:
                bounded(name, r'[A-Za-z0-9_-]{1,32}')
            self.writer = Fernet(keys[self.current])
            self.box = MultiFernet([self.writer] + [Fernet(k) for n, k in keys.items() if n != self.current])
        except (ValueError, TypeError, KeyError, SecurityError):
            self.box = None

    def configured(self):
        if self.box is None:
            fail('security_unavailable', 503)

    def seal(self, user, purpose, secret):
        self.configured()
        plain = json.dumps([str(user), purpose, secret]).encode()
        return self.current + ':' + self.writer.encrypt(plain).decode()

    def open(self, user, purpose, encrypted):
        self.configured()
        try:
            _, token = encrypted.split(':', 1)
            owner, use, secret = json.loads(self.box.decrypt(token.encode()))
            if owner != str(user) or use != purpose:
                raise ValueError()
            return secret
        except (ValueError, TypeError, AttributeError, InvalidToken):
            fail('security_unavailable', 503)

    async def locked(self, c, user):
        if not c.is_in_transaction():
            raise RuntimeError('security requires caller transaction')
        if not await c.fetchval('SELECT id FROM users WHERE id=$1 AND NOT disabled FOR UPDATE', user):
            fail()
        await c.execute('INSERT INTO security_factors(user_id,generation) VALUES($1,$2) ON CONFLICT DO NOTHING', user, uuid4())
        return await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1 FOR UPDATE', user)

    async def status(self, c, user):
        f = await self.locked(c, user)
        return {'enabled': bool(f['secret']), 'replacementRequired': f['replacement']}

    async def audit(self, c, user, action, now):
        await c.execute('INSERT INTO security_audit(user_id,action,created_at) VALUES($1,$2,$3)', user, action, now)

    async def register_apple_family(self, c, user, family_id, now):
        await self.locked(c, user)
        if not await c.fetchval('SELECT id FROM session_families WHERE id=$1 AND user_id=$2 AND expires_at>$3', family_id, user, now):
            fail()
        # Immutable: refresh/duplicate registration cannot manufacture recency.
        await c.execute('INSERT INTO security_apple_families VALUES($1,$2,$3) ON CONFLICT DO NOTHING', family_id, user, now)

    async def apple_notification(self, c, apple_hash, replay_hash, expires_at, event_type):
        """Only the verified notification route may call this, in its transaction.

        First delivery conservatively invalidates current Apple app-login
        authority, not provider tokens, accounts, collectors or MFA settings.
        Replay admission must precede the user lock: an old duplicate must not
        touch a login or pending MFA proof created after the first commit.
        """
        if not c.is_in_transaction():
            raise RuntimeError('security requires caller transaction')
        inserted = await c.fetchval('''INSERT INTO security_apple_notifications(hash,expires_at)
            VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING hash''', replay_hash, expires_at)
        if not inserted or event_type not in ('consent-revoked', 'account-deleted'):
            return
        user = await c.fetchval('SELECT id FROM users WHERE apple_hash=$1 FOR UPDATE', apple_hash)
        if user is None:
            return
        # Login, refresh and MFA completion also hold this user row lock.
        # Delayed FIRST delivery may cancel newer logins; no event-time ordering
        # or provider re-consent time can be inferred from server receipt time.
        await c.execute('''DELETE FROM session_families WHERE user_id=$1 AND id IN
            (SELECT family_id FROM security_apple_families WHERE user_id=$1)''', user)
        await c.execute('DELETE FROM security_login_challenges WHERE user_id=$1', user)

    async def credential(self, c, user, credential_hash, now, fresh=False):
        bounded(credential_hash, r'[0-9a-f]{64}')
        row = await c.fetchrow('SELECT s.*,a.authenticated_at FROM sessions s LEFT JOIN security_apple_families a ON a.family_id=s.family_id AND a.user_id=s.user_id WHERE s.hash=$1 AND s.user_id=$2 AND s.expires_at>$3', credential_hash, user, now)
        if not row:
            fail()
        if fresh and (row['authenticated_at'] is None or not timedelta(0) <= now-row['authenticated_at'] < timedelta(minutes=5)):
            fail('apple_reauthentication_required', 403)
        return row

    async def strong(self, c, user, credential_hash, now, f, fresh_apple=True):
        self.configured()
        await self.credential(c, user, credential_hash, now, fresh=fresh_apple)
        a = await c.fetchrow('SELECT * FROM security_assurance WHERE credential_hash=$1 AND user_id=$2 AND generation=$3', credential_hash, user, f['generation'])
        if not f['secret'] or f['replacement'] or not a or not a['verified_at'] <= now < a['expires_at']:
            fail('step_up_required', 403)
        self.open(user, 'active:'+str(f['generation']), f['secret'])

    async def otp(self, c, user, f, code, now):
        bounded(code, r'[0-9]{6}')
        secret = self.open(user, 'active:'+str(f['generation']), f['secret'])
        counter = int(now.timestamp()) // 30
        # No future window: reject clock rollback and previously accepted counters.
        matches = [n for n in (counter, counter-1) if n > f['last_counter'] and hmac.compare_digest(pyotp.TOTP(secret).at(n*30), code)]
        if not matches:
            fail()
        await c.execute('UPDATE security_factors SET last_counter=$2,secret=$3 WHERE user_id=$1', user, max(matches), self.seal(user, 'active:'+str(f['generation']), secret))

    async def step_up(self, c, user, credential_hash, code, now):
        f = await self.locked(c, user)
        await self.credential(c, user, credential_hash, now)
        await self.otp(c, user, f, code, now)
        await c.execute('INSERT INTO security_assurance VALUES($1,$2,$3,$4,$5) ON CONFLICT(credential_hash) DO UPDATE SET generation=EXCLUDED.generation,verified_at=EXCLUDED.verified_at,expires_at=EXCLUDED.expires_at', credential_hash, user, f['generation'], now, now+timedelta(minutes=5))
        await self.audit(c, user, 'step_up', now)
        return {'expiresAt': now+timedelta(minutes=5)}

    async def begin(self, c, user, now, replacement=False):
        secret, pending = pyotp.random_base32(), uuid4()
        token = secrets.token_urlsafe(32)
        # Token hash binds possession of the restricted enrollment grant.
        purpose = 'pending:'+str(pending)+':'+digest(token)
        await c.execute('UPDATE security_factors SET pending=$2,pending_id=$3,pending_at=$4,pending_until=$5,replacement=$6 WHERE user_id=$1', user, self.seal(user, purpose, secret), pending, now, now+timedelta(minutes=5), replacement)
        return {'enrollmentToken': str(pending)+'.'+token, 'otpauthUri': pyotp.TOTP(secret).provisioning_uri(name=str(user), issuer_name='Allowmark'), 'expiresAt': now+timedelta(minutes=5), 'restricted': True}

    async def enroll(self, c, user, credential_hash, now):
        f = await self.locked(c, user)
        self.configured()
        await self.credential(c, user, credential_hash, now, fresh=True)
        if f['secret']:
            await self.strong(c, user, credential_hash, now, f)
        await self.audit(c, user, 'enroll', now)
        return await self.begin(c, user, now)

    async def codes(self, c, user):
        codes = [secrets.token_urlsafe(24) for _ in range(10)]
        await c.execute('DELETE FROM web_cli_connections WHERE user_id=$1', user)
        await c.execute('DELETE FROM security_recovery_codes WHERE user_id=$1', user)
        await c.executemany('INSERT INTO security_recovery_codes VALUES($1,$2)', [(user, digest(code)) for code in codes])
        return codes

    async def revoke(self, c, user):
        for table in ('web_cli_connections', 'security_assurance', 'security_login_challenges', 'web_login_challenges', 'session_families', 'sessions', 'collectors', 'collector_pairs'):
            await c.execute(f'DELETE FROM {table} WHERE user_id=$1', user)
        await c.execute('UPDATE security_factors SET pending=NULL,pending_id=NULL,pending_at=NULL,pending_until=NULL WHERE user_id=$1', user)
        await c.execute('UPDATE web_connections SET lease=NULL,lease_until=NULL WHERE user_id=$1', user)

    async def confirm(self, c, user, enrollment_token, code, now):
        f = await self.locked(c, user)
        bounded(enrollment_token, r'[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}')
        bounded(code, r'[0-9]{6}')
        pending, token = enrollment_token.split('.')
        if str(f['pending_id']) != pending or not f['pending_at'] <= now < f['pending_until']:
            fail()
        secret = self.open(user, 'pending:'+pending+':'+digest(token), f['pending'])
        counter = int(now.timestamp())//30
        if not pyotp.TOTP(secret).verify(code, for_time=now, valid_window=0):
            fail()
        generation = uuid4()
        await c.execute('UPDATE security_factors SET secret=$2,generation=$3,last_counter=$4,pending=NULL,pending_id=NULL,pending_at=NULL,pending_until=NULL,replacement=false WHERE user_id=$1', user, self.seal(user, 'active:'+str(generation), secret), generation, counter)
        codes = await self.codes(c, user)
        await self.revoke(c, user)
        await self.audit(c, user, 'confirm', now)
        return {'recoveryCodes': codes, 'reauthenticate': True}

    async def regenerate_codes(self, c, user, credential_hash, now):
        f = await self.locked(c, user)
        await self.strong(c, user, credential_hash, now, f)
        await self.audit(c, user, 'codes', now)
        return {'recoveryCodes': await self.codes(c, user)}

    async def disable(self, c, user, credential_hash, now):
        f = await self.locked(c, user)
        await self.strong(c, user, credential_hash, now, f)
        operator = await c.fetchrow('SELECT * FROM support_operators WHERE user_id=$1 FOR UPDATE', user)
        if operator and operator['enabled']:
            fail('operator_mfa_required', 403)
        await c.execute('DELETE FROM security_recovery_codes WHERE user_id=$1', user)
        await c.execute('DELETE FROM security_factors WHERE user_id=$1', user)
        await self.revoke(c, user)
        await self.audit(c, user, 'disable', now)
        return {'reauthenticate': True}

    async def apple_login(self, c, user, now):
        """Call ONLY after a fresh verified Apple assertion, never with a session."""
        f = await self.locked(c, user)
        if not f['secret']:
            return {'mfaRequired': False}
        self.configured()
        token = secrets.token_urlsafe(32)
        await c.execute('DELETE FROM security_login_challenges WHERE user_id=$1 AND expires_at<=$2', user, now)
        await c.execute('INSERT INTO security_login_challenges VALUES($1,$2,$3,$4,$5)', digest(token), user, f['generation'], now, now+timedelta(minutes=5))
        return {'mfaRequired': True, 'challenge': token, 'expiresAt': now+timedelta(minutes=5)}

    async def challenge(self, c, user, token, now, f):
        bounded(token, r'[A-Za-z0-9_-]{43}')
        row = await c.fetchrow('SELECT * FROM security_login_challenges WHERE hash=$1 AND user_id=$2 FOR UPDATE', digest(token), user)
        if not row or row['generation'] != f['generation'] or not row['created_at'] <= now < row['expires_at']:
            fail()
        return row

    async def consume_login(self, c, user, challenge, code, now):
        f = await self.locked(c, user)
        row = await self.challenge(c, user, challenge, now, f)
        if f['replacement']:
            fail('factor_replacement_required', 403)
        await self.otp(c, user, f, code, now)
        await c.execute('DELETE FROM security_login_challenges WHERE hash=$1', row['hash'])
        await self.audit(c, user, 'login', now)
        return {'userId': user, 'appleAuthenticatedAt': row['created_at'], 'mfaVerified': True}

    async def recover(self, c, user, challenge, recovery_code, now):
        f = await self.locked(c, user)
        self.configured()
        await self.challenge(c, user, challenge, now, f)
        bounded(recovery_code, r'[A-Za-z0-9_-]{32}')
        used = await c.fetchval('DELETE FROM security_recovery_codes WHERE user_id=$1 AND hash=$2 RETURNING hash', user, digest(recovery_code))
        if not used:
            fail()
        # Lost-factor recovery invalidates machine credentials immediately, not
        # only if the customer finishes replacing the authenticator afterward.
        await self.revoke(c, user)
        await self.audit(c, user, 'recover', now)
        return await self.begin(c, user, now, replacement=True)

    async def operator_authorize(self, c, user, credential_hash, required_role, now):
        f = await self.locked(c, user)
        self.configured()
        roles = {'agent': 1, 'manager': 2, 'admin': 3}
        if required_role not in roles:
            raise ValueError('invalid required role')
        operator = await c.fetchrow('SELECT * FROM support_operators WHERE user_id=$1 FOR UPDATE', user)
        if not operator or not operator['enabled'] or roles[operator['role']] < roles[required_role]:
            fail('forbidden', 403)
        await self.strong(c, user, credential_hash, now, f, fresh_apple=False)
        return operator['role']
