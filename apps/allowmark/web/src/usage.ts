export const plans = ['Free', 'Go', 'Plus', 'Pro 100', 'Pro 200', 'Pro 500', 'Business', 'Business Premium', 'Enterprise', 'Enterprise (Automation)', 'Edu'] as const;
export type UsageWindow = { label: 'fiveHour' | 'sevenDay'; remainingPercent: number | null; resetText: string | null };
export type UsageInput = { provider: 'claude' | 'codex'; source: 'claude_code_statusline' | 'official_status_copy'; identity: 'unverified'; providerObservedAt: null; receivedAt: string; plan: typeof plans[number] | null; windows: UsageWindow[] };
export type UsageReport = UsageInput & { importedAt: string; delivery?: 'cli' };
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const timestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const percent = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
const reset = (v: unknown): v is string | null => v === null || typeof v === 'string' && Array.from(v).length <= 80 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(v);
const inputKeys = ['provider', 'source', 'identity', 'providerObservedAt', 'receivedAt', 'plan', 'windows'];
function codexReset(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v !== 'string') return false;
  const match = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|(?:[1-9]|1[0-2]):[0-5]\d (?:AM|PM))(?: on ([1-9]|[12]\d|3[01]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))?$/.exec(v);
  if (!match) return false;
  const days: Record<string, number> = { Jan: 31, Feb: 29, Mar: 31, Apr: 30, May: 31, Jun: 30, Jul: 31, Aug: 31, Sep: 30, Oct: 31, Nov: 30, Dec: 31 };
  return !match[1] || Number(match[1]) <= days[match[2]];
}
function claudeReset(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v !== 'string') return false;
  const seconds = /^(0|[1-9]\d*) Unix seconds$/.exec(v);
  if (seconds) return Number.isSafeInteger(Number(seconds[1])) && Number(seconds[1]) > 8640000000000;
  return /^(?:\d{4}|\+\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(v) && Number.isFinite(Date.parse(v)) && Date.parse(v) >= 0 && new Date(v).toISOString() === v;
}
function validInput(v: Record<string, unknown>): boolean {
  return (v.provider === 'claude' && v.source === 'claude_code_statusline' && v.plan === null || v.provider === 'codex' && v.source === 'official_status_copy' && (v.plan === null || plans.some(p => p === v.plan))) && v.identity === 'unverified' && v.providerObservedAt === null && timestamp(v.receivedAt) && Array.isArray(v.windows) && v.windows.length >= 1 && v.windows.length <= 2 && new Set(v.windows.map(w => record(w) ? w.label : undefined)).size === v.windows.length && v.windows.every(w => exact(w, ['label', 'remainingPercent', 'resetText']) && (w.label === 'fiveHour' || w.label === 'sevenDay') && (v.provider === 'claude' ? w.remainingPercent === null || percent(w.remainingPercent) : percent(w.remainingPercent) && Number.isInteger(w.remainingPercent)) && reset(w.resetText) && (v.provider === 'claude' ? claudeReset(w.resetText) : codexReset(w.resetText))) && v.windows.some(w => record(w) && percent(w.remainingPercent));
}
export const isReport = (v: unknown): v is UsageReport => (exact(v, [...inputKeys, 'importedAt']) || exact(v, [...inputKeys, 'importedAt', 'delivery']) && v.delivery === 'cli') && validInput(v) && timestamp(v.importedAt);
export const isReports = (v: unknown): v is { reports: UsageReport[] } => exact(v, ['reports']) && Array.isArray(v.reports) && v.reports.length <= 2 && v.reports.every(isReport) && new Set(v.reports.map(r => r.provider)).size === v.reports.length;

// Only these sanitized local export contracts are accepted. Raw status text,
// API keys, provider cookies and diagnostic payloads never reach the server.
export function readUsageExport(text: string): UsageInput {
  if (new TextEncoder().encode(text).length > 65536) throw new Error('export');
  const v: unknown = JSON.parse(text);
  if (!record(v) || !timestamp(v.receivedAt) || Date.parse(v.receivedAt) > Date.now() || v.providerObservedAt !== null) throw new Error('export');
  const windows: UsageWindow[] = [];
  if (v.provider === 'claude') {
    if (!exact(v, ['experimental', 'provider', 'source', 'identity', 'receivedAt', 'providerObservedAt', 'quota']) || v.experimental !== true || v.source !== 'claude_code_statusline' || v.identity !== 'unknown' || !exact(v.quota, ['fiveHour', 'sevenDay'])) throw new Error('export');
    for (const label of ['fiveHour', 'sevenDay'] as const) {
      const w = v.quota[label];
      if (w === null) continue;
      if (!exact(w, ['usedPercentage', 'remainingPercentage', 'resetsAt']) || !(w.usedPercentage === null || percent(w.usedPercentage)) || w.remainingPercentage !== (w.usedPercentage === null ? null : 100 - w.usedPercentage) || !(w.resetsAt === null || typeof w.resetsAt === 'number' && Number.isSafeInteger(w.resetsAt) && w.resetsAt >= 0)) throw new Error('export');
      const ms = w.resetsAt === null ? null : Number(w.resetsAt) * 1000;
      windows.push({ label, remainingPercent: w.remainingPercentage as number | null, resetText: ms === null ? null : ms > 8640000000000000 ? `${w.resetsAt} Unix seconds` : new Date(ms).toISOString() });
    }
  } else {
    if (!exact(v, ['manualSchemaVersion', 'provider', 'source', 'manual', 'identity', 'receivedAt', 'providerObservedAt', 'plan', 'quota']) || v.provider !== 'codex' || v.manualSchemaVersion !== 1 || v.source !== 'official_status_copy' || v.manual !== true || v.identity !== 'unverified' || !(v.plan === null || plans.some(p => p === v.plan)) || !exact(v.quota, ['fiveHour', 'weekly'])) throw new Error('export');
    for (const id of ['fiveHour', 'weekly'] as const) {
      const w = v.quota[id];
      if (w === null) continue;
      if (!exact(w, ['remainingPercent', 'resetText']) || !percent(w.remainingPercent) || !Number.isInteger(w.remainingPercent) || !reset(w.resetText)) throw new Error('export');
      if (!codexReset(w.resetText)) throw new Error('export');
      windows.push({ label: id === 'weekly' ? 'sevenDay' : id, remainingPercent: w.remainingPercent, resetText: w.resetText });
    }
  }
  const input: UsageInput = { provider: v.provider, source: v.provider === 'claude' ? 'claude_code_statusline' : 'official_status_copy', identity: 'unverified', providerObservedAt: null, receivedAt: v.receivedAt, plan: v.provider === 'codex' ? v.plan as UsageInput['plan'] : null, windows };
  if (!validInput(input)) throw new Error('export');
  return input;
}
