import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { selectLanguage } from './language-control';

// Real product HTTPS, cookies and PostgreSQL; only fixture provisioning is synthetic.
// Never use this test with production. The disposable runner owns /_fixture/*.
const origin = process.env.BETA_TEST_ORIGIN;
test.use({ locale: 'en-US', ...(origin ? { baseURL: origin, ignoreHTTPSErrors: false } : {}) });
type Account = { id: string; username: string; password: string; totpSecret: string; mfaRecoveryCode?: string };
type Seed = { accounts: Record<'admin' | 'manager' | 'agent' | 'target' | 'secondAdmin', Account>; now: number; targetConnectionId: string; targetFamilyId: string; assignedTicketId: string; unassignedTicketId: string };
function totp(secret: string, milliseconds: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const character of secret.replace(/=+$/, '')) { const index = alphabet.indexOf(character); if (index < 0) throw new Error('Invalid synthetic TOTP secret'); bits += index.toString(2).padStart(5, '0'); }
  const key = Buffer.from(bits.match(/.{8}/g)!.map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(milliseconds / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest(); const offset = digest[digest.length - 1] & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}
async function tick(request: APIRequestContext, milliseconds = 31000) {
  const response = await request.post('/_fixture/admin-tick', { data: { milliseconds } }); expect(response.ok()).toBe(true); return (await response.json()).now as number;
}
async function preferEnglish(page: Page) {
  await page.addInitScript(() => {
    if (localStorage.getItem('quotadock.language') === null) localStorage.setItem('quotadock.language', 'en');
  });
}
async function login(page: Page, request: APIRequestContext, account: Account) {
  await preferEnglish(page);
  let now = await tick(request);
  await page.goto('/admin'); await page.getByLabel('Username', { exact: true }).fill(account.username); await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'MFA verification', exact: true })).toBeVisible();
  await page.getByLabel('Authenticator code', { exact: true }).fill(totp(account.totpSecret, now)); await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Verify operator access', exact: true })).toBeVisible();
  now = await tick(request);
  await page.getByLabel('Password', { exact: true }).fill(account.password); await page.getByLabel('Authenticator code', { exact: true }).fill(totp(account.totpSecret, now));
  await page.getByRole('button', { name: 'Verify access', exact: true }).click();
}
async function confirm(page: Page, reason: string) {
  const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
  await dialog.getByLabel('Change reason', { exact: true }).fill(reason); await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Confirm change', exact: true }).click(); await expect(dialog).toHaveCount(0);
}
test.describe('admin beta real HTTPS authorization and management', () => {
  test.skip(!origin, 'Disposable real HTTPS backend not supplied; admin integration not executed.');
  test('admin manages users and roles; manager/agent boundaries and revocation persist', async ({ page, context, browser, browserName }) => {
    test.setTimeout(180000);
    if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).hostname !== 'localhost') throw new Error('Only disposable localhost HTTPS is allowed');
    const seedResponse = await context.request.post('/_fixture/admin-seed', { data: {} }); expect(seedResponse.ok()).toBe(true); const seed: Seed = await seedResponse.json();
    const capture = async (name: string) => { if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/admin-real-${browserName}-${name}.png`, fullPage: true }); };
    const external: string[] = []; page.on('request', r => { if (new URL(r.url()).origin !== origin) external.push(r.url()); });
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.emulateMedia({ colorScheme: 'dark' });
    await login(page, context.request, seed.accounts.admin);
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    await expect(page.getByText('Billing is not enabled.', { exact: false })).toBeVisible(); await capture('overview-en-1440-dark');
    const cookies = (await context.cookies()).filter(c => c.name.startsWith('__Host-allowmark_')); expect(cookies).toHaveLength(2); expect(cookies.every(c => c.secure && c.httpOnly && c.sameSite === 'Strict')).toBe(true);
    await page.getByRole('button', { name: 'Members', exact: true }).click();
    await page.getByLabel('Search username or user ID', { exact: true }).fill(seed.accounts.target.username); await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('button', { name: seed.accounts.target.username, exact: true }).click();
    let panel = page.getByRole('region', { name: 'Member details', exact: true }); await expect(panel).toContainText(seed.accounts.target.id);
    const benefits = panel.getByRole('region', { name: 'Member plan benefits', exact: true });
    await benefits.getByRole('button', { name: 'Review benefit grant', exact: true }).click();
    let benefitForm = benefits.getByRole('form', { name: 'Confirm benefit change', exact: true });
    await benefitForm.getByLabel('Benefit plan', { exact: true }).selectOption('pro');
    await benefitForm.getByLabel('Calendar months (1–12)', { exact: true }).fill('2');
    await benefitForm.getByLabel('Benefit change reason', { exact: true }).fill('Real HTTPS two-month Pro grant');
    await benefitForm.getByRole('checkbox').check();
    await benefitForm.getByRole('button', { name: 'Confirm grant', exact: true }).click();
    await expect(benefits.getByText('Server benefits reloaded after the change.', { exact: true })).toBeVisible();
    const granted = await (await context.request.get(`/v2/web/admin/users/${seed.accounts.target.id}`)).json();
    expect(granted.subscription).toMatchObject({ tier: 'pro', source: 'admin', status: 'active' });
    await capture('benefit-pro-1440');
    await benefits.getByRole('button', { name: 'Review revocation', exact: true }).click();
    benefitForm = benefits.getByRole('form', { name: 'Confirm benefit change', exact: true });
    await benefitForm.getByLabel('Benefit change reason', { exact: true }).fill('Real HTTPS grant revocation');
    await benefitForm.getByRole('checkbox').check();
    await benefitForm.getByRole('button', { name: 'Confirm revocation', exact: true }).click();
    await expect(benefits.getByText('Revoked', { exact: true })).toBeVisible();
    const revoked = await (await context.request.get(`/v2/web/admin/users/${seed.accounts.target.id}`)).json();
    expect(revoked.subscription).toMatchObject({ tier: 'free', source: 'none', status: 'free' });
    await page.getByRole('button', { name: 'Plans & billing', exact: true }).click();
    const plusPlan = page.getByRole('region', { name: 'Plus plan', exact: true });
    await plusPlan.getByText('Edit prices and availability', { exact: true }).click();
    await plusPlan.getByLabel('Monthly price (KRW)', { exact: true }).fill('7300');
    await plusPlan.getByLabel('Annual price (KRW)', { exact: true }).fill('73100');
    await plusPlan.getByLabel('Change reason', { exact: true }).fill('Real HTTPS asymmetric catalog prices');
    await plusPlan.getByRole('checkbox', { name: 'I confirm these prices and availability for this tier.', exact: true }).check();
    await plusPlan.getByRole('button', { name: 'Save plan', exact: true }).click();
    await expect(page.getByText('Server plans reloaded after saving.', { exact: true })).toBeVisible();
    const plans = await (await context.request.get('/v2/web/admin/plans')).json();
    expect(plans.plans.find((plan: { tier: string }) => plan.tier === 'plus')).toMatchObject({ monthlyPrice: 7300, annualPrice: 73100, accounts: 10 });
    await capture('plans-saved-1440');
    await page.getByRole('button', { name: 'Members', exact: true }).click();
    await page.getByLabel('Search username or user ID', { exact: true }).fill(seed.accounts.target.username); await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByRole('button', { name: seed.accounts.target.username, exact: true }).click();
    panel = page.getByRole('region', { name: 'Member details', exact: true });
    await expect(panel.getByRole('button', { name: 'Remove API connection', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'API connections', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Remove API connection', exact: true })).toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'light' }); await selectLanguage(page, 'ko'); await capture('member-ko-390-light');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await selectLanguage(page, 'en');
    panel = page.getByRole('region', { name: 'Member details', exact: true });
    await page.getByRole('button', { name: 'Login devices', exact: true }).click();
    await expect(panel).toContainText(seed.accounts.target.id);
    await panel.getByRole('button', { name: 'Revoke session family', exact: true }).first().click(); await confirm(page, 'E2E single family revoke');
    await expect(panel.getByRole('button', { name: 'Revoke session family', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Members', exact: true }).click();
    await panel.getByRole('button', { name: 'Restrict access', exact: true }).click(); await confirm(page, 'E2E account restriction');
    await expect(panel.getByRole('button', { name: 'Restore access', exact: true })).toBeVisible();
    const targetContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false });
    try {
      const denied = await targetContext.request.post('/v2/web/auth/login', { headers: { Origin: origin }, data: { username: seed.accounts.target.username, password: seed.accounts.target.password } }); expect([401, 403]).toContain(denied.status());
      await panel.getByRole('button', { name: 'Restore access', exact: true }).click(); await confirm(page, 'E2E restore account');
      await expect(panel.getByRole('button', { name: 'Restrict access', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'API connections', exact: true }).click();
      await panel.getByRole('button', { name: 'Remove API connection', exact: true }).click(); await confirm(page, 'E2E remove connection');
      await expect(panel.getByText('No API connections.', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Login devices', exact: true }).click();
      await panel.getByRole('button', { name: 'Revoke all sessions', exact: true }).click(); await confirm(page, 'E2E revoke all credentials');
      const before = await (await context.request.get(`/v2/web/admin/users/${seed.accounts.target.id}`)).json(); expect(before.connections).toEqual([]); expect(before.sessions).toEqual([]);
      await page.getByRole('button', { name: 'Operators', exact: true }).click();
      await panel.getByLabel('Staff role', { exact: true }).selectOption('manager'); await panel.getByLabel('Staff access enabled', { exact: true }).check();
      await panel.getByRole('button', { name: 'Review permission change', exact: true }).click(); await confirm(page, 'E2E manager grant');
      const after = await (await context.request.get(`/v2/web/admin/users/${seed.accounts.target.id}`)).json(); expect(after.user.operator).toMatchObject({ role: 'manager', enabled: true });
      for (const forbidden of ['password_hash', 'ciphertext', 'totpSecret', 'recoveryCodes', 'apple_hash']) expect(JSON.stringify(after)).not.toContain(forbidden);
      await page.getByRole('button', { name: 'Audit log', exact: true }).click(); await expect(page.getByRole('table')).toContainText('E2E account restriction'); await capture('audit-en-390-light');
    } finally { await targetContext.close(); }
    for (const role of ['manager', 'agent'] as const) {
      const staffContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false, locale: 'en-US' });
      try {
        const staff = await staffContext.newPage(); await login(staff, staffContext.request, seed.accounts[role]);
        if (role === 'manager') {
          await expect(staff.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
          const denied = await staffContext.request.put(`/v2/web/admin/users/${seed.accounts.target.id}/status`, { headers: { Origin: origin }, data: { disabled: true, expectedVersion: 1, reason: 'Must be denied' } }); expect(denied.status()).toBe(403);
          await expect(staff.getByRole('button', { name: 'Audit log', exact: true })).toHaveCount(0);
          await expect(staff.getByRole('button', { name: 'Operators', exact: true })).toHaveCount(0);
          await staff.getByRole('button', { name: 'Members', exact: true }).click();
          await staff.getByLabel('Search username or user ID', { exact: true }).fill(seed.accounts.target.username); await staff.getByRole('button', { name: 'Search', exact: true }).click();
          await staff.getByRole('button', { name: seed.accounts.target.username, exact: true }).click();
          const staffPanel = staff.getByRole('region', { name: 'Member details', exact: true });
          await expect(staffPanel).toContainText(seed.accounts.target.id);
          await expect(staff.getByRole('button', { name: 'Restrict access', exact: true })).toHaveCount(0);
          await expect(staff.getByRole('button', { name: 'Review permission change', exact: true })).toHaveCount(0);
          await staff.getByRole('button', { name: 'Login devices', exact: true }).click();
          await expect(staffPanel).toContainText(seed.accounts.target.id);
          await expect(staff.getByRole('button', { name: 'Revoke all sessions', exact: true })).toHaveCount(0);
          await expect(staff.getByRole('button', { name: 'Revoke session family', exact: true })).toHaveCount(0);
          await staff.getByRole('button', { name: 'API connections', exact: true }).click();
          await expect(staffPanel).toContainText(seed.accounts.target.id);
          await expect(staff.getByRole('button', { name: 'Remove API connection', exact: true })).toHaveCount(0);
          await staff.getByRole('button', { name: 'Support inbox', exact: true }).click();
          const unassigned = await (await staffContext.request.get(`/v2/web/admin/tickets/${seed.unassignedTicketId}`)).json();
          await staff.getByRole('button', { name: unassigned.ticket.subject, exact: true }).click();
          await staff.getByLabel('Ticket status', { exact: true }).selectOption('waiting');
          await staff.getByLabel('Assignee user ID (blank to unassign)', { exact: true }).fill(seed.accounts.agent.id);
          await staff.getByRole('button', { name: 'Save ticket settings', exact: true }).click();
          await expect(staff.getByLabel('Ticket status', { exact: true })).toHaveValue('waiting');
          await expect.poll(async () => (await (await staffContext.request.get(`/v2/web/admin/tickets/${seed.unassignedTicketId}`)).json()).ticket).toMatchObject({ status: 'waiting', assigneeId: seed.accounts.agent.id });
          await staff.getByLabel('Reply or internal note', { exact: true }).fill('Synthetic public staff reply');
          await staff.getByRole('button', { name: 'Send message', exact: true }).click();
          await expect(staff.getByText('Synthetic public staff reply', { exact: true })).toBeVisible();
          await staff.getByLabel('Assignee user ID (blank to unassign)', { exact: true }).fill('');
          await staff.getByRole('button', { name: 'Save ticket settings', exact: true }).click();
          await expect.poll(async () => (await (await staffContext.request.get(`/v2/web/admin/tickets/${seed.unassignedTicketId}`)).json()).ticket.assigneeId).toBeNull();
        } else {
          await expect(staff.getByRole('heading', { name: 'Support inbox', exact: true })).toBeVisible();
          for (const name of ['Overview', 'Members', 'Operators', 'Login devices', 'API connections', 'Audit log']) await expect(staff.getByRole('button', { name, exact: true })).toHaveCount(0);
          const hidden = await staffContext.request.get(`/v2/web/admin/tickets/${seed.unassignedTicketId}`); expect(hidden.status()).toBe(404);
          const denied = await staffContext.request.put(`/v2/web/admin/tickets/${seed.assignedTicketId}`, { headers: { Origin: origin }, data: { status: 'resolved', assigneeId: null } }); expect(denied.status()).toBe(403);
          const assigned = await (await staffContext.request.get(`/v2/web/admin/tickets/${seed.assignedTicketId}`)).json();
          await staff.getByRole('button', { name: assigned.ticket.subject, exact: true }).click(); await staff.getByLabel('Reply or internal note', { exact: true }).fill('Synthetic private staff note');
          await staff.getByLabel('Internal note (not shown to member)', { exact: true }).check(); await staff.getByRole('button', { name: 'Send message', exact: true }).click();
          await expect(staff.getByText('Synthetic private staff note', { exact: true })).toBeVisible();
          if (process.env.CAPTURE_WEB === '1') await staff.screenshot({ path: `/scratch/app/.amp/in/artifacts/admin-real-${browserName}-agent-support.png`, fullPage: true });
          const changed = await staffContext.request.post('/_fixture/admin-role', { data: { userId: seed.accounts.agent.id, role: 'agent', enabled: false } }); expect(changed.ok()).toBe(true);
          await staff.getByRole('button', { name: 'Reload', exact: true }).click(); await expect(staff.getByRole('heading', { name: 'Operator sign in', exact: true })).toBeVisible();
          await expect(staff.locator('body')).not.toContainText('Synthetic private staff note');
        }
      } finally { await staffContext.close(); }
    }
    await tick(context.request, 301000); await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Verify operator access', exact: true })).toBeVisible(); await expect(page.getByRole('table')).toHaveCount(0);
    expect(external).toEqual([]); expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k !== 'quotadock.language'))).toEqual([]);
    // Fixture supplies only a hashed synthetic recovery grant, not a product bypass.
    const recoveryContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false, locale: 'en-US' });
    try {
      const recoveryPage = await recoveryContext.newPage(); const account = seed.accounts.secondAdmin;
      expect(account.mfaRecoveryCode).toHaveLength(32);
      await preferEnglish(recoveryPage);
      await recoveryPage.goto('/admin'); await recoveryPage.getByLabel('Username', { exact: true }).fill(account.username); await recoveryPage.getByLabel('Password', { exact: true }).fill(account.password);
      await recoveryPage.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(recoveryPage.getByRole('heading', { name: 'MFA verification', exact: true })).toBeVisible();
      await recoveryPage.getByText('Lost authenticator / replace MFA', { exact: true }).click();
      await recoveryPage.getByLabel('MFA recovery code', { exact: true }).fill(account.mfaRecoveryCode!);
      await recoveryPage.getByRole('button', { name: 'Use MFA recovery code', exact: true }).click();
      const uri = await recoveryPage.getByLabel('Private authenticator setup URI', { exact: true }).inputValue({ timeout: 5000 });
      const secret = new URL(uri).searchParams.get('secret'); expect(secret).toBeTruthy();
      await recoveryPage.getByRole('button', { name: 'Hide setup URI', exact: true }).click();
      await expect(recoveryPage.getByLabel('Private authenticator setup URI', { exact: true })).toHaveCount(0);
      await recoveryPage.getByRole('button', { name: 'Show setup URI', exact: true }).click();
      expect((await recoveryPage.getByLabel('Private authenticator setup URI', { exact: true }).inputValue()) === uri).toBe(true);
      expect((await recoveryContext.request.get('/v2/web/admin/session')).status()).toBe(401);
      await expect(recoveryPage.getByRole('table')).toHaveCount(0);
      const now = await tick(recoveryContext.request);
      await recoveryPage.getByLabel('Code from the new authenticator', { exact: true }).fill(totp(secret!, now));
      await recoveryPage.getByRole('button', { name: 'Confirm my MFA', exact: true }).click();
      await expect(recoveryPage.getByText('MFA confirmed. Sign in again before requesting staff access.', { exact: true })).toBeVisible();
      expect((await recoveryContext.request.get('/v2/web/admin/session')).status()).toBe(401);
      await recoveryPage.getByRole('button', { name: 'I saved the codes — hide', exact: true }).click();
      await login(recoveryPage, recoveryContext.request, { ...account, totpSecret: secret! });
      await expect(recoveryPage.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    } finally { await recoveryContext.close(); }
  });
  test('ordinary account self-enrollment never grants operator access', async ({ page, context }) => {
    test.setTimeout(90000);
    if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).hostname !== 'localhost') throw new Error('Only disposable localhost HTTPS is allowed');
    const config = await (await context.request.get('/v2/web/config')).json();
    const username = 'ordinary_' + Date.now().toString(36);
    const password = 'Synthetic-ordinary-only-strong!73';
    const registered = await context.request.post('/v2/web/auth/register', { headers: { Origin: origin }, data: { username, password, termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true } });
    expect(registered.status()).toBe(200);
    await preferEnglish(page);
    await page.goto('/admin'); await expect(page.getByRole('heading', { name: 'Administrator access required', exact: true })).toBeVisible();
    await page.getByText('Prepare my account MFA', { exact: true }).click();
    await page.getByLabel('Account password', { exact: true }).fill(password); await page.getByRole('button', { name: 'Start my MFA setup', exact: true }).click();
    const uri = await page.getByLabel('Private authenticator setup URI', { exact: true }).inputValue({ timeout: 5000 }); const secret = new URL(uri).searchParams.get('secret'); expect(secret).toBeTruthy();
    const now = await tick(context.request);
    await page.getByLabel('Code from the new authenticator', { exact: true }).fill(totp(secret!, now)); await page.getByRole('button', { name: 'Confirm my MFA', exact: true }).click();
    await expect(page.getByText('MFA confirmed. Sign in again before requesting staff access.', { exact: true })).toBeVisible();
    expect((await context.request.get('/v2/web/admin/session')).status()).toBe(401);
    await page.reload(); await page.getByLabel('Username', { exact: true }).fill(username); await page.getByLabel('Password', { exact: true }).fill(password); await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'MFA verification', exact: true })).toBeVisible();
    const fresh = await tick(context.request);
    await page.getByLabel('Authenticator code', { exact: true }).fill(totp(secret!, fresh)); await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Administrator access required', exact: true })).toBeVisible();
    expect((await context.request.get('/v2/web/admin/session')).status()).toBe(403);
    await expect(page.getByRole('table')).toHaveCount(0);
    expect(await page.evaluate(() => Object.keys(localStorage).filter(k => k !== 'quotadock.language'))).toEqual([]);
  });
});
