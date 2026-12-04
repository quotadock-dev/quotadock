"""Public service contracts on test_http's disposable local PostgreSQL fixture."""
import asyncio
import base64
import hashlib
import hmac
import struct
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
import pytest_asyncio
from cryptography.fernet import Fernet

from test_http import db
from quotadock.security import Security, SecurityError, digest


def otp(secret, now):
    """Independent RFC4226 dynamic truncation, NOT PyOTP's verifier."""
    counter = int(now.timestamp()) // 30
    mac = hmac.new(base64.b32decode(secret), struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = mac[-1] & 15
    return f'{(int.from_bytes(mac[offset:offset+4], "big") & 0x7fffffff) % 1000000:06d}'


def secret(enrollment):
    return parse_qs(urlsplit(enrollment['otpauthUri']).query)['secret'][0]


async def rejected(awaitable, code=None):
    with pytest.raises(SecurityError) as e:
        await awaitable
    if code:
        assert e.value.code == code


@pytest_asyncio.fixture
async def security(db):
    pool, _ = db
    keys = {'v1': Fernet.generate_key()}
    service = Security(keys, 'v1')
    user, other = uuid4(), uuid4()
    now = datetime(2026, 5, 1, tzinfo=timezone.utc)
    async with pool.acquire() as c:
        root = Path(__file__).parents[2]
        for name in ('security.sql', 'security.sql', 'support.sql'):
            await c.execute((root/name).read_text())
        for uid in (user, other):
            await c.execute("INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,'{}')", uid, str(uid))

    async def call(method, *args, uid=user, svc=service):
        async with pool.acquire() as c, c.transaction():
            return await getattr(svc, method)(c, uid, *args)

    async def session(uid=user, fresh=True):
        family, credential = uuid4(), digest(str(uuid4()))
        async with pool.acquire() as c, c.transaction():
            await c.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, uid, now+timedelta(days=30))
            await c.execute('INSERT INTO sessions VALUES($1,$2,$3,$4)', credential, uid, now+timedelta(hours=1), family)
            if fresh:
                await service.register_apple_family(c, uid, family, now)
        return credential

    async def enabled():
        credential = await session()
        enrollment = await call('enroll', credential, now)
        result = await call('confirm', enrollment['enrollmentToken'], otp(secret(enrollment), now), now)
        return secret(enrollment), result['recoveryCodes']

    return SimpleNamespace(pool=pool, service=service, keys=keys, user=user, other=other, now=now,
                           call=call, session=session, enabled=enabled)


async def test_enrollment_fresh_apple_expiry_and_revocation(security):
    s = security
    old = await s.session(fresh=False)
    await rejected(s.call('enroll', old, s.now), 'apple_reauthentication_required')
    credential = await s.session()
    enrollment = await s.call('enroll', credential, s.now)
    assert (await s.call('status')) == {'enabled': False, 'replacementRequired': False}
    await rejected(s.call('confirm', enrollment['enrollmentToken'], '１２３４５６', s.now), 'invalid_request')
    await rejected(s.call('confirm', enrollment['enrollmentToken'], otp(secret(enrollment), s.now), s.now+timedelta(minutes=5)))
    result = await s.call('confirm', enrollment['enrollmentToken'], otp(secret(enrollment), s.now), s.now)
    assert len(set(result['recoveryCodes'])) == 10 and result['reauthenticate']
    async with s.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM sessions') == 0
        assert await c.fetchval('SELECT count(*) FROM session_families') == 0
    await rejected(s.call('confirm', enrollment['enrollmentToken'], otp(secret(enrollment), s.now), s.now))


async def test_login_replay_concurrent_single_winner_and_clock_rollback(security):
    s = security
    key, _ = await s.enabled()
    now = s.now+timedelta(seconds=30)
    challenge = (await s.call('apple_login', now))['challenge']
    results = await asyncio.gather(*(s.call('consume_login', challenge, otp(key, now), now) for _ in range(2)), return_exceptions=True)
    assert sum(isinstance(x, dict) for x in results) == 1
    assert sum(isinstance(x, SecurityError) for x in results) == 1
    challenge = (await s.call('apple_login', now))['challenge']
    await rejected(s.call('consume_login', challenge, otp(key, now), now))
    await rejected(s.call('consume_login', challenge, otp(key, s.now), s.now))
    await rejected(s.call('consume_login', challenge, otp(key, now), now+timedelta(minutes=5)))
    await rejected(s.call('consume_login', challenge, otp(key, now), now, uid=s.other))
    later = now+timedelta(seconds=30)
    challenges = [(await s.call('apple_login', later))['challenge'] for _ in range(2)]
    results = await asyncio.gather(*(s.call('consume_login', ch, otp(key, later), later) for ch in challenges), return_exceptions=True)
    assert sum(isinstance(x, dict) for x in results) == 1
    assert sum(isinstance(x, SecurityError) for x in results) == 1


async def test_exact_credential_operator_and_unfinished_enrollment(security):
    s = security
    key, _ = await s.enabled()
    a, b = await s.session(), await s.session()
    now = s.now+timedelta(seconds=30)
    await s.call('step_up', a, otp(key, now), now)
    await rejected(s.call('operator_authorize', a, 'agent', now), 'forbidden')
    async with s.pool.acquire() as c:
        await c.execute("INSERT INTO support_operators VALUES($1,'admin',true)", s.user)
    assert await s.call('operator_authorize', a, 'admin', now) == 'admin'
    await rejected(s.call('operator_authorize', b, 'agent', now), 'step_up_required')
    await rejected(s.call('operator_authorize', a, 'agent', s.now), 'step_up_required')
    await rejected(s.call('disable', a, now), 'operator_mfa_required')
    enrollment = await s.call('enroll', a, now)
    assert secret(enrollment) != key and (await s.call('status'))['enabled']
    later = now+timedelta(seconds=30)
    ch = (await s.call('apple_login', later))['challenge']
    assert (await s.call('consume_login', ch, otp(key, later), later))['mfaVerified']
    await rejected(s.call('operator_authorize', a, 'agent', now+timedelta(minutes=5)))
    later = s.now+timedelta(minutes=6)
    await s.call('step_up', a, otp(key, later), later)
    assert await s.call('operator_authorize', a, 'agent', later) == 'admin'
    await rejected(s.call('enroll', a, later), 'apple_reauthentication_required')


async def test_recovery_is_restricted_one_use_replacement_and_erasure(security):
    s = security
    key, codes = await s.enabled()
    credential = await s.session()
    ch = (await s.call('apple_login', s.now))['challenge']
    enrollment = await s.call('recover', ch, codes[0], s.now)
    assert enrollment['restricted'] and 'sessionToken' not in enrollment
    assert (await s.call('status'))['replacementRequired']
    ch2 = (await s.call('apple_login', s.now))['challenge']
    await rejected(s.call('consume_login', ch2, otp(key, s.now), s.now), 'factor_replacement_required')
    await rejected(s.call('recover', ch2, codes[0], s.now))
    async with s.pool.acquire() as c:
        assert await c.fetchval('SELECT count(*) FROM sessions') == 0
        await c.execute('INSERT INTO sessions(hash,user_id,expires_at) VALUES($1,$2,$3)', digest('legacy'), s.user, s.now+timedelta(days=1))
        await c.execute('INSERT INTO collectors VALUES($1,$2,$3,$4,$5)', uuid4(), digest('collector'), s.user, [], s.now+timedelta(days=1))
        await c.execute('INSERT INTO collector_pairs VALUES($1,$2,$3,$4,$5)', digest('pair'), digest('pair-code'), s.now+timedelta(days=1), s.user, [])
    replacement_key = secret(enrollment)
    await s.call('confirm', enrollment['enrollmentToken'], otp(replacement_key, s.now), s.now)
    await rejected(s.call('step_up', credential, otp(key, s.now), s.now))
    async with s.pool.acquire() as c:
        for table in ('sessions', 'session_families', 'collectors', 'collector_pairs', 'security_login_challenges'):
            assert await c.fetchval(f'SELECT count(*) FROM {table}') == 0
        await c.execute('DELETE FROM users WHERE id=$1', s.user)
        for table in ('security_factors', 'security_recovery_codes', 'security_assurance', 'security_apple_families'):
            assert await c.fetchval(f'SELECT count(*) FROM {table}') == 0


async def test_missing_config_foreign_ciphertext_and_rotation(security):
    s = security
    missing = Security({}, 'missing')
    assert await s.call('apple_login', s.now, svc=missing) == {'mfaRequired': False}
    await rejected(s.call('enroll', await s.session(), s.now, svc=missing), 'security_unavailable')
    key, _ = await s.enabled()
    now = s.now+timedelta(seconds=30)
    credential = await s.session()
    await rejected(s.call('step_up', credential, otp(key, now), now, svc=missing), 'security_unavailable')
    other_credential = await s.session(uid=s.other)
    other_enrollment = await s.call('enroll', other_credential, s.now, uid=s.other)
    await s.call('confirm', other_enrollment['enrollmentToken'], otp(secret(other_enrollment), s.now), s.now, uid=s.other)
    other_credential = await s.session(uid=s.other)
    async with s.pool.acquire() as c:
        foreign = await c.fetchval('SELECT secret FROM security_factors WHERE user_id=$1', s.user)
        await c.execute('UPDATE security_factors SET secret=$2 WHERE user_id=$1', s.other, foreign)
    await rejected(s.call('step_up', other_credential, otp(key, now), now, uid=s.other), 'security_unavailable')
    malformed = Security({'v1': b'bad'}, 'v1')
    await rejected(s.call('operator_authorize', credential, 'agent', now, svc=malformed), 'security_unavailable')
    rotated = Security({**s.keys, 'v2': Fernet.generate_key()}, 'v2')
    await s.call('step_up', credential, otp(key, now), now, svc=rotated)
    async with s.pool.acquire() as c:
        assert (await c.fetchval('SELECT secret FROM security_factors WHERE user_id=$1', s.user)).startswith('v2:')
    retired = Security(s.keys, 'v1')
    await rejected(s.call('step_up', credential, otp(key, now+timedelta(seconds=30)), now+timedelta(seconds=30), svc=retired), 'security_unavailable')


async def test_concurrent_recovery_and_disable_regenerate(security):
    s = security
    key, codes = await s.enabled()
    challenges = [(await s.call('apple_login', s.now))['challenge'] for _ in range(2)]
    results = await asyncio.gather(*(s.call('recover', ch, codes[0], s.now) for ch in challenges), return_exceptions=True)
    assert sum(isinstance(x, dict) for x in results) == 1
    assert sum(isinstance(x, SecurityError) for x in results) == 1
    pending = next(x for x in results if isinstance(x, dict))
    key = secret(pending)
    await s.call('confirm', pending['enrollmentToken'], otp(key, s.now), s.now)
    credential = await s.session()
    now = s.now+timedelta(seconds=30)
    await s.call('step_up', credential, otp(key, now), now)
    fresh = await s.call('regenerate_codes', credential, now)
    assert len(fresh['recoveryCodes']) == 10
    assert (await s.call('disable', credential, now))['reauthenticate']
    assert not (await s.call('status'))['enabled']
    assert (await s.call('apple_login', now)) == {'mfaRequired': False}


def test_independent_rfc_vector():
    key = base64.b32encode(b'12345678901234567890').decode()
    assert otp(key, datetime.fromtimestamp(59, timezone.utc)) == '287082'
