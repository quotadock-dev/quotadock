// Cookie-only same-origin transport. Never render server error bodies or retain secrets.
export type User = { id: string; username: string };
export type Provider = { id: string; name: string; docsUrl: string; metricsKind: string };
export type Config = { enabled: boolean; termsVersion: string; legalReady: boolean; custodyReady: boolean; cliReady?: boolean; providers: Provider[] };
export type Session = { user: User; termsVersion: string; consentRequired: boolean };
export type Metric = { kind: 'balance'; currency: 'USD' | 'CNY'; remaining: number } | { kind: 'key_budget'; currency: 'USD'; remaining: number | null; limit: number | null; used: number; resetPeriod: string | null };
export type Connection = { id: string; provider: string; label: string; keyConfigured: true; status: string; version: number; checkedAt: string | null; modelCount: number | null; metricsState: string; metrics: Metric[]; lastError: string | null };
export class ApiError extends Error { constructor(public status: number) { super(`Request failed (${status})`); } }
type Guard<T> = (value: unknown) => value is T;
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string' && v.length <= 4096;
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const nullable = (v: unknown) => v === null || number(v);
export const isUser: Guard<User> = (v): v is User => object(v) && string(v.id) && string(v.username);
export const isConfig: Guard<Config> = (v): v is Config => object(v) && typeof v.enabled === 'boolean' && string(v.termsVersion) && typeof v.legalReady === 'boolean' && typeof v.custodyReady === 'boolean' && (!Object.hasOwn(v, 'cliReady') || typeof v.cliReady === 'boolean') && Array.isArray(v.providers) && v.providers.length <= 100 && v.providers.every(p => object(p) && string(p.id) && string(p.name) && string(p.metricsKind) && string(p.docsUrl) && /^https:\/\//.test(p.docsUrl));
export const isSession: Guard<Session> = (v): v is Session => object(v) && isUser(v.user) && string(v.termsVersion) && typeof v.consentRequired === 'boolean';
const isMetric: Guard<Metric> = (v): v is Metric => object(v) && (v.kind === 'balance' ? ['USD', 'CNY'].includes(String(v.currency)) && number(v.remaining) : v.kind === 'key_budget' && v.currency === 'USD' && nullable(v.remaining) && nullable(v.limit) && number(v.used) && (v.resetPeriod === null || string(v.resetPeriod)));
export const isConnection: Guard<Connection> = (v): v is Connection => object(v) && !('key' in v) && string(v.id) && string(v.provider) && string(v.label) && v.keyConfigured === true && ['unchecked', 'ready', 'invalid_key', 'permission_denied', 'rate_limited', 'unavailable'].includes(String(v.status)) && Number.isSafeInteger(v.version) && (v.checkedAt === null || (string(v.checkedAt) && Number.isFinite(Date.parse(v.checkedAt)))) && (v.modelCount === null || (Number.isSafeInteger(v.modelCount) && Number(v.modelCount) >= 0)) && ['available', 'not_exposed', 'unavailable'].includes(String(v.metricsState)) && Array.isArray(v.metrics) && v.metrics.length <= 100 && v.metrics.every(isMetric) && (v.lastError === null || string(v.lastError));
export const isConnections: Guard<{ connections: Connection[] }> = (v): v is { connections: Connection[] } => object(v) && Array.isArray(v.connections) && v.connections.length <= 1000 && v.connections.every(isConnection);
export type Auth = { user: User; recoveryCodes?: string[] } | { mfaRequired: true; challenge: string; expiresAt: string };
export const isAuth: Guard<Auth> = (v): v is Auth => object(v) && (isUser(v.user) ? (v.recoveryCodes === undefined || (Array.isArray(v.recoveryCodes) && v.recoveryCodes.length <= 100 && v.recoveryCodes.every(string))) : v.mfaRequired === true && string(v.challenge) && string(v.expiresAt));
export const isRecovery: Guard<{ reauthenticate: true }> = (v): v is { reauthenticate: true } => object(v) && v.reauthenticate === true;
export type SecurityStatus = { enabled: boolean; replacementRequired: boolean };
export type Enrollment = { enrollmentToken: string; otpauthUri: string; expiresAt: string; restricted: true };
export const isSecurity: Guard<SecurityStatus> = (v): v is SecurityStatus => object(v) && typeof v.enabled === 'boolean' && typeof v.replacementRequired === 'boolean';
export const isEnrollment: Guard<Enrollment> = (v): v is Enrollment => object(v) && string(v.enrollmentToken) && /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(v.enrollmentToken) && string(v.otpauthUri) && /^otpauth:\/\/totp\/[^?#]+\?/.test(v.otpauthUri) && /^[A-Z2-7]{16,128}$/.test(new URLSearchParams(v.otpauthUri.split('?')[1]).get('secret') ?? '') && string(v.expiresAt) && Number.isFinite(Date.parse(v.expiresAt)) && v.restricted === true;
export const isCodes: Guard<{ recoveryCodes: string[] }> = (v): v is { recoveryCodes: string[] } => object(v) && Array.isArray(v.recoveryCodes) && v.recoveryCodes.length === 10 && v.recoveryCodes.every(code => typeof code === 'string' && /^[A-Za-z0-9_-]{32}$/.test(code)) && new Set(v.recoveryCodes).size === 10;
export const isConfirmed: Guard<{ recoveryCodes: string[]; reauthenticate: true }> = (v): v is { recoveryCodes: string[]; reauthenticate: true } => isCodes(v) && isRecovery(v);
export async function api<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body: unknown, guard: Guard<T>, signal?: AbortSignal): Promise<T> {
  const adminPath = /^\/admin\/(?:session|overview|users\/page|users\/[0-9a-f-]{36}(?:\/(?:status|revoke|sessions\/[0-9a-f-]{36}|connections\/[0-9a-f-]{36}))?|operators(?:\/[0-9a-f-]{36})?|tickets\/(?:page|[0-9a-f-]{36}(?:\/messages)?)|audit\/page)(?:\?[^#]*)?$/;
  const billingPath = /^\/billing(?:\/(?:coupons\/[0-9a-f-]{36}\/redeem|payments|orders(?:\/[A-Za-z0-9_-]{6,64})?|confirm))?$/;
  const adminBillingPath = /^\/admin\/(?:plans(?:\/(?:free|plus|pro))?|users\/[0-9a-f-]{36}\/benefits(?:\/[0-9a-f-]{36}\/revoke)?|payments\/orders(?:\/[A-Za-z0-9_-]{6,64}\/cancel)?)$/;
  const securityPath = /^\/security(?:\/(?:totp\/(?:enroll|confirm|disable)|recovery-codes))?$/;
  const cliPath = /^\/cli-connections(?:\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?$/;
  if (!/^\/(?:config|session|usage(?:\/(?:claude|codex))?|connections(?:\/[^/?#]+(?:\/refresh)?)?|consent|me|auth\/(?:register|login|mfa(?:\/recover)?|refresh|logout|recover|reauth|recovery-codes))$/.test(path) && !cliPath.test(path) && !adminPath.test(path) && !securityPath.test(path) && !billingPath.test(path) && !adminBillingPath.test(path)) throw new Error('Invalid path');
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = window.setTimeout(abort, 12000);
  try {
    const url = new URL(`/v2/web${path}`, location.origin);
    if (url.origin !== location.origin || url.pathname + url.search !== `/v2/web${path}` || url.hash) throw new Error('Invalid origin or path');
    // A no-referrer document policy can serialize non-CORS POST Origin as null.
    // Keep same-origin CSRF identity without disclosing a referrer across origins.
    const response = await fetch(url, { method, credentials: 'same-origin', mode: 'same-origin', referrerPolicy: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal, headers: method === 'GET' ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { await response.body?.cancel(); throw new ApiError(response.status); }
    if (response.status === 204) { if (!guard(undefined)) throw new Error('Invalid empty response'); return undefined as T; }
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Invalid response');
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing body');
    let size = 0; let text = ''; const decoder = new TextDecoder();
    for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 262144) { await reader.cancel(); throw new Error('Response too large'); } text += decoder.decode(value, { stream: true }); }
    const value: unknown = JSON.parse(text + decoder.decode());
    if (!guard(value)) throw new Error('Invalid response');
    return value;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
export const empty: Guard<void> = (v): v is void => v === undefined;
