"""Verified Apple transactions and transaction-scoped PostgreSQL decisions.

The caller owns the database transaction and locks its user row before apply.
Historical-only operation is an explicit factory injection, never configuration.
"""
import asyncio
import base64
import calendar
import enum
import json
import os
import re
import stat
import threading
import time
import uuid
from datetime import datetime, timezone

import attrs
import jwt
from cryptography import x509
from cryptography.hazmat.primitives import serialization

from . import benefits, validation as v

PRODUCTS = {f'com.quotadock.app.{tier}.{cycle}': tier
            for tier in ('plus', 'pro') for cycle in ('monthly', 'annual')}


def benefit_period(transaction, now):
    """Annual benefits use UTC purchase anniversaries, clamped independently.

    Clamping from the original anchor avoids Jan 31 -> Feb 28 -> Mar 28 drift.
    This key never extends the original signed access expiry.
    """
    key = f"{transaction['environment']}:{transaction['transaction_id']}"
    if not transaction['product_id'].endswith('.annual'):
        return key
    anchor = transaction['purchase_at']
    current = date(now)
    months = (current.year - anchor.year) * 12 + current.month - anchor.month
    year, month = divmod(anchor.year * 12 + anchor.month - 1 + months, 12)
    boundary = anchor.replace(year=year, month=month + 1,
                              day=min(anchor.day, calendar.monthrange(year, month + 1)[1]))
    if current < boundary:
        months -= 1
    return f'{key}:month:{months}'


class SubscriptionError(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def plain(value):
    if isinstance(value, enum.Enum):
        return plain(value.value)
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, dict):
        return {k: plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if attrs.has(type(value)):
        result = {field.name: plain(getattr(value, field.name)) for field in attrs.fields(type(value))
                  if not field.name.startswith('raw') and getattr(value, field.name) is not None}
        # The SDK maps unknown enum values to None but retains their raw value.
        # Do not turn an unsupported signed payment mode into "no offer".
        for name in ('offerType', 'offerDiscountType'):
            raw = getattr(value, 'raw' + name[0].upper() + name[1:], None)
            if name not in result and raw is not None:
                result[name] = plain(raw)
        return result
    if hasattr(value, '__dict__'):
        return plain(vars(value))
    return value


def decimal(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9]{1,64}', value) is not None


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value.lower()
    except (ValueError, TypeError, AttributeError):
        return False


def millis(value):
    return type(value) is int and 0 < value <= 8640000000000000


def date(value):
    return datetime.fromtimestamp(value / 1000, timezone.utc) if value is not None else None


def ms(value):
    return int(value.timestamp() * 1000) if value is not None else None


def reject():
    raise SubscriptionError(400, 'invalid_purchase') from None


def read_secure(path, limit, private=False):
    """No symlinks (including parent components), bounded reads, regular files."""
    if not isinstance(path, str) or not os.path.isabs(path):
        raise ValueError('configuration')
    parent = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = path.split('/')[1:]
        if not parts or any(p in ('', '.', '..') for p in parts):
            raise ValueError('configuration')
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
            parent = next_fd
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            info = os.fstat(fd)
            forbidden = 0o077 if private else 0o222
            if (not stat.S_ISREG(info.st_mode) or info.st_mode & forbidden or
                    not 0 < info.st_size <= limit or info.st_uid not in (0, os.getuid())):
                raise ValueError('configuration')
            chunks, size = [], 0
            while size <= limit:
                chunk = os.read(fd, limit + 1 - size)
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            if size > limit:
                raise ValueError('configuration')
            return b''.join(chunks)
        finally:
            os.close(fd)
    finally:
        os.close(parent)


class RootBoundVerifier:
    """Reject ambiguous/unused x5c input before the SDK's online chain cache.

    This adds no trust: the original JWS still goes through all SDK checks.
    Only public verification entrypoints used by this service are exposed.
    """
    def __init__(self, verifier, roots):
        self.verifier, self.roots = verifier, frozenset(roots)

    def _check_header(self, signed):
        if not isinstance(signed, str) or not 20 <= len(signed) <= 24000:
            raise ValueError('signed_header')
        header = v.decode(jwt.utils.base64url_decode(signed.split('.', 1)[0]).decode('utf-8'))
        if not isinstance(header, dict) or header.get('alg') != 'ES256' or 'crit' in header:
            raise ValueError('signed_header')
        chain = header.get('x5c')
        if not isinstance(chain, list) or len(chain) != 3:
            raise ValueError('signed_header')
        decoded = []
        for encoded in chain:
            if not isinstance(encoded, str) or not 1 <= len(encoded) <= 16384:
                raise ValueError('signed_header')
            certificate = base64.b64decode(encoded, validate=True)
            if base64.b64encode(certificate).decode('ascii') != encoded:
                raise ValueError('signed_header')
            if x509.load_der_x509_certificate(certificate).public_bytes(serialization.Encoding.DER) != certificate:
                raise ValueError('signed_header')
            decoded.append(certificate)
        if decoded[2] not in self.roots:
            raise ValueError('signed_header')

    def verify_and_decode_signed_transaction(self, signed):
        self._check_header(signed)
        return self.verifier.verify_and_decode_signed_transaction(signed)

    def verify_and_decode_renewal_info(self, signed):
        self._check_header(signed)
        return self.verifier.verify_and_decode_renewal_info(signed)

    def verify_and_decode_notification(self, signed):
        self._check_header(signed)
        return self.verifier.verify_and_decode_notification(signed)


class DaemonWorkers:
    """A bounded daemon pool without executor shutdown joining stalled OCSP.

    Cancellation/deadline releases the waiter, not the underlying worker slot.
    One instance is shared by the production verifier and status resolver.
    """
    def __init__(self, capacity=2):
        self.slots = threading.BoundedSemaphore(capacity)

    async def run(self, work, timeout=8):
        if not self.slots.acquire(blocking=False):
            raise SubscriptionError(503, 'purchase_status_unavailable')
        loop = asyncio.get_running_loop()
        future = loop.create_future()

        def finish(result, error):
            if not future.done():
                if error:
                    future.set_exception(error)
                else:
                    future.set_result(result)

        def target():
            result, error = None, None
            try:
                result = work()
            except Exception as exc:
                error = exc if isinstance(exc, SubscriptionError) else SubscriptionError(503, 'purchase_status_unavailable')
            finally:
                self.slots.release()
                try:
                    loop.call_soon_threadsafe(finish, result, error)
                except RuntimeError:
                    pass

        threading.Thread(target=target, daemon=True).start()
        try:
            return await asyncio.wait_for(future, timeout)
        except TimeoutError:
            raise SubscriptionError(503, 'purchase_status_unavailable') from None


async def load_apple_verifier(env=None):
    env = os.environ if env is None else env
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes
        from appstoreserverlibrary.models.Environment import Environment
        from appstoreserverlibrary.signed_data_verifier import SignedDataVerifier
        bundle, environment = env.get('APPLE_STORE_BUNDLE_ID'), env.get('APPLE_STORE_ENVIRONMENT')
        app_id = int(env.get('APPLE_STORE_APP_APPLE_ID', '0'))
        paths = json.loads(env.get('APPLE_STORE_ROOT_PATHS', 'null'))
        if (not isinstance(bundle, str) or not re.fullmatch(r'[A-Za-z0-9.-]{3,255}', bundle) or
                environment not in ('Sandbox', 'Production') or not 0 < app_id <= 2**53 - 1 or
                not isinstance(paths, list) or not 1 <= len(paths) <= 8):
            return None
        roots = []
        for path in paths:
            raw = read_secure(path, 32768)
            # Apple SDK expects DER roots, not arbitrary PEM trust material.
            cert = x509.load_der_x509_certificate(raw)
            if cert.subject != cert.issuer or not cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca:
                return None
            cert.verify_directly_issued_by(cert)
            # Pin the published Apple Root CA / G2 / G3 DER certificates. A
            # self-signed test certificate naming Apple is not a trust anchor.
            if cert.fingerprint(hashes.SHA256()).hex() not in {
                '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179',
                'c2b9b042dd57830e7d117dac55ac8ae19407d38e41d88f3215bc3a890444a050',
                'b0b1730ecbc7ff4505142c49f1295e6eda6bcaed7e2c68c5be91b5a11001f024',
            }:
                return None
            roots.append(raw)
        verifier = RootBoundVerifier(SignedDataVerifier(roots, True, Environment(environment), bundle, app_id), roots)
        return dict(verifier=verifier, bundleId=bundle, environment=environment, appAppleId=app_id,
                    _workers=DaemonWorkers(), _production=True)
    except Exception:
        return None


class Subscriptions:
    def __init__(self, apple=None, clock=None):
        self.apple = apple
        self.clock = clock or (lambda: int(time.time() * 1000))
        self.requires_current = bool(apple and callable(apple.get('current_status')))
        self.workers = apple.get('_workers', DaemonWorkers()) if apple else DaemonWorkers()
        self.notification_workers = DaemonWorkers(capacity=1)

    @property
    def available(self):
        return bool(self.apple and self.apple.get('environment') in ('Sandbox', 'Production') and
                    (not self.apple.get('_production') or self.requires_current))

    def require_available(self):
        if not self.available:
            raise SubscriptionError(503, 'purchases_unavailable')

    async def verify(self, method, signed):
        self.require_available()
        def decode():
            try:
                return getattr(self.apple['verifier'], method)(signed)
            except Exception:
                reject()
        try:
            # Public outer JWS verification must not consume owner-request slots
            # before its signature and app binding have been established.
            workers = self.notification_workers if method == 'verify_and_decode_notification' else self.workers
            return plain(await workers.run(decode))
        except SubscriptionError as error:
            if error.status == 503 and str(error) == 'purchase_status_unavailable':
                raise
            reject()
        except Exception:
            reject()

    def validate_transaction(self, t):
        a = self.apple
        if (not isinstance(t, dict) or t.get('bundleId') != a['bundleId'] or t.get('environment') != a['environment'] or
                t.get('productId') not in PRODUCTS or t.get('type') != 'Auto-Renewable Subscription' or
                t.get('inAppOwnershipType') != 'PURCHASED' or not decimal(t.get('originalTransactionId')) or
                not decimal(t.get('transactionId')) or not valid_uuid(t.get('appAccountToken')) or
                not all(millis(t.get(k)) for k in ('purchaseDate', 'expiresDate', 'signedDate')) or
                t['purchaseDate'] >= t['expiresDate'] or t['purchaseDate'] > t['signedDate'] or
                t['signedDate'] > self.clock() + 60000 or
                ('revocationDate' in t and (not millis(t['revocationDate']) or t['revocationDate'] > t['signedDate']))):
            reject()
        t = dict(t)
        # Offer type 1 alone is not a trial: introductory offers can be paid.
        # Only signed Apple payment-mode metadata identifies a free trial.
        discount = t.get('offerDiscountType')
        if discount is not None and discount not in ('FREE_TRIAL', 'PAY_AS_YOU_GO', 'PAY_UP_FRONT'):
            reject()
        if discount == 'FREE_TRIAL':
            reject()
        t['appAccountToken'] = t['appAccountToken'].lower()
        return t

    @staticmethod
    def body(body, field):
        if (not isinstance(body, dict) or set(body) != {field} or
                not isinstance(body[field], str) or not 20 <= len(body[field]) <= 24000):
            raise SubscriptionError(400, 'invalid_request')
        return body[field]

    async def verified_body(self, body):
        return self.validate_transaction(await self.verify('verify_and_decode_signed_transaction', self.body(body, 'signedTransactionInfo')))

    async def current(self, anchor):
        self.require_available()
        if not self.requires_current:
            return dict(transaction=anchor, status=None, checkedAt=None)
        try:
            result = await self.apple['current_status'](anchor)
            t = result.get('transaction', {})
            if (result.get('outcome') not in ('grant', 'non_grant') or result.get('status') not in (1, 2, 3, 4, 5) or
                    not millis(result.get('checkedAt')) or result['checkedAt'] > self.clock() + 60000 or
                    any(t.get(k) != anchor.get(k) for k in ('appAccountToken', 'originalTransactionId', 'environment'))):
                raise ValueError()
            return result
        except Exception:
            raise SubscriptionError(503, 'purchase_status_unavailable') from None

    async def apply(self, c, user_id, t, state=None):
        user_id = str(user_id)
        if t['appAccountToken'] != user_id:
            reject()
        if self.requires_current and (not state or state.get('transaction') is not t):
            raise SubscriptionError(503, 'purchase_status_unavailable')
        store_status = state.get('status') if state else None
        checked = date(state.get('checkedAt')) if state else None
        await c.execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', f"apple:{t['environment']}:{t['transactionId']}")
        await c.execute('INSERT INTO apple_subscription_owners(environment,original_transaction_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', t['environment'], t['originalTransactionId'], uuid.UUID(user_id))
        owner = await c.fetchrow('SELECT user_id FROM apple_subscription_owners WHERE environment=$1 AND original_transaction_id=$2 FOR UPDATE', t['environment'], t['originalTransactionId'])
        if not owner or str(owner['user_id']) != user_id:
            raise SubscriptionError(409, 'purchase_owner_conflict')

        async def update_head():
            if not self.requires_current:
                return
            await c.execute('''UPDATE apple_subscription_owners SET current_transaction_id=$3,status_checked_at=$4,status_grant=$5
              WHERE environment=$1 AND original_transaction_id=$2 AND
              (status_checked_at IS NULL OR status_checked_at<$4 OR
                (status_checked_at=$4 AND (NOT $5::boolean OR (status_grant AND NOT EXISTS (
                  SELECT 1 FROM apple_transactions old WHERE old.environment=$1 AND
                    old.transaction_id=apple_subscription_owners.current_transaction_id AND
                    (old.purchase_at,old.signed_at,old.transaction_id)>($6::timestamptz,$7::timestamptz,$3::text)
                )))))''', t['environment'], t['originalTransactionId'], t['transactionId'], checked,
                state['outcome'] == 'grant', date(t['purchaseDate']), date(t['signedDate']))

        p = await c.fetchrow('SELECT * FROM apple_transactions WHERE environment=$1 AND transaction_id=$2 FOR UPDATE', t['environment'], t['transactionId'])
        if p and (p['original_transaction_id'] != t['originalTransactionId'] or str(p['user_id']) != user_id):
            raise SubscriptionError(409, 'purchase_owner_conflict')
        newer = store_status is not None and (not p or p['store_checked_at'] is None or checked > p['store_checked_at'] or
                  (checked == p['store_checked_at'] and (store_status != 1 or p['store_status'] == 1)))
        if p and t['signedDate'] <= ms(p['signed_at']):
            if t['signedDate'] == ms(p['signed_at']) and (
                    p['product_id'] != t['productId'] or ms(p['purchase_at']) != t['purchaseDate'] or
                    ms(p['expires_at']) != t['expiresDate'] or ms(p['revoked_at']) != t.get('revocationDate') or
                    p['upgraded'] != (t.get('isUpgraded') is True)):
                reject()
            if newer and (p['store_status'] != 5 or store_status == 5):
                await c.execute('UPDATE apple_transactions SET store_status=$3,store_checked_at=$4 WHERE environment=$1 AND transaction_id=$2', t['environment'], t['transactionId'], store_status, checked)
            await update_head()
            return {'updated': False}
        if p and ((p['revoked_at'] and 'revocationDate' not in t) or (p['store_status'] == 5 and store_status != 5)):
            reject()
        await c.execute('''INSERT INTO apple_transactions(environment,transaction_id,original_transaction_id,user_id,product_id,purchase_at,expires_at,signed_at,revoked_at,upgraded,store_status,store_checked_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(environment,transaction_id) DO UPDATE SET
          product_id=EXCLUDED.product_id,purchase_at=EXCLUDED.purchase_at,expires_at=EXCLUDED.expires_at,
          signed_at=EXCLUDED.signed_at,revoked_at=EXCLUDED.revoked_at,upgraded=EXCLUDED.upgraded,
          store_status=EXCLUDED.store_status,store_checked_at=EXCLUDED.store_checked_at''',
          t['environment'], t['transactionId'], t['originalTransactionId'], uuid.UUID(user_id), t['productId'],
          date(t['purchaseDate']), date(t['expiresDate']), date(t['signedDate']), date(t.get('revocationDate')),
          t.get('isUpgraded') is True, store_status if newer or not p else p['store_status'], checked if newer or not p else p['store_checked_at'])
        await update_head()
        return {'updated': True}

    async def active(self, c, user_id):
        now = self.clock()
        grant = await benefits.active(c, user_id, date(now))
        apple = await self.apple_active(c, user_id, now)
        candidates = [e for e in (grant, apple) if e]
        return (max(candidates, key=lambda e: (benefits.TIERS[e['tier']], e['expiresAt']))
                if candidates else dict(tier='free', periodId=None, expiresAt=None, source='none'))

    async def apple_active(self, c, user_id, now):
        # Preserve Apple's verified historical/current-head decision independently
        # of non-Apple entitlements. Unconfigured Apple must not hide a coupon.
        if not self.available:
            return None
        t = await c.fetchrow('''WITH latest AS (
          SELECT DISTINCT ON (environment,original_transaction_id) * FROM apple_transactions
          WHERE user_id=$1 AND environment=$3 AND NOT $4::boolean
          ORDER BY environment,original_transaction_id,purchase_at DESC,signed_at DESC,transaction_id DESC
        ), selected AS (
          SELECT * FROM latest UNION ALL
          SELECT t.* FROM apple_transactions t JOIN apple_subscription_owners o
            ON o.environment=t.environment AND o.original_transaction_id=t.original_transaction_id
              AND o.current_transaction_id=t.transaction_id AND o.user_id=t.user_id
          WHERE t.user_id=$1 AND t.environment=$3 AND $4::boolean AND o.status_grant AND o.status_checked_at IS NOT NULL
        ) SELECT * FROM selected WHERE revoked_at IS NULL AND NOT upgraded AND purchase_at<=$2 AND expires_at>$2
          AND (NOT $4::boolean OR store_status=1)
          ORDER BY CASE WHEN product_id IN ('com.quotadock.app.pro.monthly','com.quotadock.app.pro.annual') THEN 0 ELSE 1 END, expires_at DESC LIMIT 1''',
          uuid.UUID(str(user_id)), date(now), self.apple['environment'], self.requires_current)
        return dict(tier=PRODUCTS[t['product_id']], periodId=benefit_period(t, now), expiresAt=t['expires_at'], source='apple') if t else None

    async def decode_notification(self, body):
        self.require_available()
        n = await self.verify('verify_and_decode_notification', self.body(body, 'signedPayload'))
        if not isinstance(n, dict) or not isinstance(n.get('data'), dict):
            reject()
        data = n.get('data', {})
        if (n.get('version') != '2.0' or not valid_uuid(n.get('notificationUUID')) or
                not millis(n.get('signedDate')) or n['signedDate'] > self.clock() + 60000 or
                data.get('bundleId') != self.apple['bundleId'] or data.get('environment') != self.apple['environment'] or
                (data.get('appAppleId') != self.apple['appAppleId'] and
                 not (self.apple['environment'] == 'Sandbox' and 'appAppleId' not in data))):
            reject()
        n['notificationUUID'] = n['notificationUUID'].lower()
        if not data.get('signedTransactionInfo'):
            if n.get('notificationType') == 'TEST':
                return dict(notification=n, transaction=None)
            reject()
        t = await self.verified_body({'signedTransactionInfo': data['signedTransactionInfo']})
        if t['signedDate'] > n['signedDate'] + 60000 or (n.get('notificationType') in ('REFUND', 'REVOKE') and 'revocationDate' not in t):
            reject()
        return dict(notification=n, transaction=t)

    async def notification(self, c, decoded, state=None):
        n = decoded['notification']
        t = state['transaction'] if state else decoded['transaction']
        if not t:
            return {'updated': False}
        user = await c.fetchrow('SELECT id FROM users WHERE id=$1 FOR UPDATE', uuid.UUID(t['appAccountToken']))
        if not user:
            return {'updated': False}
        seen = await c.fetchrow('''INSERT INTO apple_notifications(environment,notification_uuid,user_id,signed_at)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING notification_uuid''',
          t['environment'], uuid.UUID(n['notificationUUID']), uuid.UUID(t['appAccountToken']), date(n['signedDate']))
        if not seen:
            return {'updated': False}
        return await self.apply(c, user['id'], t, state)
