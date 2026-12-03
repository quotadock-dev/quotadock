"""Strict wire schemas. Keep camelCase and reject duplicate JSON members."""
import json
import re
from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, BeforeValidator, field_validator


def uuid(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", value):
        raise ValueError("uuid")
    parsed = UUID(value)
    if parsed.int not in (0, (1 << 128) - 1) and (parsed.variant != 'specified in RFC 4122' or parsed.version not in range(1, 9)):
        raise ValueError("uuid")
    return str(parsed)


def date(value):
    if not isinstance(value, str) or len(value) > 64 or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})", value):
        raise ValueError("date")
    if not value.endswith('Z') and (int(value[-5:-3]) > 23 or int(value[-2:]) > 59):
        raise ValueError("date")
    datetime.fromisoformat(value.replace('Z', '+00:00'))
    return value


def date_time(value):
    # Date.parse and the wire contract discard sub-millisecond precision.
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    return parsed.replace(microsecond=parsed.microsecond // 1000 * 1000)


Uuid = Annotated[str, BeforeValidator(uuid)]
Date = Annotated[str, BeforeValidator(date)]
Provider = Literal['claude', 'codex', 'gemini', 'grok']
Opaque = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{43}$')]
Ids = Annotated[list[Uuid], Field(min_length=1, max_length=50)]
providers = {'claude': 'Claude', 'codex': 'Codex', 'gemini': 'Gemini', 'grok': 'Grok'}


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Empty(Strict):
    pass


class Consent(Strict):
    quotaStorage: bool
    collectorProcessing: bool


class Auth(Strict):
    challengeId: Uuid
    identityToken: Annotated[str, Field(min_length=20, max_length=8192)]
    consent: Consent

    @field_validator('consent')
    @classmethod
    def agreed(cls, value):
        if not value.quotaStorage or not value.collectorProcessing:
            raise ValueError('consent')
        return value


class AppleNotification(Strict):
    payload: Annotated[str, Field(min_length=20, max_length=8192)]


class SessionRefresh(Strict):
    refreshToken: Opaque
    idempotencyKey: Uuid


class SessionRevoke(Strict):
    refreshToken: Opaque


class TotpProof(Strict):
    code: Annotated[str, Field(pattern=r'^[0-9]{6}$')]


class MfaLogin(TotpProof):
    challenge: Opaque


class MfaRecovery(Strict):
    challenge: Opaque
    recoveryCode: Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{32}$')]


class TotpConfirmation(TotpProof):
    enrollmentToken: Annotated[str, Field(pattern=r'^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$')]


class OperatorGrant(Strict):
    role: Literal['agent', 'manager', 'admin']
    enabled: bool
    expectedVersion: Annotated[int, Field(ge=0, le=9223372036854775806)]


class Account(Strict):
    provider: Provider


class History(Strict):
    enabled: bool


class Settings(Strict):
    autoMinutes: int
    backgroundCollection: bool | None = None

    @field_validator('autoMinutes')
    @classmethod
    def interval(cls, value):
        if value not in (20, 30, 60, 120):
            raise ValueError('interval')
        return value

    @field_validator('backgroundCollection')
    @classmethod
    def nonnull(cls, value):
        if value is None:
            raise ValueError('boolean')
        return value


class Refresh(Strict):
    accountIds: Ids
    mode: Literal['auto', 'force', 'live']
    idempotencyKey: Uuid

    @field_validator('accountIds')
    @classmethod
    def unique(cls, value):
        if len(set(value)) != len(value):
            raise ValueError('duplicate')
        return value


class Approve(Strict):
    code: Annotated[str, Field(pattern=r'^[A-F0-9]{8}$')]
    accountIds: Ids
    unique = field_validator('accountIds')(Refresh.unique.__func__)


class Window(Strict):
    id: Literal['primary', 'secondary', 'tertiary']
    label: Literal['Session', 'Weekly', 'Monthly', 'Daily', 'Credits', 'Pro', 'Flash', 'Flash Lite', '5-hour', '7-day', 'Pro tier', 'Flash tier', 'Flash Lite tier', 'Additional', 'Secondary']
    remainingPercent: Annotated[float, Field(ge=0, le=100, allow_inf_nan=False)] | None
    resetsAt: Date | None


class Observation(Strict):
    accountId: Uuid
    provider: Provider
    plan: Literal['Free', 'Plus', 'Pro', 'Max', 'Max 5x', 'Max 20x', 'Team', 'Enterprise', 'Standard', 'Google AI Pro', 'Google AI Ultra', 'SuperGrok', 'SuperGrok Heavy', 'ChatGPT Plus', 'ChatGPT Pro', 'Claude Pro', 'Claude Max'] | None
    state: Literal['available', 'unavailable', 'error']
    source: Literal['codexbar']
    observedAt: Date | None
    windows: Annotated[list[Window], Field(max_length=3)]

    @field_validator('windows')
    @classmethod
    def unique(cls, value):
        if len({w.id for w in value}) != len(value):
            raise ValueError('duplicate')
        return value


class Complete(Strict):
    observations: Annotated[list[Observation], Field(min_length=1, max_length=50)]

    @field_validator('observations')
    @classmethod
    def unique(cls, value):
        if len({o.accountId for o in value}) != len(value):
            raise ValueError('duplicate')
        return value


def decode(data):
    def pairs(entries):
        result = {}
        for key, value in entries:
            if key in result:
                raise ValueError('duplicate')
            result[key] = value
        return result
    return json.loads(data, object_pairs_hook=pairs, parse_constant=lambda _: (_ for _ in ()).throw(ValueError('number')))


def page(entries):
    result = dict(entries)
    if len(result) != len(entries) or set(result) - {'after', 'limit'}:
        raise ValueError('query')
    limit = result.get('limit', '50')
    if not re.fullmatch(r'[1-9][0-9]*', limit) or not 1 <= int(limit) <= 250:
        raise ValueError('limit')
    return uuid(result['after']) if 'after' in result else None, int(limit)


def history_page(entries):
    result = dict(entries)
    if len(result) != len(entries) or set(result) - {'before', 'limit'}:
        raise ValueError('query')
    limit = result.get('limit', '50')
    if not re.fullmatch(r'[1-9][0-9]*', limit) or not 1 <= int(limit) <= 250:
        raise ValueError('limit')
    before = result.get('before')
    if before is not None:
        if not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', before):
            raise ValueError('cursor')
        before = date_time(date(before))
    return before, int(limit)
