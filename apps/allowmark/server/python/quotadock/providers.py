"""Read-only API-key inspection, never consumer subscription quota or inference.

Callers own custody, consent, authorization and per-user rate/concurrency limits.
Only this fixed catalog may receive a key. Returned DTOs contain no provider body,
model names, account identifiers or credential fragments. checkedAt is this read's
completion time, not an upstream measurement time or a claim of fresh quota.
"""
import asyncio
import json
import math
import re
from datetime import datetime, timezone
from decimal import Decimal

import httpx


PROVIDER_CATALOG = (
    {'id': 'openai', 'name': 'OpenAI API', 'metricsKind': 'none',
     'docsUrl': 'https://developers.openai.com/api/reference/resources/models/methods/list'},
    {'id': 'anthropic', 'name': 'Claude API', 'metricsKind': 'none',
     'docsUrl': 'https://platform.claude.com/docs/en/api/models/list'},
    {'id': 'xai', 'name': 'Grok API', 'metricsKind': 'none',
     'docsUrl': 'https://docs.x.ai/developers/rest-api-reference/inference/models'},
    {'id': 'gemini', 'name': 'Gemini API', 'metricsKind': 'none',
     'docsUrl': 'https://ai.google.dev/api/models#method:-models.list'},
    {'id': 'openrouter', 'name': 'OpenRouter', 'metricsKind': 'key_budget',
     'docsUrl': 'https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key'},
    {'id': 'deepseek', 'name': 'DeepSeek', 'metricsKind': 'balance',
     'docsUrl': 'https://api-docs.deepseek.com/api/get-user-balance'},
    {'id': 'mistral', 'name': 'Mistral API', 'metricsKind': 'none',
     'docsUrl': 'https://docs.mistral.ai/api/endpoint/models'},
    {'id': 'groq', 'name': 'Groq', 'metricsKind': 'none',
     'docsUrl': 'https://console.groq.com/docs/models'},
)
PROVIDER_IDS = frozenset(p['id'] for p in PROVIDER_CATALOG)
_URLS = {
    'openai': 'https://api.openai.com/v1/models',
    'anthropic': 'https://api.anthropic.com/v1/models',
    'xai': 'https://api.x.ai/v1/models',
    'gemini': 'https://generativelanguage.googleapis.com/v1beta/models',
    'openrouter': 'https://openrouter.ai/api/v1/key',
    'deepseek': 'https://api.deepseek.com/user/balance',
    'mistral': 'https://api.mistral.ai/v1/models',
    'groq': 'https://api.groq.com/openai/v1/models',
}
_BODY_LIMIT = 262144


def _members(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError('invalid_provider_response')
        result[key] = value
    return result


def _reject_constant(_):
    raise ValueError('invalid_provider_response')


def _amount(value, *, text=False, nonnegative=False):
    if text:
        if not isinstance(value, str) or not re.fullmatch(r'-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,12})?', value):
            raise ValueError('invalid_provider_response')
        value = float(Decimal(value))
    if type(value) not in (int, float) or not math.isfinite(value) or abs(value) > 1e15 or (nonnegative and value < 0):
        raise ValueError('invalid_provider_response')
    return value


def _parse(provider, body):
    if not isinstance(body, dict):
        raise ValueError('invalid_provider_response')
    if provider == 'openrouter':
        data = body.get('data')
        if not isinstance(data, dict) or not all(k in data for k in ('usage', 'limit', 'limit_remaining', 'limit_reset')):
            raise ValueError('invalid_provider_response')
        # These are the provider's key-specific credit units, not the account's
        # purchased balance. Never derive remaining from lifetime usage when the
        # key has a resetting budget; the provider supplies limit_remaining.
        used = _amount(data['usage'], nonnegative=True)
        limit = None if data['limit'] is None else _amount(data['limit'], nonnegative=True)
        remaining = None if data['limit_remaining'] is None else _amount(data['limit_remaining'])
        period = data['limit_reset']
        if period not in (None, 'daily', 'weekly', 'monthly') or (limit is None and remaining is not None):
            raise ValueError('invalid_provider_response')
        return None, [{'kind': 'key_budget', 'currency': 'USD', 'remaining': remaining,
                       'limit': limit, 'used': used, 'resetPeriod': period}]
    if provider == 'deepseek':
        rows = body.get('balance_infos')
        if type(body.get('is_available')) is not bool or not isinstance(rows, list) or not 1 <= len(rows) <= 2:
            raise ValueError('invalid_provider_response')
        seen, metrics = set(), []
        for row in rows:
            if not isinstance(row, dict) or row.get('currency') not in ('USD', 'CNY') or row['currency'] in seen:
                raise ValueError('invalid_provider_response')
            seen.add(row['currency'])
            metrics.append({'kind': 'balance', 'currency': row['currency'],
                            'remaining': _amount(row.get('total_balance'), text=True)})
        return None, metrics
    rows = body.get('models' if provider == 'gemini' else 'data')
    if not isinstance(rows, list) or len(rows) > 2048:
        raise ValueError('invalid_provider_response')
    field = 'name' if provider == 'gemini' else 'id'
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get(field), str) or not 1 <= len(row[field]) <= 256:
            raise ValueError('invalid_provider_response')
    # Some providers paginate. This is only the count in the inspected response,
    # not a complete account model inventory or evidence of inference permission.
    return len(rows), []


async def inspect_provider(provider, key, *, transport=None):
    """Inspect a caller-authorized API key with one bounded, non-billable GET.

    transport is an httpx transport seam for isolated tests, never a user option.
    Cancellation propagates so the owning connection lease can be invalidated.
    HTTP failures are deliberately classified without reading their bodies.
    """
    if not isinstance(provider, str) or provider not in PROVIDER_IDS:
        raise ValueError('invalid_provider')
    if not isinstance(key, str) or not re.fullmatch(r'[!-~]{8,4096}', key, re.ASCII):
        raise ValueError('invalid_key_format')
    headers = {'Accept': 'application/json', 'Accept-Encoding': 'identity'}
    if provider == 'anthropic':
        headers.update({'x-api-key': key, 'anthropic-version': '2026-10-21'})
    elif provider == 'gemini':
        headers['x-goog-api-key'] = key
    else:
        headers['Authorization'] = 'Bearer ' + key
    status, model_count, metrics_state, metrics = 'unavailable', None, 'unavailable', []
    try:
        async with asyncio.timeout(8):
            async with httpx.AsyncClient(transport=transport, timeout=httpx.Timeout(3, connect=3),
                                         follow_redirects=False, trust_env=False, limits=httpx.Limits(max_connections=1)) as client:
                async with client.stream('GET', _URLS[provider], headers=headers) as response:
                    if response.status_code != 200:
                        status = {401: 'invalid_key', 403: 'permission_denied', 429: 'rate_limited'}.get(response.status_code, 'unavailable')
                    else:
                        content_type = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
                        encoding = response.headers.get('content-encoding', 'identity').strip().lower()
                        # Reject compressed streams before decompression, so a
                        # tiny compressed body cannot evade the memory bound.
                        if content_type != 'application/json' or encoding != 'identity':
                            raise ValueError('invalid_provider_response')
                        chunks, size = [], 0
                        async for chunk in response.aiter_bytes(chunk_size=16384):
                            size += len(chunk)
                            if size > _BODY_LIMIT:
                                raise ValueError('invalid_provider_response')
                            chunks.append(chunk)
                        body = json.loads(b''.join(chunks).decode('utf-8'), object_pairs_hook=_members,
                                          parse_constant=_reject_constant)
                        model_count, metrics = _parse(provider, body)
                        status = 'ready'
                        metrics_state = 'available' if metrics else 'not_exposed'
    except (httpx.HTTPError, TimeoutError, ValueError, TypeError, OverflowError, RecursionError):
        status, model_count, metrics_state, metrics = 'unavailable', None, 'unavailable', []
    return {'provider': provider, 'status': status,
            'checkedAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
            'modelCount': model_count, 'metricsState': metrics_state, 'metrics': metrics}
