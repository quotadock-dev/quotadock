"""Python purchase contracts using isolated disposable PostgreSQL databases.

QUOTADOCK_TEST_DATABASE_URL must point to a local disposable test cluster.
Each SQL case creates and drops its own database, never an existing database.
"""
import asyncio
import base64
import itertools
import os
from pathlib import Path
import threading
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from urllib.parse import urlsplit, urlunsplit

import pytest
import pytest_asyncio

from quotadock.subscriptions import Subscriptions, SubscriptionError, DaemonWorkers, RootBoundVerifier, load_apple_verifier, read_secure
from quotadock.subscription_status import create_subscription_status_resolver, load_apple_subscription_status, status_transport

NOW = 1791892800000
USER = 'db0d88bb-472d-42c8-a544-14cddfe16376'
OTHER = 'f6e8fe26-b7fb-4a58-b580-9a5af0a356c4'
SIGNED = 'test-signed-payload-placeholder'
TRANSACTION = dict(bundleId='com.quotadock.app', environment='Sandbox', productId='com.quotadock.app.plus.monthly',
                   type='Auto-Renewable Subscription', inAppOwnershipType='PURCHASED', originalTransactionId='100',
                   transactionId='101', appAccountToken=USER, purchaseDate=NOW - 1000, expiresDate=NOW + 86400000,
                   signedDate=NOW, subscriptionGroupIdentifier='200')


class Verifier:
    def __init__(self, transaction=None):
        self.transaction = dict(TRANSACTION if transaction is None else transaction)
        self.renewal = dict(originalTransactionId='100', productId=TRANSACTION['productId'], environment='Sandbox')
        self.outer = dict(notificationUUID='f70d14b6-81b9-4e35-9638-ad6cce0b357b', version='2.0', signedDate=NOW,
                          notificationType='DID_RENEW', data=dict(bundleId='com.quotadock.app', environment='Sandbox',
                                                               appAppleId=123, signedTransactionInfo=SIGNED))

    def verify_and_decode_signed_transaction(self, signed):
        assert signed == SIGNED
        return self.transaction

    def verify_and_decode_renewal_info(self, signed):
        assert signed == SIGNED
        return self.renewal

    def verify_and_decode_notification(self, signed):
        assert signed == SIGNED
        return self.outer


def apple(verifier=None):
    return dict(verifier=verifier or Verifier(), bundleId='com.quotadock.app', environment='Sandbox', appAppleId=123)


class Client:
    def __init__(self, status=1):
        self.item = dict(originalTransactionId='100', status=status, signedTransactionInfo=SIGNED, signedRenewalInfo=SIGNED)
        self.response = dict(environment='Sandbox', bundleId='com.quotadock.app', appAppleId=123,
                             data=[dict(subscriptionGroupIdentifier='200', lastTransactions=[self.item])])
        self.calls = 0

    async def get_all_subscription_statuses(self, anchor):
        assert anchor == '100'
        self.calls += 1
        return self.response


@pytest.mark.asyncio
async def test_strict_transaction_binding_and_safe_errors():
    a = apple(Verifier(dict(TRANSACTION, appAccountToken=USER.upper())))
    service = Subscriptions(a, lambda: NOW)
    assert await service.verified_body({'signedTransactionInfo': SIGNED}) == TRANSACTION
    assert a['verifier'].transaction['appAccountToken'] == USER.upper()
    for bad in ({'bundleId': 'attacker'}, {'environment': 'Production'}, {'productId': 'invalid'},
                {'appAccountToken': 'invalid'}, {'signedDate': NOW + 60001}, {'revocationDate': NOW + 1},
                {'purchaseDate': NOW + 1}, {'inAppOwnershipType': 'FAMILY_SHARED'}, {'signedDate': True}):
        with pytest.raises(SubscriptionError, match='invalid_purchase') as error:
            await Subscriptions(apple(Verifier(dict(TRANSACTION, **bad))), lambda: NOW).verified_body({'signedTransactionInfo': SIGNED})
        assert error.value.status == 400
    with pytest.raises(SubscriptionError, match='invalid_request'):
        await service.verified_body({'signedTransactionInfo': SIGNED, 'tier': 'pro'})
    with pytest.raises(SubscriptionError, match='invalid_purchase'):
        await service.apply(None, OTHER, TRANSACTION)
    assert not Subscriptions(dict(a, environment='Xcode')).available
    assert not Subscriptions(dict(a, _production=True)).available
    assert await load_apple_verifier({}) is None
    assert await load_apple_subscription_status(a, {}) is None


@pytest.mark.asyncio
async def test_notification_envelope_refund_and_nested_bindings():
    for change in ('version', 'uuid', 'future', 'null-data', 'wrong-app', 'refund', 'null-id'):
        a = apple()
        n = a['verifier'].outer
        if change == 'version':
            n['version'] = '1.0'
        elif change == 'uuid':
            n['notificationUUID'] = 'bad'
        elif change == 'future':
            n['signedDate'] = NOW + 60001
        elif change == 'null-data':
            n['data'] = None
        elif change == 'wrong-app':
            n['data']['appAppleId'] = 456
        elif change == 'null-id':
            n['data']['appAppleId'] = None
        else:
            n['notificationType'] = 'REFUND'
        with pytest.raises(SubscriptionError, match='invalid_purchase'):
            await Subscriptions(a, lambda: NOW).decode_notification({'signedPayload': SIGNED})
    a = apple()
    a['verifier'].outer['notificationType'] = 'TEST'
    del a['verifier'].outer['data']['signedTransactionInfo']
    assert (await Subscriptions(a, lambda: NOW).decode_notification({'signedPayload': SIGNED}))['transaction'] is None


@pytest.mark.asyncio
@pytest.mark.parametrize('status,patch,expected', [
    (1, {}, 'grant'), (2, {}, 'non_grant'), (3, {}, 'non_grant'), (4, {}, 'non_grant'), (5, {}, 'non_grant'),
    (1, {'expiresDate': NOW}, 'non_grant'), (1, {'revocationDate': NOW}, 'non_grant'),
    (1, {'isUpgraded': True}, 'non_grant'), (1, {'appAccountToken': OTHER}, 'unavailable'),
    (1, {'originalTransactionId': '999'}, 'unavailable'), (1, {'subscriptionGroupIdentifier': '999'}, 'unavailable'),
])
async def test_current_fresh_chain_decision(status, patch, expected):
    a = apple(Verifier(dict(TRANSACTION, transactionId='102', **patch)))
    resolve = create_subscription_status_resolver(a, Client(status), '200', lambda: NOW)['resolve']
    result = await resolve(TRANSACTION)
    assert result['outcome'] == expected
    if expected != 'unavailable':
        assert result['transaction']['transactionId'] == '102'
        assert result['checkedAt'] == NOW
        a['current_status'] = resolve
        assert (await Subscriptions(a, lambda: NOW).current(TRANSACTION))['outcome'] == expected


@pytest.mark.asyncio
async def test_matching_chain_renewal_and_response_cardinality():
    for change in ('duplicate', 'wrong-group', 'wrong-app', 'wrong-renewal', 'wrong-account', 'app-transaction'):
        a, c = apple(), Client()
        if change == 'duplicate':
            c.response['data'][0]['lastTransactions'].append(dict(c.item))
        elif change == 'wrong-group':
            c.response['data'][0]['subscriptionGroupIdentifier'] = '201'
        elif change == 'wrong-app':
            c.response['bundleId'] = 'wrong'
        elif change == 'wrong-renewal':
            a['verifier'].renewal['originalTransactionId'] = '999'
        elif change == 'wrong-account':
            a['verifier'].renewal['appAccountToken'] = OTHER
        else:
            a['verifier'].transaction['appTransactionId'] = '333'
        result = await create_subscription_status_resolver(a, c, '200', lambda: NOW)['resolve'](TRANSACTION)
        assert result == {'outcome': 'unavailable', 'grant': False}


@pytest.mark.asyncio
async def test_sdk_attrs_enum_uuid_conversion():
    from appstoreserverlibrary.models.Environment import Environment
    from appstoreserverlibrary.models.StatusResponse import StatusResponse
    from appstoreserverlibrary.models.SubscriptionGroupIdentifierItem import SubscriptionGroupIdentifierItem
    from appstoreserverlibrary.models.LastTransactionsItem import LastTransactionsItem
    from appstoreserverlibrary.models.Status import Status
    a, c = apple(), Client()
    a['verifier'].transaction = SimpleNamespace(**dict(TRANSACTION, appAccountToken=uuid.UUID(USER), environment=Environment.SANDBOX))
    c.response = StatusResponse(environment=Environment.SANDBOX, bundleId=a['bundleId'], appAppleId=123,
                               data=[SubscriptionGroupIdentifierItem(subscriptionGroupIdentifier='200', lastTransactions=[
                                   LastTransactionsItem(originalTransactionId='100', status=Status.ACTIVE, signedTransactionInfo=SIGNED, signedRenewalInfo=SIGNED)])])
    result = await create_subscription_status_resolver(a, c, '200', lambda: NOW)['resolve'](TRANSACTION)
    assert result['outcome'] == 'grant'
    assert result['transaction']['appAccountToken'] == USER


@pytest.mark.asyncio
async def test_official_transport_and_whole_stream_deadline():
    import httpx
    url = 'https://api.storekit-sandbox.apple.com/inApps/v1/subscriptions/100'
    calls = []

    async def handle(request):
        calls.append(request)
        assert request.url == url
        assert request.headers['Authorization'] == 'Bearer test'
        assert 'cookie' not in request.headers
        return httpx.Response(200, json={'ok': True})

    transport = httpx.MockTransport(handle)
    response = await status_transport('Sandbox', 'GET', url, {}, {'Authorization': 'Bearer test', 'Cookie': 'secret'}, None, None, transport=transport)
    assert response.json() == {'ok': True}
    for method, target, params, body in [('POST', url, {}, None), ('GET', url + '?x=1', {}, None),
                                        ('GET', url.replace('apple.com', 'evil.com'), {}, None),
                                        ('GET', url, {'x': '1'}, None), ('GET', url, {}, {})]:
        with pytest.raises(ValueError, match='subscription_status_unavailable'):
            await status_transport('Sandbox', method, target, params, {}, body, None, transport=transport)
    assert len(calls) == 1

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{'
            await asyncio.sleep(1)
            yield b'}'

    for response in (httpx.Response(302, headers={'location': url}), httpx.Response(200, content=b'x' * 262145),
                     httpx.Response(200, headers={'content-length': '262145'}, content=b'{}'),
                     httpx.Response(200, content=b'\xff'), httpx.Response(200, stream=Stream())):
        with pytest.raises(ValueError, match='subscription_status_unavailable'):
            await status_transport('Sandbox', 'GET', url, {}, {}, None, None,
                                   transport=httpx.MockTransport(lambda request: response), timeout=.03)


@pytest.mark.asyncio
async def test_stalled_ocsp_deadline_capacity_and_cancellation_retention():
    release = threading.Event()
    entered = []

    class Stalled(Verifier):
        def verify_and_decode_signed_transaction(self, signed):
            entered.append(threading.current_thread())
            release.wait(2)
            return super().verify_and_decode_signed_transaction(signed)

    a = apple(Stalled())
    a['_workers'] = DaemonWorkers()
    c = Client()
    resolve = create_subscription_status_resolver(a, c, '200', lambda: NOW, deadline=.05)['resolve']
    try:
        tasks = [asyncio.create_task(resolve(TRANSACTION)) for _ in range(2)]
        for _ in range(100):
            if len(entered) == 2:
                break
            await asyncio.sleep(.001)
        assert len(entered) == 2 and all(t.daemon for t in entered)
        tasks[0].cancel()
        with pytest.raises(asyncio.CancelledError):
            await tasks[0]
        assert (await tasks[1])['outcome'] == 'unavailable'
        assert (await resolve(TRANSACTION))['outcome'] == 'unavailable'
        with pytest.raises(SubscriptionError, match='purchase_status_unavailable'):
            await Subscriptions(a, lambda: NOW).verified_body({'signedTransactionInfo': SIGNED})
        assert c.calls == 2
        # The event loop stayed responsive while both SDK calls were blocked.
    finally:
        release.set()
    await asyncio.sleep(.03)
    assert (await resolve(TRANSACTION))['outcome'] == 'grant'


@pytest.mark.asyncio
async def test_untrusted_notification_work_cannot_exhaust_owner_verification_or_status():
    release = threading.Event()
    entered = []

    class StalledNotification(Verifier):
        def verify_and_decode_notification(self, signed):
            entered.append(threading.current_thread())
            release.wait(2)
            outer = super().verify_and_decode_notification(signed)
            return dict(outer, data=dict(outer['data'], bundleId='different.app'))

    a = apple(StalledNotification())
    a['_workers'] = DaemonWorkers()
    service = Subscriptions(a, lambda: NOW)
    resolve = create_subscription_status_resolver(a, Client(), '200', lambda: NOW)['resolve']
    tasks = [asyncio.create_task(service.decode_notification({'signedPayload': SIGNED})) for _ in range(2)]
    try:
        for _ in range(100):
            if len(entered) + sum(t.done() for t in tasks) >= 2:
                break
            await asyncio.sleep(.001)
        assert entered, 'the notification verifier must really be blocked'
        assert await service.verified_body({'signedTransactionInfo': SIGNED}) == TRANSACTION
        assert (await resolve(TRANSACTION))['outcome'] == 'grant'
        with pytest.raises(SubscriptionError, match='purchase_status_unavailable'):
            await service.decode_notification({'signedPayload': SIGNED})
        # Cancelling the waiter cannot release its still-running worker slot.
        tasks[0].cancel()
        with pytest.raises(asyncio.CancelledError):
            await tasks[0]
        with pytest.raises(SubscriptionError, match='purchase_status_unavailable'):
            await service.decode_notification({'signedPayload': SIGNED})
        assert len(entered) == 1
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_current_observation_precedes_slow_verification():
    now = [NOW]

    class Delayed(Verifier):
        def verify_and_decode_signed_transaction(self, signed):
            now[0] += 1000
            return super().verify_and_decode_signed_transaction(signed)

    resolve = create_subscription_status_resolver(apple(Delayed()), Client(), '200', lambda: now[0])['resolve']
    result = await resolve(TRANSACTION)
    assert result['outcome'] == 'grant'
    assert result['checkedAt'] == NOW
    assert now[0] == NOW + 1000


@pytest.mark.asyncio
async def test_real_es256_chain_verification_factory_only(tmp_path):
    """Real SDK crypto/chain checks, generated test CA; not an Apple receipt.

    Offline verification is injected only here. Production never accepts this CA.
    """
    import jwt
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from appstoreserverlibrary.models.Environment import Environment
    from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier
    keys = [ec.generate_private_key(ec.SECP256R1()) for _ in range(3)]
    names = [x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, n)]) for n in ('Test root', 'Test intermediate', 'Test leaf')]
    certs = []
    at = datetime.fromtimestamp(NOW / 1000, timezone.utc)
    for i in range(3):
        signer = max(0, i - 1)
        builder = (x509.CertificateBuilder().subject_name(names[i]).issuer_name(names[signer]).public_key(keys[i].public_key())
                   .serial_number(i + 1).not_valid_before(at - timedelta(days=1)).not_valid_after(at + timedelta(days=1))
                   .add_extension(x509.BasicConstraints(ca=i < 2, path_length=None), critical=True)
                   .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=False, key_encipherment=False,
                                               data_encipherment=False, key_agreement=False, key_cert_sign=i < 2,
                                               crl_sign=i < 2, encipher_only=False, decipher_only=False), critical=True)
                   .add_extension(x509.SubjectKeyIdentifier.from_public_key(keys[i].public_key()), critical=False)
                   .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(keys[signer].public_key()), critical=False))
        if i:
            builder = builder.add_extension(x509.UnrecognizedExtension(x509.ObjectIdentifier(
                '1.2.840.113635.100.6.2.1' if i == 1 else '1.2.840.113635.100.6.11.1'), b'\x05\x00'), critical=False)
        certs.append(builder.sign(keys[signer], hashes.SHA256()).public_bytes(serialization.Encoding.DER))
    verifier = SignedDataVerifier([certs[0]], False, Environment.SANDBOX, TRANSACTION['bundleId'], 123)
    jws = jwt.encode(TRANSACTION, keys[2], algorithm='ES256', headers={'x5c': [base64.b64encode(c).decode() for c in reversed(certs)]})
    service = Subscriptions(apple(RootBoundVerifier(verifier, [certs[0]])), lambda: NOW)
    assert await service.verified_body({'signedTransactionInfo': jws}) == TRANSACTION
    chain = [base64.b64encode(c).decode() for c in reversed(certs)]
    renewal = dict(originalTransactionId='100', productId=TRANSACTION['productId'], environment='Sandbox', signedDate=NOW)
    signed_renewal = jwt.encode(renewal, keys[2], algorithm='ES256', headers={'x5c': chain})
    assert (await service.verify('verify_and_decode_renewal_info', signed_renewal))['originalTransactionId'] == '100'
    outer = Verifier().outer
    outer['data']['signedTransactionInfo'] = jws
    signed_notification = jwt.encode(outer, keys[2], algorithm='ES256', headers={'x5c': chain})
    assert (await service.decode_notification({'signedPayload': signed_notification}))['transaction'] == TRANSACTION
    header, payload, signature = jws.split('.')
    corrupt = header + '.' + payload + '.' + ('A' if signature[0] != 'A' else 'B') + signature[1:]
    with pytest.raises(SubscriptionError, match='invalid_purchase') as error:
        await service.verified_body({'signedTransactionInfo': corrupt})
    assert error.value.status == 400
    for changed_chain in ([*chain[:2], 'AA=='], [*chain[:2], chain[1]], [*chain[:2], chain[2] + '='],
                          [base64.b64encode(certs[2] + b'\x00').decode(), *chain[1:]],
                          [chain[0], base64.b64encode(certs[1] + b'\x00').decode(), chain[2]]):
        # Ignore neither the root nor alternate encodings/trailing DER data:
        # these must not create attacker-controlled online cache identities.
        changed_header = jwt.encode(TRANSACTION, keys[2], algorithm='ES256',
                                    headers={'x5c': changed_chain})
        with pytest.raises(SubscriptionError, match='invalid_purchase'):
            await service.verified_body({'signedTransactionInfo': changed_header})
    root = tmp_path / 'root.der'
    root.write_bytes(certs[0])
    root.chmod(0o444)
    assert await load_apple_verifier(dict(APPLE_STORE_BUNDLE_ID=TRANSACTION['bundleId'], APPLE_STORE_ENVIRONMENT='Sandbox',
                                        APPLE_STORE_APP_APPLE_ID='123', APPLE_STORE_ROOT_PATHS='["' + str(root) + '"]')) is None
    link = tmp_path / 'link.der'
    link.symlink_to(root)
    with pytest.raises(OSError):
        read_secure(str(link), 32768)


@pytest.mark.asyncio
async def test_production_factory_rejects_ambiguous_chain_before_any_sdk_work(tmp_path, monkeypatch):
    import hashlib
    import json
    import jwt
    from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier

    # Public Apple Root CA G3: https://www.apple.com/certificateauthority/AppleRootCA-G3.cer
    # No private identity or test trust override. Factory pinning remains enabled.
    root = (Path(__file__).parent / 'fixtures/apple-root-g3.der').read_bytes()
    assert hashlib.sha256(root).hexdigest() == '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179'
    file = tmp_path / 'root.der'
    file.write_bytes(root)
    file.chmod(0o444)
    a = await load_apple_verifier(dict(APPLE_STORE_BUNDLE_ID=TRANSACTION['bundleId'], APPLE_STORE_ENVIRONMENT='Sandbox',
                                     APPLE_STORE_APP_APPLE_ID='123', APPLE_STORE_ROOT_PATHS=json.dumps([str(file)])))
    assert a is not None and a['_production']
    methods = ('verify_and_decode_signed_transaction', 'verify_and_decode_renewal_info', 'verify_and_decode_notification')

    def forbidden(*args):
        raise AssertionError('rejected headers must not invoke SDK crypto/cache/OCSP')
    for method in methods:
        monkeypatch.setattr(SignedDataVerifier, method, forbidden)
    chain = [base64.b64encode(root).decode()] * 3
    alternate = chain[0][:-3] + 'B=='
    assert base64.b64decode(alternate, validate=True) == root
    headers = [dict(alg='ES256', x5c=[*chain[:2], 'AA==']),
               dict(alg='ES256', x5c=[alternate, *chain[1:]]),
               dict(alg='ES256', x5c=[chain[0], alternate, chain[2]]),
               dict(alg='ES256', x5c=[base64.b64encode(root + b'\x00').decode(), *chain[1:]]),
               dict(alg='ES256', x5c=[*chain[:2], chain[2] + '=']),
               dict(alg='ES256', x5c=chain[:2]), dict(alg='ES256', x5c='not-an-array'),
               dict(alg='ES256', x5c=[None, *chain[1:]]),
               dict(alg='ES256', x5c=['A' * 16385, *chain[1:]]),
               dict(alg='ES256', x5c=chain, crit=['unsupported']), dict(alg='HS256', x5c=chain)]
    # No valid signature is needed for a rejection-only prefilter. The signed
    # success case and signature failure are exercised with the real SDK above.
    payload = jwt.utils.base64url_encode(b'{}').decode()
    raw_headers = [json.dumps(header) for header in headers]
    raw_headers.append(json.dumps(dict(alg='ES256', x5c=chain))[:-1] + ',"x5c":' + json.dumps(chain) + '}')
    for header in raw_headers:
        signed = jwt.utils.base64url_encode(header.encode()).decode() + '.' + payload + '.not-a-signature'
        for method in methods:
            with pytest.raises(ValueError):
                getattr(a['verifier'], method)(signed)


@pytest_asyncio.fixture
async def db():
    import asyncpg
    url = os.environ.get('QUOTADOCK_TEST_DATABASE_URL')
    if not url:
        pytest.skip('requires disposable local PostgreSQL')
    parts = urlsplit(url)
    if parts.hostname not in ('127.0.0.1', 'localhost', '::1'):
        pytest.fail('test database must be local and disposable')
    admin = await asyncpg.connect(url)
    name = 'qd_subscription_test_' + uuid.uuid4().hex
    await admin.execute(f'CREATE DATABASE "{name}"')
    c = None
    try:
        c = await asyncpg.connect(urlunsplit(parts._replace(path='/' + name)))
        await c.execute('CREATE TABLE users(id uuid PRIMARY KEY)')
        await c.execute((Path(__file__).resolve().parents[2] / 'subscriptions.sql').read_text())
        await c.execute('INSERT INTO users(id) VALUES($1),($2)', uuid.UUID(USER), uuid.UUID(OTHER))
        yield c
    finally:
        if c:
            await c.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


def current_service():
    a = apple()
    async def resolve(anchor):
        return decision(anchor)
    a['current_status'] = resolve
    return Subscriptions(a, lambda: NOW)


def decision(t, status=1, checked=NOW):
    return dict(transaction=t, status=status, checkedAt=checked, outcome='grant' if status == 1 else 'non_grant')


async def apply(c, service, t, state=None, user=USER):
    async with c.transaction():
        await c.fetchrow('SELECT id FROM users WHERE id=$1 FOR UPDATE', uuid.UUID(user))
        return await service.apply(c, user, t, state)


@pytest.mark.asyncio
async def test_db_history_is_not_current_authority_and_latest_revocation_has_no_fallback(db):
    historical, production = Subscriptions(apple(), lambda: NOW), current_service()
    await apply(db, historical, TRANSACTION)
    assert (await historical.active(db, USER))['tier'] == 'plus'
    assert (await production.active(db, USER))['tier'] == 'free'
    with pytest.raises(SubscriptionError, match='purchase_status_unavailable'):
        await apply(db, production, TRANSACTION)
    fresh = dict(TRANSACTION, transactionId='102', purchaseDate=NOW, revocationDate=NOW)
    await apply(db, production, fresh, decision(fresh, 5))
    assert (await production.active(db, USER))['tier'] == 'free'
    assert (await historical.active(db, USER))['tier'] == 'free'


@pytest.mark.asyncio
async def test_db_monotonic_chain_heads_and_equal_time_deny_wins(db):
    service = current_service()
    older = dict(TRANSACTION)
    newer = dict(TRANSACTION, transactionId='102', purchaseDate=NOW, productId='com.quotadock.app.pro.monthly')
    for order in itertools.permutations([(older, decision(older)), (newer, decision(newer))]):
        await db.execute('TRUNCATE apple_subscription_owners CASCADE')
        for t, state in order:
            await apply(db, service, t, state)
        assert (await service.active(db, USER))['periodId'] == 'Sandbox:102'
    for order in itertools.permutations([(older, decision(older, 1)), (newer, decision(newer, 2))]):
        await db.execute('TRUNCATE apple_subscription_owners CASCADE')
        for t, state in order:
            await apply(db, service, t, state)
        assert (await service.active(db, USER))['tier'] == 'free'
    # Older observations across different transactions cannot move the head.
    await apply(db, service, older, decision(older, 1, NOW - 1))
    assert (await service.active(db, USER))['tier'] == 'free'


@pytest.mark.asyncio
async def test_db_terminal_refund_payload_replay_and_delayed_state(db):
    service = current_service()
    t = dict(TRANSACTION)
    await apply(db, service, t, decision(t))
    assert (await service.active(db, USER))['tier'] == 'plus'
    with pytest.raises(SubscriptionError, match='invalid_purchase'):
        changed = dict(t, expiresDate=t['expiresDate'] + 1)
        await apply(db, service, changed, decision(changed))
    old_payload = dict(t, signedDate=NOW - 1)
    await apply(db, service, old_payload, decision(old_payload, 5, NOW + 1))
    assert (await service.active(db, USER))['tier'] == 'free'
    await apply(db, service, t, decision(t, 1, NOW + 2))
    assert (await service.active(db, USER))['tier'] == 'free'
    with pytest.raises(SubscriptionError, match='invalid_purchase'):
        later = dict(t, signedDate=NOW + 1)
        await apply(db, service, later, decision(later, 1, NOW + 3))
    renewal = dict(t, transactionId='102', purchaseDate=NOW)
    await apply(db, service, renewal, decision(renewal, 1, NOW + 3))
    assert (await service.active(db, USER))['periodId'] == 'Sandbox:102'
    revoked = dict(renewal, revocationDate=NOW, signedDate=NOW + 1)
    await apply(db, service, revoked, decision(revoked, 5, NOW + 4))
    with pytest.raises(SubscriptionError, match='invalid_purchase'):
        cleared = dict(renewal, signedDate=NOW + 2)
        await apply(db, service, cleared, decision(cleared, 5, NOW + 5))


@pytest.mark.asyncio
async def test_db_chain_owner_transaction_identity_and_notification_dedup(db):
    service = Subscriptions(apple(), lambda: NOW)
    decoded = await service.decode_notification({'signedPayload': SIGNED})
    async with db.transaction():
        assert await service.notification(db, decoded) == {'updated': True}
    async with db.transaction():
        assert await service.notification(db, decoded) == {'updated': False}
    assert await db.fetchval('SELECT count(*) FROM apple_notifications') == 1
    with pytest.raises(SubscriptionError, match='purchase_owner_conflict') as conflict:
        await apply(db, service, dict(TRANSACTION, appAccountToken=OTHER), user=OTHER)
    assert conflict.value.status == 409
    with pytest.raises(SubscriptionError, match='purchase_owner_conflict'):
        await apply(db, service, dict(TRANSACTION, originalTransactionId='999'))
    assert await db.fetchval('SELECT count(*) FROM apple_subscription_owners') == 1


@pytest.mark.asyncio
async def test_db_concurrent_cross_account_chain_and_transaction_races(db):
    import asyncpg
    parts = urlsplit(os.environ['QUOTADOCK_TEST_DATABASE_URL'])
    name = await db.fetchval('SELECT current_database()')
    url = urlunsplit(parts._replace(path='/' + name))
    c1, c2 = [await asyncpg.connect(url) for _ in range(2)]
    service = Subscriptions(apple(), lambda: NOW)
    try:
        for separate_chain in (False, True):
            await db.execute('TRUNCATE apple_subscription_owners CASCADE')
            other = dict(TRANSACTION, appAccountToken=OTHER, originalTransactionId='999' if separate_chain else '100')
            results = await asyncio.gather(apply(c1, service, TRANSACTION), apply(c2, service, other, user=OTHER), return_exceptions=True)
            assert sum(isinstance(result, dict) and result.get('updated') is True for result in results) == 1
            errors = [r for r in results if isinstance(r, SubscriptionError)]
            assert len(errors) == 1 and errors[0].code == 'purchase_owner_conflict'
            assert await db.fetchval('SELECT count(*) FROM apple_transactions') == 1
            assert await db.fetchval('SELECT count(*) FROM apple_subscription_owners') == 1
    finally:
        await c1.close()
        await c2.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('tier', ['plus', 'pro'])
@pytest.mark.parametrize('cycle', ['monthly', 'annual'])
async def test_four_products_and_signed_trial_policy(tier, cycle):
    service = Subscriptions(apple(), lambda: NOW)
    t = dict(TRANSACTION, productId=f'com.quotadock.app.{tier}.{cycle}')
    assert service.validate_transaction(t) == t  # Ordinary paid renewal, no offer metadata.
    for discount in (None, 'PAY_AS_YOU_GO', 'PAY_UP_FRONT'):
        paid = dict(t, price=1, offerType=1)
        if discount:
            paid['offerDiscountType'] = discount
        assert service.validate_transaction(paid)['productId'] == t['productId']
    trial = dict(t, offerType=1, offerDiscountType='FREE_TRIAL', offerPeriod='P1M')
    for patch in ({}, {'offerType': 2}, {'offerPeriod': 'P1Y'}, {'offerPeriod': None}):
        with pytest.raises(SubscriptionError, match='invalid_purchase') as error:
            service.validate_transaction(dict(trial, **patch))
        assert error.value.status == 400
    del trial['offerPeriod']
    with pytest.raises(SubscriptionError, match='invalid_purchase'):
        service.validate_transaction(trial)


@pytest.mark.asyncio
async def test_annual_windows_migration_expiry_and_refund(db):
    sql = (Path(__file__).resolve().parents[2] / 'subscriptions.sql').read_text()
    await db.execute("ALTER TABLE apple_transactions DROP CONSTRAINT apple_transactions_product_id_check")
    await db.execute("ALTER TABLE apple_transactions ADD CONSTRAINT apple_transactions_product_id_check CHECK(product_id IN ('com.quotadock.app.plus.monthly','com.quotadock.app.pro.monthly'))")
    await apply(db, Subscriptions(apple(), lambda: NOW), TRANSACTION)
    await db.execute(sql)
    await db.execute(sql)
    anchor = datetime(2028, 1, 31, 12, tzinfo=timezone.utc)
    stamp = lambda d: int(d.timestamp() * 1000)
    now = [stamp(anchor)]
    service = Subscriptions(apple(), lambda: now[0])
    t = dict(TRANSACTION, transactionId='102', productId='com.quotadock.app.plus.annual',
             purchaseDate=now[0], signedDate=now[0], expiresDate=stamp(anchor.replace(year=2029)))
    await apply(db, service, t)
    for point, window in ((anchor, 0), (datetime(2028, 2, 29, 11, 59, 59, tzinfo=timezone.utc), 0),
                          (datetime(2028, 2, 29, 12, tzinfo=timezone.utc), 1),
                          (datetime(2028, 3, 30, 12, tzinfo=timezone.utc), 1),
                          (datetime(2028, 3, 31, 12, tzinfo=timezone.utc), 2)):
        now[0] = stamp(point)
        active = await service.active(db, USER)
        assert active['periodId'] == f'Sandbox:102:month:{window}'
        assert active['expiresAt'] == anchor.replace(year=2029)
    now[0] = t['expiresDate']
    assert (await service.active(db, USER))['tier'] == 'free'
    now[0] = stamp(anchor) + 1000
    revoked = dict(t, signedDate=now[0], revocationDate=now[0])
    await apply(db, service, revoked)
    assert (await service.active(db, USER))['tier'] == 'free'
    assert not (await apply(db, service, t))['updated']
    assert (await service.active(db, USER))['tier'] == 'free'


@pytest.mark.asyncio
@pytest.mark.parametrize('tier', ['plus', 'pro'])
@pytest.mark.parametrize('cycle', ['monthly', 'annual'])
async def test_sdk_unknown_offer_and_current_trial_are_not_grants(tier, cycle):
    from appstoreserverlibrary.models.JWSTransactionDecodedPayload import JWSTransactionDecodedPayload
    from quotadock.subscriptions import plain
    payload = JWSTransactionDecodedPayload(rawOfferDiscountType='UNSUPPORTED')
    assert plain(payload)['offerDiscountType'] == 'UNSUPPORTED'
    service = Subscriptions(apple(), lambda: NOW)
    with pytest.raises(SubscriptionError):
        service.validate_transaction(dict(TRANSACTION, **plain(payload)))
    for discount, expected in (('FREE_TRIAL', 'unavailable'), ('PAY_AS_YOU_GO', 'grant'), ('PAY_UP_FRONT', 'grant')):
        a, client = apple(), Client()
        product = f'com.quotadock.app.{tier}.{cycle}'
        a['verifier'].transaction.update(productId=product,
                                          offerType=1, offerDiscountType=discount, offerPeriod='P1M')
        a['verifier'].renewal['productId'] = product
        result = await create_subscription_status_resolver(a, client, '200', lambda: NOW)['resolve'](TRANSACTION)
        assert result['outcome'] == expected
