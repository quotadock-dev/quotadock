import asyncio
from datetime import datetime, timezone, timedelta
from pathlib import Path
from uuid import uuid4

import pyotp
import pytest
from cryptography.fernet import Fernet

from test_http import db
from quotadock.operators import bootstrap, management_lock, set_operator
from quotadock.security import Security, SecurityError


async def test_offline_bootstrap_requires_confirmed_factor_and_serializes(db):
    pool, _ = db
    security = Security({'test': Fernet.generate_key().decode()}, 'test')
    uid = uuid4()
    now = datetime.now(timezone.utc)
    async with pool.acquire() as c:
        for name in ('support.sql', 'security.sql'):
            await c.execute((Path(__file__).parents[2] / name).read_text())
        await c.execute("INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,'{}')", uid, str(uid))
    async def attempt(user=uid):
        async with pool.acquire() as c, c.transaction():
            await bootstrap(c, user, security)
    with pytest.raises(ValueError, match='unknown user'):
        await attempt(uuid4())
    with pytest.raises(ValueError, match='confirmed'):
        await attempt()
    async with pool.acquire() as c, c.transaction():
        await security.locked(c, uid)
        grant = await security.begin(c, uid, now)
    with pytest.raises(ValueError, match='confirmed'):
        await attempt()
    secret = grant['otpauthUri'].split('secret=')[1].split('&')[0]
    async with pool.acquire() as c, c.transaction():
        await security.confirm(c, uid, grant['enrollmentToken'], pyotp.TOTP(secret).at(now), now)
    await pool.execute('UPDATE security_factors SET replacement=true WHERE user_id=$1', uid)
    with pytest.raises(ValueError, match='confirmed'):
        await attempt()
    await pool.execute('UPDATE security_factors SET replacement=false WHERE user_id=$1', uid)
    # Audit failure must roll back the role as well.
    await pool.execute("ALTER TABLE support_operator_audit ADD CONSTRAINT deny CHECK(action!='bootstrap')")
    with pytest.raises(Exception, match='deny'):
        await attempt()
    assert await pool.fetchval('SELECT count(*) FROM support_operators') == 0
    await pool.execute('ALTER TABLE support_operator_audit DROP CONSTRAINT deny')
    outcomes = await asyncio.gather(attempt(), attempt(), return_exceptions=True)
    assert sum(x is None for x in outcomes) == 1
    assert sum(isinstance(x, ValueError) for x in outcomes) == 1
    assert await pool.fetchval("SELECT count(*) FROM support_operators WHERE enabled AND role='admin'") == 1
    assert await pool.fetchval('SELECT count(*) FROM support_operator_audit') == 1


async def test_admin_management_atomic_versioned_and_strong(db):
    pool, _ = db
    security = Security({'test': Fernet.generate_key().decode()}, 'test')
    actor, target = uuid4(), uuid4()
    now = datetime.now(timezone.utc)
    credential = 'a' * 64
    async with pool.acquire() as c:
        for name in ('support.sql', 'security.sql', 'support.sql'):
            await c.execute((Path(__file__).parents[2] / name).read_text())
        for uid in (actor, target):
            await c.execute("INSERT INTO users(id,apple_hash,consent) VALUES($1,$2,'{}')", uid, str(uid))
            generation = uuid4()
            await c.execute('INSERT INTO security_factors(user_id,generation,secret,last_counter) VALUES($1,$2,$3,1)', uid, generation, security.seal(uid, 'active:'+str(generation), pyotp.random_base32()))
        async with c.transaction():
            await bootstrap(c, actor, security)
        family = uuid4()
        await c.execute('INSERT INTO session_families VALUES($1,$2,$3)', family, actor, now+timedelta(hours=1))
        await c.execute('INSERT INTO sessions VALUES($1,$2,$3,$4)', credential, actor, now+timedelta(hours=1), family)
        await c.execute('INSERT INTO security_apple_families VALUES($1,$2,$3)', family, actor, now)
        generation = await c.fetchval('SELECT generation FROM security_factors WHERE user_id=$1', actor)
        await c.execute('INSERT INTO security_assurance VALUES($1,$2,$3,$4,$5)', credential, actor, generation, now, now+timedelta(minutes=5))

    async def put(role='agent', enabled=True, version=0, user=target, when=now, token=credential):
        async with pool.acquire() as c, c.transaction():
            await management_lock(c)  # BEFORE the owned() user lock
            await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', actor)
            return await set_operator(c, actor, token, user, role, enabled, version, when, security)

    for kwargs, code in [({'user': actor}, 'self_operator_change_forbidden'),
                         ({'token': 'b'*64}, 'invalid_security_proof'),
                         ({'when': now+timedelta(minutes=5)}, 'step_up_required')]:
        with pytest.raises(SecurityError, match=code):
            await put(**kwargs)
    await pool.execute('UPDATE security_factors SET replacement=true WHERE user_id=$1', target)
    with pytest.raises(SecurityError, match='operator_mfa_required'):
        await put()
    await pool.execute('UPDATE security_factors SET replacement=false WHERE user_id=$1', target)
    result = await put()
    assert result == {'userId': str(target), 'role': 'agent', 'enabled': True, 'version': 1}
    await pool.execute('UPDATE security_apple_families SET authenticated_at=$1', now-timedelta(minutes=5))
    with pytest.raises(SecurityError, match='apple_reauthentication_required'):
        await put(version=1)
    await pool.execute('UPDATE security_apple_families SET authenticated_at=$1', now)
    with pytest.raises(SecurityError, match='operator_version_conflict'):
        await put()
    assert await put(version=1) == result
    await pool.execute('INSERT INTO sessions(hash,user_id,expires_at) VALUES($1,$2,$3)', 'target', target, now+timedelta(hours=1))
    ticket = uuid4()
    await pool.execute("INSERT INTO support_tickets VALUES($1,$2,$2,'subject','category','open',$3,$3)", ticket, target, now)
    await pool.execute("ALTER TABLE support_operator_audit ADD CONSTRAINT deny_set CHECK(action!='set') NOT VALID")
    with pytest.raises(Exception, match='deny_set'):
        await put(enabled=False, version=1)
    assert await pool.fetchval('SELECT assignee_id FROM support_tickets WHERE id=$1', ticket) == target
    assert await pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', target) == 1
    await pool.execute('ALTER TABLE support_operator_audit DROP CONSTRAINT deny_set')
    outcomes = await asyncio.gather(put(enabled=False, version=1), put(role='manager', version=1), return_exceptions=True)
    assert sum(isinstance(x, dict) for x in outcomes) == 1
    assert sum(isinstance(x, SecurityError) for x in outcomes) == 1
    current = await pool.fetchrow('SELECT * FROM support_operators WHERE user_id=$1', target)
    await put(enabled=False, version=current['version'])
    assert await pool.fetchval('SELECT assignee_id FROM support_tickets WHERE id=$1', ticket) is None
    assert await pool.fetchval('SELECT count(*) FROM sessions WHERE user_id=$1', target) == 0
    assert await pool.fetchval("SELECT count(*) FROM support_operators WHERE enabled AND role='admin'") == 1
    # A non-admin cannot use the management service, even with strong assurance.
    await pool.execute("UPDATE support_operators SET role='manager' WHERE user_id=$1", actor)
    with pytest.raises(SecurityError, match='forbidden'):
        await put(version=2)
