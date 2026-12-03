import { api, empty, isUser, type User } from './webApi';

export type Role = 'agent' | 'manager' | 'admin';
export type Operator = { role: Role; enabled: boolean; version: number };
export type AdminSession = { user: User; role: Role; reauthRequired: boolean };
export type Member = { id: string; username: string | null; createdAt: string; disabled: boolean; version: number; mfaEnabled: boolean; connections: number; sessions: number; collectors: number; tier: string; operator: Operator | null };
export type AdminConnection = { id: string; provider: string; label: string; keyConfigured: true; status: string; version: number; checkedAt: string | null; metricsState: string; lastError: string | null };
export type MemberDetail = { user: Member; connections: AdminConnection[]; sessions: { id: string; expiresAt: string }[]; collectors: { id: string; expiresAt: string; lastPolledAt: string | null; accountCount: number }[]; subscription: { tier: string; status: string; source: string; expiresAt: string | null } };
export type Overview = { users: { total: number; active: number; suspended: number }; connections: { total: number; byProvider: Record<string, number>; byStatus: Record<string, number> }; sessions: { active: number; collectors: number }; tickets: { open: number; waiting: number; resolved: number }; readiness: { webEnabled: boolean; legalReady: boolean; custodyReady: boolean }; billing: { mode: 'not_enabled' | 'test' } };
export type Audit = { id: string; actorId: string | null; targetId: string | null; action: string; reason: string | null; createdAt: string };
export type Ticket = { id: string; subject: string; category: string; status: 'open' | 'waiting' | 'resolved'; createdAt: string; updatedAt: string; ownerId: string; assigneeId: string | null };
export type TicketDetail = { ticket: Ticket; messages: { id: number; message: string; staff: boolean; internal: boolean; createdAt: string }[] };
export type Page<T> = { nextCursor: string | null } & T;

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 4096;
const nullableText = (v: unknown): v is string | null => v === null || text(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
const role = (v: unknown): v is Role => v === 'agent' || v === 'manager' || v === 'admin';
const time = (v: unknown): v is string => text(v) && Number.isFinite(Date.parse(v));
const nullableTime = (v: unknown): v is string | null => v === null || time(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const list = <T>(v: unknown, guard: (item: unknown) => item is T): v is T[] => Array.isArray(v) && v.length <= 100 && v.every(guard);
const counts = (v: unknown): v is Record<string, number> => object(v) && Object.keys(v).length <= 100 && Object.entries(v).every(([k, n]) => k.length <= 80 && count(n));
const operator = (v: unknown): v is Operator => object(v) && role(v.role) && bool(v.enabled) && count(v.version);
export const isAdminSession = (v: unknown): v is AdminSession => object(v) && isUser(v.user) && role(v.role) && bool(v.reauthRequired);
const member = (v: unknown): v is Member => object(v) && id(v.id) && nullableText(v.username) && time(v.createdAt) && bool(v.disabled) && count(v.version) && bool(v.mfaEnabled) && count(v.connections) && count(v.sessions) && count(v.collectors) && text(v.tier) && (v.operator === null || operator(v.operator));
const connection = (v: unknown): v is AdminConnection => object(v) && !('key' in v) && !('ciphertext' in v) && id(v.id) && text(v.provider) && text(v.label) && v.keyConfigured === true && text(v.status) && count(v.version) && nullableTime(v.checkedAt) && text(v.metricsState) && nullableText(v.lastError);
const family = (v: unknown): v is MemberDetail['sessions'][number] => object(v) && id(v.id) && time(v.expiresAt);
const collector = (v: unknown): v is MemberDetail['collectors'][number] => object(v) && id(v.id) && time(v.expiresAt) && nullableTime(v.lastPolledAt) && count(v.accountCount);
const subscription = (v: unknown): v is MemberDetail['subscription'] => object(v) && text(v.tier) && text(v.status) && text(v.source) && nullableTime(v.expiresAt);
const detail = (v: unknown): v is MemberDetail => object(v) && member(v.user) && list(v.connections, connection) && list(v.sessions, family) && list(v.collectors, collector) && subscription(v.subscription);
const overview = (v: unknown): v is Overview => object(v) && object(v.users) && count(v.users.total) && count(v.users.active) && count(v.users.suspended) && object(v.connections) && count(v.connections.total) && counts(v.connections.byProvider) && counts(v.connections.byStatus) && object(v.sessions) && count(v.sessions.active) && count(v.sessions.collectors) && object(v.tickets) && count(v.tickets.open) && count(v.tickets.waiting) && count(v.tickets.resolved) && object(v.readiness) && bool(v.readiness.webEnabled) && bool(v.readiness.legalReady) && bool(v.readiness.custodyReady) && object(v.billing) && (v.billing.mode === 'not_enabled' || v.billing.mode === 'test');
const audit = (v: unknown): v is Audit => object(v) && text(v.id) && nullableText(v.actorId) && nullableText(v.targetId) && text(v.action) && nullableText(v.reason) && time(v.createdAt);
const ticket = (v: unknown): v is Ticket => object(v) && id(v.id) && text(v.subject) && text(v.category) && ['open', 'waiting', 'resolved'].includes(String(v.status)) && time(v.createdAt) && time(v.updatedAt) && id(v.ownerId) && (v.assigneeId === null || id(v.assigneeId));
const message = (v: unknown): v is TicketDetail['messages'][number] => object(v) && count(v.id) && text(v.message) && bool(v.staff) && bool(v.internal) && time(v.createdAt);
const ticketDetail = (v: unknown): v is TicketDetail => object(v) && ticket(v.ticket) && list(v.messages, message);
const members = (v: unknown): v is Page<{ users: Member[] }> => object(v) && list(v.users, member) && nullableText(v.nextCursor);
const tickets = (v: unknown): v is Page<{ tickets: Ticket[] }> => object(v) && list(v.tickets, ticket) && nullableText(v.nextCursor);
const events = (v: unknown): v is Page<{ events: Audit[] }> => object(v) && list(v.events, audit) && nullableText(v.nextCursor);
const ok = (v: unknown): v is { ok: true } => object(v) && v.ok === true;
const operatorResult = (v: unknown): v is Operator & { userId: string } => object(v) && id(v.userId) && operator(v);
const ticketResult = (v: unknown): v is { ticket: Ticket } => object(v) && ticket(v.ticket);
const query = (values: Record<string, string>) => { const params = new URLSearchParams({ limit: '25', ...values }); return `?${params}`; };

export const admin = {
  session: (signal?: AbortSignal) => api('/admin/session', 'GET', undefined, isAdminSession, signal),
  overview: (signal?: AbortSignal) => api('/admin/overview', 'GET', undefined, overview, signal),
  members: (q: string, before = '', signal?: AbortSignal) => api(`/admin/users/page${query({ ...(q ? { q } : {}), ...(before ? { before } : {}) })}`, 'GET', undefined, members, signal),
  member: (user: string, signal?: AbortSignal) => api(`/admin/users/${user}`, 'GET', undefined, detail, signal),
  status: (user: Member, disabled: boolean, reason: string) => api(`/admin/users/${user.id}/status`, 'PUT', { disabled, expectedVersion: user.version, reason }, empty),
  revoke: (user: string, reason: string) => api(`/admin/users/${user}/revoke`, 'POST', { reason }, empty),
  revokeFamily: (user: string, family: string, reason: string) => api(`/admin/users/${user}/sessions/${family}`, 'DELETE', { reason }, empty),
  removeConnection: (user: string, item: AdminConnection, reason: string) => api(`/admin/users/${user}/connections/${item.id}`, 'DELETE', { expectedVersion: item.version, reason }, empty),
  operator: (user: Member, next: Role, enabled: boolean, reason: string) => api(`/admin/operators/${user.id}`, 'PUT', { role: next, enabled, expectedVersion: user.operator?.version ?? 0, reason }, operatorResult),
  tickets: (status = '', before = '', signal?: AbortSignal) => api(`/admin/tickets/page${query({ ...(status ? { status } : {}), ...(before ? { before } : {}) })}`, 'GET', undefined, tickets, signal),
  ticket: (ticket: string, signal?: AbortSignal) => api(`/admin/tickets/${ticket}`, 'GET', undefined, ticketDetail, signal),
  reply: (ticket: string, message: string, internal: boolean, idempotencyKey: string) => api(`/admin/tickets/${ticket}/messages`, 'POST', { message, internal, idempotencyKey }, ok),
  updateTicket: (ticket: string, status: Ticket['status'], assigneeId: string | null) => api(`/admin/tickets/${ticket}`, 'PUT', { status, assigneeId }, ticketResult),
  audit: (before = '', signal?: AbortSignal) => api(`/admin/audit/page${query(before ? { before } : {})}`, 'GET', undefined, events, signal),
};
