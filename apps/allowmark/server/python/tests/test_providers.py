"""Public inspector contracts, using dummy keys and an in-memory HTTP transport."""
import asyncio
import json
from datetime import datetime, timezone

import httpx
import pytest

from quotadock.providers import PROVIDER_CATALOG, PROVIDER_IDS, inspect_provider


KEY = 'test-only-secret-never-real'


async def inspect(provider='openai', body=None, status=200, **response_kwargs):
    async def handle(request):
        return httpx.Response(status, json=body, **response_kwargs)
    return await inspect_provider(provider, KEY, transport=httpx.MockTransport(handle))


@pytest.mark.parametrize('provider,host,path,header', [
    ('openai', 'api.openai.com', '/v1/models', 'authorization'),
    ('anthropic', 'api.anthropic.com', '/v1/models', 'x-api-key'),
    ('xai', 'api.x.ai', '/v1/models', 'authorization'),
    ('gemini', 'generativelanguage.googleapis.com', '/v1beta/models', 'x-goog-api-key'),
    ('mistral', 'api.mistral.ai', '/v1/models', 'authorization'),
    ('groq', 'api.groq.com', '/openai/v1/models', 'authorization'),
])
async def test_model_reads_are_fixed_authenticated_gets_not_subscription_quota(provider, host, path, header):
    async def handle(request):
        assert (request.method, request.url.scheme, request.url.host, request.url.path) == ('GET', 'https', host, path)
        assert not request.url.query and not request.content
        assert request.headers[header] == ('Bearer ' + KEY if header == 'authorization' else KEY)
        assert request.headers['accept-encoding'] == 'identity'
        if provider == 'anthropic':
            assert request.headers['anthropic-version'] == '2026-10-21'
        field = 'name' if provider == 'gemini' else 'id'
        return httpx.Response(200, json={'models' if provider == 'gemini' else 'data': [
            {field: 'private-model-a'}, {field: 'private-model-b'}], 'next_page_token': 'private-page'})
    before = datetime.now(timezone.utc)
    result = await inspect_provider(provider, KEY, transport=httpx.MockTransport(handle))
    assert result == {'provider': provider, 'status': 'ready', 'checkedAt': result['checkedAt'],
                      'modelCount': 2, 'metricsState': 'not_exposed', 'metrics': []}
    assert before.replace(microsecond=0) <= datetime.fromisoformat(result['checkedAt'].replace('Z', '+00:00')) <= datetime.now(timezone.utc)
    assert not any(value in json.dumps(result) for value in (KEY, 'private-model', 'private-page'))


async def test_openrouter_budget_uses_reported_remaining_not_lifetime_subtraction():
    result = await inspect('openrouter', {'data': {'usage': 103.25, 'limit': 10,
                           'limit_remaining': 0, 'limit_reset': 'weekly', 'label': 'private'}})
    assert result['status'] == 'ready'
    assert result['modelCount'] is None
    assert result['metricsState'] == 'available'
    assert result['metrics'] == [{'kind': 'key_budget', 'currency': 'USD', 'remaining': 0,
                                 'limit': 10, 'used': 103.25, 'resetPeriod': 'weekly'}]
    unlimited = await inspect('openrouter', {'data': {'usage': 4.75, 'limit': None,
                              'limit_remaining': None, 'limit_reset': None}})
    assert unlimited['metrics'][0]['remaining'] is None
    assert unlimited['metrics'][0]['limit'] is None


async def test_deepseek_independent_currencies_negative_and_zero_are_not_synthetic_windows():
    result = await inspect('deepseek', {'is_available': False, 'balance_infos': [
        {'currency': 'CNY', 'total_balance': '-0.25', 'topped_up_balance': '99'},
        {'currency': 'USD', 'total_balance': '0', 'granted_balance': '31'}]})
    assert result['status'] == 'ready'
    assert result['metrics'] == [{'kind': 'balance', 'currency': 'CNY', 'remaining': -0.25},
                                 {'kind': 'balance', 'currency': 'USD', 'remaining': 0}]


@pytest.mark.parametrize('provider,url,body', [
    ('openrouter', 'https://openrouter.ai/api/v1/key', {'data': {
        'usage': 2.5, 'limit': 6, 'limit_remaining': 1.25, 'limit_reset': 'monthly'}}),
    ('deepseek', 'https://api.deepseek.com/user/balance', {'is_available': True,
        'balance_infos': [{'currency': 'USD', 'total_balance': '4.75'}]}),
])
async def test_financial_reads_are_fixed_authenticated_gets(provider, url, body):
    async def handle(request):
        assert (request.method, str(request.url)) == ('GET', url)
        assert request.headers['authorization'] == 'Bearer ' + KEY
        assert not request.content
        return httpx.Response(200, json=body)
    result = await inspect_provider(provider, KEY, transport=httpx.MockTransport(handle))
    assert result['status'] == 'ready' and result['metricsState'] == 'available'


@pytest.mark.parametrize('status,expected', [(401, 'invalid_key'), (403, 'permission_denied'),
    (429, 'rate_limited'), (500, 'unavailable'), (302, 'unavailable')])
async def test_http_failures_do_not_echo_body_or_follow_redirect(status, expected, caplog):
    calls = []
    async def handle(request):
        calls.append(request.url)
        return httpx.Response(status, content=KEY.encode(), headers={'location': 'https://attacker.invalid/'})
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(handle))
    assert len(calls) == 1
    assert result['status'] == expected
    assert result['metricsState'] == 'unavailable' and result['metrics'] == []
    assert KEY not in json.dumps(result) + caplog.text


@pytest.mark.parametrize('provider,body', [
    ('openai', {'data': 'not-a-list'}), ('openai', {'data': [{'id': 12}]}),
    ('openai', {'data': [{'id': 'x'}] * 2049}),
    ('openrouter', {'data': {'usage': True, 'limit': 10, 'limit_remaining': 3, 'limit_reset': None}}),
    ('openrouter', {'data': {'usage': 2, 'limit': None, 'limit_remaining': 3, 'limit_reset': None}}),
    ('openrouter', {'data': {'usage': 2, 'limit': 5, 'limit_remaining': 3, 'limit_reset': 'yearly'}}),
    ('deepseek', {'is_available': True, 'balance_infos': [{'currency': 'EUR', 'total_balance': '2'}]}),
    ('deepseek', {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': 'nan'}]}),
    ('deepseek', {'is_available': True, 'balance_infos': [{'currency': 'USD', 'total_balance': '1e9'}]}),
    ('deepseek', {'is_available': True, 'balance_infos': [
        {'currency': 'USD', 'total_balance': '1'}, {'currency': 'USD', 'total_balance': '2'}]}),
])
async def test_invalid_provider_shapes_fail_closed(provider, body):
    result = await inspect(provider, body)
    assert result['status'] == 'unavailable'
    assert result['modelCount'] is None and result['metrics'] == []


@pytest.mark.parametrize('body', [b'{"data":[],"data":[{"id":"duplicate"}]}',
    b'{"data":[],"other":NaN}', b'{"data":[]}' + b' ' * 262144,
    b'[' * 1100 + b'0' + b']' * 1100, b'\xff'])
async def test_bounded_strict_json(body):
    async def handle(request):
        return httpx.Response(200, content=body, headers={'content-type': 'application/json'})
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(handle))
    assert result['status'] == 'unavailable' and result['metrics'] == []


async def test_compressed_reply_is_rejected_without_consuming_stream():
    class Unreadable(httpx.AsyncByteStream):
        async def __aiter__(self):
            raise AssertionError('compressed body must not be consumed')
            yield b''
    async def handle(request):
        return httpx.Response(200, stream=Unreadable(), headers={
            'content-type': 'application/json', 'content-encoding': 'gzip'})
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(handle))
    assert result['status'] == 'unavailable'


@pytest.mark.parametrize('status', [401, 403, 429, 503])
async def test_error_stream_is_closed_without_reading_diagnostics(status):
    class ErrorStream(httpx.AsyncByteStream):
        closed = False
        async def __aiter__(self):
            raise AssertionError('upstream error body must not be consumed')
            yield b''
        async def aclose(self):
            self.closed = True
    stream = ErrorStream()
    async def handle(request):
        return httpx.Response(status, stream=stream)
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(handle))
    assert result['status'] != 'ready' and stream.closed


@pytest.mark.parametrize('extra,expected', [(0, 'ready'), (1, 'unavailable')])
async def test_streamed_body_size_boundary_closes_response(extra, expected):
    class BodyStream(httpx.AsyncByteStream):
        closed = False
        async def __aiter__(self):
            payload = b'{"data":[]}'
            yield payload
            for _ in range(16):
                yield b' ' * 16000
            yield b' ' * (256 * 1024 - len(payload) - 16 * 16000 + extra)
        async def aclose(self):
            self.closed = True
    stream = BodyStream()
    async def handle(request):
        return httpx.Response(200, stream=stream, headers={'content-type': 'application/json'})
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(handle))
    assert result['status'] == expected and stream.closed
    assert result['modelCount'] == (0 if extra == 0 else None)


@pytest.mark.parametrize('cancel', [True, False])
async def test_active_stream_cancellation_and_real_deadline_close_response(cancel):
    started = asyncio.Event()
    class WaitingStream(httpx.AsyncByteStream):
        closed = False
        async def __aiter__(self):
            started.set()
            await asyncio.Event().wait()
            yield b''
        async def aclose(self):
            self.closed = True
    stream = WaitingStream()
    async def handle(request):
        return httpx.Response(200, stream=stream, headers={'content-type': 'application/json'})
    task = asyncio.create_task(inspect_provider('openai', KEY, transport=httpx.MockTransport(handle)))
    await asyncio.wait_for(started.wait(), 2)
    if cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        result = await asyncio.wait_for(task, 9)
        assert result['status'] == 'unavailable' and result['metrics'] == []
    assert stream.closed


async def test_transport_timeout_and_cancellation_are_distinct():
    async def timeout(request):
        raise httpx.ReadTimeout(KEY)
    result = await inspect_provider('openai', KEY, transport=httpx.MockTransport(timeout))
    assert result['status'] == 'unavailable' and KEY not in json.dumps(result)
    async def cancel(request):
        raise asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        await inspect_provider('openai', KEY, transport=httpx.MockTransport(cancel))


@pytest.mark.parametrize('provider,key', [('https://attacker.invalid', KEY),
    ('openai', 'bad\r\nkey'), ('openai', 'x' * 4097), ('openai', 'short'), ('openai', 123)])
async def test_bad_inputs_never_reach_transport(provider, key):
    async def forbidden(request):
        raise AssertionError('invalid input must not initiate a request')
    with pytest.raises(ValueError):
        await inspect_provider(provider, key, transport=httpx.MockTransport(forbidden))


def test_catalog_is_small_explicit_and_uses_official_docs():
    assert PROVIDER_IDS == {'openai', 'anthropic', 'xai', 'gemini', 'openrouter', 'deepseek', 'mistral', 'groq'}
    assert len(PROVIDER_CATALOG) == 8
    assert all(row['docsUrl'].startswith('https://') for row in PROVIDER_CATALOG)
