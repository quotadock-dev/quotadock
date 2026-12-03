export type CliConnection = {
  id: string;
  label: string;
  state: 'pending' | 'connected';
  createdAt: string;
  expiresAt: string;
  lastReceivedAt: string | null;
};
export type CliConnections = { enabled: boolean; connections: CliConnection[] };
export type CliPairing = { connection: CliConnection; pairingCode: string };
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const timestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export const validCliLabel = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && Array.from(v).length <= 80 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);
export const isCliConnection = (v: unknown): v is CliConnection => exact(v, ['id', 'label', 'state', 'createdAt', 'expiresAt', 'lastReceivedAt']) && typeof v.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.id) && validCliLabel(v.label) && (v.state === 'pending' || v.state === 'connected') && timestamp(v.createdAt) && timestamp(v.expiresAt) && (v.lastReceivedAt === null || timestamp(v.lastReceivedAt));
export const isCliConnections = (v: unknown): v is CliConnections => exact(v, ['enabled', 'connections']) && typeof v.enabled === 'boolean' && Array.isArray(v.connections) && v.connections.length <= 1000 && v.connections.every(isCliConnection) && new Set(v.connections.map(c => c.id)).size === v.connections.length;
export const isCliPairing = (v: unknown): v is CliPairing => exact(v, ['connection', 'pairingCode']) && isCliConnection(v.connection) && typeof v.pairingCode === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v.pairingCode);
