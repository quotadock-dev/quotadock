import { test, expect, type Page } from '@playwright/test';
import { selectLanguage } from './language-control';
test.use({ locale: 'en-US' });
const receivedAt = '2026-01-02T03:04:05.000Z';
const claude = { experimental: true, provider: 'claude', source: 'claude_code_statusline', identity: 'unknown', receivedAt, providerObservedAt: null, quota: { fiveHour: { usedPercentage: 100, remainingPercentage: 0, resetsAt: 0 }, sevenDay: { usedPercentage: null, remainingPercentage: null, resetsAt: null } } };
const codex = { manualSchemaVersion: 1, provider: 'codex', source: 'official_status_copy', manual: true, identity: 'unverified', receivedAt, providerObservedAt: null, plan: 'Pro 200', quota: { fiveHour: { remainingPercent: 23, resetText: '10:32 on 24 Nov' }, weekly: { remainingPercent: 87, resetText: null } } };
const normalized = { provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', receivedAt, providerObservedAt: null, plan: null, windows: [{ label: 'fiveHour', remainingPercent: 0, resetText: '1970-01-01T00:00:00.000Z' }, { label: 'sevenDay', remainingPercent: null, resetText: null }], importedAt: '2026-01-03T00:00:00.000Z' };
async function account(page: Page, reports: unknown[] = []) {
  await page.route('**/v2/web/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = path.endsWith('/config') ? { enabled: true, termsVersion: 'test-v1', legalReady: true, custodyReady: false, providers: [] }
      : path.endsWith('/session') ? { user: { id: 'test-owner', username: 'test_owner' }, termsVersion: 'test-v1', consentRequired: false }
        : path.endsWith('/usage') ? { reports } : path.endsWith('/connections') ? { connections: [] } : null;
    return json === null ? route.fulfill({ status: 204 }) : route.fulfill({ json });
  });
}
async function choose(page: Page, value: unknown) {
  if (await page.locator('#usage-import').getAttribute('open') === null) await page.locator('#usage-import > summary').click();
  const provider = (value as { provider: string }).provider;
  await page.getByRole('group', { name: 'Provider to import' }).getByRole('button', { name: provider === 'claude' ? /^Claude Code/ : /^Codex/ }).click();
  if (!(await page.locator('#usage-file').isVisible())) await page.locator('.import-file-option > summary').click();
  await page.getByLabel('Sanitized usage JSON', { exact: true }).setInputFiles({ name: 'usage.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
}
for (const width of [320, 1440]) test(`owned report import, independent gauges, retained receipt ${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await account(page);
  const writes: unknown[] = [];
  await page.route('**/v2/web/usage/claude', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: normalized }); });
  await page.goto('/app'); await expect(page.getByText('Bring in your first reading.')).toBeVisible();
  await choose(page, claude);
  await page.getByRole('button', { name: 'Save to my account', exact: true }).click(); expect(writes).toEqual([]);
  await page.locator('#usage-import input[type=checkbox]').check(); await page.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect(page.locator('#usage-import input[type=checkbox]')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeFocused();
  await expect(page.locator('.personal-usage').getByRole('status')).toContainText('Saved to your account.');
  await expect(page.locator('.personal-usage').getByRole('status')).toHaveClass('usage-success');
  await selectLanguage(page, 'ko');
  await expect(page.locator('.personal-usage').getByRole('status')).toContainText('내 계정에 저장했습니다.');
  await selectLanguage(page, 'en');
  expect(writes).toEqual([{ provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', receivedAt, providerObservedAt: null, plan: null, windows: normalized.windows }]);
  const card = page.locator('.personal-usage > .usage-cards').getByRole('article', { name: 'Claude Code', exact: true });
  await expect(card.getByRole('meter')).toHaveCount(1); await expect(card.getByRole('meter')).toHaveAttribute('value', '0');
  await expect(card).toContainText('Unknown'); await expect(card).toContainText('Older export'); await expect(card).toContainText('1970-01-01T00:00:00.000Z');
  await expect(card.locator('time')).toHaveAttribute('datetime', receivedAt);
  await page.route('**/v2/web/usage', route => route.fulfill({ json: { reports: [normalized] } })); await page.reload();
  await expect(card.locator('time')).toHaveAttribute('datetime', receivedAt);
  await selectLanguage(page, 'ko'); await expect(card).toContainText('이전 내보내기');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/rework-${browserName}-actual-board-ko-${width}.png`, fullPage: true });
});
test('Codex literal plan, asymmetric windows, original reset text survive import', async ({ page }) => {
  await account(page); await page.goto('/app'); let sent: any;
  await page.route('**/v2/web/usage/codex', route => { sent = route.request().postDataJSON(); return route.fulfill({ json: { ...sent, importedAt: '2026-01-03T00:00:00.000Z' } }); });
  await choose(page, codex); await page.locator('#usage-import input[type=checkbox]').check(); await page.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect(page.locator('.personal-usage > .usage-cards article')).toContainText('Pro 200');
  expect(sent.windows).toEqual([{ label: 'fiveHour', remainingPercent: 23, resetText: '10:32 on 24 Nov' }, { label: 'sevenDay', remainingPercent: 87, resetText: null }]);
  expect(await page.locator('.personal-usage > .usage-cards meter').evaluateAll(nodes => nodes.map(n => (n as HTMLMeterElement).value))).toEqual([23, 87]);
});
test('Codex paste is sanitized locally, rejects unsupported/stale text and saves only after explicit consent', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 1000 }); await account(page);
  const network: string[] = [], writes: any[] = [];
  page.on('request', request => network.push(request.url() + (request.postData() ?? '')));
  await page.route('**/v2/web/usage/codex', route => { const body = route.request().postDataJSON(); writes.push(body); return route.fulfill({ json: { ...body, importedAt: new Date().toISOString() } }); });
  await page.goto('/app');
  const raw = (version = '0.172.0') => `>_ OpenAI Codex (v${version})\nModel provider: openai\nAccount: private-owner@example.invalid (Pro 200)\nDirectory: /synthetic/private-workspace\n5h limit: 23% left (resets 10:32 on 24 Nov)\nWeekly limit: 87% left\n`;
  const input = page.getByLabel('Codex Whole status copy', { exact: true }), preview = page.getByRole('button', { name: 'Preview usage', exact: true });
  await expect(input).toBeVisible();
  for (const version of ['0.169.0', '0.172.0']) {
    if (await page.getByRole('button', { name: 'Choose a different report', exact: true }).count()) await page.getByRole('button', { name: 'Choose a different report', exact: true }).click();
    await input.fill(raw(version)); await preview.click();
    await expect(page.locator('#usage-import article')).toContainText('Pro 200'); await expect(input).toHaveValue('');
    await page.getByRole('button', { name: 'Save to my account', exact: true }).click(); expect(writes).toEqual([]);
  }
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/rework-${browserName}-codex-paste-preview-320.png`, fullPage: true });
  for (const bad of [raw('0.173.0'), raw() + 'Warning: limits may be stale - run /status again shortly.\n', raw() + '5h limit: 50% left\n']) {
    if (await page.getByRole('button', { name: 'Choose a different report', exact: true }).count()) await page.getByRole('button', { name: 'Choose a different report', exact: true }).click();
    await input.fill(bad); await preview.click(); await expect(page.locator('#usage-import article')).toHaveCount(0); await expect(input).toHaveValue('');
    await expect(page.getByText('Nothing was uploaded.', { exact: false })).toBeVisible(); expect(writes).toEqual([]);
  }
  await input.fill(raw('0.173.0')); await preview.click(); await expect(page.getByText('Unsupported Codex version.', { exact: false })).toBeVisible();
  await input.fill(raw()); await preview.click(); await expect(page.locator('#usage-import article')).toBeVisible();
  await page.locator('#usage-import input[type=checkbox]').check(); await page.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect(page.locator('.personal-usage > .usage-cards article')).toContainText('Pro 200'); expect(writes).toHaveLength(1);
  expect(writes[0]).toEqual({ provider: 'codex', source: 'official_status_copy', identity: 'unverified', receivedAt: expect.any(String), providerObservedAt: null, plan: 'Pro 200', windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: '10:32 on 24 Nov' }, { label: 'sevenDay', remainingPercent: 87, resetText: null }] });
  expect(network.join('\n')).not.toContain('private-owner'); expect(network.join('\n')).not.toContain('/synthetic/private-workspace');
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(storage).not.toContain('private-owner'); expect(storage).not.toContain('private-workspace');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});
for (const width of [320, 390, 401, 430, 1440]) test(`usage-first dashboard and guided import ${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 });
  const current = new Date().toISOString();
  const saved = { provider: 'codex', source: 'official_status_copy', identity: 'unverified', providerObservedAt: null, receivedAt: current, importedAt: current, plan: 'Pro 200', windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: '10:32 on 24 Nov' }, { label: 'sevenDay', remainingPercent: 87, resetText: null }] };
  await account(page, [saved]); await page.goto('/app');
  const usage = page.locator('.personal-usage');
  await expect(usage.getByRole('article', { name: 'Codex', exact: true })).toBeVisible();
  const firstGauge = await usage.getByRole('meter').first().boundingBox();
  const sessionControl = await page.getByRole('button', { name: 'Check session', exact: true }).boundingBox();
  expect(firstGauge!.y).toBeLessThan(700);
  expect(firstGauge!.y).toBeLessThan(sessionControl!.y);
  await expect(usage.locator('#usage-import')).not.toHaveAttribute('open');
  await selectLanguage(page, 'ko');
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/usability-${browserName}-dashboard-${width}.png` });
  await selectLanguage(page, 'en');
  await usage.getByRole('link', { name: 'Import usage', exact: true }).click();
  if (process.env.CAPTURE_WEB) await usage.locator('#usage-import').screenshot({ path: `.amp/in/artifacts/usability-${browserName}-input-${width}.png` });
  const providers = usage.getByRole('group', { name: 'Provider to import', exact: true });
  const input = usage.getByLabel('Codex Whole status copy', { exact: true });
  await input.fill('synthetic-private-draft-not-to-keep');
  await providers.getByRole('button', { name: /^Claude Code/ }).click();
  await expect(input).toHaveCount(0);
  await expect(usage.getByLabel('Sanitized usage JSON', { exact: true })).toBeVisible();
  let writes = 0;
  await page.route('**/v2/web/usage/*', route => { writes++; return route.fulfill({ status: 503 }); });
  await usage.getByLabel('Sanitized usage JSON', { exact: true }).setInputFiles({ name: 'wrong-provider.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(codex)) });
  await expect(usage.getByText('This file is for a different provider.', { exact: false })).toBeVisible();
  await expect(usage.getByRole('button', { name: 'Save to my account', exact: true })).toHaveCount(0);
  expect(writes).toBe(0);
  await providers.getByRole('button', { name: /^Codex/ }).click();
  await expect(input).toHaveValue('');
  await input.fill('>_ OpenAI Codex (v0.172.0)\nModel provider: openai\nAccount: Plus\n5h limit: 9% left\n');
  await usage.getByRole('button', { name: 'Preview usage', exact: true }).click();
  await expect(usage.getByRole('heading', { name: 'Sanitized preview · not saved yet', exact: true })).toBeFocused();
  await expect(input).not.toBeVisible();
  await expect(usage.getByText('Prepare an export', { exact: true })).not.toBeVisible();
  const consent = usage.getByRole('checkbox'); await expect(consent).not.toBeChecked();
  await consent.check();
  await usage.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect(usage).toContainText('Could not save.');
  const failure = await usage.getByRole('status').boundingBox();
  const saveButton = await usage.getByRole('button', { name: 'Save to my account', exact: true }).boundingBox();
  expect(failure!.y).toBeGreaterThan(saveButton!.y + saveButton!.height);
  expect(failure!.y - saveButton!.y - saveButton!.height).toBeLessThan(240);
  await expect(usage.locator('#usage-import article')).toContainText('9%');
  expect(writes).toBe(1);
  await selectLanguage(page, 'ko');
  await expect(usage.getByRole('status')).toContainText('저장하지 못했습니다.');
  if (process.env.CAPTURE_WEB) await usage.screenshot({ path: `.amp/in/artifacts/usability-${browserName}-preview-error-${width}.png` });
  await selectLanguage(page, 'en');
  await usage.getByRole('button', { name: 'Choose a different report', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(usage.getByRole('heading', { name: 'Paste your Codex status', exact: true })).toBeFocused();
  await expect(usage.getByRole('checkbox')).toHaveCount(0);
  await expect(input).toHaveValue('');
  await expect(usage.getByRole('article', { name: 'Codex', exact: true })).toHaveCount(1); // Failed save never replaced the saved23/87 report.
  expect(await usage.getByRole('meter').evaluateAll(nodes => nodes.map(node => (node as HTMLMeterElement).value))).toEqual([23, 87]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
});
test('malformed/raw/secret/future reports never cross the browser boundary', async ({ page }) => {
  await account(page); let puts = 0; await page.route('**/v2/web/usage/*', route => { puts++; return route.fulfill({ status: 400 }); }); await page.goto('/app');
  for (const value of [{ ...claude, apiKey: 'synthetic-never-send' }, { ...claude, receivedAt: '2099-01-01T00:00:00.000Z' }, { ...claude, quota: { ...claude.quota, fiveHour: { ...claude.quota.fiveHour, remainingPercentage: 51 } } }, { ...codex, identity: 'verified' }, { ...codex, quota: { ...codex.quota, fiveHour: { remainingPercent: 23.5, resetText: null } } }, { ...codex, quota: { ...codex.quota, fiveHour: { remainingPercent: 23, resetText: '10:32 on 31 Apr' } } }, { ...claude, quota: { fiveHour: null, sevenDay: null } }]) {
    await choose(page, value); await expect(page.getByText('Not a supported sanitized JSON.', { exact: false })).toBeVisible(); await expect(page.getByRole('button', { name: 'Save to my account' })).toHaveCount(0);
  }
  expect(puts).toBe(0);
});
test('reload error is not empty and retains prior receipt; rejected deletion retains report', async ({ page }) => {
  await account(page, [normalized]); await page.goto('/app'); const card = page.locator('.personal-usage > .usage-cards article'); await expect(card).toBeVisible();
  await page.route('**/v2/web/usage', route => route.fulfill({ status: 503 })); await page.getByRole('button', { name: 'Reload saved reports' }).click();
  await expect(page.getByText('Could not read reports.', { exact: false })).toBeVisible(); await expect(page.getByText('Bring in your first reading.')).toHaveCount(0); await expect(card.locator('time')).toHaveAttribute('datetime', receivedAt);
  await page.route('**/v2/web/usage/claude', route => route.fulfill({ status: 403 })); await page.getByRole('button', { name: 'Remove this report' }).click(); await page.getByRole('button', { name: 'Confirm report removal' }).click(); await expect(page.getByText('Could not remove (403).', { exact: false })).toBeVisible(); await expect(card).toBeVisible();
  await page.route('**/v2/web/usage/claude', route => route.fulfill({ status: 503 })); await page.getByRole('button', { name: 'Confirm report removal' }).click();
  await expect(page.getByText('Removal outcome not confirmed;', { exact: false })).toBeVisible(); await expect(page.getByText('The previous report remains.', { exact: false })).toHaveCount(0);
  await page.route('**/v2/web/usage/claude', route => route.abort('connectionreset')); await page.getByRole('button', { name: 'Confirm report removal' }).click();
  await expect(page.getByText('Safely retry for the same provider.', { exact: false })).toBeVisible();
  await page.route('**/v2/web/usage/claude', route => route.fulfill({ status: 204 })); await page.getByRole('button', { name: 'Confirm report removal' }).click(); await expect(card).toHaveCount(0);
});
test('expired consent permits content-free provider-specific report removal and safe retry', async ({ page, browserName }) => {
  await account(page);
  await page.route('**/v2/web/session', route => route.fulfill({ json: { user: { id: 'test-owner', username: 'test_owner' }, termsVersion: 'old', consentRequired: true } }));
  await page.route('**/v2/web/config', route => route.fulfill({ json: { enabled: true, termsVersion: '', legalReady: false, custodyReady: false, providers: [] } }));
  const requests: string[] = []; page.on('request', r => { if (new URL(r.url()).pathname.includes('/usage')) requests.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await page.goto('/app'); await expect(page.locator('.personal-usage')).toHaveCount(0);
  const erasure = page.locator('#usage-erasure'); await erasure.locator('summary').click();
  await erasure.getByLabel('Report provider to remove', { exact: true }).selectOption('codex');
  const submit = erasure.getByRole('button', { name: 'Confirm saved report removal', exact: true }); await submit.click(); expect(requests).toEqual([]);
  await erasure.getByRole('checkbox').check();
  await page.route('**/v2/web/usage/codex', route => route.fulfill({ status: 403 })); await submit.click(); await expect(page.locator('#account-status')).toContainText('Could not remove (403).');
  await page.route('**/v2/web/usage/codex', route => route.fulfill({ status: 503 })); await submit.click(); await expect(page.locator('#account-status')).toContainText('Removal outcome not confirmed;');
  await page.route('**/v2/web/usage/codex', route => route.fulfill({ status: 204 })); await submit.click(); await expect(page.locator('#account-status')).toContainText('Codex report removal confirmed.');
  await submit.click(); await expect(page.locator('#account-status')).toContainText('Codex report removal confirmed.');
  expect(requests).toEqual(Array(4).fill('DELETE /v2/web/usage/codex'));
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/rework-${browserName}-expired-consent-erasure.png`, fullPage: true });
});
test('confirmed session rejection clears all reports and pending import', async ({ page }) => {
  await account(page, [normalized]); await page.goto('/app'); await expect(page.locator('.personal-usage > .usage-cards article')).toBeVisible(); await choose(page, codex);
  await page.route('**/v2/web/usage/codex', route => route.fulfill({ status: 401 }));
  await page.locator('#usage-import input[type=checkbox]').check(); await page.getByRole('button', { name: 'Save to my account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible(); await expect(page.locator('.personal-usage')).toHaveCount(0); await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});
