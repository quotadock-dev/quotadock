"""Transaction-scoped non-Apple benefits; callers own commit and authorization.

Catalog availability controls new purchases, never previously issued access.
No expiration or revocation path deletes over-limit accounts or collectors.
"""
import calendar
from datetime import datetime, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo

from .support import SupportError, identifier


WELCOME_CAMPAIGN = 'welcome_plus_month_v1'
TIERS = {'free': 0, 'plus': 1, 'pro': 2}
SEOUL = ZoneInfo('Asia/Seoul')


def account_limit(tier):
    return {'free': 3, 'plus': 10, 'pro': 25}[tier]


def moment(value):
    if isinstance(value, datetime):
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError('aware datetime required')
        return value
    return datetime.fromtimestamp(value / 1000, timezone.utc)


def calendar_end(start, months):
    """Calendar months in Seoul, clamped from the original start anchor."""
    if type(months) is not int or not 1 <= months <= 12:
        raise ValueError('months must be 1–12')
    start = moment(start).astimezone(SEOUL)
    year, month = divmod(start.year * 12 + start.month - 1 + months, 12)
    return start.replace(year=year, month=month + 1,
                         day=min(start.day, calendar.monthrange(year, month + 1)[1]))


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z') if value else None


def grant_wire(row, now):
    status = ('revoked' if row['revoked_at'] else 'issued' if row['starts_at'] is None or row['starts_at'] > moment(now)
              else 'expired' if row['expires_at'] <= moment(now) else 'active')
    return {'id': str(row['id']), 'tier': row['tier'], 'status': status,
            'startsAt': stamp(row['starts_at']), 'expiresAt': stamp(row['expires_at']),
            'source': row['source']}


async def issue_welcome(c, uid, now):
    """Only registration calls this; a revoked campaign still counts as issued."""
    await c.execute('''INSERT INTO benefit_grants(id,user_id,source,campaign,tier,created_at)
        VALUES($1,$2,'signup_coupon',$3,'plus',$4) ON CONFLICT DO NOTHING''',
        uuid4(), identifier(uid), WELCOME_CAMPAIGN, moment(now))


async def active(c, uid, now):
    row = await c.fetchrow('''SELECT * FROM benefit_grants WHERE user_id=$1
        AND revoked_at IS NULL AND starts_at<=$2 AND expires_at>$2
        ORDER BY CASE tier WHEN 'pro' THEN 0 ELSE 1 END,expires_at DESC,id LIMIT 1''',
        identifier(uid), moment(now))
    return ({'tier': row['tier'], 'periodId': 'benefit:' + str(row['id']),
             'expiresAt': row['expires_at'], 'source': row['source']} if row else None)


async def catalog(c):
    rows = await c.fetch("SELECT * FROM benefit_plans ORDER BY CASE tier WHEN 'free' THEN 0 WHEN 'plus' THEN 1 ELSE 2 END")
    return [{'tier': r['tier'], 'monthlyPrice': r['monthly_price'], 'annualPrice': r['annual_price'],
             'enabled': r['enabled'], 'version': r['version'], 'accounts': account_limit(r['tier']),
             'collectors': {'free': 1, 'plus': 3, 'pro': 5}[r['tier']]} for r in rows]


async def grants(c, uid, now):
    return [grant_wire(r, now) for r in await c.fetch(
        'SELECT * FROM benefit_grants WHERE user_id=$1 ORDER BY created_at,id', identifier(uid))]


async def snapshot(c, uid, now, activation_available):
    # The caller merges Subscriptions.active: importing it here would create a
    # cycle and would make this module depend on Apple provider availability.
    return {'plans': await catalog(c),
            'coupons': [r for r in await grants(c, uid, now) if r['source'] == 'signup_coupon'],
            'activationAvailable': bool(activation_available)}


async def redeem(c, uid, coupon_id, now, activation_available):
    uid, coupon_id, now = identifier(uid), identifier(coupon_id), moment(now)
    # User-before-grant ordering matches management and payment lifecycle paths.
    user = await c.fetchrow('SELECT disabled FROM users WHERE id=$1 FOR UPDATE', uid)
    if not user:
        raise SupportError(404, 'not_found')
    if user['disabled']:
        raise SupportError(403, 'forbidden')
    row = await c.fetchrow("SELECT * FROM benefit_grants WHERE id=$1 AND user_id=$2 AND source='signup_coupon' FOR UPDATE", coupon_id, uid)
    if not row:
        raise SupportError(404, 'not_found')
    if row['revoked_at']:
        raise SupportError(409, 'coupon_revoked')
    if row['starts_at'] is None:
        if not activation_available:
            raise SupportError(503, 'benefit_activation_unavailable')
        await c.execute('UPDATE benefit_grants SET starts_at=$2,expires_at=$3 WHERE id=$1',
                        coupon_id, now, calendar_end(now, 1))
    return await snapshot(c, uid, now, activation_available)


async def payment_grant(c, uid, order_id, tier, starts_at, expires_at):
    """Idempotent paid-order projection; retries cannot resurrect revocations."""
    uid, reference = identifier(uid), str(order_id)
    starts_at, expires_at = moment(starts_at), moment(expires_at)
    if tier not in ('plus', 'pro') or expires_at <= starts_at or not reference:
        raise SupportError(400, 'invalid_request')
    if not await c.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', uid):
        raise SupportError(404, 'not_found')
    await c.execute('''INSERT INTO benefit_grants(id,user_id,source,reference,tier,starts_at,expires_at,created_at)
        VALUES($1,$2,'web_payment',$3,$4,$5,$6,$5) ON CONFLICT DO NOTHING''',
        uuid4(), uid, reference, tier, starts_at, expires_at)
    row = await c.fetchrow("SELECT * FROM benefit_grants WHERE source='web_payment' AND reference=$1 FOR UPDATE", reference)
    if (row['user_id'], row['tier'], row['starts_at'], row['expires_at']) != (uid, tier, starts_at, expires_at):
        raise SupportError(409, 'payment_grant_conflict')
    return grant_wire(row, starts_at)


async def revoke_payment(c, order_id, now):
    # Caller serializes the order and owns the user row before this projection.
    await c.execute("""UPDATE benefit_grants SET revoked_at=COALESCE(revoked_at,$2),
        revoke_reason=COALESCE(revoke_reason,'payment reversed')
        WHERE source='web_payment' AND reference=$1""", str(order_id), moment(now))
