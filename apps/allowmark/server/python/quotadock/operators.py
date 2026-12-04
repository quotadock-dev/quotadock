"""Offline initial bootstrap and transaction-owned administrator role management.

Run: python -m quotadock.operators bootstrap USER_UUID --database-url URL
Requires applied security.sql and support.sql, plus the configured MFA keys.
No email lookup, user creation, factor reset, or HTTP entry point.
"""
import argparse
import asyncio
import os
from uuid import UUID

import asyncpg

from .security import Security, fail


# All future offline role management must share this transaction lock.
OPERATOR_LOCK = 0x51444F504552


async def management_lock(c):
    """Acquire FIRST in the caller transaction, BEFORE owned() or any row lock.

    All operator mutations (including bootstrap) use this exclusive lock. HTTP
    integration: transaction -> management_lock -> owned -> set_operator -> commit.
    Never enter management from a transaction already holding user/ticket locks:
    opposite-actor requests otherwise deadlock while locking each other's users.
    Roll back the entire transaction on any failure; do not catch and commit.
    """
    if not c.is_in_transaction():
        raise RuntimeError('operator management requires caller transaction')
    await c.execute('SELECT pg_advisory_xact_lock($1)', OPERATOR_LOCK)


async def set_operator(c, actor_id, credential_hash, target_id, role, enabled,
                       expected_version, now, security):
    """Admin-only PUT service; management_lock MUST precede caller's owned().

    expected_version=0 means no existing operator; existing rows start at 1.
    Returns only userId, role, enabled, version. No-op PUTs preserve version and
    credentials; every actual change revokes target credentials atomically.
    SecurityError status/code are suitable for the HTTP boundary.
    """
    if not c.is_in_transaction():
        raise RuntimeError('operator management requires caller transaction')
    actor_id, target_id = UUID(str(actor_id)), UUID(str(target_id))
    if role not in ('agent', 'manager', 'admin') or type(enabled) is not bool or type(expected_version) is not int or expected_version < 0:
        fail('invalid_request', 400)
    await management_lock(c)
    await security.operator_authorize(c, actor_id, credential_hash, 'admin', now)
    f = await security.locked(c, actor_id)
    await security.strong(c, actor_id, credential_hash, now, f, fresh_apple=True)
    return await _mutate_operator(c, actor_id, target_id, role, enabled, expected_version, now, security)


async def set_operator_web_authorized(c, actor_id, target_id, role, enabled,
                                      expected_version, now, security):
    """Trusted web service entry, NOT a credential-authentication substitute.

    Caller owns transaction, management_lock FIRST, actor row lock, confirmed
    active MFA and session-bound recent web password+MFA proof until commit.
    Native callers MUST continue to use set_operator (fresh Apple required).
    """
    if not c.is_in_transaction():
        raise RuntimeError('operator management requires caller transaction')
    actor_id, target_id = UUID(str(actor_id)), UUID(str(target_id))
    if role not in ('agent', 'manager', 'admin') or type(enabled) is not bool or type(expected_version) is not int or expected_version < 0:
        fail('invalid_request', 400)
    actor = await c.fetchrow('SELECT role,enabled FROM support_operators WHERE user_id=$1 FOR UPDATE', actor_id)
    if not actor or not actor['enabled'] or actor['role'] != 'admin':
        fail('forbidden', 403)
    return await _mutate_operator(c, actor_id, target_id, role, enabled, expected_version, now, security)


async def _mutate_operator(c, actor_id, target_id, role, enabled, expected_version, now, security):
    if actor_id == target_id:
        fail('self_operator_change_forbidden', 403)
    target = await c.fetchrow('SELECT id,disabled FROM users WHERE id=$1 FOR UPDATE', target_id)
    if not target:
        fail('operator_target_not_found', 404)
    old = await c.fetchrow('SELECT * FROM support_operators WHERE user_id=$1 FOR UPDATE', target_id)
    if expected_version != (old['version'] if old else 0):
        fail('operator_version_conflict', 409)
    if old and old['enabled'] and old['role'] == 'admin' and (not enabled or role != 'admin'):
        if not await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators o JOIN users u ON u.id=o.user_id WHERE o.enabled AND o.role='admin' AND NOT u.disabled AND o.user_id<>$1)", target_id):
            fail('last_admin_required', 409)
    if enabled:
        if target['disabled']:
            fail('operator_target_disabled', 409)
        f = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1 FOR UPDATE', target_id)
        if not f or not f['secret'] or f['replacement'] or f['last_counter'] < 0:
            fail('operator_mfa_required', 409)
        security.open(target_id, 'active:'+str(f['generation']), f['secret'])
    if old and old['role'] == role and old['enabled'] == enabled:
        return {'userId': str(target_id), 'role': role, 'enabled': enabled, 'version': old['version']}
    version = await c.fetchval('INSERT INTO support_operators(user_id,role,enabled) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET role=EXCLUDED.role,enabled=EXCLUDED.enabled,version=support_operators.version+1 RETURNING version', target_id, role, enabled)
    if not enabled:
        await c.execute('UPDATE support_tickets SET assignee_id=NULL,updated_at=$2 WHERE assignee_id=$1', target_id, now)
    await security.revoke(c, target_id)
    await c.execute("INSERT INTO support_operator_audit(user_id,actor_id,action,role,enabled,version,created_at) VALUES($1,$2,'set',$3,$4,$5,$6)", target_id, actor_id, role, enabled, version, now)
    return {'userId': str(target_id), 'role': role, 'enabled': enabled, 'version': version}


async def bootstrap(c, user_id, security):
    if not c.is_in_transaction():
        raise RuntimeError('bootstrap requires caller transaction')
    user_id = UUID(str(user_id))
    await c.execute('SELECT pg_advisory_xact_lock($1)', OPERATOR_LOCK)
    if await c.fetchval("SELECT EXISTS(SELECT 1 FROM support_operators WHERE enabled AND role='admin')"):
        raise ValueError('an enabled admin already exists')
    target = await c.fetchrow('SELECT id,disabled FROM users WHERE id=$1 FOR UPDATE', user_id)
    if not target:
        raise ValueError('unknown user UUID')
    if target['disabled']:
        raise ValueError('disabled user cannot be an operator')
    f = await c.fetchrow('SELECT * FROM security_factors WHERE user_id=$1 FOR UPDATE', user_id)
    if not f or not f['secret'] or f['replacement'] or f['last_counter'] < 0:
        raise ValueError('confirmed non-replacement TOTP required')
    security.open(user_id, 'active:'+str(f['generation']), f['secret'])
    await c.execute("INSERT INTO support_operators(user_id,role,enabled) VALUES($1,'admin',true) ON CONFLICT(user_id) DO UPDATE SET role='admin',enabled=true,version=support_operators.version+1", user_id)
    await security.revoke(c, user_id)
    await c.execute("INSERT INTO support_operator_audit(user_id,action) VALUES($1,'bootstrap')", user_id)


async def run(args):
    c = await asyncpg.connect(args.database_url)
    try:
        async with c.transaction():
            await bootstrap(c, args.user_id, Security())
    finally:
        await c.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['bootstrap'])
    parser.add_argument('user_id', type=UUID)
    parser.add_argument('--database-url', default=os.environ.get('DATABASE_URL'))
    args = parser.parse_args()
    if not args.database_url:
        parser.error('--database-url or DATABASE_URL required')
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
