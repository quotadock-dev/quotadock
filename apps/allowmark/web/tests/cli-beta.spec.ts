import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { selectLanguage } from './language-control';

// Actual downloadable tool -> verified loopback HTTPS -> product PostgreSQL ->
// independent browser session. Official-shaped input is synthetic, NOT an
// authenticated Anthropic capture. Never use real provider credentials here.
const origin = process.env.BETA_TEST_ORIGIN;
test.use({ locale: 'en-US', ...(origin ? { baseURL: origin, ignoreHTTPSErrors: false } : {}) });
test.describe('real HTTPS Claude CLI beta', () => {
  test.skip(!origin, 'Requires the isolated runner with disposable PostgreSQL and TLS.');
  test('pair through UI, capture/upload, second-session polling, provenance, revoke and report-deletion integrity', async ({ page, context, browser, browserName }) => {
    test.setTimeout(180000);
    if (!origin || new URL(origin).protocol !== 'https:') throw new Error('Disposable HTTPS origin required');
    expect((await context.request.post(`${origin}/_fixture/admin-tick`, { data: { milliseconds: 61000 } })).ok()).toBe(true);
    const username = `cli_${randomUUID().replaceAll('-', '').slice(0, 16)}`, password = 'Synthetic-cli-only-passphrase!93';
    const directory = mkdtempSync('/scratch/claude-beta-');
    const tool = (action: string, input?: string, args: string[] = []) => execFileSync(process.execPath, ['public/tools/claude-sync.mjs', action, '--directory', directory, ...args], {
      input: input ?? '', timeout: 15000, maxBuffer: 65536,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/scratch/home', NODE_EXTRA_CA_CERTS: '/scratch/ca.crt' },
    }).toString();
    const other = await browser.newContext({ locale: 'en-US', ignoreHTTPSErrors: false });
    let initialConfig: { termsVersion: string; cliReady: boolean } | undefined;
    let staleConsentSet = false;
    const freshMinute = async () => expect((await context.request.post(`${origin}/_fixture/admin-tick`, { data: { milliseconds: 61000 } })).ok()).toBe(true);
    const reauthenticate = async () => {
      await page.getByLabel('Current password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.');
    };
    const fixtureTerms = async (data: object) => {
      const response = await context.request.post(`${origin}/_fixture/terms`, { data: { termsVersion: initialConfig!.termsVersion, ...data } });
      expect(response.status()).toBe(200);
    };
    try {
      const external: string[] = [], forbidden: string[] = [];
      for (const target of [context, other]) target.on('request', request => {
        if (new URL(request.url()).origin !== new URL(origin).origin) external.push(request.url());
        if (/\/v2\/(cli(?:\/|$)|web\/(connections|billing))/.test(new URL(request.url()).pathname)) forbidden.push(request.url());
        expect(request.headers().authorization).toBeUndefined();
      });
      await page.setViewportSize({ width: 320, height: 1000 });
      await page.goto(`${origin}/app?mode=register`);
      await expect(page.getByRole('heading', { name: 'You can’t create a new account yet', exact: true })).toBeVisible();
      await expect(page.locator('main input, main form')).toHaveCount(0);
      // Closed consumer signup is not a fixture-creation UI. Bootstrap this
      // disposable account with the unchanged real server contract, not a mock
      // success or an API-workspace visit that would weaken isolation assertions.
      const config = await (await context.request.get(`${origin}/v2/web/config`)).json();
      const registration = await context.request.post(`${origin}/v2/web/auth/register`, { headers: { Origin: origin }, data: {
        username, password, termsVersion: config.termsVersion,
        termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true,
      } });
      expect(registration.status()).toBe(200);
      const registered = await registration.json();
      expect(Array.isArray(registered.recoveryCodes)).toBe(true);
      expect(registered.recoveryCodes.length).toBeGreaterThan(0);
      await page.goto(`${origin}/app`);
      await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
      expect(config.cliReady).toBe(true);
      initialConfig = config;
      for (const invalid of [{ cliReady: 'false' }, { cliUser: 'not-a-synthetic-user', staleConsent: true }, { cliUser: username, staleConsent: 'true' }]) {
        expect((await context.request.post(`${origin}/_fixture/terms`, { data: { termsVersion: config.termsVersion, ...invalid } })).status()).toBe(400);
      }
      await page.getByLabel('Current password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.');
      const panel = page.locator('#cli-connections');
      await panel.locator(':scope > summary').click();
      const pairing = async () => {
        await panel.getByLabel('CLI connection name', { exact: true }).fill('My local Claude');
        const consent = panel.getByRole('checkbox', { name: 'I separately allow this CLI connection to upload sanitized usage automatically.', exact: true });
        await expect(consent).not.toBeChecked(); await consent.check();
        const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/cli-connections' && response.request().method() === 'POST');
        await panel.getByRole('button', { name: 'Issue one-time code', exact: true }).click();
        const response = await pending; expect(response.status()).toBe(200);
        expect(await response.request().headerValue('origin')).toBe(origin);
        const code = await panel.locator('.cli-pairing-code').textContent(); expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(tool('connect', `${code}\n`, ['--server', origin])).toContain('Connected for Claude usage uploads only');
        expect(statSync(join(directory, 'connection.json')).mode & 0o777).toBe(0o600);
        await panel.getByRole('button', { name: 'Hide and clear code', exact: true }).click();
        await expect(panel.locator('.cli-pairing-code')).toHaveCount(0);
      };
      await pairing();
      const second = await other.newPage(); await second.clock.install();
      await second.goto(`${origin}/app`);
      await second.getByLabel('Username', { exact: true }).fill(username);
      await second.getByLabel('Password', { exact: true }).fill(password);
      await second.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(second.getByRole('heading', { name: 'Bring in your first reading.', exact: true })).toBeVisible();
      const raw = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 100 }, seven_day: {} }, session_id: 'synthetic-never-upload', cwd: '/synthetic/private' });
      expect(tool('capture', raw)).toContain('received locally');
      const cache = JSON.parse(readFileSync(join(directory, 'usage.json'), 'utf8'));
      expect(JSON.stringify(cache)).not.toContain('synthetic-never-upload');
      expect(tool('sync', undefined, ['--once'])).toContain('reading uploaded');
      const storedResponse = await context.request.get(`${origin}/v2/web/usage`); expect(storedResponse.status()).toBe(200);
      const stored = (await storedResponse.json()).reports[0];
      expect(stored).toMatchObject({ provider: 'claude', identity: 'unverified', plan: null, delivery: 'cli', receivedAt: cache.receivedAt, providerObservedAt: null, windows: [{ label: 'fiveHour', remainingPercent: 0, resetText: null }, { label: 'sevenDay', remainingPercent: null, resetText: null }] });
      const nextRead = second.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage');
      await second.clock.fastForward(31000); await nextRead;
      const card = second.getByRole('article', { name: 'Claude Code', exact: true });
      await expect(card).toBeVisible(); await expect(card).toContainText('0%'); await expect(card).toContainText('Unknown');
      await expect(card).toContainText('CLI');
      expect(tool('capture', raw)).toContain('received locally');
      expect(tool('sync', undefined, ['--once'])).toContain('unchanged');
      expect((await (await other.request.get(`${origin}/v2/web/usage`)).json()).reports).toEqual([stored]);
      await panel.getByRole('button', { name: 'Reload CLI connections', exact: true }).click();
      await expect(panel).toContainText('Connected'); await expect(panel).toContainText('Last upload received');
      await page.locator('.personal-usage').getByRole('button', { name: 'Reload saved reports', exact: true }).click();
      await expect(page.getByRole('article', { name: 'Claude Code', exact: true })).toContainText('CLI');
      if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `/scratch/app/.amp/in/artifacts/cli-beta-${browserName}-connected-en-320.png` });
      await selectLanguage(page, 'ko');
      if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `/scratch/app/.amp/in/artifacts/cli-beta-${browserName}-connected-ko-320.png` });
      await selectLanguage(page, 'en');
      // Time, not another upload, makes a preserved receipt stale.
      await second.clock.fastForward(16 * 60000);
      await expect(card).toContainText('Older CLI record');
      if (process.env.CAPTURE_WEB === '1') await card.screenshot({ path: `/scratch/app/.amp/in/artifacts/cli-beta-${browserName}-zero-unknown-stale.png` });
      // Revocation affects future writes, not already saved data.
      await freshMinute(); await reauthenticate();
      await panel.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
      await panel.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
      await expect(panel).toContainText('CLI connection removed.');
      tool('capture', JSON.stringify({ rate_limits: { five_hour: { used_percentage: 73.5 } } }));
      expect(() => tool('sync', undefined, ['--once'])).toThrow();
      expect((await (await other.request.get(`${origin}/v2/web/usage`)).json()).reports[0]).toEqual(stored);
      tool('disconnect');
      await pairing(); tool('capture', raw); tool('sync', undefined, ['--once']);
      const deletion = await context.request.delete(`${origin}/v2/web/usage/claude`, { headers: { Origin: origin }, data: {} }); expect(deletion.status()).toBe(204);
      expect(() => tool('sync', undefined, ['--once'])).not.toThrow(); // Identical outbox performs no request.
      const changed = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 73.5 } } }); tool('capture', changed);
      expect(() => tool('sync', undefined, ['--once'])).toThrow();
      expect(await (await other.request.get(`${origin}/v2/web/usage`)).json()).toEqual({ reports: [] });
      await second.getByRole('button', { name: 'Reload saved reports', exact: true }).click();
      await expect(card).toHaveCount(0); await expect(second.getByRole('heading', { name: 'Bring in your first reading.', exact: true })).toBeVisible();
      // Real owner management remains usable when admission closes or only
      // this synthetic user's consent becomes stale. Do not rotate credentials
      // or global terms: those would prune grants and make this test vacuous.
      for (const state of ['admission-closed', 'stale-consent'] as const) {
        await freshMinute(); tool('disconnect'); await page.reload(); await reauthenticate();
        await panel.locator(':scope > summary').click(); await pairing();
        const pairedId = JSON.parse(readFileSync(join(directory, 'connection.json'), 'utf8')).connectionId;
        const before = await (await context.request.get(`${origin}/v2/web/cli-connections`)).json();
        expect(before.connections).toEqual([expect.objectContaining({ id: pairedId, state: 'connected', label: 'My local Claude' })]);
        if (state === 'admission-closed') await fixtureTerms({ cliReady: false });
        else { staleConsentSet = true; await fixtureTerms({ cliReady: true, cliUser: username, staleConsent: true }); }
        await freshMinute(); await page.reload();
        const supported = await (await context.request.get(`${origin}/v2/web/config`)).json();
        expect(supported.cliReady).toBe(state !== 'admission-closed');
        if (state === 'stale-consent') {
          await expect(page.getByRole('heading', { name: 'Updated consent required', exact: true })).toBeVisible();
          await expect(page.locator('.personal-usage')).toHaveCount(0);
          await page.locator('#usage-erasure > summary').click();
          await expect(page.locator('#usage-erasure > p')).toContainText('revokes all Claude uploader grants');
          await expect(page.locator('#usage-erasure input[name=reportConfirm]')).toHaveAccessibleName('Remove my saved report for the selected provider and, for Claude, revoke all Claude uploader grants.');
        }
        await panel.locator(':scope > summary').click();
        await expect(panel.locator('.cli-list li')).toHaveCount(1); await expect(panel.locator('.cli-list')).toContainText('Connected');
        await expect(panel.getByRole('button', { name: 'Issue one-time code', exact: true })).toBeDisabled();
        await expect(panel.locator('.cli-pairing-code')).toHaveCount(0);
        // A disabled submit must not issue even through a form-level event.
        const issuance: string[] = [];
        const track = (request: import('@playwright/test').Request) => { if (new URL(request.url()).pathname === '/v2/web/cli-connections' && request.method() === 'POST') issuance.push(request.url()); };
        page.on('request', track); await panel.locator('.cli-create').dispatchEvent('submit');
        await reauthenticate();
        const retained = await (await context.request.get(`${origin}/v2/web/cli-connections`)).json();
        expect(retained).toMatchObject({ enabled: state !== 'admission-closed', connections: [{ id: pairedId, state: 'connected' }] });
        if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `/scratch/app/.amp/in/artifacts/cli-beta-${browserName}-${state}-management-en-320.png` });
        await panel.getByRole('button', { name: 'Disconnect CLI', exact: true }).click();
        await panel.getByRole('button', { name: 'Confirm CLI disconnection', exact: true }).click();
        await expect(panel).toContainText('CLI connection removed.'); await expect(panel.locator('.cli-list li')).toHaveCount(0);
        const after = await context.request.get(`${origin}/v2/web/cli-connections`); expect(after.status()).toBe(200);
        expect((await after.json()).connections).toEqual([]);
        expect(issuance).toEqual([]); page.off('request', track);
        tool('capture', JSON.stringify({ rate_limits: { five_hour: { used_percentage: state === 'admission-closed' ? 31 : 42 } } }));
        expect(() => tool('sync', undefined, ['--once'])).toThrow(state === 'admission-closed' ? /server_rejected/ : /connection_expired_or_revoked/);
        // Restore admission/consent and prove DELETE, not only the gate, now
        // prevents this same local grant from recreating a removed report.
        await fixtureTerms({ cliReady: initialConfig!.cliReady, ...(staleConsentSet ? { cliUser: username, staleConsent: false } : {}) });
        staleConsentSet = false;
        expect(() => tool('sync', undefined, ['--once'])).toThrow(/connection_expired_or_revoked/);
        expect(await (await context.request.get(`${origin}/v2/web/usage`)).json()).toEqual({ reports: [] });
      }
      expect(forbidden).toEqual([]); expect(external).toEqual([]);
    } finally {
      try {
        if (initialConfig) await fixtureTerms({ cliReady: initialConfig.cliReady, ...(staleConsentSet ? { cliUser: username, staleConsent: false } : {}) });
      } finally { await other.close(); rmSync(directory, { recursive: true, force: true }); }
    }
  });
});
