import { test, expect } from '@playwright/test';
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectLanguage } from './language-control';

// All API requests reach the real disposable backend. No Playwright route mocks.
// Synthetic transport fixture protocol (runner-owned):
// openrouter key "synthetic-zero" => remaining 0, limit 10, used 95, reset weekly.
// "synthetic-invalid" => invalid_key; "synthetic-replacement" => ready.
// These strings are disposable fixtures, never real provider credentials.
const origin = process.env.BETA_TEST_ORIGIN;
test.use({ locale: 'en-US', ...(origin ? { baseURL: origin, ignoreHTTPSErrors: false } : {}) });
function totp(secret: string, milliseconds: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret].map(character => alphabet.indexOf(character).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(milliseconds / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest(), offset = digest[digest.length - 1] & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}
test.describe('real HTTPS disposable web beta', () => {
  test.skip(!origin, 'BETA_TEST_ORIGIN not supplied; real backend acceptance not executed.');
  test('signup, usage import/persistence/removal, custody, check/zero/error, rotate/delete, recovery, bilingual layouts and account deletion', async ({ page, context, browserName }) => {
    test.setTimeout(180000);
    if (!origin || new URL(origin).protocol !== 'https:') throw new Error('BETA_TEST_ORIGIN must be an authorized disposable HTTPS origin');
    // Independent browser runs share a disposable server/IP, not a rate budget.
    // Start a new minute without changing product limits or in-flow cooldowns.
    expect((await context.request.post(`${origin}/_fixture/admin-tick`, { data: { milliseconds: 61000 } })).ok()).toBe(true);
    const username = `beta_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const password = 'Synthetic-only-passphrase!73'; const nextPassword = 'Synthetic-reset-passphrase!94';
    const external: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).origin !== new URL(origin).origin) external.push(request.url());
      expect(request.headers().authorization).toBeUndefined();
    });
    const capture = async (state: string) => {
      if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/beta-${browserName}-${state}.png`, fullPage: true });
    };
    await page.setViewportSize({ width: 320, height: 1000 });
    const direct = await page.goto(`${origin}/app`);
    expect(direct?.status()).toBe(200);
    const refreshed = await page.reload();
    expect(refreshed?.status()).toBe(200);
    const config = await context.request.get(`${origin}/v2/web/config`);
    expect(config.ok()).toBe(true); const catalog = await config.json();
    expect(catalog).toMatchObject({ enabled: true, legalReady: true, custodyReady: true });
    expect(catalog.providers.some((p: { id: string }) => p.id === 'openrouter')).toBe(true);
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
    await capture('login-320');
    await page.getByRole('link', { name: 'Signup information', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'You can’t create a new account yet', exact: true })).toBeVisible();
    await expect(page.locator('main input, main form')).toHaveCount(0);
    await capture('signup-closed-320');
    // Consumer registration is closed regardless of config. Exercise the unchanged
    // server/signup/code contract through the existing API-account presentation.
    await page.goto(`${origin}/api-account?mode=register`);
    await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByLabel('Confirm password', { exact: true }).fill(password);
    await page.getByRole('checkbox', { name: 'I have read and accept the Terms.', exact: true }).check();
    await page.getByRole('checkbox', { name: 'I confirm that I am at least 19 years old.', exact: true }).check();
    await page.getByRole('checkbox', { name: 'I consent to storing the manual usage reports I submit on the server.', exact: true }).check();
    await page.getByRole('checkbox', { name: 'I consent to sanitizing and processing my submitted reports for display, not automatic collection.', exact: true }).check();
    const registration = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/auth/register');
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    const registered = await registration;
    expect(await registered.request().headerValue('origin')).toBe(origin);
    expect(registered.status()).toBe(200);
    await expect.poll(async () => ({ codesVisible: await page.getByRole('heading', { name: 'Save your one-time recovery codes now' }).isVisible(), notice: await page.getByRole('status').first().textContent() })).toEqual({ codesVisible: true, notice: '' });
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
    const recoveryCode = await page.locator('[aria-labelledby="recovery-title"] code').first().textContent(); expect(recoveryCode).toBeTruthy();
    await page.getByRole('button', { name: 'I have saved these codes' }).click();
    await page.goto(`${origin}/app`);
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    await expect(page.locator('.account-connections, #add-connection, .billing-panel')).toHaveCount(0);
    await capture('empty-consumer-320');
    await page.goto(`${origin}/api-account`);
    await expect(page.locator('.personal-usage')).toHaveCount(0);
    await expect(page.getByText('No connections loaded.', { exact: false })).toBeVisible();
    await capture('empty-custody-320');
    // Real cookie/Origin/PostgreSQL coupon flow, not a mocked billing response.
    const billing = page.locator('.billing-panel');
    await billing.locator(':scope > summary').click();
    await expect(billing.getByText('Issued · not started', { exact: true })).toBeVisible();
    const issuedResponse = await context.request.get(`${origin}/v2/web/billing`);
    expect(issuedResponse.status()).toBe(200);
    const issued = await issuedResponse.json();
    expect(issued.subscription).toEqual({ tier: 'free', source: 'none', expiresAt: null });
    expect(issued.coupons).toHaveLength(1);
    expect(issued.coupons[0]).toMatchObject({ status: 'issued', startsAt: null, expiresAt: null, source: 'signup_coupon', tier: 'plus' });
    await billing.getByRole('button', { name: 'Review activation', exact: true }).click();
    const activation = billing.getByRole('form', { name: 'Confirm coupon activation', exact: true });
    await activation.getByRole('checkbox').check();
    const redeemedResponse = page.waitForResponse(response => new URL(response.url()).pathname === `/v2/web/billing/coupons/${issued.coupons[0].id}/redeem`);
    await activation.getByRole('button', { name: 'Activate coupon', exact: true }).click();
    const redeemed = await redeemedResponse;
    expect(redeemed.status()).toBe(200);
    expect(await redeemed.request().headerValue('origin')).toBe(origin);
    const active = await redeemed.json();
    expect(active.subscription).toMatchObject({ tier: 'plus', source: 'signup_coupon' });
    expect(active.coupons).toHaveLength(1);
    expect(active.coupons[0]).toMatchObject({ id: issued.coupons[0].id, status: 'active' });
    await expect(billing.getByText('Active', { exact: true })).toBeVisible();
    await capture('coupon-active-320');
    const reread = await context.request.get(`${origin}/v2/web/billing`);
    expect(reread.status()).toBe(200); expect(await reread.json()).toEqual(active);
    await billing.locator(':scope > summary').click();
    await page.goto(`${origin}/app`);
    await expect(page.locator('.billing-panel, #add-connection')).toHaveCount(0);
    const usage = page.locator('.personal-usage');
    const usageCard = usage.locator('.usage-cards').getByRole('article', { name: 'Claude Code', exact: true });
    const claudeReport = usage.locator('.usage-cards > div').filter({ has: page.getByRole('article', { name: 'Claude Code', exact: true }) });
    const receivedAt = '2026-01-01T00:00:00.000Z';
    for (const tool of ['claude-statusline.mjs', 'codex-status-copy.mjs', 'codex-status-parser.mjs', 'statusline-file.mjs', 'README.md']) {
      const download = await context.request.get(`${origin}/tools/${tool}`);
      expect(download.status()).toBe(200); expect(await download.text()).toBe(readFileSync(`public/tools/${tool}`, 'utf8'));
      if (tool === 'README.md') expect(download.headers()['content-type']).toMatch(/^text\/plain(?:;|$)/);
      else expect(download.headers()['content-type']).toMatch(/^application\/javascript(?:;|$)/);
    }
    // Execute the same downloadable tool, with synthetic official-shaped stdin.
    // This proves the export/import handoff, not a real provider account reading.
    const toolExport = JSON.parse(execFileSync(process.execPath, ['public/tools/claude-statusline.mjs'], { input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 100 }, seven_day: {} }, api_key: 'synthetic-must-be-dropped' }), timeout: 5000 }).toString());
    expect(JSON.stringify(toolExport)).not.toContain('synthetic-must-be-dropped');
    expect(Object.keys(toolExport).sort()).toEqual(['experimental', 'identity', 'provider', 'providerObservedAt', 'quota', 'receivedAt', 'source']);
    expect(toolExport.quota).toEqual({ fiveHour: { usedPercentage: 100, remainingPercentage: 0, resetsAt: null }, sevenDay: { usedPercentage: null, remainingPercentage: null, resetsAt: null } });
    const rawExport = { ...toolExport, receivedAt }; // Deliberately old, unverified receipt tests retention.
    const expectedReport = { provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', receivedAt, providerObservedAt: null, plan: null, windows: [{ label: 'fiveHour', remainingPercent: 0, resetText: null }, { label: 'sevenDay', remainingPercent: null, resetText: null }] };
    const usageWrites: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname === '/v2/web/usage/claude' && request.method() !== 'GET') usageWrites.push(request.method()); });
    const emptyUsage = await context.request.get(`${origin}/v2/web/usage`);
    expect(emptyUsage.status()).toBe(200); expect(await emptyUsage.json()).toEqual({ reports: [] });
    await expect(usage.getByRole('heading', { name: 'Bring in your first reading.', exact: true })).toBeVisible();
    await expect(usage.locator('#usage-import')).toHaveAttribute('open', '');
    await expect(usage).toContainText('source-reviewed for 0.169.0 and 0.172.0 only');
    await capture('import-instructions-320');
    await usage.getByRole('group', { name: 'Provider to import' }).getByRole('button', { name: /^Claude Code/ }).click();
    await usage.getByLabel('Sanitized usage JSON', { exact: true }).setInputFiles({ name: 'synthetic-claude-sanitized.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rawExport)) });
    const saveUsage = usage.getByRole('button', { name: 'Save to my account', exact: true });
    await expect(saveUsage).toBeEnabled();
    await saveUsage.click(); expect(usageWrites).toEqual([]); // Preview is not consent to persist.
    await usage.getByRole('checkbox', { name: 'Save this sanitized report to my account, replacing my previous report for this provider.', exact: true }).check();
    const savingUsage = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/claude' && response.request().method() === 'PUT');
    await saveUsage.click(); const savedUsage = await savingUsage;
    expect(savedUsage.status()).toBe(200);
    expect(await savedUsage.request().headerValue('origin')).toBe(origin);
    expect(savedUsage.request().postDataJSON()).toEqual(expectedReport);
    const savedReport = await savedUsage.json(); expect(savedReport).toMatchObject(expectedReport);
    expect(savedReport.importedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    await expect(usage.getByRole('status')).toContainText('Saved to your account.');
    await expect(usageCard).toBeVisible(); await expect(usage.locator('#usage-import').getByRole('article')).toHaveCount(0);
    expect(usageWrites).toEqual(['PUT']);
    const readingUsage = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage' && response.request().method() === 'GET');
    await page.reload(); const persistedUsage = await readingUsage;
    expect(persistedUsage.status()).toBe(200); expect(await persistedUsage.json()).toEqual({ reports: [savedReport] });
    const listedUsage = await context.request.get(`${origin}/v2/web/usage`);
    expect(listedUsage.status()).toBe(200); expect(await listedUsage.json()).toEqual({ reports: [savedReport] });
    await expect(usageCard).toHaveClass(/usage-stale/);
    await expect(usageCard.getByRole('meter', { name: 'Claude Code fiveHour remaining', exact: true })).toHaveAttribute('value', '0');
    await expect(usageCard.locator('.usage-window').filter({ hasText: '5-hour' }).locator('strong')).toHaveText('0% left');
    await expect(usageCard.getByRole('meter')).toHaveCount(1);
    const weeklyUsage = usageCard.locator('.usage-window').filter({ hasText: '7-day' });
    await expect(weeklyUsage.locator('strong')).toHaveText('Unknown left');
    await expect(weeklyUsage.getByRole('meter')).toHaveCount(0);
    await expect(usageCard.locator('time')).toHaveAttribute('datetime', receivedAt);
    await expect(usageCard).toContainText('Provider freshness and account attribution unverified');
    await claudeReport.getByRole('button', { name: 'Remove this report', exact: true }).click();
    const rejectedRemoval = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/claude' && response.request().method() === 'DELETE');
    await claudeReport.getByRole('button', { name: 'Confirm report removal', exact: true }).click();
    expect((await rejectedRemoval).status()).toBe(403);
    await expect(usage).toContainText('Could not remove (403).'); await expect(usageCard).toBeVisible();
    const retainedUsage = await context.request.get(`${origin}/v2/web/usage`);
    expect(retainedUsage.status()).toBe(200); expect(await retainedUsage.json()).toEqual({ reports: [savedReport] });
    await capture('usage-zero-unknown-persisted-320');
    const exportDirectory = mkdtempSync(join(tmpdir(), 'allowmark-export-'));
    let codexExport: any;
    try {
      const file = join(exportDirectory, 'codex.json');
      for (const version of ['0.169.0', '0.172.0']) {
        execFileSync(process.execPath, ['public/tools/codex-status-copy.mjs', '--output-file', file], { input: `>_ OpenAI Codex (v${version})\nModel provider: openai\nAccount: synthetic@example.invalid (Pro 200)\n5h limit: 23% left (resets 10:32 on 24 Nov)\nWeekly limit: 87% left\n`, timeout: 5000 });
        expect(statSync(file).mode & 0o777).toBe(0o600); codexExport = JSON.parse(readFileSync(file, 'utf8'));
        expect(codexExport.quota).toEqual({ fiveHour: { remainingPercent: 23, resetText: '10:32 on 24 Nov' }, weekly: { remainingPercent: 87, resetText: null } });
      }
      const savedFile = readFileSync(file, 'utf8');
      for (const input of [
        '>_ OpenAI Codex (v0.171.0)\nModel provider: openai\nAccount: Plus\n5h limit: 23% left\n',
        '>_ OpenAI Codex (v0.172.0)\nModel provider: openai\nAccount: Plus\n5h limit: 23% left\nWarning: limits may be stale - run /status again shortly.\n',
        '>_ OpenAI Codex (v0.172.0)\nModel provider: openai\nAccount: Plus\nLimits: refresh requested; run /status again shortly.\n',
      ]) {
        expect(() => execFileSync(process.execPath, ['public/tools/codex-status-copy.mjs', '--output-file', file], { input, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] })).toThrow();
        expect(readFileSync(file, 'utf8')).toBe(savedFile);
      }
      expect(JSON.stringify(codexExport)).not.toContain('synthetic@example.invalid');
    } finally { rmSync(exportDirectory, { recursive: true, force: true }); }
    await usage.locator('#usage-import > summary').click();
    await usage.getByRole('group', { name: 'Provider to import' }).getByRole('button', { name: /^Codex/ }).click();
    await usage.getByText('Use a sanitized JSON file instead', { exact: true }).click();
    await usage.getByLabel('Sanitized usage JSON', { exact: true }).setInputFiles({ name: 'synthetic-codex-sanitized.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(codexExport)) });
    await usage.getByRole('checkbox', { name: 'Save this sanitized report to my account, replacing my previous report for this provider.', exact: true }).check();
    const codexSaving = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/codex' && response.request().method() === 'PUT');
    await saveUsage.click(); expect((await codexSaving).status()).toBe(200);
    const codexCard = usage.locator('.usage-cards').getByRole('article', { name: 'Codex', exact: true });
    await expect(codexCard).toContainText('Pro 200');
    expect(await codexCard.locator('meter').evaluateAll(nodes => nodes.map(n => (n as HTMLMeterElement).value))).toEqual([23, 87]);
    await page.reload(); await expect(codexCard).toContainText('Pro 200');
    let codexSaved = (await (await context.request.get(`${origin}/v2/web/usage`)).json()).reports.find((report: any) => report.provider === 'codex');
    expect(codexSaved.receivedAt).toBe(codexExport.receivedAt);
    // The second real user path needs no Node or JSON transfer: shared parser in-browser.
    await usage.locator('#usage-import > summary').click();
    const rawStatus = '>_ OpenAI Codex (v0.172.0)\nModel provider: openai\nAccount: private-paste@example.invalid (Pro 200)\nDirectory: /synthetic/not-for-server\n5h limit: 23% left (resets 10:32 on 24 Nov)\nWeekly limit: 87% left\n';
    const outgoing: string[] = [];
    page.on('request', request => outgoing.push(request.url() + (request.postData() ?? '')));
    await usage.getByLabel('Codex Whole status copy', { exact: true }).fill(rawStatus);
    await usage.getByRole('button', { name: 'Preview usage', exact: true }).click();
    await expect(usage.locator('#usage-import article')).toContainText('Pro 200');
    await expect(usage.getByLabel('Codex Whole status copy', { exact: true })).toHaveValue('');
    await usage.getByRole('checkbox', { name: 'Save this sanitized report to my account, replacing my previous report for this provider.', exact: true }).check();
    const pastedSaving = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/codex' && response.request().method() === 'PUT');
    await saveUsage.click(); const pastedSaved = await pastedSaving; expect(pastedSaved.status()).toBe(200);
    codexSaved = await pastedSaved.json();
    expect(codexSaved).toMatchObject({ provider: 'codex', identity: 'unverified', plan: 'Pro 200', providerObservedAt: null, windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: '10:32 on 24 Nov' }, { label: 'sevenDay', remainingPercent: 87, resetText: null }] });
    expect(outgoing.join('\n')).not.toContain('private-paste'); expect(outgoing.join('\n')).not.toContain('/synthetic/not-for-server');
    await capture('actual-claude-codex-gauges-320');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
    expect((await context.request.get(`${origin}/v2/web/usage`)).status()).toBe(401);
    await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(usageCard).toBeVisible(); await expect(codexCard).toBeVisible();
    expect(await (await context.request.get(`${origin}/v2/web/usage`)).json()).toEqual({ reports: [savedReport, codexSaved] });
    expect(await codexCard.locator('meter').evaluateAll(nodes => nodes.map(n => (n as HTMLMeterElement).value))).toEqual([23, 87]);
    await capture('relogin-persisted-320');
    // Start the separate API journey with its own minute budget. The CLI list
    // and polling add real requests; do not confuse the IP budget with the
    // connection-specific cooldown asserted below, or change product limits.
    expect((await context.request.post(`${origin}/_fixture/admin-tick`, { data: { milliseconds: 61000 } })).ok()).toBe(true);
    await page.goto(`${origin}/api-account`);
    await expect(usage).toHaveCount(0);
    const add = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Add API key', exact: true }) });
    await add.getByLabel('Provider', { exact: true }).selectOption('openrouter'); await add.getByLabel('Connection label').fill('Synthetic budget'); await add.getByLabel('API key', { exact: true }).fill('synthetic-zero');
    await add.getByRole('button', { name: 'Save connection' }).click(); await expect(page.locator('.web-connection')).toHaveCount(0); // explicit custody is required
    await add.getByRole('checkbox').check(); await add.getByRole('button', { name: 'Save connection' }).click();
    const card = page.getByRole('article', { name: 'Synthetic budget' }); await expect(card).toBeVisible(); await expect(add.getByLabel('API key', { exact: true })).toHaveValue('');
    await card.getByRole('button', { name: 'Check API now' }).click();
    await expect(card).toContainText('API key verified'); await expect(card).toContainText('Remaining: 0 USD'); await expect(card).toContainText('Limit: 10 USD'); await expect(card).toContainText('Used: 95 USD');
    await expect(card.getByRole('meter', { name: 'API key budget remaining', exact: true })).toHaveAttribute('value', '0');
    await expect(card.getByRole('meter')).toHaveAttribute('aria-valuetext', 'Remaining: 0 / 10 USD');
    await card.getByRole('button', { name: 'Replace key', exact: true }).click(); await card.getByLabel('Replacement API key').fill('synthetic-cancelled'); await card.getByRole('button', { name: 'Cancel replacement' }).click();
    await card.getByRole('button', { name: 'Replace key', exact: true }).click(); await expect(card.getByLabel('Replacement API key')).toHaveValue('');
    await capture('rotate-320');
    await card.getByLabel('Replacement API key').fill('synthetic-invalid'); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Save replacement' }).click();
    await expect(card.getByRole('status')).toContainText('Connection request failed (403). Confirm recent password/MFA');
    await expect(card).toContainText('Remaining: 0 USD'); await expect(card.getByLabel('Replacement API key')).toHaveCount(0);
    await capture('reauth-required-320');
    await page.getByLabel('Current password', { exact: true }).fill(password); await page.getByRole('button', { name: 'Authenticate again' }).click(); await expect(page.getByRole('status').first()).toContainText('Recent authentication confirmed');
    await page.goto(`${origin}/app`);
    await expect(usageCard).toBeVisible();
    await expect(page.locator('.account-connections, #add-connection, .billing-panel')).toHaveCount(0);
    await claudeReport.getByRole('button', { name: 'Remove this report', exact: true }).click();
    const removingUsage = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/claude' && response.request().method() === 'DELETE');
    await claudeReport.getByRole('button', { name: 'Confirm report removal', exact: true }).click(); const removedUsage = await removingUsage;
    expect(removedUsage.status()).toBe(204); expect(await removedUsage.request().headerValue('origin')).toBe(origin);
    await expect(usageCard).toHaveCount(0); expect(usageWrites).toEqual(['PUT', 'DELETE', 'DELETE']);
    const deletedUsage = await context.request.get(`${origin}/v2/web/usage`);
    expect(deletedUsage.status()).toBe(200); expect(await deletedUsage.json()).toEqual({ reports: [codexSaved] });
    await page.goto(`${origin}/api-account`);
    await expect(card).toContainText('Remaining: 0 USD');
    await expect(usage).toHaveCount(0);
    await card.getByRole('button', { name: 'Replace key', exact: true }).click(); await card.getByLabel('Replacement API key').fill('synthetic-invalid'); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Save replacement' }).click();
    await expect(card.getByLabel('Replacement API key')).toHaveCount(0);
    const cooldown = page.waitForResponse(response => /\/connections\/[^/]+\/refresh$/.test(new URL(response.url()).pathname));
    await card.getByRole('button', { name: 'Check API now' }).click();
    const deniedCheck = await cooldown; expect(deniedCheck.status()).toBe(429);
    await expect(card.getByRole('status')).toContainText('Connection request failed (429)');
    // The UI cancels error bodies; Chromium need not retain them for CDP reads.
    // Independently verify the real cooldown with the same authenticated owner.
    const deniedAgain = await context.request.post(deniedCheck.url(), { headers: { Origin: origin }, data: {} });
    expect(deniedAgain.status()).toBe(429);
    expect(await deniedAgain.json()).toEqual({ error: 'refresh_too_soon' });
    // Rotation must not bypass the real connection's 30-second inspection cooldown.
    await page.waitForTimeout(30100);
    await card.getByRole('button', { name: 'Check API now' }).click(); await expect(card).toContainText('Invalid key');
    await capture('invalid-320');
    await card.getByRole('button', { name: 'Replace key', exact: true }).click(); await card.getByLabel('Replacement API key').fill('synthetic-replacement'); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Save replacement' }).click();
    await page.waitForTimeout(30100);
    await card.getByRole('button', { name: 'Check API now' }).click(); await expect(card).toContainText('API key verified');
    for (const provider of ['deepseek', 'gemini']) {
      expect(catalog.providers.some((p: { id: string }) => p.id === provider)).toBe(true);
      await add.getByLabel('Provider', { exact: true }).selectOption(provider); await add.getByLabel('Connection label').fill(`Synthetic ${provider}`); await add.getByLabel('API key', { exact: true }).fill('synthetic-ready'); await add.getByRole('checkbox').check(); await add.getByRole('button', { name: 'Save connection' }).click();
      const extra = page.getByRole('article', { name: `Synthetic ${provider}` }); await expect(extra).toBeVisible(); await extra.getByRole('button', { name: 'Check API now' }).click(); await expect(extra).toContainText('API key verified');
      if (provider === 'deepseek') await expect(extra).toContainText('Remaining: 0 USD');
      else { await expect(extra).toContainText('Not exposed by provider'); await expect(extra.locator('.web-metadata')).toContainText('3'); await expect(extra.locator('.web-metrics dl')).toHaveCount(0); }
    }
    for (const width of [320, 1440]) for (const language of ['ko', 'en'] as const) for (const colorScheme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme }); await selectLanguage(page, language);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.getByRole('article', { name: 'Synthetic budget' })).toBeVisible();
      await capture(`${language}-${width}-${colorScheme}`);
    }
    await selectLanguage(page, 'en');
    // Harness-only policy update; no product mutation endpoint or production config is exposed.
    expect((await context.request.post(`${origin}/_fixture/terms`, { data: { termsVersion: 'beta-test-v2' } })).ok()).toBe(true);
    await page.goto(`${origin}/app`);
    const consent = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Updated consent required', exact: true }) });
    await expect(consent).toContainText('Consent version: beta-test-v2');
    await expect(page.locator('.web-connection')).toHaveCount(0);
    await expect(usage).toHaveCount(0);
    expect((await context.request.get(`${origin}/v2/web/connections`)).status()).toBe(403);
    const erasure = page.locator('#usage-erasure'); await erasure.locator('summary').click();
    await erasure.getByLabel('Report provider to remove', { exact: true }).selectOption('codex'); await erasure.getByRole('checkbox').check();
    const closedConsentRemoval = page.waitForResponse(response => new URL(response.url()).pathname === '/v2/web/usage/codex' && response.request().method() === 'DELETE');
    await erasure.getByRole('button', { name: 'Confirm saved report removal', exact: true }).click(); expect((await closedConsentRemoval).status()).toBe(204);
    await expect(page.locator('#account-status')).toContainText('Codex report removal confirmed.');
    expect((await context.request.get(`${origin}/v2/web/usage`)).status()).toBe(403);
    await consent.getByRole('button', { name: 'Accept current version' }).click();
    await expect(consent).toBeVisible();
    expect((await (await context.request.get(`${origin}/v2/web/session`)).json()).consentRequired).toBe(true);
    await capture('updated-consent-1440');
    await consent.getByRole('checkbox', { name: 'I have read and accept the Terms.', exact: true }).check();
    await consent.getByRole('checkbox', { name: 'I confirm that I am at least 19 years old.', exact: true }).check();
    await consent.getByRole('checkbox', { name: 'I consent to storing the manual usage reports I submit on the server.', exact: true }).check();
    await consent.getByRole('button', { name: 'Accept current version' }).click();
    await expect(consent).toBeVisible();
    await consent.getByRole('checkbox', { name: 'I consent to sanitizing and processing my submitted reports for display, not automatic collection.', exact: true }).check();
    await consent.getByRole('button', { name: 'Accept current version' }).click();
    await expect(consent).toHaveCount(0); await expect(usage).toBeVisible();
    await expect(page.locator('.account-connections, #add-connection, .billing-panel')).toHaveCount(0);
    expect(await (await context.request.get(`${origin}/v2/web/usage`)).json()).toEqual({ reports: [] });
    expect((await (await context.request.get(`${origin}/v2/web/session`)).json()).termsVersion).toBe('beta-test-v2');
    await page.goto(`${origin}/api-account`);
    await expect(card).toBeVisible();
    await expect(usage).toHaveCount(0);
    const csrf = await context.request.post(`${origin}/v2/web/auth/logout`, { data: {} }); expect(csrf.status()).toBe(403); // no Origin header
    const session = await context.request.get(`${origin}/v2/web/session`); expect(session.ok()).toBe(true);
    const listed = await context.request.get(`${origin}/v2/web/connections`); const safe = await listed.json(); expect(JSON.stringify(safe)).not.toContain('synthetic-replacement'); expect(safe.connections[0].key).toBeUndefined();
    await page.getByLabel('Current password', { exact: true }).fill(password); await page.getByRole('button', { name: 'Authenticate again' }).click(); await expect(page.getByRole('status').first()).toContainText('Recent authentication confirmed');
    await card.getByRole('button', { name: 'Remove connection' }).click(); await capture('remove-1440'); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Confirm removal', exact: true }).click(); await expect(card).toHaveCount(0);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Security settings' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Forgot your password?', exact: true })).toHaveAttribute('href', '/api-account?mode=recover');
    await page.getByRole('link', { name: 'Forgot your password?', exact: true }).click(); await capture('recover-1440'); await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('New password').fill(nextPassword); await page.getByLabel('Confirm password', { exact: true }).fill(nextPassword); await page.getByLabel('Password recovery code').fill(recoveryCode!); await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.getByRole('status').first()).toContainText('Password reset.'); await expect(page.getByRole('heading', { name: 'Security settings' })).toHaveCount(0);
    expect((await context.request.get(`${origin}/v2/web/session`)).status()).toBe(401);
    await page.getByRole('link', { name: 'Forgot your password?', exact: true }).click(); await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('New password').fill(password); await page.getByLabel('Confirm password', { exact: true }).fill(password); await page.getByLabel('Password recovery code').fill(recoveryCode!); await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.getByRole('status').first()).toContainText('Request failed'); // single-use recovery code cannot reset again
    await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', '/api-account');
    await page.getByRole('link', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password); await page.getByRole('button', { name: 'Sign in', exact: true }).click(); await expect(page.getByRole('status').first()).toContainText('Request failed');
    await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(nextPassword); await page.getByRole('button', { name: 'Sign in', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Security settings' })).toBeVisible();
    await page.getByLabel('Current password', { exact: true }).fill(nextPassword); await page.getByRole('button', { name: 'Authenticate again' }).click(); await expect(page.getByRole('status').first()).toContainText('Recent authentication confirmed');
    await page.getByText('Delete account', { exact: true }).click(); await capture('delete-account-1440'); await page.getByRole('checkbox', { name: 'I confirm permanent account deletion.' }).check(); await page.getByRole('button', { name: 'Permanently delete account' }).click(); await expect(page.getByRole('status').first()).toContainText('Account deleted.');
    expect((await context.request.get(`${origin}/v2/web/session`)).status()).toBe(401);
    expect((await context.request.post(`${origin}/_fixture/terms`, { data: { termsVersion: 'beta-test-v1' } })).ok()).toBe(true);
    expect(external).toEqual([]);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
    expect(await page.evaluate(() => Object.keys(sessionStorage))).toEqual([]);
  });
  test('V2 two-step consumer recovery changes the real password without automatic sign-in', async ({ page, context, browserName }) => {
    test.setTimeout(90000);
    if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).hostname !== 'localhost') throw new Error('Only disposable localhost HTTPS is allowed');
    expect((await context.request.post('/_fixture/admin-tick', { data: { milliseconds: 61000 } })).ok()).toBe(true);
    const config = await (await context.request.get('/v2/web/config')).json();
    const username = `reset_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const password = 'Synthetic-reset-before!73', replacement = 'Synthetic-reset-after!94';
    const registered = await context.request.post('/v2/web/auth/register', { headers: { Origin: origin }, data: { username, password, termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true } });
    expect(registered.status()).toBe(200);
    const code = (await registered.json()).recoveryCodes[0]; expect(typeof code).toBe('string');
    expect((await context.request.post('/v2/web/auth/logout', { headers: { Origin: origin }, data: {} })).status()).toBe(204);
    const authWrites: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/v2/web/auth/')) authWrites.push(new URL(request.url()).pathname); });
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/app?mode=recover');
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password recovery code', { exact: true }).fill(code);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Create a new password', exact: true })).toBeFocused();
    expect(authWrites).toEqual([]);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-real-recovery-step2-390.png`, fullPage: true });
    await page.getByLabel('New password', { exact: true }).fill(replacement);
    await page.getByLabel('Confirm password', { exact: true }).fill(replacement);
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Your password has been changed', exact: true })).toBeFocused();
    await expect(page.locator('.t-sub')).toContainText('You aren’t signed in automatically.');
    expect(authWrites).toEqual(['/v2/web/auth/recover']);
    expect((await context.request.get('/v2/web/session')).status()).toBe(401);
    expect((await context.request.get('/v2/web/usage')).status()).toBe(401);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-real-recovery-complete-390.png`, fullPage: true });
    await page.getByRole('link', { name: 'Sign in with your new password', exact: true }).click();
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('Check your username or password.');
    expect((await context.request.get('/v2/web/session')).status()).toBe(401);
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill(replacement);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    expect((await (await context.request.get('/v2/web/session')).json()).user.username).toBe(username);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  });
  test('closed-custody account can enroll, recover, regenerate and disable MFA through the real web UI', async ({ page, context, browserName }) => {
    test.setTimeout(180000);
    if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).hostname !== 'localhost') throw new Error('Only disposable localhost HTTPS is allowed');
    const tick = async () => {
      const response = await context.request.post('/_fixture/admin-tick', { data: { milliseconds: 61000 } });
      expect(response.ok()).toBe(true);
      const now = (await response.json()).now as number;
      // Enrollment accepts only the current TOTP window. Leave a full window
      // for browser input instead of generating at an arbitrary wall-clock edge.
      const aligned = await context.request.post('/_fixture/admin-tick', { data: { milliseconds: 30000 - now % 30000 + 1000 } });
      expect(aligned.ok()).toBe(true); return (await aligned.json()).now as number;
    };
    const username = `mfa_${randomUUID().replaceAll('-', '').slice(0, 16)}`, password = 'Synthetic-mfa-only-passphrase!73';
    const signIn = async () => {
      await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    };
    const reauth = async (secret?: string) => {
      await page.getByLabel('Current password', { exact: true }).fill(password);
      if (secret) await page.getByLabel('MFA code, if enabled', { exact: true }).fill(totp(secret, await tick()));
      await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed.');
    };
    const confirm = async () => {
      const secret = await page.locator('.account-enrollment p code').textContent(); expect(secret).toMatch(/^[A-Z2-7]+$/);
      await page.getByLabel('New authenticator code', { exact: true }).fill(totp(secret!, await tick()));
      await page.getByRole('button', { name: 'Confirm and activate MFA', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('Authenticator confirmed.');
      expect((await context.request.get('/v2/web/session')).status()).toBe(401);
      const recovery = await page.locator('[aria-labelledby="recovery-title"] code').first().textContent(); expect(recovery).toHaveLength(32);
      await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
      await expect(page.locator('.account-enrollment')).toHaveCount(0);
      return { secret: secret!, recovery: recovery! };
    };
    await tick();
    expect((await context.request.post('/_fixture/terms', { data: { termsVersion: 'beta-test-v1', custodyReady: false } })).ok()).toBe(true);
    try {
      // Keep consumer signup closed; bootstrap through the unchanged API account UI.
      await page.goto('/api-account?mode=register');
      await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password); await page.getByLabel('Confirm password', { exact: true }).fill(password);
      for (const label of ['I have read and accept the Terms.', 'I confirm that I am at least 19 years old.', 'I consent to storing the manual usage reports I submit on the server.', 'I consent to sanitizing and processing my submitted reports for display, not automatic collection.']) await page.getByRole('checkbox', { name: label, exact: true }).check();
      await page.getByRole('button', { name: 'Create account', exact: true }).click();
      const oldPasswordRecovery = await page.locator('[aria-labelledby="recovery-title"] code').first().textContent();
      await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
      await page.goto('/app');
      await expect(page.getByLabel('API key', { exact: true })).toHaveCount(0); await expect(page.getByText('MFA is not enabled.', { exact: true })).toBeVisible();
      await reauth();
      await page.getByText('Regenerate password recovery codes', { exact: true }).click();
      await page.getByRole('checkbox', { name: 'Invalidate my previous codes of this type.', exact: true }).check();
      await page.getByRole('button', { name: 'Issue new password recovery codes', exact: true }).click();
      const newPasswordRecovery = await page.locator('[aria-labelledby="recovery-title"] code').first().textContent(); expect(newPasswordRecovery).not.toBe(oldPasswordRecovery);
      await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
      expect((await context.request.post('/v2/web/auth/recover', { headers: { Origin: origin }, data: { username, password, recoveryCode: oldPasswordRecovery } })).status()).toBe(401);
      await reauth(); await page.getByRole('button', { name: 'Set up authenticator', exact: true }).click();
      const initial = await confirm();
      await signIn(); await page.getByLabel('Authenticator code', { exact: true }).fill(totp(initial.secret, await tick())); await page.getByRole('button', { name: 'Verify', exact: true }).click();
      await expect(page.getByText('MFA is enabled.', { exact: true })).toBeVisible();
      if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/beta-${browserName}-mfa-enabled-closed-custody.png`, fullPage: true });
      await page.getByRole('button', { name: 'Sign out', exact: true }).click(); await signIn();
      await page.getByRole('button', { name: 'Lost authenticator? Use MFA recovery', exact: true }).click();
      await page.getByLabel('MFA recovery code', { exact: true }).fill(initial.recovery); await page.getByRole('button', { name: 'Verify', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('MFA recovery revoked existing credentials.');
      expect((await context.request.get('/v2/web/session')).status()).toBe(401);
      const replacement = await confirm(); expect(replacement.secret).not.toBe(initial.secret);
      await signIn();
      let now = await tick();
      if (totp(initial.secret, now) === totp(replacement.secret, now)) now = await tick();
      await page.getByLabel('Authenticator code', { exact: true }).fill(totp(initial.secret, now)); await page.getByRole('button', { name: 'Verify', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('Request failed'); expect((await context.request.get('/v2/web/session')).status()).toBe(401);
      await page.getByLabel('Authenticator code', { exact: true }).fill(totp(replacement.secret, now)); await page.getByRole('button', { name: 'Verify', exact: true }).click();
      await expect(page.getByText('MFA is enabled.', { exact: true })).toBeVisible();
      await reauth(replacement.secret); await page.getByText('Regenerate MFA recovery codes', { exact: true }).click();
      await page.getByRole('checkbox', { name: 'Invalidate my previous codes of this type.', exact: true }).check(); await page.getByRole('button', { name: 'Issue new MFA recovery codes', exact: true }).click();
      const regenerated = await page.locator('[aria-labelledby="recovery-title"] code').first().textContent(); expect(regenerated).not.toBe(replacement.recovery);
      await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
      await reauth(replacement.secret); await page.getByText('Disable MFA', { exact: true }).click();
      await page.getByRole('checkbox', { name: 'I confirm disabling MFA and revoking my credentials.', exact: true }).check(); await page.getByRole('button', { name: 'Confirm disable MFA', exact: true }).click();
      await expect(page.locator('#account-status')).toContainText('MFA disabled.'); expect((await context.request.get('/v2/web/session')).status()).toBe(401);
      await signIn(); await expect(page.getByText('MFA is not enabled.', { exact: true })).toBeVisible();
      await reauth(); await page.getByText('Delete account', { exact: true }).click(); await page.getByRole('checkbox', { name: 'I confirm permanent account deletion.', exact: true }).check();
      await page.getByRole('button', { name: 'Permanently delete account', exact: true }).click(); await expect(page.locator('#account-status')).toContainText('Account deleted.');
      expect((await context.request.get('/v2/web/session')).status()).toBe(401);
    } finally {
      expect((await context.request.post('/_fixture/terms', { data: { termsVersion: 'beta-test-v1', custodyReady: true } })).ok()).toBe(true);
    }
  });
});
