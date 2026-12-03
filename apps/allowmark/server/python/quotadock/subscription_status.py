"""Current Apple chain authorization; historical receipts are never authority."""
import asyncio
import os
import re
import time

from .subscriptions import (DaemonWorkers, Subscriptions, decimal, millis, plain,
                            read_secure, valid_uuid)

ORIGINS = {'Sandbox': 'https://api.storekit-sandbox.apple.com',
           'Production': 'https://api.storekit.apple.com'}


def unavailable():
    return {'outcome': 'unavailable', 'grant': False}


def fail():
    raise ValueError('subscription_status_unavailable')


async def status_transport(environment, method, url, params, headers, json, data, *, transport=None, timeout=5):
    """SDK request seam: one official GET, total deadline, bounded streamed body.

    The optional transport is a factory-test seam, never environment selected.
    A fresh client means no persisted cookies or cross-event-loop connections.
    """
    import httpx
    origin = ORIGINS.get(environment)
    if (origin is None or method != 'GET' or params not in ({}, None) or json is not None or data is not None or
            not isinstance(url, str) or not re.fullmatch(re.escape(origin) + r'/inApps/v1/subscriptions/[0-9]{1,64}', url) or
            not 0 < timeout <= 5):
        fail()
    try:
        async with asyncio.timeout(timeout):
            async with httpx.AsyncClient(verify=True, trust_env=False, follow_redirects=False, transport=transport) as client:
                async with client.stream('GET', url, headers={'Authorization': headers.get('Authorization', ''), 'Accept': 'application/json', 'Accept-Encoding': 'identity'}, timeout=timeout) as response:
                    if response.status_code != 200 or response.headers.get('content-encoding', 'identity').lower() != 'identity':
                        fail()
                    length = response.headers.get('content-length')
                    if length is not None and (not re.fullmatch(r'[0-9]+', length) or int(length) > 262144):
                        fail()
                    chunks, size = [], 0
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > 262144:
                            fail()
                        chunks.append(chunk)
                    raw = b''.join(chunks)
                    # Validate full UTF-8/JSON before passing back to the SDK.
                    import json as json_module
                    json_module.loads(raw.decode('utf-8'))
                    return httpx.Response(200, headers={'content-type': 'application/json'}, content=raw)
    except Exception:
        fail()


def create_subscription_status_resolver(apple, client, group_id, clock=None, deadline=8, *, client_factory=None):
    """Factory injections are for tests only; reuse this singleton per process."""
    if not apple or not apple.get('verifier') or not decimal(group_id) or not 0 < deadline <= 8:
        fail()
    clock = clock or (lambda: int(time.time() * 1000))
    workers = apple.get('_workers') or DaemonWorkers()
    subscriptions = Subscriptions(apple, clock)

    async def resolve(anchor):
        if (not isinstance(anchor, dict) or not decimal(anchor.get('originalTransactionId')) or
                not valid_uuid(anchor.get('appAccountToken')) or anchor.get('bundleId') != apple['bundleId'] or
                anchor.get('environment') != apple['environment'] or anchor.get('subscriptionGroupIdentifier') != group_id):
            return unavailable()
        binding = dict(anchor, appAccountToken=anchor['appAccountToken'].lower())
        end = time.monotonic() + deadline

        def check_deadline():
            if time.monotonic() >= end:
                fail()

        async def lookup():
            actual = client_factory() if client_factory else client
            try:
                response = await actual.get_all_subscription_statuses(binding['originalTransactionId'])
                checked_at = clock()
                check_deadline()
                response = plain(response)
                if (not isinstance(response, dict) or response.get('environment') != apple['environment'] or
                        response.get('bundleId') != apple['bundleId'] or
                        (response.get('appAppleId') != apple['appAppleId'] and
                         not (apple['environment'] == 'Sandbox' and 'appAppleId' not in response)) or
                        not isinstance(response.get('data'), list) or len(response['data']) > 100):
                    fail()
                matches, total = [], 0
                for group in response['data']:
                    if (not isinstance(group, dict) or not decimal(group.get('subscriptionGroupIdentifier')) or
                            not isinstance(group.get('lastTransactions'), list) or len(group['lastTransactions']) > 100):
                        fail()
                    total += len(group['lastTransactions'])
                    if total > 200:
                        fail()
                    for item in group['lastTransactions']:
                        if (not isinstance(item, dict) or not decimal(item.get('originalTransactionId')) or
                                type(item.get('status')) is not int or item['status'] not in (1, 2, 3, 4, 5)):
                            fail()
                        for field in ('signedTransactionInfo', 'signedRenewalInfo'):
                            Subscriptions.body({field: item.get(field)}, field)
                        if item['originalTransactionId'] == binding['originalTransactionId']:
                            if group['subscriptionGroupIdentifier'] != group_id:
                                fail()
                            matches.append(item)
                if len(matches) != 1:
                    fail()
                item = matches[0]
                # This entire coroutine runs on a bounded daemon thread. SDK's
                # synchronous online OCSP must never occupy the FastAPI loop.
                t = subscriptions.validate_transaction(plain(apple['verifier'].verify_and_decode_signed_transaction(item['signedTransactionInfo'])))
                check_deadline()
                renewal = plain(apple['verifier'].verify_and_decode_renewal_info(item['signedRenewalInfo']))
                check_deadline()
                if (not isinstance(renewal, dict) or t['originalTransactionId'] != binding['originalTransactionId'] or
                        t.get('subscriptionGroupIdentifier') != group_id or t['appAccountToken'] != binding['appAccountToken'] or
                        ('isUpgraded' in t and type(t['isUpgraded']) is not bool) or
                        renewal.get('originalTransactionId') != binding['originalTransactionId'] or
                        renewal.get('productId') != t['productId'] or renewal.get('environment') != apple['environment'] or
                        ('appAccountToken' in renewal and (not valid_uuid(renewal['appAccountToken']) or
                         renewal['appAccountToken'].lower() != binding['appAccountToken']))):
                    fail()
                if any('appTransactionId' in x for x in (binding, t, renewal)):
                    if (not decimal(binding.get('appTransactionId')) or t.get('appTransactionId') != binding['appTransactionId'] or
                            ('appTransactionId' in renewal and renewal['appTransactionId'] != binding['appTransactionId'])):
                        fail()
                now = clock()
                grant = (item['status'] == 1 and t['expiresDate'] > now and t['purchaseDate'] <= now and
                         'revocationDate' not in t and t.get('isUpgraded', False) is False)
                fields = ('bundleId', 'environment', 'productId', 'type', 'inAppOwnershipType', 'originalTransactionId',
                          'transactionId', 'appAccountToken', 'purchaseDate', 'expiresDate', 'signedDate',
                          'revocationDate', 'isUpgraded', 'subscriptionGroupIdentifier', 'appTransactionId',
                          'offerType', 'offerDiscountType', 'offerPeriod')
                check_deadline()
                if not millis(checked_at):
                    fail()
                return dict(outcome='grant' if grant else 'non_grant', grant=grant,
                            transaction={k: t[k] for k in fields if k in t}, status=item['status'],
                            checkedAt=checked_at, accessUntil=t['expiresDate'] if grant else None)
            finally:
                if client_factory:
                    await actual.async_close()

        try:
            return await workers.run(lambda: asyncio.run(lookup()), timeout=deadline)
        except Exception:
            return unavailable()

    return {'resolve': resolve}


async def load_apple_subscription_status(apple, env=None):
    env = os.environ if env is None else env
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        from appstoreserverlibrary.api_client import AsyncAppStoreServerAPIClient
        from appstoreserverlibrary.models.Environment import Environment
        if (not apple or not apple.get('_production') or apple.get('environment') not in ORIGINS or
                apple.get('bundleId') != env.get('APPLE_STORE_BUNDLE_ID') or
                apple['environment'] != env.get('APPLE_STORE_ENVIRONMENT') or
                str(apple.get('appAppleId')) != env.get('APPLE_STORE_APP_APPLE_ID')):
            return None
        path = env.get('APPLE_STORE_API_KEY_PATH')
        key_id, issuer, group = (env.get(k) for k in ('APPLE_STORE_API_KEY_ID', 'APPLE_STORE_API_ISSUER_ID', 'APPLE_STORE_SUBSCRIPTION_GROUP_ID'))
        if (not isinstance(path, str) or not path.endswith('.p8') or not isinstance(key_id, str) or
                not re.fullmatch(r'[A-Z0-9]{10}', key_id) or not valid_uuid(issuer) or not decimal(group)):
            return None
        raw = read_secure(path, 16384, private=True)
        key = serialization.load_pem_private_key(raw, password=None)
        if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
            return None

        class StatusClient(AsyncAppStoreServerAPIClient):
            async def _execute_request(self, method, url, params, headers, json, data):
                return await status_transport(apple['environment'], method, url, params, headers, json, data)

        def factory():
            return StatusClient(raw, key_id, issuer, apple['bundleId'], Environment(apple['environment']))

        return create_subscription_status_resolver(apple, None, group, client_factory=factory)
    except Exception:
        return None
