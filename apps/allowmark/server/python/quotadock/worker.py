"""Maintenance only; never collect providers or alter successful counters."""
import asyncio
import os
import signal
import sys
import time

from .app import at
from .runtime import acquire, close_pool, create_pool

STATEMENTS = (
    "UPDATE jobs SET status='expired' WHERE status='pending' AND expires_at<=$1",
    'UPDATE live_sessions SET stopped=true WHERE NOT stopped AND deadline<=$1',
    "UPDATE jobs SET status='expired' WHERE status='pending' AND live_session_id IN (SELECT id FROM live_sessions WHERE stopped)",
    "DELETE FROM jobs WHERE created_at<$1::timestamptz-interval '90 days'",
    "DELETE FROM quota_history WHERE observed_at<$1::timestamptz-interval '168 hours'",
    "DELETE FROM live_sessions WHERE stopped AND created_at<$1::timestamptz-interval '90 days'",
    "DELETE FROM daily_usage WHERE day<($1::timestamptz AT TIME ZONE 'Asia/Seoul')::date-90",
    "DELETE FROM apple_notifications WHERE signed_at<$1::timestamptz-interval '90 days'",
    'DELETE FROM security_apple_notifications WHERE expires_at<=$1',
    'DELETE FROM session_families WHERE expires_at<=$1',
    'DELETE FROM sessions WHERE expires_at<=$1',
    'DELETE FROM challenges WHERE expires_at<=$1',
    'DELETE FROM security_login_challenges WHERE expires_at<=$1',
    'DELETE FROM web_login_challenges WHERE expires_at<=$1',
    'DELETE FROM web_cli_connections WHERE expires_at<=$1',
    'DELETE FROM security_assurance WHERE expires_at<=$1',
    "DELETE FROM web_proofs WHERE verified_at<=$1::timestamptz-interval '5 minutes'",
    # Recheck the current deadline atomically, including after a concurrent reset.
    # Keep active MFA material and the recovery-required replacement restriction.
    'UPDATE security_factors SET pending=NULL,pending_id=NULL,pending_at=NULL,pending_until=NULL WHERE pending_until<=$1',
    "DELETE FROM security_audit WHERE created_at<=$1::timestamptz-interval '90 days'",
    "DELETE FROM support_audit WHERE created_at<=$1::timestamptz-interval '90 days'",
    "DELETE FROM support_operator_audit WHERE created_at<=$1::timestamptz-interval '90 days'",
    "DELETE FROM web_admin_audit WHERE created_at<=$1::timestamptz-interval '90 days'",
    'DELETE FROM collector_pairs WHERE expires_at<=$1',
    'DELETE FROM collectors WHERE expires_at<=$1',
    "DELETE FROM rate_limits WHERE start_at<$1::timestamptz-interval '1 day'",
)


async def maintain(pool, now=None, stopping=lambda: False):
    now = time.time_ns() // 1_000_000 if now is None else now
    for statement in STATEMENTS:
        if stopping():
            break
        async with acquire(pool) as connection:
            await connection.execute(statement, *([at(now)] if '$1' in statement else []))


async def main():
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    def request_stop():
        if not stop.is_set():
            stop.set()
            loop.call_later(8, os._exit, 1)
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, request_stop)
    pool = None
    try:
        pool = await create_pool(os.environ['DATABASE_URL'], max_size=1)
        while not stop.is_set():
            try:
                await maintain(pool, stopping=stop.is_set)
            except Exception:
                sys.stderr.write('Maintenance unavailable\n')
            if not stop.is_set():
                try:
                    await asyncio.wait_for(stop.wait(), 30)
                except TimeoutError:
                    pass
    except Exception:
        sys.stderr.write('Maintenance startup unavailable\n')
        return 1
    finally:
        if pool:
            await close_pool(pool)
    return 0


if __name__ == '__main__':
    raise SystemExit(asyncio.run(main()))
