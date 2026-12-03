"""Bounded PostgreSQL operations; never retry a statement or ambiguous COMMIT."""
import asyncio
import json
from contextlib import asynccontextmanager

import asyncpg

SHUTDOWN_SECONDS = 8
DATABASE_SETTINGS = {'statement_timeout': '2000', 'lock_timeout': '2000'}


async def initialize(connection):
    for name in ('json', 'jsonb'):
        await connection.set_type_codec(name, schema='pg_catalog', encoder=json.dumps, decoder=json.loads, format='text')


async def create_pool(url, max_size=10):
    return await asyncpg.create_pool(url, min_size=0, max_size=max_size, timeout=1,
                                    command_timeout=3, server_settings=DATABASE_SETTINGS, init=initialize)


@asynccontextmanager
async def acquire(pool, timeout=3):
    connection = await pool.acquire(timeout=timeout)
    try:
        yield connection
    finally:
        await pool.release(connection, timeout=timeout)


@asynccontextmanager
async def transaction(pool):
    async with acquire(pool) as connection:
        await connection.execute('BEGIN', timeout=3)
        try:
            yield connection
        except BaseException:
            try:
                await connection.execute('ROLLBACK', timeout=3)
            except BaseException:
                connection.terminate()
            raise
        else:
            # Unknown outcomes are not retried, nor rolled back on a new connection.
            try:
                await connection.execute('COMMIT', timeout=3)
            except BaseException:
                connection.terminate()
                raise


class Readiness:
    def __init__(self, pool):
        self.pool = pool
        self.stopping = False
        self.pending = None

    async def _probe(self):
        try:
            async with asyncio.timeout(1):
                async with acquire(self.pool, 1) as connection:
                    await connection.fetchval('SELECT 1', timeout=1)
            return not self.stopping
        except Exception:
            return False

    async def __call__(self):
        if self.stopping:
            return False
        if self.pending is None or self.pending.done():
            self.pending = asyncio.create_task(self._probe())
        return await asyncio.shield(self.pending)


async def close_pool(pool):
    try:
        async with asyncio.timeout(SHUTDOWN_SECONDS):
            await pool.close()
    except TimeoutError:
        pool.terminate()
