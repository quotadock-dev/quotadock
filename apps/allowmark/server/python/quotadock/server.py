"""Production entrypoint: configuration never supplies test keys or clocks."""
import asyncio
import json
import os
import re
import sys
from contextlib import asynccontextmanager

import h11
import uvicorn
from uvicorn.protocols.http.h11_impl import H11Protocol

from .app import create_app
from .runtime import close_pool, create_pool
from .subscriptions import load_apple_verifier
from .subscription_status import load_apple_subscription_status


class HeaderBoundConnection(h11.Connection):
    """Check each header block before parsing, including buffered next requests."""
    def next_event(self):
        if self.their_state is h11.IDLE:
            data = self.trailing_data[0]
            # Match h11's accepted CRLF/LF framing; subsequent bytes may be a body.
            end = re.search(b'\n\r?\n', data[:8193])
            if (end.end() if end else len(data)) > 8192:
                raise h11.RemoteProtocolError('Request headers too large')
        return super().next_event()


class BoundedHTTP(H11Protocol):
    """Bound headers and incomplete uploads without cancelling DB mutations."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.conn = HeaderBoundConnection(h11.SERVER, max_incomplete_event_size=8192)

    def connection_made(self, transport):
        super().connection_made(transport)
        self.header_timer = self.loop.call_later(10, transport.close)
        self.upload_timer = None

    def handle_events(self):
        previous = self.cycle
        super().handle_events()
        if self.cycle is not previous:
            self.header_timer.cancel()
            if self.upload_timer:
                self.upload_timer.cancel()
            self.upload_timer = self.loop.call_later(15, self.transport.close)
        if self.cycle and not self.cycle.more_body and self.upload_timer:
            self.upload_timer.cancel()

    def on_response_complete(self):
        if self.upload_timer:
            self.upload_timer.cancel()
        self.header_timer.cancel()
        self.header_timer = self.loop.call_later(10, self.transport.close)
        super().on_response_complete()

    def connection_lost(self, exc):
        self.header_timer.cancel()
        if self.upload_timer:
            self.upload_timer.cancel()
        super().connection_lost(exc)


def web_config_from_env(env):
    """Read only explicit deployment settings. Legal placeholders are not consent."""
    try:
        keys = json.loads(env.get('QUOTADOCK_PROVIDER_KEYS', '{}'))
    except (TypeError, ValueError):
        keys = None
    # Unknown operator/support/restore details keep public readiness closed.
    required = ('QUOTADOCK_OPERATOR_NAME', 'QUOTADOCK_SUPPORT_EMAIL',
                'QUOTADOCK_BACKUP_RESTORE_POLICY', 'QUOTADOCK_TERMS_VERSION')
    supplied = all(isinstance(env.get(k), str) and env[k].strip() and
                   not any(p in env[k].lower() for p in ('placeholder', 'example.', 'todo', 'tbd')) for k in required)
    legal = env.get('QUOTADOCK_WEB_LEGAL_READY') == '1' and supplied
    return {'origin': env.get('QUOTADOCK_WEB_ORIGIN', ''),
            'auth_secret': env.get('QUOTADOCK_AUTH_SECRET'),
            'terms_version': env.get('QUOTADOCK_TERMS_VERSION', ''),
            'legal_ready': legal,
            'custody_ready': legal and env.get('QUOTADOCK_WEB_CUSTODY_READY') == '1',
            'cli_ready': legal and env.get('QUOTADOCK_CLAUDE_CLI_READY') == '1',
            'provider_keys': keys, 'provider_current_key': env.get('QUOTADOCK_PROVIDER_CURRENT_KEY')}


def payment_config_from_env(env):
    """Test checkout only; this release cannot activate real-money sales."""
    return {'mode': env.get('QUOTADOCK_PAYMENT_MODE', 'not_enabled'),
            'client_key': env.get('QUOTADOCK_TOSS_CLIENT_KEY'),
            'secret_key': env.get('QUOTADOCK_TOSS_SECRET_KEY'),
            'security_key': env.get('QUOTADOCK_TOSS_SECURITY_KEY')}


async def production_app(env=None):
    env = os.environ if env is None else env
    if not env.get('DATABASE_URL') or env.get('NODE_TLS_REJECT_UNAUTHORIZED') == '0':
        raise ValueError('configuration')
    pool = await create_pool(env['DATABASE_URL'])
    try:
        apple = await load_apple_verifier(env)
        if apple:
            status = await load_apple_subscription_status(apple, env)
            apple = {**apple, 'current_status': status['resolve']} if status else None
        app = create_app(pool=pool, audience=env.get('APPLE_AUDIENCE'), pseudonym_key=env.get('PSEUDONYM_KEY'),
                         apple=apple, trusted_proxy=env.get('TRUSTED_PROXY_IP'),
                         notification_audience=env.get('APPLE_NOTIFICATION_AUDIENCE'),
                         web_config=web_config_from_env(env),
                         payment_config=payment_config_from_env(env))
        # Ensure startup detects an unusable DB, not just a lazily created pool.
        if not await app.state.readiness():
            raise RuntimeError('database')
    except BaseException:
        await close_pool(pool)
        raise

    @asynccontextmanager
    async def lifespan(_):
        payments = app.state.web.payments
        payments.start()
        try:
            yield
        finally:
            app.state.readiness.stopping = True
            await payments.stop()
            await close_pool(pool)
    app.router.lifespan_context = lifespan
    return app


class Server(uvicorn.Server):
    def handle_exit(self, sig, frame):
        # Repeated signals do not force-interrupt an ambiguous mutation.
        self.config.app.state.readiness.stopping = True
        if not self.should_exit:
            self.should_exit = True
            self._shutdown_timer = asyncio.get_running_loop().call_later(8, os._exit, 1)


async def main():
    try:
        app = await production_app()
        config = uvicorn.Config(app, host='0.0.0.0', port=int(os.environ.get('PORT', '3000')),
                                http=BoundedHTTP, ws='none', proxy_headers=False, server_header=False,
                                access_log=False, timeout_keep_alive=5, timeout_graceful_shutdown=6,
                                h11_max_incomplete_event_size=8192)
        await Server(config).serve()
    except Exception:
        sys.stderr.write('Server startup unavailable\n')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(asyncio.run(main()))
