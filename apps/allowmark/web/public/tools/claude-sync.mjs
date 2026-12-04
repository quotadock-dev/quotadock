import { constants } from 'node:fs';
import { lstat, mkdir, open, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { parseClaudeStatusline, validateClaudeSnapshot } from './claude-statusline.mjs';
import { publishStatuslineFile, readStatuslineInput } from './statusline-file.mjs';

const fail = code => Object.assign(new Error(code), { code });
const check = (ok, code) => { if (!ok) throw fail(code); };
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).sort().join(',') === keys.split(',').sort().join(',');
const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const say = message => process.stdout.write(`Allowmark · ${message}\n`);

function serverOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw fail('https_origin_required'); }
  check(url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, 'https_origin_required');
  return url.origin;
}

async function privateDirectory(value, create = false) {
  check(typeof value === 'string' && isAbsolute(value) && !/[\r\n\0]/.test(value), 'absolute_directory_required');
  const directory = resolve(value);
  // Do not follow an ancestor symlink into a credential directory or another owner.
  const parents = [];
  for (let path = directory; dirname(path) !== path; path = dirname(path)) parents.unshift(path);
  for (const path of parents) {
    let info;
    try { info = await lstat(path); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
      await mkdir(path, { mode: 0o700 }); info = await lstat(path);
    }
    check(info.isDirectory() && !info.isSymbolicLink(), 'private_directory_required');
  }
  const info = await lstat(directory);
  check(info.uid === process.getuid?.() && !(info.mode & 0o077), 'private_directory_required');
  return directory;
}

async function readPrivate(file, optional = false) {
  let fd;
  try {
    fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await fd.stat();
    check(info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.size <= 65536, 'private_file_required');
    const bytes = await fd.readFile();
    check(bytes.length <= 65536, 'input_limit');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) { if (optional && error.code === 'ENOENT') return undefined; throw error; }
  finally { await fd?.close(); }
}

async function removePrivate(file) {
  if (await readPrivate(file, true) !== undefined) await unlink(file);
}

function connection(value) {
  check(exact(value, 'version,server,connectionId,token,expiresAt') && value.version === 1 && uuid(value.connectionId) && opaque(value.token) && timestamp(value.expiresAt), 'invalid_connection');
  check(serverOrigin(value.server) === value.server, 'invalid_connection');
  return value;
}

async function request(server, path, method, data, token, noContent = false) {
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'tls_verification_required');
  let response;
  try {
    response = await fetch(`${server}${path}`, {
      method, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  } catch { throw fail('network_failed'); }
  if (!response.ok) {
    // Disposal cannot replace a known denial/replay with an unrelated stream
    // error, or make a terminal authorization failure appear recoverable.
    await response.body?.cancel().catch(() => {});
    throw fail(response.status === 401 ? 'connection_expired_or_revoked' : response.status === 403 ? 'connection_not_authorized' : response.status === 409 ? 'newer_report_already_saved' : response.status === 429 ? 'rate_limited' : 'server_rejected');
  }
  if (noContent) { await response.body?.cancel().catch(() => {}); check(response.status === 204, 'invalid_response'); return null; }
  check(response.headers.get('content-type')?.split(';')[0] === 'application/json', 'invalid_response');
  const chunks = []; let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length; check(size <= 16384, 'response_limit'); chunks.push(chunk);
    }
  } catch (error) { throw error.code === 'response_limit' ? error : fail('network_failed'); }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { throw fail('invalid_response'); }
}

async function pairingCode() {
  process.stderr.write('Paste the one-time Allowmark pairing code (hidden), then press Enter: ');
  if (!process.stdin.isTTY) {
    const code = new TextDecoder('utf-8', { fatal: true }).decode(await readStatuslineInput(process.stdin)).trim();
    check(opaque(code), 'invalid_pairing_code'); return code;
  }
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const input = createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) });
  try {
    const code = (await input.question('', { signal: AbortSignal.timeout(120000) })).trim();
    check(opaque(code), 'invalid_pairing_code'); return code;
  } finally { input.close(); process.stderr.write('\n'); }
}

function usage(snapshot) {
  validateClaudeSnapshot(snapshot);
  check(Date.parse(snapshot.receivedAt) <= Date.now() + 60000, 'future_receipt');
  const windows = Object.entries(snapshot.quota).filter(([, value]) => value !== null).map(([label, value]) => {
    let resetText = null;
    if (value.resetsAt !== null) {
      check(value.resetsAt * 1000 <= 8640000000000000, 'invalid_reset');
      resetText = new Date(value.resetsAt * 1000).toISOString();
    }
    return { label, remainingPercent: value.remainingPercentage, resetText };
  });
  if (!windows.some(window => window.remainingPercent !== null)) return null;
  return { provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', receivedAt: snapshot.receivedAt, providerObservedAt: null, plan: null, windows };
}

async function capture(directory) {
  const snapshot = parseClaudeStatusline(await readStatuslineInput(process.stdin), Date.now());
  const previous = await readPrivate(join(directory, 'usage.json'), true);
  if (previous !== undefined) {
    validateClaudeSnapshot(previous);
    // A statusline refresh is not evidence of a new provider reading.
    if (JSON.stringify(previous.quota) === JSON.stringify(snapshot.quota)) snapshot.receivedAt = previous.receivedAt;
  }
  await publishStatuslineFile(join(directory, 'usage.json'), snapshot);
  say('Claude Code reading received locally');
}

async function syncOnce(directory) {
  const config = connection(await readPrivate(join(directory, 'connection.json')));
  check(Date.parse(config.expiresAt) > Date.now(), 'connection_expired_or_revoked');
  const snapshot = await readPrivate(join(directory, 'usage.json'), true);
  if (snapshot === undefined) { say('Waiting for a Claude Code statusline reading; nothing uploaded'); return; }
  const report = usage(snapshot);
  if (!report) { say('No numeric subscription limits received; nothing uploaded'); return; }
  const fingerprint = createHash('sha256').update(JSON.stringify([config.connectionId, report])).digest('hex');
  const previous = await readPrivate(join(directory, 'synced.json'), true);
  if (previous?.fingerprint === fingerprint) { say('Reading unchanged; nothing uploaded'); return; }
  const result = await request(config.server, '/v2/cli/usage/claude', 'PUT', report, config.token);
  check(record(result) && result.delivery === 'cli' && timestamp(result.importedAt) && Object.keys(report).every(key => JSON.stringify(result[key]) === JSON.stringify(report[key])), 'invalid_response');
  await publishStatuslineFile(join(directory, 'synced.json'), { fingerprint, syncedAt: result.importedAt });
  say('Sanitized Claude Code reading uploaded; account attribution remains unverified');
}

const quote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;
async function setting(directory, install) {
  const settingsDirectory = await privateDirectory(join(homedir(), '.claude'), install);
  const file = join(settingsDirectory, 'settings.json');
  const previous = await readPrivate(file, true);
  const settings = previous === undefined ? {} : previous;
  check(record(settings), 'invalid_settings');
  const ownCommand = `${quote(process.execPath)} ${quote(fileURLToPath(import.meta.url))} capture --directory ${quote(directory)}`;
  if (Object.hasOwn(settings, 'statusLine')) {
    check(exact(settings.statusLine, 'type,command') && settings.statusLine.type === 'command' && settings.statusLine.command === ownCommand, 'existing_statusline_preserved');
  }
  if (install) settings.statusLine = { type: 'command', command: ownCommand };
  else delete settings.statusLine;
  await publishStatuslineFile(file, settings);
  say(install ? 'Local capture hook installed; run sync separately to upload' : 'Own capture hook removed; connection and website reports are unchanged');
}

async function main() {
  check(Number(process.versions.node.split('.')[0]) >= 22 && ['linux', 'darwin'].includes(process.platform), 'unsupported_runtime');
  const [action, ...rest] = process.argv.slice(2);
  if (action === 'login') {
    check(rest.length === 0, 'invalid_arguments');
    const result = spawnSync('claude', ['auth', 'login'], { stdio: 'inherit', shell: false });
    check(result.status === 0 && !result.error, 'official_cli_login_failed'); return;
  }
  check(['connect', 'capture', 'install', 'uninstall', 'sync', 'disconnect', 'status'].includes(action), 'invalid_arguments');
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i];
    check(!Object.hasOwn(options, key) && (key === '--directory' || (key === '--server' && action === 'connect') || (key === '--once' && action === 'sync')), 'invalid_arguments');
    if (key === '--once') options[key] = true;
    else { check(typeof rest[i + 1] === 'string' && !rest[i + 1].startsWith('--'), 'invalid_arguments'); options[key] = rest[++i]; }
  }
  const directory = await privateDirectory(options['--directory'], action === 'connect' || action === 'install' || action === 'capture');
  if (action === 'capture') return capture(directory);
  if (action === 'install' || action === 'uninstall') return setting(directory, action === 'install');
  if (action === 'connect') {
    const server = serverOrigin(options['--server']);
    check(await readPrivate(join(directory, 'connection.json'), true) === undefined, 'already_connected');
    const result = await request(server, '/v2/cli/connect', 'POST', { pairingCode: await pairingCode() });
    check(exact(result, 'connectionId,token,expiresAt') && timestamp(result.expiresAt) && Date.parse(result.expiresAt) > Date.now(), 'invalid_response');
    const config = connection({ version: 1, server, ...result });
    await publishStatuslineFile(join(directory, 'connection.json'), config);
    // A new Allowmark connection must not inherit a previous account's cached reading.
    await removePrivate(join(directory, 'usage.json')); await removePrivate(join(directory, 'synced.json'));
    say('Connected for Claude usage uploads only; no provider credentials were accessed'); return;
  }
  if (action === 'status') {
    const config = connection(await readPrivate(join(directory, 'connection.json')));
    const receipt = await readPrivate(join(directory, 'synced.json'), true);
    say(`Connection ${Date.parse(config.expiresAt) > Date.now() ? 'stored locally (server status not checked)' : 'expired'}; expires ${config.expiresAt}`);
    say(receipt && timestamp(receipt.syncedAt) ? `Last confirmed upload ${receipt.syncedAt}` : 'No confirmed upload'); return;
  }
  if (action === 'disconnect') {
    const config = connection(await readPrivate(join(directory, 'connection.json')));
    try { await request(config.server, '/v2/cli/connection', 'DELETE', null, config.token, true); }
    catch (error) { if (error.code !== 'connection_expired_or_revoked') throw error; }
    await removePrivate(join(directory, 'connection.json')); await removePrivate(join(directory, 'synced.json'));
    say('Upload permission revoked or already invalid; local capability removed. Use uninstall to remove the capture hook.'); return;
  }
  do {
    try { await syncOnce(directory); }
    catch (error) {
      if (options['--once'] || !['network_failed', 'server_rejected', 'rate_limited', 'newer_report_already_saved'].includes(error.code)) throw error;
      // A lost acknowledgement may become a replay rejection. Keep watching
      // for later readings, without recording the unconfirmed one as synced.
      process.stderr.write(`Allowmark · ${error.code}; upload not confirmed; checking again in 30 seconds\n`);
    }
    if (!options['--once']) await delay(30000);
  } while (!options['--once']);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const codes = ['unsupported_runtime', 'invalid_arguments', 'absolute_directory_required', 'private_directory_required', 'private_file_required', 'https_origin_required', 'tls_verification_required', 'invalid_pairing_code', 'already_connected', 'invalid_connection', 'network_failed', 'connection_expired_or_revoked', 'connection_not_authorized', 'newer_report_already_saved', 'rate_limited', 'server_rejected', 'invalid_response', 'response_limit', 'future_receipt', 'invalid_reset', 'invalid_settings', 'existing_statusline_preserved', 'official_cli_login_failed', 'input_limit', 'stdin_failed', 'invalid_shape'];
    process.stderr.write(`Allowmark · ${codes.includes(error.code) ? error.code : 'local_operation_failed'}; no success is implied\n`);
    process.exitCode = 1;
  });
}
