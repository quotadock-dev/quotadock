import { pathToFileURL } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { readStatuslineInput, publishStatuslineFile } from './statusline-file.mjs';

const MAX_BYTES = 65536;
const fail = (code) => Object.assign(new Error(`Claude statusline: ${code}`), { code });
const check = (ok, code = 'invalid_shape') => { if (!ok) throw fail(code); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);

function quotaWindow(value) {
  check(record(value));
  const used = own(value, 'used_percentage') ? value.used_percentage : null;
  const reset = own(value, 'resets_at') ? value.resets_at : null;
  check(!own(value, 'used_percentage') || (typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100));
  check(!own(value, 'resets_at') || (Number.isSafeInteger(reset) && reset >= 0));
  return { usedPercentage: used, remainingPercentage: used === null ? null : 100 - used, resetsAt: reset };
}

/** Pure bytes-to-allowlisted-data conversion. receivedAtMs is the caller's local receipt time. */
export function parseClaudeStatusline(input, receivedAtMs) {
  check(input instanceof Uint8Array, 'invalid_input');
  check(input.byteLength <= MAX_BYTES, 'input_limit');
  check(Number.isSafeInteger(receivedAtMs) && receivedAtMs >= 0 && receivedAtMs <= 8640000000000000, 'invalid_receipt_time');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input); }
  catch { throw fail('invalid_utf8'); }
  let data;
  try { data = JSON.parse(text); }
  catch { throw fail('invalid_json'); }
  check(record(data));
  const limits = own(data, 'rate_limits') ? data.rate_limits : {};
  check(record(limits));
  const fiveHour = own(limits, 'five_hour') ? quotaWindow(limits.five_hour) : null;
  const sevenDay = own(limits, 'seven_day') ? quotaWindow(limits.seven_day) : null;
  return {
    experimental: true,
    provider: 'claude',
    source: 'claude_code_statusline',
    identity: 'unknown',
    receivedAt: new Date(receivedAtMs).toISOString(),
    providerObservedAt: null,
    quota: { fiveHour, sevenDay },
  };
}

// Separate passive Claude file format: keep the original parser's exact shape,
// never masquerade as v1 CodexBar or Antigravity personalSchemaVersion 1.
export function validateClaudeSnapshot(data) {
  const exact = (value, keys) => record(value) && Object.keys(value).length === keys.split(',').length && keys.split(',').every(key => Object.hasOwn(value, key));
  check(exact(data, 'experimental,provider,source,identity,receivedAt,providerObservedAt,quota') && data.experimental === true && data.provider === 'claude' && data.source === 'claude_code_statusline' && data.identity === 'unknown' && data.providerObservedAt === null);
  check(typeof data.receivedAt === 'string' && /^(?:\d{4}|\+\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(data.receivedAt) && Number.isFinite(Date.parse(data.receivedAt)) && Date.parse(data.receivedAt) >= 0 && new Date(data.receivedAt).toISOString() === data.receivedAt);
  check(exact(data.quota, 'fiveHour,sevenDay'));
  for (const window of Object.values(data.quota)) {
    if (window === null) continue;
    check(exact(window, 'usedPercentage,remainingPercentage,resetsAt'));
    const used = window.usedPercentage;
    check((used === null || (typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100)) && window.remainingPercentage === (used === null ? null : 100 - used));
    check(window.resetsAt === null || (Number.isSafeInteger(window.resetsAt) && window.resetsAt >= 0));
  }
  return data;
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.length === 2 && args[0] === '--output-file' && isAbsolute(args[1]) ? resolve(args[1]) : null;
  if (args.length && !file) throw fail('invalid_arguments');
  const input = await readStatuslineInput(process.stdin);
  const result = parseClaudeStatusline(input, Date.now());
  if (file) {
    await publishStatuslineFile(file, result);
    process.stdout.write('Allowmark · Claude Code export received\n');
  } else process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const codes = ['invalid_arguments', 'stdin_failed', 'input_limit', 'invalid_input', 'invalid_receipt_time', 'invalid_utf8', 'invalid_json', 'invalid_shape', 'private_directory_required', 'private_file_required'];
    process.stderr.write(`${fail(codes.includes(error.code) ? error.code : 'publish_failed').message}\n`);
    process.exitCode = 1;
  });
}
