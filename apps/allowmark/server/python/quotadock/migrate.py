"""Explicit, idempotent schema setup; not run during server/worker startup."""
import asyncio
import os
from pathlib import Path
import re
import sys

import asyncpg


async def migrate(url, password=None, schema_root=None):
    if password is not None and not re.fullmatch(r'[a-f0-9]{64}', password):
        raise ValueError('application credential')
    root = Path(schema_root) if schema_root else Path(__file__).resolve().parents[2]
    connection = await asyncpg.connect(url, timeout=5, command_timeout=30,
                                       server_settings={'statement_timeout': '30000'})
    try:
        async with connection.transaction():
            await connection.execute('SELECT pg_advisory_xact_lock(734642101)')
            for file in ('schema.sql', 'subscriptions.sql', 'support.sql', 'security.sql', 'payments.sql'):
                await connection.execute((root / file).read_text())
            if password:
                if not await connection.fetchval("SELECT 1 FROM pg_roles WHERE rolname='quotadock_app'"):
                    await connection.execute('CREATE ROLE quotadock_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS')
                await connection.execute(f"ALTER ROLE quotadock_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '{password}'")
                await connection.execute('GRANT USAGE ON SCHEMA public TO quotadock_app')
                await connection.execute('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO quotadock_app')
                await connection.execute('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO quotadock_app')
    finally:
        await connection.close(timeout=3)


async def main():
    try:
        await migrate(os.environ['DATABASE_URL'], os.environ.get('APP_DB_PASSWORD'))
        return 0
    except Exception:
        sys.stderr.write('Schema initialization failed\n')
        return 1


if __name__ == '__main__':
    raise SystemExit(asyncio.run(main()))
