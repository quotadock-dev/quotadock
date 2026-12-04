import { test, expect, type Page, type Route } from '@playwright/test';
import { selectLanguage } from './language-control';

// Browser contract tests with disposable DTOs, not proof of real CLI/provider login.
// The real HTTPS server/CLI acceptance remains owned by the beta runner.
test.use({ locale: 'en-US' });
const id = '11111111-1111-4111-8111-111111111111';
const code = 'synthetic_pairing_code_only_012345678901234'; // 43 URL-safe characters
const current = () => new Date().toISOString();
const connection = (overrides = {}) => ({ id, label: 'My MacBook', state: 'pending', createdAt: current(), expiresAt: new Date(Date.now() + 600000).toISOString(), lastReceivedAt: null, ...overrides });
const report = (overrides = {}) => ({ provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', providerObservedAt: null, receivedAt: current(), importedAt: current(), plan: null, windows: [{ label: 'fiveHour', remainingPercent: 0, resetText: null }, { label: 'sevenDay', remainingPercent: null, resetText: null }], ...overrides });
const exportFile = () => ({ experimental: true, provider: 'claude', source: 'claude_code_statusline', identity: 'unknown', receivedAt: '2026-01-01T00:00:00.000Z', providerObservedAt: null, quota: { fiveHour: { usedPercentage: 91, remainingPercentage: 9, resetsAt: null }, sevenDay: null } });

async function fixture(page: Page, cliReady: boolean | 'omitted' = true) {
  const f = {
    connections: [] as ReturnType<typeof connection>[], reports: [] as ReturnType<typeof report>[],
    listStatus: 200, postStatus: 200, deleteStatus: 204, usageStatus: 200,
    enabled: true, consentRequired: false, authenticated: true,
    listPayload: undefined as unknown, postPayload: undefined as unknown,
    heldPost: null as Route | null, heldUsage: null as Route | null,
    holdPost: false, holdUsage: false, holdPut: false, heldPut: null as Route | null,
    requests: [] as { method: string; path: string; body: unknown }[],
    network: [] as string[],
  };
  page.on('request', r => f.network.push(r.url() + (r.postData() ?? '')));
  await page.route('**/v2/web/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/v2/web', ''), method = request.method();
    f.requests.push({ method, path, body: request.postData() ? request.postDataJSON() : null });
    if (path === '/config') return route.fulfill({ json: { enabled: true, legalReady: true, custodyReady: false, termsVersion: 'test-v1', providers: [], ...(cliReady === 'omitted' ? {} : { cliReady }) } });
    if (path === '/session') return f.authenticated ? route.fulfill({ json: { user: { id: 'owner', username: 'test_owner' }, termsVersion: 'test-v1', consentRequired: f.consentRequired } }) : route.fulfill({ status: 401 });
    if (path === '/security') return route.fulfill({ json: { enabled: false, replacementRequired: false } });
    if (path === '/auth/logout') { f.authenticated = false; return route.fulfill({ status: 204 }); }
    if (path === '/auth/reauth') return route.fulfill({ status: 204 });
    if (path === '/connections') return route.fulfill({ json: { connections: [] } });
    if (path === '/cli-connections' && method === 'GET') return f.listStatus === 200 ? route.fulfill({ json: f.listPayload ?? { enabled: f.enabled, connections: f.connections } }) : route.fulfill({ status: f.listStatus });
    if (path === '/cli-connections' && method === 'POST') {
      if (f.holdPost) { f.heldPost = route; return; }
      if (f.postStatus !== 200) return route.fulfill({ status: f.postStatus });
      const c = connection({ label: request.postDataJSON().label }); f.connections = [c];
      return route.fulfill({ json: f.postPayload ?? { connection: c, pairingCode: code } });
    }
    if (path === `/cli-connections/${id}` && method === 'DELETE') {
      if (f.deleteStatus === 204) f.connections = [];
      return route.fulfill({ status: f.deleteStatus });
    }
    if (path === '/usage') {
      if (f.holdUsage) { f.heldUsage = route; return; }
      return f.usageStatus === 200 ? route.fulfill({ json: { reports: f.reports } }) : route.fulfill({ status: f.usageStatus });
    }
    if (path === '/usage/claude' && method === 'PUT') {
      if (f.holdPut) { f.heldPut = route; return; }
      return route.fulfill({ json: { ...request.postDataJSON(), importedAt: current() } });
    }
    if (path === '/usage/claude' && method === 'DELETE') { f.reports = []; return route.fulfill({ status: 204 }); }
    return route.fulfill({ status: 404 });
  });
  return f;
}
const posts = (f: Awaited<ReturnType<typeof fixture>>) => f.requests.filter(r => r.path === '/cli-connections' && r.method === 'POST');
const reads = (f: Awaited<ReturnType<typeof fixture>>) => f.requests.filter(r => r.path === '/usage' && r.method === 'GET').length;
async function open(page: Page) { await page.locator('#cli-connections > summary').click(); await expect(page.locator('#cli-label')).toBeVisible(); }
async function consent(page: Page) { await page.getByLabel('CLI connection name', { exact: true }).fill('My MacBook'); await page.locator('.cli-create input[type=checkbox]').check(); }
async function issue(page: Page) { await consent(page); await page.getByRole('button', { name: 'Issue one-time code', exact: true }).click(); }
async function capture(page: Page, browserName: string, state: string) {
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `.amp/in/artifacts/cli-${browserName}-${state}.png`, fullPage: true });
}
async function chooseFile(page: Page, value: unknown) {
  if (await page.locator('#usage-import').getAttribute('open') === null) await page.locator('#usage-import > summary').click();
  await page.getByRole('group', { name: 'Provider to import' }).getByRole('button', { name: /^Claude Code/ }).click();
  await page.getByLabel('Sanitized usage JSON', { exact: true }).setInputFiles({ name: 'synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
}

test('unchecked separate consent, exact single issuance, memory-only code and no redisplay', async ({ page, browserName }) => {
  const f = await fixture(page); await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto('/app'); await open(page);
  expect(code).toHaveLength(43);
  await page.getByLabel('CLI connection name', { exact: true }).fill('My MacBook');
  await expect(page.locator('.cli-create input[type=checkbox]')).not.toBeChecked();
  await page.getByRole('button', { name: 'Issue one-time code', exact: true }).click(); expect(posts(f)).toEqual([]);
  await issue(page); await expect(page.locator('.cli-pairing-code')).toHaveText(code);
  expect(posts(f).map(r => r.body)).toEqual([{ label: 'My MacBook', termsVersion: 'test-v1', allowAutomaticUpload: true }]);
  await expect(page.locator('.cli-create input[type=checkbox]')).not.toBeChecked();
  await expect(page.getByText('Pending pairing', { exact: true })).toBeVisible();
  await capture(page, browserName, 'issued-once-en-1440');
  await expect(page.locator('.cli-downloads a')).toHaveCount(3);
  for (const tool of ['claude-sync.mjs', 'claude-statusline.mjs', 'statusline-file.mjs']) await expect(page.locator(`.cli-downloads a[href="/tools/${tool}"]`)).toHaveAttribute('download', '');
  await expect(page.locator('.cli-instructions')).toContainText('node /absolute/path/claude-sync.mjs login');
  await expect(page.locator('.cli-instructions')).toContainText('claude auth login');
  expect(f.network.join('\n')).not.toContain(code);
  expect(f.network.some(r => r.includes('/v2/cli'))).toBe(false);
  const persisted = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }));
  expect(persisted).not.toContain(code);
  await selectLanguage(page, 'ko'); await expect(page.locator('.cli-pairing-code')).toHaveCount(0);
  await selectLanguage(page, 'en'); await expect(page.locator('.cli-pairing-code')).toHaveCount(0); expect(posts(f)).toHaveLength(1);
  await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
  await expect(page.getByText('Pending pairing', { exact: true })).toBeVisible(); await expect(page.locator('.cli-pairing-code')).toHaveCount(0);
  await page.reload(); await open(page); await expect(page.locator('.cli-list')).toContainText('My MacBook');
  await expect(page.locator('.cli-pairing-code')).toHaveCount(0); expect(posts(f)).toHaveLength(1);
});

test('403 keeps session, links recent authentication, explicit retry and disconnection keep reports', async ({ page, browserName }) => {
  const f = await fixture(page); f.postStatus = 403; f.reports = [report()];
  await page.goto('/account'); await open(page); await issue(page);
  await expect(page.locator('.cli-notice')).toContainText('Request denied (403).');
  await expect(page.getByRole('link', { name: 'Go to Security settings', exact: true })).toHaveAttribute('href', '#security-settings');
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
  await capture(page, browserName, 'recent-auth-required-en');
  await page.getByLabel('Current password', { exact: true }).fill('Synthetic-only-password!42');
  await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.'); expect(posts(f)).toHaveLength(1);
  f.postStatus = 200; await issue(page); await expect(page.locator('.cli-pairing-code')).toHaveText(code); expect(posts(f)).toHaveLength(2);
  await page.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
  f.deleteStatus = 403; await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
  await expect(page.locator('.cli-notice')).toContainText('Request denied (403).'); await expect(page.locator('.cli-list > li')).toHaveCount(1);
  f.deleteStatus = 204; await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
  await expect(page.locator('.cli-list > li')).toHaveCount(0); await expect(page.locator('.cli-notice')).toContainText('Saved usage reports were not removed.');
  await expect(page.locator('.usage-cards article')).toHaveCount(1);
  expect(f.requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual([`/cli-connections/${id}`, `/cli-connections/${id}`]);
  await capture(page, browserName, 'disconnected-manual-report-retained');
});

for (const operation of ['GET', 'POST', 'DELETE']) test(`CLI ${operation} 401 clears the consumer session`, async ({ page }) => {
  const f = await fixture(page); f.connections = [connection()]; f.reports = [report()];
  await page.goto('/app'); await open(page);
  if (operation === 'GET') { f.listStatus = 401; await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click(); }
  if (operation === 'POST') { f.postStatus = 401; await issue(page); }
  if (operation === 'DELETE') { f.deleteStatus = 401; await page.getByRole('button', { name: 'Disconnect CLI', exact: true }).click(); await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click(); }
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  await expect(page.locator('#cli-connections, .usage-cards, .cli-pairing-code')).toHaveCount(0);
});

for (const width of [320, 1440]) for (const language of ['en', 'ko'] as const) test(`CLI and manual origins, pending/connected/expired, zero/unknown layout ${language} ${width}`, async ({ page, browserName }) => {
  const f = await fixture(page);
  f.connections = [connection(), connection({ id: '22222222-2222-4222-8222-222222222222', label: 'Connected laptop', state: 'connected', lastReceivedAt: current() }), connection({ id: '33333333-3333-4333-8333-333333333333', label: 'Old pairing', expiresAt: '2026-01-01T00:00:00.000Z' })];
  f.reports = [report({ delivery: 'cli' }), report({ provider: 'codex', source: 'official_status_copy', plan: 'Pro 200', windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: null }] })];
  await page.setViewportSize({ width, height: 1000 }); await page.goto('/app'); await open(page); await selectLanguage(page, language);
  const ko = language === 'ko';
  await expect(page.getByText(ko ? '연결 대기' : 'Pending pairing', { exact: true })).toBeVisible();
  await expect(page.getByText(ko ? '연결됨' : 'Connected', { exact: true })).toBeVisible();
  await expect(page.getByText(ko ? '만료됨' : 'Expired', { exact: true })).toBeVisible();
  await expect(page.locator('.cli-list')).toContainText(ko ? '수신된 업로드가 없습니다.' : 'No upload received.');
  const claude = page.locator('.usage-cards').getByRole('article', { name: 'Claude Code', exact: true }), manual = page.locator('.usage-cards').getByRole('article', { name: 'Codex', exact: true });
  await expect(claude.locator('.usage-origin')).toHaveText(ko ? 'CLI 동기화' : 'CLI sync');
  await expect(manual.locator('.usage-origin')).toHaveText(ko ? '수동 가져오기' : 'Manual import');
  await expect(claude.getByRole('meter')).toHaveCount(1); await expect(claude.getByRole('meter')).toHaveAttribute('value', '0');
  await expect(claude).toContainText(ko ? '알 수 없음' : 'Unknown'); await expect(claude).toContainText(ko ? '제공자 최신성·계정 귀속 미검증' : 'Provider freshness and account attribution unverified');
  await expect(claude.locator('.usage-reset')).toHaveCount(0); await expect(manual.locator('.usage-missing')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await capture(page, browserName, `pending-connected-expired-origins-${language}-${width}`);
  f.reports = [report({ delivery: 'cli', receivedAt: '2026-01-01T00:00:00.000Z' })];
  await page.getByRole('button', { name: ko ? '저장값 다시 읽기' : 'Reload saved reports', exact: true }).click();
  await expect(claude.locator('.usage-origin')).toHaveText(ko ? '오래된 CLI 기록' : 'Older CLI record');
  await expect(claude.locator('time')).toHaveAttribute('datetime', '2026-01-01T00:00:00.000Z');
  await capture(page, browserName, `older-cli-record-${language}-${width}`);
  await page.getByRole('button', { name: ko ? '이 보고서 삭제' : 'Remove this report', exact: true }).click();
  await expect(page.locator('.usage-delete-confirm')).toContainText(ko ? '모든 Claude 업로더 권한도 회수합니다.' : 'revoke all Claude uploader grants');
  await expect(page.locator('.usage-delete-confirm')).toContainText(ko ? '다시 동기화하려면 새로 동의하고 연결하세요.' : 'give fresh consent and reconnect');
  await capture(page, browserName, `claude-report-removal-revokes-uploaders-${language}-${width}`);
});

test('GET failure is never empty success; strict bounded DTOs fail closed and can retry', async ({ page, browserName }) => {
  const f = await fixture(page); f.listStatus = 503; await page.goto('/app'); await open(page);
  await expect(page.locator('.cli-notice')).toContainText('not a confirmed empty list'); await expect(page.getByText('No CLI connections saved.', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Issue one-time code', exact: true })).toBeDisabled();
  await capture(page, browserName, 'get-unavailable-not-empty');
  f.listStatus = 200; f.connections = [connection()]; await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click(); await expect(page.locator('.cli-list')).toContainText('My MacBook');
  for (const payload of [
    { enabled: true, connections: [connection()], pairingCode: code },
    { enabled: true, connections: [connection({ state: 'revoked' })] },
    { enabled: true, connections: [connection({ id: '../session' })] },
    { enabled: true, connections: [connection({ label: 'x'.repeat(81) })] },
    { enabled: true, connections: [connection({ createdAt: 'not-a-time' })] },
    { enabled: true, connections: [connection({ lastReceivedAt: false })] },
    { enabled: true, connections: [connection({ secret: code })] },
    { enabled: true, connections: [connection(), connection()] },
    { enabled: true, connections: Array.from({ length: 1001 }, () => connection()) },
  ]) {
    f.listPayload = payload; await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
    await expect(page.locator('.cli-notice')).toContainText('not a confirmed empty list'); await expect(page.locator('.cli-list')).toContainText('My MacBook');
    await expect(page.locator('.cli-pairing-code')).toHaveCount(0);
  }
  f.listPayload = undefined; f.enabled = false; await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
  await expect(page.getByText('New CLI connections are currently closed.', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Issue one-time code', exact: true })).toBeDisabled();
});

test('invalid issuance never displays a code; failed outcomes remain uncertain and retry requires fresh consent', async ({ page }) => {
  const f = await fixture(page); await page.goto('/app'); await open(page);
  for (const payload of [{ connection: connection(), pairingCode: 'short' }, { connection: connection(), pairingCode: code, extra: true }]) {
    f.postPayload = payload; await issue(page);
    await expect(page.locator('.cli-notice')).toContainText('outcome not confirmed'); await expect(page.locator('.cli-pairing-code')).toHaveCount(0);
    await expect(page.locator('.cli-create input[type=checkbox]')).not.toBeChecked();
  }
  f.postPayload = undefined; f.postStatus = 503; await issue(page); await expect(page.locator('.cli-notice')).toContainText('may have completed on the server');
  await selectLanguage(page, 'ko'); await selectLanguage(page, 'en'); expect(posts(f)).toHaveLength(3);
  f.postStatus = 200; await issue(page); await expect(page.locator('.cli-pairing-code')).toHaveText(code);
});

test('busy, locale abort and late POST cannot reveal a code or replay a mutation', async ({ page, browserName }) => {
  const f = await fixture(page); f.holdPost = true; await page.goto('/app'); await open(page); await issue(page);
  await expect.poll(() => f.heldPost !== null).toBe(true); await expect(page.getByRole('button', { name: 'Working…', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reload CLI connections', exact: true })).toBeDisabled();
  await capture(page, browserName, 'issuance-busy');
  await selectLanguage(page, 'ko');
  // Releasing an already-aborted synthetic route may be rejected by the browser.
  await f.heldPost!.fulfill({ json: { connection: connection(), pairingCode: code } }).catch(() => {});
  await selectLanguage(page, 'en'); await expect(page.locator('.cli-pairing-code')).toHaveCount(0); expect(posts(f)).toHaveLength(1);
  await expect(page.locator('.cli-notice')).toContainText('outcome not confirmed');
  f.heldPost = null; await issue(page); await expect.poll(() => f.heldPost !== null).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await f.heldPost!.fulfill({ json: { connection: connection(), pairingCode: code } }).catch(() => {});
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible(); await expect(page.locator('.cli-pairing-code, #cli-connections')).toHaveCount(0);
  expect(posts(f)).toHaveLength(2);
});

test('list reload excludes disconnection and a late list cannot restore a signed-out session', async ({ page }) => {
  const f = await fixture(page); f.connections = [connection()]; await page.goto('/app'); await open(page);
  await page.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
  const pending: { route: Route | null } = { route: null };
  await page.route('**/v2/web/cli-connections', route => { pending.route = route; });
  await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
  await expect.poll(() => pending.route !== null).toBe(true);
  await expect(page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true })).toBeDisabled();
  await pending.route!.fulfill({ json: { enabled: true, connections: f.connections } });
  await expect(page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true })).toBeEnabled();
  pending.route = null; await page.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
  await expect.poll(() => pending.route !== null).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await pending.route!.fulfill({ json: { enabled: true, connections: f.connections } }).catch(() => {});
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible(); await expect(page.locator('#cli-connections')).toHaveCount(0);
});

test('visible-only polling preserves receipt, error values, draft/preview/save/delete isolation and session abort', async ({ page, browserName }) => {
  await page.clock.install(); const f = await fixture(page); await page.goto('/app');
  await expect(page.getByText('Bring in your first reading.', { exact: true })).toBeVisible(); const initial = reads(f);
  const saved = report({ delivery: 'cli' }); f.reports = [saved];
  await page.clock.runFor(30001); await expect(page.locator('.usage-cards article')).toContainText('CLI sync'); expect(reads(f)).toBe(initial + 1);
  await expect(page.locator('.usage-cards time')).toHaveAttribute('datetime', saved.receivedAt);
  f.usageStatus = 503; await page.clock.runFor(30001); await expect(page.getByText('Background read failed.', { exact: false })).toBeVisible();
  await expect(page.locator('.usage-cards time')).toHaveAttribute('datetime', saved.receivedAt); await expect(page.locator('.usage-cards article')).toHaveClass(/usage-stale/);
  await capture(page, browserName, 'poll-error-retains-original-receipt');
  f.usageStatus = 200;
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  const hiddenReads = reads(f); await page.clock.runFor(60001); expect(reads(f)).toBe(hiddenReads);
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.getByLabel('Codex Whole status copy', { exact: true }).fill('synthetic-draft-do-not-upload');
  const draftReads = reads(f); await page.clock.runFor(30001); expect(reads(f)).toBe(draftReads);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await chooseFile(page, exportFile()); await expect(page.locator('.import-preview')).toBeVisible();
  const previewReads = reads(f); await page.clock.runFor(30001); expect(reads(f)).toBe(previewReads);
  f.holdPut = true; await page.locator('.import-preview input[type=checkbox]').check(); await page.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect.poll(() => f.heldPut !== null).toBe(true); await page.clock.runFor(1000); expect(reads(f)).toBe(previewReads);
  const input = f.heldPut!.request().postDataJSON(); expect(input.delivery).toBeUndefined();
  await f.heldPut!.fulfill({ json: { ...input, importedAt: current() } }); await expect(page.locator('.import-preview')).toHaveCount(0);
  await expect(page.locator('.usage-cards .usage-origin')).toHaveText('Older export');
  await page.getByRole('button', { name: 'Remove this report', exact: true }).click(); const deletionReads = reads(f);
  await page.clock.runFor(30001); expect(reads(f)).toBe(deletionReads);
  await page.getByRole('button', { name: 'Confirm report removal', exact: true }).click(); await expect(page.locator('.usage-cards article')).toHaveCount(0);
  f.holdUsage = true; await page.clock.runFor(30001); await expect.poll(() => f.heldUsage !== null).toBe(true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await f.heldUsage!.fulfill({ json: { reports: [saved] } }).catch(() => {});
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible(); await expect(page.locator('.usage-cards')).toHaveCount(0);
  const signedOutReads = reads(f); await page.clock.runFor(60001); expect(reads(f)).toBe(signedOutReads);
});

test('an in-flight background read is aborted by editing and cannot overwrite a manual preview', async ({ page }) => {
  await page.clock.install(); const f = await fixture(page); f.reports = [report()]; await page.goto('/app'); await expect(page.locator('.usage-cards article')).toBeVisible();
  f.holdUsage = true; await page.clock.runFor(30001); await expect.poll(() => f.heldUsage !== null).toBe(true);
  await chooseFile(page, exportFile()); await expect(page.locator('.import-preview article')).toContainText('9%');
  await f.heldUsage!.fulfill({ json: { reports: [report({ delivery: 'cli' })] } }).catch(() => {});
  await expect(page.locator('.usage-cards .usage-origin')).toHaveText('Manual import'); await expect(page.locator('.import-preview article')).toContainText('9%');
});

test('manual input cannot forge delivery, and report wire rejects unknown delivery or extra keys', async ({ page }) => {
  const f = await fixture(page); f.reports = [report()]; await page.goto('/app'); await expect(page.locator('.usage-cards article')).toBeVisible();
  await chooseFile(page, { ...exportFile(), delivery: 'cli' }); await expect(page.locator('.import-preview')).toHaveCount(0);
  await expect(page.getByText('Not a supported sanitized JSON.', { exact: false })).toBeVisible();
  for (const invalid of [report({ delivery: 'manual' }), report({ delivery: 'cli', extra: true })]) {
    f.reports = [invalid]; await page.getByRole('button', { name: 'Reload saved reports', exact: true }).click();
    await expect(page.getByText('Could not read reports.', { exact: false })).toBeVisible(); await expect(page.locator('.usage-cards .usage-origin')).toHaveText('Older export');
  }
  expect(f.requests.filter(r => r.path.startsWith('/usage/') && r.method !== 'GET')).toEqual([]);
});

test('omitted CLI config preserves old-server manual UI, removal copy and request cadence', async ({ page }) => {
  await page.clock.install(); const f = await fixture(page, 'omitted'); f.reports = [report()]; await page.goto('/app'); await expect(page.locator('.usage-cards article')).toBeVisible();
  const initial = reads(f); await page.clock.runFor(90001); expect(reads(f)).toBe(initial);
  await expect(page.locator('#cli-connections')).toHaveCount(0); await expect(page.locator('.personal-usage')).toContainText('A snapshot from your import.');
  await page.getByRole('button', { name: 'Remove this report', exact: true }).click();
  await expect(page.locator('.usage-delete-confirm > p')).toHaveText('Remove only this report. Your provider account is not changed.');
  f.consentRequired = true; await page.goto('/app'); await page.locator('#usage-erasure > summary').click();
  await expect(page.locator('#usage-erasure input[name=reportConfirm]')).toHaveAccessibleName('Remove only my saved report for the selected provider.');
  await expect(page.locator('#usage-erasure')).not.toContainText('uploader grants');
  await expect(page.locator('#cli-connections')).toHaveCount(0);
  expect(f.requests.filter(r => r.path.startsWith('/cli-connections'))).toEqual([]);
});

for (const enabled of [false, true]) test(`explicit false supports management but no issuance or polling, even list enabled=${enabled}`, async ({ page, browserName }) => {
  await page.clock.install(); const f = await fixture(page, false); f.enabled = enabled;
  f.connections = [connection({ state: 'connected' })]; f.reports = [report()];
  await page.goto('/account'); await open(page); await expect(page.locator('.cli-list')).toContainText('Connected');
  await expect(page.locator('#cli-connections')).toContainText('New CLI connections are currently closed.');
  await expect(page.getByRole('button', { name: 'Issue one-time code', exact: true })).toBeDisabled();
  await page.locator('.cli-create').dispatchEvent('submit'); expect(posts(f)).toEqual([]);
  const initial = reads(f); await page.clock.runFor(90001); expect(reads(f)).toBe(initial);
  await expect(page.locator('.personal-usage')).toContainText('A snapshot from your import.');
  await page.getByRole('button', { name: 'Remove this report', exact: true }).click();
  await expect(page.locator('.usage-delete-confirm > p')).toContainText('revoke all Claude uploader grants');
  await expect(page.locator('.usage-delete-confirm > p')).not.toContainText('Remove only this report.');
  f.deleteStatus = 403;
  await page.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
  await expect(page.locator('.cli-notice')).toContainText('Your session has not been cleared.');
  await expect(page.locator('.cli-notice a')).toHaveAttribute('href', '#security-settings');
  await page.getByLabel('Current password', { exact: true }).fill('synthetic-only');
  await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.');
  f.deleteStatus = 204; await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
  await expect(page.locator('.cli-list li')).toHaveCount(0); expect(posts(f)).toEqual([]);
  await capture(page, browserName, `admission-closed-management-list-${enabled}`);
  expect(f.network.some(r => r.includes('/v2/cli'))).toBe(false);
});

for (const cliReady of [false, true]) test(`stale consent retains CLI management and truthful report erasure with admission=${cliReady}`, async ({ page, browserName }) => {
  const f = await fixture(page, cliReady); f.consentRequired = true; f.connections = [connection({ state: 'connected' })];
  await page.goto('/app'); await expect(page.getByRole('heading', { name: 'Updated consent required', exact: true })).toBeVisible();
  await expect(page.locator('.personal-usage')).toHaveCount(0); expect(reads(f)).toBe(0);
  await open(page); await expect(page.locator('.cli-list')).toContainText('Connected');
  await expect(page.locator('#cli-connections')).toContainText('Current account consent is required to issue a new code.');
  await expect(page.getByRole('button', { name: 'Issue one-time code', exact: true })).toBeDisabled();
  await page.locator('.cli-create').dispatchEvent('submit'); expect(posts(f)).toEqual([]);
  await page.locator('#usage-erasure > summary').click();
  await expect(page.locator('#usage-erasure > p')).toContainText('revokes all Claude uploader grants');
  const removal = page.locator('#usage-erasure input[name=reportConfirm]');
  await expect(removal).toHaveAccessibleName('Remove my saved report for the selected provider and, for Claude, revoke all Claude uploader grants.');
  await expect(removal).not.toBeChecked();
  await page.getByLabel('Current password', { exact: true }).fill('synthetic-only');
  await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.');
  await page.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
  await expect(page.locator('.cli-list li')).toHaveCount(0);
  await page.getByLabel('Report provider to remove', { exact: true }).selectOption('claude'); await removal.check();
  await page.getByRole('button', { name: 'Confirm saved report removal', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Claude Code report removal confirmed.');
  expect(f.requests.some(r => r.path === '/usage/claude' && r.method === 'DELETE')).toBe(true);
  expect(f.requests.some(r => r.path === '/consent' && r.method === 'POST')).toBe(false); expect(posts(f)).toEqual([]);
  await capture(page, browserName, `stale-consent-management-admission-${cliReady}`);
  expect(f.network.some(r => r.includes('/v2/cli'))).toBe(false);
});

for (const cliReady of ['omitted', false, true] as const) for (const stale of [false, true]) test(`API workspace never exposes CLI management: ${String(cliReady)}, stale=${stale}`, async ({ page }) => {
  const f = await fixture(page, cliReady); f.consentRequired = stale;
  await page.goto('/api-account'); await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await expect(page.locator('#cli-connections, .personal-usage')).toHaveCount(0); expect(f.requests.filter(r => r.path.startsWith('/cli-connections'))).toEqual([]);
  if (stale) {
    await page.locator('#usage-erasure > summary').click();
    // Existing account-wide erasure still discloses its actual consequence;
    // this does not expose a CLI panel, issue codes or read CLI metadata.
    if (cliReady === 'omitted') await expect(page.locator('#usage-erasure')).not.toContainText('uploader grants');
    else await expect(page.locator('#usage-erasure > p')).toContainText('revokes all Claude uploader grants');
  }
  expect(f.network.some(r => r.includes('/v2/cli'))).toBe(false);
});
