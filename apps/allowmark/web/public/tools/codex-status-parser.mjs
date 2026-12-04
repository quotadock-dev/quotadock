// Shared, network-free parser for the CLI exporter and browser-local preview.
const plans = ['Free', 'Go', 'Plus', 'Pro 100', 'Pro 200', 'Pro 500', 'Business', 'Business Premium', 'Enterprise', 'Enterprise (Automation)', 'Edu'];
const fail = code => Object.assign(new Error(`Codex manual import: ${code}`), { code });
const check = (ok, code = 'invalid_copy') => { if (!ok) throw fail(code); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const timestamp = value => typeof value === 'string' && /^(?:\d{4}|\+\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && Date.parse(value) >= 0 && new Date(value).toISOString() === value;

export function validCodexResetText(value) {
  if (typeof value !== 'string') return false;
  const match = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|(?:[1-9]|1[0-2]):[0-5]\d (?:AM|PM))(?: on ([1-9]|[12]\d|3[01]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))?$/.exec(value);
  if (!match) return false;
  const days = { Jan: 31, Feb: 29, Mar: 31, Apr: 30, May: 31, Jun: 30, Jul: 31, Aug: 31, Sep: 30, Oct: 31, Nov: 30, Dec: 31 };
  return !match[1] || Number(match[1]) <= days[match[2]];
}

export function validateCodexCopySnapshot(data) {
  check(exact(data, ['manualSchemaVersion', 'provider', 'source', 'manual', 'identity', 'receivedAt', 'providerObservedAt', 'plan', 'quota']) && data.manualSchemaVersion === 1 && data.provider === 'codex' && data.source === 'official_status_copy' && data.manual === true && data.identity === 'unverified' && timestamp(data.receivedAt) && data.providerObservedAt === null && (data.plan === null || plans.includes(data.plan)), 'invalid_shape');
  check(exact(data.quota, ['fiveHour', 'weekly']) && (data.quota.fiveHour !== null || data.quota.weekly !== null), 'invalid_shape');
  for (const window of Object.values(data.quota)) {
    if (window === null) continue;
    check(exact(window, ['remainingPercent', 'resetText']) && Number.isInteger(window.remainingPercent) && window.remainingPercent >= 0 && window.remainingPercent <= 100 && (window.resetText === null || validCodexResetText(window.resetText)), 'invalid_shape');
  }
  return data;
}

/** Whole status PlainText from source-reviewed 0.169.0/0.172.0. Not attested. */
export function parseCodexStatusCopy(input, receivedAtMs) {
  check(input instanceof Uint8Array, 'invalid_input');
  check(input.byteLength <= 65536, 'input_limit');
  check(Number.isSafeInteger(receivedAtMs) && receivedAtMs >= 0 && receivedAtMs <= 8640000000000000, 'invalid_receipt_time');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input); }
  catch { throw fail('invalid_utf8'); }
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufeff]/.test(text));
  const lines = text.replace(/\r\n/g, '\n').split('\n').map(line => line.trim());
  const headers = lines.filter(line => /^>_ OpenAI Codex/.test(line));
  check(headers.length === 1);
  check(['>_ OpenAI Codex (v0.169.0)', '>_ OpenAI Codex (v0.172.0)'].includes(headers[0]), 'unsupported_version');
  const provider = lines.filter(line => /^Model provider\s*:/i.test(line));
  check(provider.length === 1 && /^Model provider:\s+openai$/.test(provider[0]));
  const accounts = lines.filter(line => /^Account\s*:/i.test(line));
  check(accounts.length === 1 && /^Account:\s+\S/.test(accounts[0]) && !/API key configured/.test(accounts[0]));
  const account = accounts[0].replace(/^Account:\s+/, '');
  const plan = plans.find(value => account === value || account.endsWith(` (${value})`)) ?? null;
  const quota = { fiveHour: null, weekly: null };
  const seen = new Set();
  for (const line of lines) {
    check(!/^(?:Warning|Limits|Error|Status)\s*:/i.test(line));
    check(!/\b(?:stale|refresh(?:ing| requested)?|failed|error)\b/i.test(line));
    check(!/^\(resets\b/.test(line));
    if (!/^(?:5h limit|Weekly limit)\b/i.test(line)) continue;
    const match = /^(5h limit|Weekly limit):\s+(?:\[([█░]{20})\] )?(0|[1-9]\d?|100)% left(?: \(resets (.+)\))?$/.exec(line);
    check(match && (!match[2] || /^█*░*$/.test(match[2])));
    const id = match[1] === '5h limit' ? 'fiveHour' : 'weekly';
    check(!seen.has(id)); seen.add(id);
    const resetText = match[4] ?? null;
    check(resetText === null || validCodexResetText(resetText));
    quota[id] = { remainingPercent: Number(match[3]), resetText };
  }
  check(seen.size > 0);
  return validateCodexCopySnapshot({ manualSchemaVersion: 1, provider: 'codex', source: 'official_status_copy', manual: true, identity: 'unverified', receivedAt: new Date(receivedAtMs).toISOString(), providerObservedAt: null, plan, quota });
}
