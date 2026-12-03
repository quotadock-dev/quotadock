import { test, expect, type Page } from '@playwright/test';
import { selectLanguage } from './language-control';

// Deliberately mocked UI contracts. These are NOT beta/backend acceptance tests.
test.use({ locale: 'en-US' });
// Choose the fixture language explicitly; the product's default may be Korean.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (localStorage.getItem('quotadock.language') === null) localStorage.setItem('quotadock.language', 'en');
  });
});
const config = { enabled: true, termsVersion: 'synthetic-v1', legalReady: true, custodyReady: true, providers: [{ id: 'openrouter', name: 'OpenRouter', docsUrl: 'https://openrouter.ai/docs', metricsKind: 'key_budget' }, { id: 'gemini', name: 'Google Gemini', docsUrl: 'https://ai.google.dev/', metricsKind: 'not_exposed' }] };
const user = { id: 'synthetic-user', username: 'synthetic_user' };
const session = { user, termsVersion: config.termsVersion, consentRequired: false };
const initial = { id: 'synthetic-connection', provider: 'openrouter', label: 'Synthetic budget', keyConfigured: true, status: 'ready', version: 1, checkedAt: '2026-11-01T00:00:00Z', modelCount: 0, metricsState: 'available', metrics: [{ kind: 'key_budget', currency: 'USD', remaining: 0, limit: null, used: 37, resetPeriod: 'weekly' }], lastError: null };
async function setup(page: Page, signedIn = false) {
  await page.route('**/v2/web/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const value = path.endsWith('/config') ? config : path.endsWith('/session') ? session : path.endsWith('/connections') ? { connections: [initial] } : path.endsWith('/usage') ? { reports: [] } : path.endsWith('/security') ? { enabled: false, replacementRequired: false } : undefined;
    if (path.endsWith('/session') && !signedIn) return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
    if (value) return route.fulfill({ json: value });
    return route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } });
  });
}
async function acceptManualPolicy(page: Page) {
  await page.getByRole('checkbox', { name: 'I have read and accept the Terms.', exact: true }).check();
  await page.getByRole('checkbox', { name: 'I confirm that I am at least 19 years old.', exact: true }).check();
  await page.getByRole('checkbox', { name: 'I consent to storing the manual usage reports I submit on the server.', exact: true }).check();
  await page.getByRole('checkbox', { name: 'I consent to sanitizing and processing my submitted reports for display, not automatic collection.', exact: true }).check();
}
// API-account keeps its existing presentation and registration contract.
// Consumer V2 entry and closed signup are covered separately below.
for (const path of ['/api-account']) for (const [query, heading, autocomplete] of [
  ['', 'Sign in', 'current-password'],
  ['?mode=register', 'Create account', 'new-password'],
  ['?mode=recover', 'Reset password', 'new-password'],
  ['?mode=not-a-mode', 'Sign in', 'current-password'],
] as const) test(`${path} URL ${query || '(default)'} selects the actual form`, async ({ page }) => {
  await setup(page); await page.goto(`${path}${query}`);
  await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
  await expect(page.locator('.account-mode-nav, .account-intro')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Account access', exact: true }).getByRole('button')).toHaveCount(0);
  await expect(page.getByLabel('Username', { exact: true })).toHaveAttribute('autocomplete', 'username');
  await expect(page.getByLabel(heading === 'Reset password' ? 'New password' : 'Password', { exact: true })).toHaveAttribute('autocomplete', autocomplete);
  await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveCount(heading === 'Reset password' ? 1 : 0);
  await expect(page.getByLabel('Confirm password', { exact: true })).toHaveCount(heading === 'Create account' || heading === 'Reset password' ? 1 : 0);
  await expect(page.getByRole('button', { name: heading === 'Reset password' ? 'Change password' : heading, exact: true })).toBeEnabled();
  await selectLanguage(page, 'en');
  await expect(page.locator('header').getByRole('link', { name: 'Account & security', exact: true })).toHaveCount(0);
});
for (const path of ['/api-account']) for (const locale of ['en', 'ko'] as const) for (const gate of ['legalReady', 'termsVersion'] as const) test(`${path} closed registration direct URL offers exactly example and existing login/${locale}/${gate}`, async ({ page }) => {
  await setup(page);
  const writes: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/web/') && request.method() !== 'GET') writes.push(new URL(request.url()).pathname); });
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, [gate]: gate === 'legalReady' ? false : '' } }));
  await page.goto(`${path}?mode=register`); // Hidden signup entry must not remove direct-route coverage.
  await selectLanguage(page, locale);
  const auth = page.getByRole('region', { name: locale === 'ko' ? '회원가입' : 'Create account', exact: true });
  await expect(auth).toBeVisible();
  await expect(auth.getByText(locale === 'ko' ? '신규 가입을 준비하고 있어요.' : 'Registration is coming soon.', { exact: true })).toBeVisible();
  await expect(auth.locator('form, input, button, nav, .account-form-description')).toHaveCount(0);
  await expect(auth).not.toContainText(/consent|동의|support|지원|recovery|복구|비밀번호 찾기/i);
  await expect(auth.getByRole('link')).toHaveText(locale === 'ko' ? ['사용량 예시 보기', '기존 계정 로그인'] : ['View usage example', 'Sign in to an existing account']);
  const example = auth.getByRole('link', { name: locale === 'ko' ? '사용량 예시 보기' : 'View usage example', exact: true });
  const login = auth.getByRole('link', { name: locale === 'ko' ? '기존 계정 로그인' : 'Sign in to an existing account', exact: true });
  const loginPath = path === '/api-account' ? '/api-account' : '/app';
  await expect(example).toHaveAttribute('href', '/#example');
  await expect(login).toHaveAttribute('href', loginPath);
  expect(writes).toEqual([]);
  await login.click();
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${loginPath}`);
  await expect(page.getByRole('button', { name: locale === 'ko' ? '로그인' : 'Sign in', exact: true })).toBeEnabled();
  await expect(page.getByRole('link', { name: locale === 'ko' ? '회원가입' : 'Create account', exact: true })).toHaveCount(0);
  await expect(page.getByText(locale === 'ko' ? '신규 가입은 준비 중이에요.' : 'New registration is coming soon.', { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});
for (const path of ['/api-account']) for (const gate of ['legalReady', 'custodyReady'] as const) test(`${path} ${gate} closure distinguishes registration from key custody and permits recovery`, async ({ page }) => {
  await setup(page);
  const writes: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/web/') && request.method() !== 'GET') writes.push(new URL(request.url()).pathname); });
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, [gate]: false } }));
  await page.route('**/v2/web/auth/recover', route => route.fulfill({ json: { reauthenticate: true } }));
  await page.goto(`${path}?mode=register`);
  await expect(page.getByRole('heading', { name: 'Create account', exact: true })).toBeVisible();
  if (gate === 'legalReady') {
    await expect(page.getByLabel('Username', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Confirm password', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Create account', exact: true })).toHaveCount(0);
    await expect(page.getByText('Registration is coming soon.', { exact: true })).toBeVisible();
  } else {
    await expect(page.getByLabel('Username', { exact: true })).toBeEnabled();
    await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
    await page.getByLabel('Password', { exact: true }).fill('Synthetic-only-passphrase!73');
    await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-only-passphrase!73');
    await acceptManualPolicy(page);
    await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.getByRole('status').first()).toContainText('Request failed (503)');
    expect(writes).toEqual(['/v2/web/auth/register']);
    await expect(page.getByText('Registration is coming soon.', { exact: true })).toHaveCount(0);
  }
  expect(writes).toEqual(gate === 'legalReady' ? [] : ['/v2/web/auth/register']);
  if (gate === 'legalReady') await page.getByRole('link', { name: 'Sign in to an existing account', exact: true }).click();
  const recover = page.getByRole('link', { name: gate === 'legalReady' ? 'Forgot your password?' : 'Reset password', exact: true });
  const recoveryPath = path === '/api-account' ? '/api-account?mode=recover' : '/account?mode=recover';
  await expect(recover).toHaveAttribute('href', recoveryPath);
  await recover.click();
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${recoveryPath}`);
  await expect(page.getByRole('heading', { name: 'Reset password', exact: true })).toBeVisible();
  await expect(page.getByLabel('New password')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Change password', exact: true })).toBeEnabled();
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  await page.getByLabel('New password', { exact: true }).fill('Synthetic-only-reset!94');
  await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-only-reset!94');
  await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-recovery-code');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('recovery does not sign you in');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${path === '/api-account' ? '/api-account' : '/account'}`);
  const register = page.getByRole('link', { name: 'Create account', exact: true });
  const registrationPath = path === '/api-account' ? '/api-account?mode=register' : '/app?mode=register';
  if (gate === 'legalReady') {
    await expect(register).toHaveCount(0);
    await page.goto(registrationPath); // A direct URL must still truthfully explain closure.
  } else {
    await expect(register).toHaveAttribute('href', registrationPath);
    await register.click();
  }
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${registrationPath}`);
  await expect(page.getByRole('heading', { name: 'Create account', exact: true })).toBeVisible();
  if (gate === 'legalReady') await expect(page.getByRole('button', { name: 'Create account', exact: true })).toHaveCount(0);
  else await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeEnabled();
  expect(writes).toEqual([...(gate === 'custodyReady' ? ['/v2/web/auth/register'] : []), '/v2/web/auth/recover']);
});
for (const path of ['/api-account']) test(`${path} signup with closed custody validates limits and matching confirmation, then prioritizes recovery codes`, async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, custodyReady: false } }));
  let registered = false; const writes: unknown[] = [];
  await page.route('**/v2/web/session', route => registered ? route.fulfill({ json: session }) : route.fulfill({ status: 401, json: {} }));
  await page.route('**/v2/web/auth/register', route => {
    writes.push(route.request().postDataJSON()); registered = true;
    return route.fulfill({ json: { user, recoveryCodes: ['synthetic-one-time-recovery'] } });
  });
  await page.goto(`${path}?mode=register`);
  const username = page.getByLabel('Username', { exact: true });
  const password = page.getByLabel('Password', { exact: true });
  const confirmation = page.getByLabel('Confirm password', { exact: true });
  await expect(username).toHaveAttribute('minlength', '3'); await expect(username).toHaveAttribute('maxlength', '32');
  await expect(password).toHaveAttribute('minlength', '12'); await expect(password).toHaveAttribute('maxlength', '256');
  await expect(confirmation).toHaveAttribute('minlength', '12'); await expect(confirmation).toHaveAttribute('maxlength', '256');
  await expect(confirmation).toHaveAttribute('autocomplete', 'new-password');
  await expect(page.getByText('No email recovery.', { exact: false })).toBeVisible();
  await expect(page.locator('#account-auth-form')).not.toContainText('API key custody');
  await username.fill('!invalid'); await password.fill('Synthetic-only-passphrase!73');
  await confirmation.fill('Synthetic-only-passphrase!73');
  await acceptManualPolicy(page);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(username).toHaveAttribute('aria-invalid', 'true');
  await expect(username).toHaveAccessibleDescription('Start with a letter or digit. Use only letters, digits, dots, underscores or hyphens.');
  expect(writes).toEqual([]);
  await username.fill('synthetic_user'); await confirmation.fill('Synthetic-mismatched-passphrase!94');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(confirmation).toHaveAccessibleDescription('Passwords do not match.');
  await expect(confirmation).toBeFocused();
  expect(writes).toEqual([]);
  await confirmation.fill('Synthetic-only-passphrase!73');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Save your one-time recovery codes now', exact: true })).toBeVisible();
  expect(writes).toEqual([{ username: 'synthetic_user', password: 'Synthetic-only-passphrase!73', termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true }]);
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'API connections', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
  await expect(page.locator('.personal-usage, .billing-panel')).toHaveCount(0);
  await expect(page.locator('header a[href="#billing"], header a[href="#security-settings"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
  await expect(page.locator('[aria-labelledby="recovery-title"]')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('synthetic-one-time-recovery');
  if (path === '/api-account') {
    await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    await expect(page.locator('.billing-panel')).toBeVisible();
    await expect(page.locator('.personal-usage')).toHaveCount(0);
  } else {
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    await expect(page.locator('.billing-panel, .account-connections')).toHaveCount(0);
  }
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await expect(page.locator('header a[href="#billing"]')).toHaveCount(path === '/api-account' ? 1 : 0);
  await expect(page.locator('header a[href="#security-settings"]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Save connection', exact: true })).toHaveCount(0);
});
for (const path of ['/app', '/account']) for (const listStatus of [200, 503]) test(`${path} consumer session never reads API connections or billing even with open custody and list ${listStatus}`, async ({ page }) => {
  await setup(page, true);
  const apiRequests: string[] = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith('/v2/web/connections') || pathname.startsWith('/v2/web/billing')) apiRequests.push(pathname);
  });
  await page.route('**/v2/web/connections', route => route.fulfill(listStatus === 200
    ? { json: { connections: [initial] } }
    : { status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } }));
  await page.route('**/v2/web/auth/logout', route => route.fulfill({ status: 204 }));
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Your usage.', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
  await expect(page.locator('.personal-usage')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Renew session', exact: true })).toBeEnabled();
  const header = page.locator('header');
  await expect(header.getByRole('link', { name: 'Usage', exact: true })).toHaveAttribute('href', '/app');
  await expect(header.getByRole('link', { name: 'Account & security', exact: true })).toHaveAttribute('href', '#security-settings');
  await expect(header.getByRole('link', { name: 'Plans', exact: true })).toHaveCount(0);
  await expect(header.getByRole('link', { name: 'API usage', exact: true })).toHaveCount(0);
  await expect(page.locator('.account-connections, .web-connection, #add-connection, .billing-panel')).toHaveCount(0);
  await expect(page.getByLabel('Provider', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('API key', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save connection', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry connections', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Check session', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Check session', exact: true })).toBeEnabled();
  await expect(page.locator('.personal-usage')).toBeVisible();
  expect(apiRequests).toEqual([]);
  await expect(page.locator('body')).not.toContainText(initial.label);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await expect(page.locator('.hero')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  await expect(page.getByRole('status').first()).toContainText('Signed out.');
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${path}`);
  expect(apiRequests).toEqual([]);
});
test('/api-account session opens the existing API workspace without consumer reports', async ({ page }) => {
  await setup(page, true);
  const reads: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/web/')) reads.push(new URL(request.url()).pathname); });
  await page.route('**/v2/web/auth/logout', route => route.fulfill({ status: 204 }));
  await page.goto('/api-account');
  await expect(page.getByRole('article', { name: initial.label })).toContainText('Remaining: 0 USD');
  await expect(page.getByLabel('Provider', { exact: true })).toBeVisible();
  await expect(page.locator('.billing-panel')).toBeVisible();
  await expect(page.locator('.personal-usage')).toHaveCount(0);
  expect(reads).toContain('/v2/web/connections');
  expect(reads).not.toContain('/v2/web/usage');
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Renew session', exact: true })).toBeEnabled();
  await expect(page.locator('header').getByRole('link', { name: 'API usage', exact: true })).toHaveAttribute('href', '/api-account');
  await expect(page.locator('header').getByRole('link', { name: 'Plans', exact: true })).toHaveAttribute('href', '#billing');
  await expect(page.locator('header').getByRole('link', { name: 'Account & security', exact: true })).toHaveAttribute('href', '#security-settings');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.locator('.hero')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('status').first()).toContainText('Signed out.');
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page).toHaveURL(/\/api-account$/);
});
for (const status of [200, 401, 503]) test(`session delayed then ${status} never flashes an anonymous form`, async ({ page }) => {
  await setup(page, true);
  let release!: () => void; let started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { started = resolve; });
  await page.route('**/v2/web/session', async route => {
    started(); await held;
    await route.fulfill(status === 200 ? { json: session } : { status, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } });
  });
  await page.goto('/app'); await waiting;
  try {
    await expect(page.getByRole('heading', { name: 'Checking your account…', exact: true })).toBeVisible();
    await expect(page.locator('main form')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'API connections', exact: true })).toHaveCount(0);
  } finally { release(); }
  await expect(page.getByRole('heading', { name: 'Checking your account…', exact: true })).toHaveCount(0);
  if (status === 200) {
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
  } else if (status === 401) {
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
  } else {
    await expect(page.getByRole('heading', { name: 'Session not verified', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry account', exact: true })).toBeEnabled();
    await expect(page.locator('main form')).toHaveCount(0);
  }
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
});
for (const retryStatus of [200, 401]) test(`session 503 retry resolves to ${retryStatus}, not assumed anonymity`, async ({ page }) => {
  await setup(page, true); let attempt = 0;
  await page.route('**/v2/web/session', route => ++attempt === 1
    ? route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } })
    : retryStatus === 200 ? route.fulfill({ json: session }) : route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await page.goto('/app?mode=register');
  await expect(page.getByRole('heading', { name: 'Session not verified', exact: true })).toBeVisible();
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry account', exact: true }).click();
  if (retryStatus === 200) {
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Create account', exact: true })).toHaveCount(0);
  } else await expect(page.getByRole('heading', { name: /You can’t create.*a new account yet/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry account', exact: true })).toHaveCount(0);
  await expect(page.locator('#account-status')).toHaveCount(retryStatus === 200 ? 1 : 0);
  expect(attempt).toBe(2);
});
for (const result of ['empty', 'populated'] as const) test(`list failure retries to a confirmed ${result} list`, async ({ page }) => {
  await setup(page, true); let attempt = 0; let sessionReads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/v2/web/session') sessionReads++; });
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/v2/web/connections', async route => {
    if (++attempt === 1) return route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } });
    await held; return route.fulfill({ json: { connections: result === 'empty' ? [] : [initial] } });
  });
  await page.goto('/api-account');
  await expect(page.getByText('Could not load connections.', { exact: false })).toBeVisible();
  await expect(page.getByText('No connections loaded.', { exact: false })).toHaveCount(0);
  await expect(page.locator('.web-connection')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry connections', exact: true }).click();
  try {
    await expect(page.getByText('Loading connections…', { exact: true })).toBeVisible();
    await expect(page.getByText('No connections loaded.', { exact: false })).toHaveCount(0);
    await expect(page.getByText('Could not load connections.', { exact: false })).toHaveCount(0);
  } finally { release(); }
  if (result === 'empty') {
    await expect(page.getByText('No connections loaded.', { exact: false })).toBeVisible();
    await expect(page.locator('.web-connection')).toHaveCount(0);
  } else {
    await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    await expect(page.getByText('No connections loaded.', { exact: false })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Retry connections', exact: true })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  expect(sessionReads).toBe(1); expect(attempt).toBe(2);
});
test('account links navigate distinct pages and clear secrets and errors with keyboard access to the current form', async ({ page }) => {
  await setup(page); await page.goto('/api-account?source=synthetic#access');
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  await page.getByLabel('Password', { exact: true }).fill('Synthetic-only-passphrase!73');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Request failed (503)');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  const recover = page.getByRole('link', { name: 'Forgot your password?', exact: true });
  await expect(recover).toHaveAttribute('href', '/api-account?mode=recover');
  await recover.focus(); await recover.press('Enter');
  await expect(page.getByRole('heading', { name: 'Reset password', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/api-account\?mode=recover$/);
  await expect(page.getByRole('status').first()).toBeEmpty();
  await expect(page.getByLabel('Username', { exact: true })).toHaveValue('');
  await page.getByLabel('New password').focus();
  await expect(page.getByLabel('New password')).toBeFocused();
  await page.getByLabel('New password').fill('Synthetic-only-reset!94');
  await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-only-reset!94');
  await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-unused-recovery-code');
  const signIn = page.getByRole('link', { name: 'Sign in', exact: true });
  await expect(signIn).toHaveAttribute('href', '/api-account');
  await signIn.focus(); await signIn.press('Enter');
  await expect(page).toHaveURL(/\/api-account$/);
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).focus();
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
  await expect(page.getByRole('status').first()).toBeEmpty();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
});
test('recovery failure clears inputs; successful mock recovery still requires a new sign-in', async ({ page }) => {
  await setup(page);
  let attempts = 0; const authPaths: string[] = []; let sessionReads = 0;
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/v2/web/auth/')) authPaths.push(path);
    if (path === '/v2/web/session') sessionReads++;
  });
  await page.route('**/v2/web/auth/recover', route => ++attempts === 1
    ? route.fulfill({ status: 401, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } })
    : route.fulfill({ json: { reauthenticate: true } }));
  await page.goto('/api-account?mode=recover');
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
    await page.getByLabel('New password').fill('Synthetic-only-reset!94');
    await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-only-reset!94');
    await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-recovery-code');
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    if (attempt === 0) {
      await expect(page.getByRole('status').first()).toContainText('Request failed (401)');
      await expect(page.getByLabel('New password')).toHaveValue('');
      await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('');
      await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
    }
  }
  await expect(page.getByRole('status').first()).toContainText('recovery does not sign you in');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Security settings' })).toHaveCount(0);
  await expect(page).toHaveURL(/\/api-account$/);
  expect(sessionReads).toBe(1);
  expect(authPaths).toEqual(['/v2/web/auth/recover', '/v2/web/auth/recover']);
});
test('provider and input labels stay exact and independent of catalog option text in EN/KO', async ({ page }) => {
  await setup(page, true); await page.goto('/api-account');
  for (const language of ['en', 'ko'] as const) {
    await selectLanguage(page, language);
    const providerLabel = language === 'en' ? 'Provider' : '제공자';
    const add = page.locator('section').filter({ has: page.getByRole('heading', { name: language === 'en' ? 'Add API key' : 'API 키 추가', exact: true }) });
    const provider = add.getByLabel(providerLabel, { exact: true });
    await expect(provider).toHaveAccessibleName(providerLabel);
    await provider.selectOption('gemini'); await expect(provider).toHaveValue('gemini');
    await provider.selectOption('openrouter'); await expect(provider).toHaveValue('openrouter');
    expect(await provider.evaluate(element => {
      const select = element as HTMLSelectElement;
      return [...(select.labels ?? [])].map(label => ({ text: label.textContent, linked: label.htmlFor === select.id && label.control === select, nested: label.contains(select) }));
    })).toEqual([{ text: providerLabel, linked: true, nested: false }]);
    const inputLabel = language === 'en' ? 'Connection label' : '연결 이름';
    const input = add.getByLabel(inputLabel, { exact: true });
    await expect(input).toHaveAccessibleName(inputLabel); await input.fill('Synthetic label');
    expect(await input.evaluate(element => {
      const input = element as HTMLInputElement;
      return [...(input.labels ?? [])].every(label => label.htmlFor === input.id && label.control === input && !label.contains(input));
    })).toBe(true);
  }
});
test('public notices need no session; legal readiness hides signup fields and submit', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/')) requests.push(request.url()); });
  for (const path of ['/terms', '/privacy', '/support']) {
    await page.goto(path);
    await expect(page.getByText('Individual operator and privacy contact: 이호정', { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: 'mvtp-email@mvtp.cloud', exact: true })).toHaveAttribute('href', 'mailto:mvtp-email@mvtp.cloud');
    await expect(page.getByText('Operator-approved policy; not yet effective.', { exact: false })).toBeVisible();
    if (path !== '/support') await expect(page.getByRole('main')).toContainText('19');
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/public-${path.slice(1)}.png`, fullPage: true });
  }
  expect(requests).toEqual([]);
  await setup(page);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, legalReady: false } }));
  await page.goto('/account');
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create account', exact: true })).toHaveCount(0);
  await page.goto('/app?mode=register');
  await expect(page).toHaveURL(/\/app\?mode=register$/);
  await expect(page.getByRole('button', { name: 'Create account', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Username', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Confirm password', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Only existing accounts can sign in right now.', { exact: true })).toBeVisible();
});
for (const path of ['/account', '/api-account']) test(`${path} MFA challenge is ephemeral; errors never expose response text`, async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/auth/login', route => route.fulfill({ json: { mfaRequired: true, challenge: 'synthetic-challenge', expiresAt: '2026-12-01T00:00:00Z' } }));
  await page.goto(path); await page.getByLabel('Username', { exact: true }).fill('synthetic_user'); await page.getByLabel('Password', { exact: true }).fill('Synthetic-only-passphrase!73');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'MFA verification' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'MFA verification' })).toBeFocused();
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Authenticator code')).toHaveAttribute('autocomplete', 'one-time-code');
  await page.getByLabel('Authenticator code').fill('123456'); await page.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('503');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await expect(page.getByLabel('Authenticator code')).toHaveValue('');
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute('href', path === '/api-account' ? '/api-account' : '/app');
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(`${new URL(page.url()).origin}${path === '/api-account' ? '/api-account' : '/app'}`);
  await expect(page.getByRole('heading', { name: path === '/api-account' ? 'Sign in' : 'Enter your username and password', exact: true })).toBeVisible();
  await expect(page.getByLabel('Authenticator code')).toHaveCount(0);
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});
test('zero is preserved, budget is not inferred, refresh failures retain values, replace/delete cancel late checks', async ({ page }) => {
  await setup(page, true);
  let release: (() => void) | undefined;
  let started: (() => void) | undefined;
  let attempts = 0;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  await page.route('**/v2/web/connections/synthetic-connection/refresh', async route => {
    if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } });
    started?.(); await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: { ...initial, version: 2, metrics: [{ kind: 'balance', currency: 'USD', remaining: 999 }] } }).catch(() => {});
  });
  await page.goto('/api-account'); const card = page.getByRole('article', { name: initial.label });
  await expect(card).toContainText('Remaining: 0 USD'); await expect(card).toContainText('Limit: Unknown USD'); await expect(card).toContainText('Used: 37 USD');
  const before = await card.locator('.web-metadata').textContent();
  await card.getByRole('button', { name: 'Check API now' }).click();
  await expect(card.getByRole('status')).toContainText('Previous measurements retained');
  await expect(card).toContainText('Remaining: 0 USD'); expect(await card.locator('.web-metadata').textContent()).toBe(before);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await card.getByRole('button', { name: 'Check API now' }).click(); await waiting;
  await card.getByRole('button', { name: 'Replace key', exact: true }).click();
  await card.getByLabel('Replacement API key').fill('synthetic-replacement');
  await card.getByRole('button', { name: 'Cancel replacement' }).click();
  await expect(card.getByLabel('Replacement API key')).toHaveCount(0);
  release?.();
  await card.getByRole('button', { name: 'Replace key', exact: true }).click();
  await expect(card.getByLabel('Replacement API key')).toHaveValue('');
  await card.getByLabel('Replacement API key').fill('synthetic-replacement');
  await card.getByRole('checkbox').check();
  await page.route('**/v2/web/connections/synthetic-connection', async route => {
    if (route.request().method() === 'PUT') return route.fulfill({ json: { ...initial, version: 3, status: 'unchecked', checkedAt: null, metrics: [], metricsState: 'unavailable' } });
    return route.fulfill({ status: 204 });
  });
  await card.getByRole('button', { name: 'Save replacement' }).click();
  await expect(card).toContainText('Not checked'); await expect(card).not.toContainText('999');
  await expect(card.getByLabel('Replacement API key')).toHaveCount(0);
  await page.unroute('**/v2/web/connections/synthetic-connection/refresh');
  await page.route('**/v2/web/connections/synthetic-connection/refresh', route => route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } }));
  await card.getByRole('button', { name: 'Check API now' }).click();
  await expect(card.getByRole('status')).toContainText('Previous measurements retained');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  let releaseDelete: (() => void) | undefined;
  let startDelete: (() => void) | undefined;
  const deletingCheck = new Promise<void>(resolve => { startDelete = resolve; });
  await page.unroute('**/v2/web/connections/synthetic-connection/refresh');
  await page.route('**/v2/web/connections/synthetic-connection/refresh', async route => {
    startDelete?.(); await new Promise<void>(resolve => { releaseDelete = resolve; });
    await route.fulfill({ json: { ...initial, version: 99 } }).catch(() => {});
  });
  await card.getByRole('button', { name: 'Check API now' }).click(); await deletingCheck;
  await card.getByRole('button', { name: 'Remove connection' }).click(); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Confirm removal', exact: true }).click();
  await expect(card).toHaveCount(0);
  releaseDelete?.();
  await expect(page.locator('.web-connection')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Security settings' })).toHaveCount(0);
});
test('remaining meter uses reported budget only and preserves raw boundary amounts and stale time', async ({ page, browserName }) => {
  await setup(page, true);
  const cases = [
    { remaining: 3.5, limit: 10, expected: 35 },
    { remaining: 0, limit: 10, expected: 0 },
    { remaining: -2, limit: 10, expected: 0 },
    { remaining: 12, limit: 10, expected: 100 },
    { remaining: 3.5, limit: null, expected: null },
    { remaining: 3.5, limit: 0, expected: null },
    { remaining: 3.5, limit: -10, expected: null },
    { remaining: null, limit: 10, expected: null },
  ];
  for (const { remaining, limit, expected } of cases) {
    await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [{ ...initial, metrics: [{ kind: 'key_budget', currency: 'USD', remaining, limit, used: 103.25, resetPeriod: 'weekly' }] }] } }));
    await page.goto('/api-account'); const card = page.getByRole('article', { name: initial.label });
    await expect(card).toContainText(`Remaining: ${remaining ?? 'Unknown'} USD`);
    await expect(card).toContainText(`Limit: ${limit ?? 'Unknown'} USD`);
    await expect(card).toContainText('Used: 103.25 USD');
    const meter = card.getByRole('meter', { name: 'API key budget remaining', exact: true });
    if (expected === null) await expect(meter).toHaveCount(0);
    else {
      await expect(meter).toHaveAttribute('value', String(expected));
      await expect(meter).toHaveAttribute('aria-valuetext', `Remaining: ${remaining} / ${limit} USD`);
    }
    if (remaining !== null && (remaining < 0 || remaining > 10)) await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/gauge-${browserName}-boundary-${remaining}.png`, fullPage: true });
  }
  for (const extra of [
    { provider: 'deepseek', metricsState: 'available', metrics: [{ kind: 'balance', currency: 'USD', remaining: 3.5 }] },
    { provider: 'gemini', metricsState: 'not_exposed', metrics: [] },
  ]) {
    await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [{ ...initial, ...extra }] } }));
    await page.goto('/api-account'); await expect(page.locator('.web-connection')).toBeVisible(); await expect(page.locator('.web-connection').getByRole('meter')).toHaveCount(0);
  }
  const measured = { ...initial, metrics: [{ kind: 'key_budget', currency: 'USD', remaining: 3.5, limit: 10, used: 103.25, resetPeriod: 'weekly' }] };
  await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [measured] } }));
  await page.route('**/v2/web/connections/synthetic-connection/refresh', route => route.fulfill({ json: { ...measured, status: 'unavailable', lastError: 'unavailable', checkedAt: '2026-11-23T02:00:00Z', metrics: [{ kind: 'key_budget', currency: 'USD', remaining: 9, limit: 10, used: 0, resetPeriod: 'daily' }] } }));
  await page.goto('/api-account'); const card = page.locator('.web-connection');
  const time = await card.locator('.web-metadata').textContent();
  await card.getByRole('button', { name: 'Check API now' }).click();
  await expect(card).toContainText('Previous check values retained; these values are not current.');
  await expect(card.getByRole('meter')).toHaveAttribute('value', '35');
  await expect(card.getByRole('meter')).toHaveAttribute('aria-valuetext', 'Remaining: 3.5 / 10 USD; previous measurement, not current');
  const after = await card.locator('.web-metadata').textContent();
  expect(after).toBe(time?.replace('API key verified', 'Unavailable'));
  await expect(card).toContainText('Remaining: 3.5 USD');
  await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/gauge-${browserName}-stale.png`, fullPage: true });
});
test('remaining meter nonzero zero unknown layouts in both languages themes and widths', async ({ page, browserName }) => {
  test.setTimeout(90000); await setup(page, true);
  for (const [state, remaining, limit] of [['nonzero', 3.5, 10], ['zero', 0, 10], ['unknown', null, 10]] as const) {
    await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [{ ...initial, metrics: [{ kind: 'key_budget', currency: 'USD', remaining, limit, used: 103.25, resetPeriod: 'weekly' }] }] } }));
    await page.goto('/api-account'); await expect(page.locator('.web-connection')).toBeVisible();
    for (const width of [320, 1440]) for (const language of ['ko', 'en'] as const) for (const colorScheme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme }); await selectLanguage(page, language);
      const meter = page.locator('.web-connection').getByRole('meter');
      if (state === 'unknown') await expect(meter).toHaveCount(0);
      else {
        await expect(meter).toHaveAccessibleName(language === 'ko' ? 'API 키 예산 잔여' : 'API key budget remaining');
        const box = await meter.boundingBox(); const card = await page.locator('.web-connection').boundingBox();
        expect(box!.width).toBeGreaterThan(card!.width * .8);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/gauge-${browserName}-${state}-${language}-${width}-${colorScheme}.png`, fullPage: true });
    }
  }
});
for (const mode of ['malformed', 'oversized', 'unexpected-empty']) test(`configuration ${mode} fails closed`, async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/config', route => mode === 'unexpected-empty' ? route.fulfill({ status: 204 }) : mode === 'oversized' ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ...config, padding: 'x'.repeat(262145) }) }) : route.fulfill({ json: { ...config, enabled: 'yes' } }));
  await page.goto('/account');
  await expect(page.getByText('Configuration unavailable.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
});
test('disabled web accounts do not render an auth form even on a registration URL', async ({ page }) => {
  await setup(page);
  const requests: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/web/')) requests.push(new URL(request.url()).pathname); });
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, enabled: false } }));
  await page.goto('/account?mode=register');
  await expect(page.getByText('Web accounts are not enabled.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create account', exact: true })).toHaveCount(0);
  expect(requests).toEqual(['/v2/web/config']);
});
for (const path of ['/account', '/api-account']) test(`${path} closed consent gate preserves the explanation and recent-auth settings, not connection access`, async ({ page }) => {
  await setup(page, true);
  const writes: string[] = [];
  const connections: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/v2/web/') && request.method() !== 'GET') writes.push(request.url());
    if (new URL(request.url()).pathname === '/v2/web/connections') connections.push(request.url());
  });
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, legalReady: false, custodyReady: false } }));
  await page.route('**/v2/web/session', route => route.fulfill({ json: { ...session, consentRequired: true } }));
  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Updated consent required' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Accept current version' })).toBeDisabled();
  await expect(page.getByText('Consent cannot be renewed until legal notices are ready.', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add API key' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Security settings' })).toBeVisible();
  await expect(page.getByText('Signing in or registering alone does not grant this proof.', { exact: false })).toBeVisible();
  expect(connections).toEqual([]); expect(writes).toEqual([]);
});
for (const path of ['/app', '/api-account']) test(`${path} closed custody still permits renewed quota and collector consent, without enabling API key storage`, async ({ page }) => {
  await setup(page, true);
  let consentRequired = true; const writes: unknown[] = [];
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, custodyReady: false } }));
  await page.route('**/v2/web/session', route => route.fulfill({ json: { ...session, consentRequired } }));
  await page.route('**/v2/web/consent', route => {
    writes.push(route.request().postDataJSON()); consentRequired = false;
    return route.fulfill({ status: 204 });
  });
  await page.goto(path);
  const consent = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Updated consent required', exact: true }) });
  await expect(consent.getByRole('button', { name: 'Accept current version', exact: true })).toBeEnabled();
  await acceptManualPolicy(page);
  await consent.getByRole('button', { name: 'Accept current version', exact: true }).click();
  await expect(consent).toHaveCount(0);
  expect(writes).toEqual([{ termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true }]);
  if (path === '/api-account') {
    await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    await expect(page.locator('.personal-usage')).toHaveCount(0);
  } else {
    await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
    await expect(page.locator('.account-connections')).toHaveCount(0);
  }
  await expect(page.getByLabel('API key', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save connection', exact: true })).toHaveCount(0);
});
for (const source of ['session', 'refresh', 'list-retry', 'card'] as const) for (const status of [401, 503]) test(`${source} ${status} distinguishes expired identity from an unavailable service`, async ({ page }) => {
  await setup(page, true);
  const path = '/api-account';
  await page.goto(`${path}?mode=register&source=synthetic#workspace`);
  await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
  await page.getByLabel('API key', { exact: true }).fill('synthetic-unsubmitted-key');
  await page.getByLabel('Current password', { exact: true }).fill('Synthetic-unsubmitted-password!73');
  const failure = { status, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } };
  if (source === 'session') {
    await page.route('**/v2/web/session', route => route.fulfill(failure));
    await page.getByRole('button', { name: 'Check session', exact: true }).click();
  } else if (source === 'refresh') {
    await page.route('**/v2/web/auth/refresh', route => route.fulfill(failure));
    await page.getByRole('button', { name: 'Renew session', exact: true }).click();
  } else if (source === 'list-retry') {
    await page.route('**/v2/web/connections', route => route.fulfill({ status: 503, json: {} }));
    await page.getByRole('button', { name: 'Check session', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Retry connections', exact: true })).toBeVisible();
    await page.route('**/v2/web/connections', route => route.fulfill(failure));
    await page.getByRole('button', { name: 'Retry connections', exact: true }).click();
  } else {
    await page.route('**/v2/web/connections/synthetic-connection/refresh', route => route.fulfill(failure));
    await page.getByRole('button', { name: 'Check API now', exact: true }).click();
  }
  if (status === 401) {
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeFocused();
    await expect(page.getByRole('status').first()).toContainText('Session expired or no longer valid');
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Username', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
    await expect(page).toHaveURL(`${new URL(page.url()).origin}${path}?source=synthetic#workspace`);
    await page.unroute('**/v2/web/session'); await page.unroute('**/v2/web/connections');
    await page.route('**/v2/web/auth/login', route => route.fulfill({ json: { user } }));
    await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
    await page.getByLabel('Password', { exact: true }).fill('Synthetic-new-sign-in!73');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    await expect(page.getByLabel('API key', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Current password', { exact: true })).toHaveValue('');
    await page.route('**/v2/web/connections/synthetic-connection/refresh', route => route.fulfill({ json: { ...initial, version: 2, label: 'Fresh synthetic connection' } }));
    await page.getByRole('button', { name: 'Check API now', exact: true }).click();
    await expect(page.getByRole('article', { name: 'Fresh synthetic connection' })).toBeVisible();
  } else {
    const notice = source === 'list-retry' ? page.getByText('Could not load connections.', { exact: false }) : source === 'card' ? page.locator('.web-connection').getByRole('status') : page.getByRole('status').first();
    await expect(notice).toContainText('503');
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
    await expect(page.getByRole('article', { name: initial.label })).toContainText('Remaining: 0 USD');
  }
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await expect(page.locator('body')).not.toContainText('synthetic-unsubmitted-key');
});
for (const probeStatus of [200, 401, 503]) test(`reauth 401 probes session ${probeStatus} without treating wrong password as expiry`, async ({ page }) => {
  await setup(page, true); await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
  let probes = 0;
  await page.route('**/v2/web/auth/reauth', route => route.fulfill({ status: 401, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } }));
  await page.route('**/v2/web/session', route => { probes++; return route.fulfill(probeStatus === 200 ? { json: session } : { status: probeStatus, json: {} }); });
  await page.getByLabel('Current password', { exact: true }).fill('Synthetic-wrong-password!73');
  await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  if (probeStatus === 401) {
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeFocused();
    await expect(page.getByRole('status').first()).toContainText('Session expired');
  } else {
    await expect(page.getByRole('status').first()).toContainText(`Request failed (${probeStatus === 200 ? 401 : 503})`);
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
    await expect(page.getByLabel('Current password', { exact: true })).toHaveValue('');
    await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toHaveCount(0);
    await expect(page.getByRole('status').first()).not.toContainText('Recent authentication confirmed');
  }
  expect(probes).toBe(1);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
});
test('login 401 stays an input error and does not claim an expired authenticated session', async ({ page }) => {
  await setup(page); await page.goto('/app');
  await page.route('**/v2/web/auth/login', route => route.fulfill({ status: 401, json: {} }));
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  await page.getByLabel('Password', { exact: true }).fill('Synthetic-wrong-password!73');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Check your username or password.');
  await expect(page.getByRole('alert')).toBeFocused();
  await expect(page.getByRole('alert')).not.toContainText('Session expired');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});
for (const action of ['replace', 'remove'] as const) for (const status of [401, 403]) test(`connection ${action} ${status} distinguishes session rejection from missing proof or consent`, async ({ page }) => {
  await setup(page, true); await page.goto('/api-account');
  const card = page.getByRole('article', { name: initial.label });
  await expect(card).toBeVisible();
  await page.route('**/v2/web/connections/synthetic-connection', route => route.fulfill({ status, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } }));
  if (action === 'replace') {
    await card.getByRole('button', { name: 'Replace key', exact: true }).click();
    await card.getByLabel('Replacement API key').fill('synthetic-replacement-only');
    await card.getByRole('checkbox').check();
    await card.getByRole('button', { name: 'Save replacement', exact: true }).click();
  } else {
    await card.getByRole('button', { name: 'Remove connection', exact: true }).click();
    await card.getByRole('checkbox').check();
    await card.getByRole('button', { name: 'Confirm removal', exact: true }).click();
  }
  if (status === 401) {
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeFocused();
    await expect(card).toHaveCount(0);
  } else {
    await expect(card.getByRole('status')).toContainText('Confirm recent password/MFA');
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
    await expect(card).toContainText('Remaining: 0 USD');
    await card.getByRole('link', { name: 'Confirm recent password/MFA before replacing or removing a key', exact: true }).click();
    await expect(page).toHaveURL(/#security-settings$/);
    await expect(page.locator('#security-settings')).toBeInViewport();
  }
  await expect(page.getByLabel('Replacement API key')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
});
for (const pending of ['card', 'list'] as const) test(`confirmed 401 aborts pending ${pending} success without resurrecting identity or secrets`, async ({ page }) => {
  await setup(page, true);
  const second = { ...initial, id: 'synthetic-second', label: 'Synthetic second' };
  await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [initial, second] } }));
  await page.goto('/api-account'); await expect(page.locator('.web-connection')).toHaveCount(2);
  let release!: () => void; let start!: () => void; let finish!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { start = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const heldPath = pending === 'card' ? '/v2/web/connections/synthetic-second/refresh' : '/v2/web/connections';
  if (pending === 'list') {
    await page.route('**/v2/web/connections', route => route.fulfill({ status: 503, json: {} }));
    await page.getByRole('button', { name: 'Check session', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Retry connections', exact: true })).toBeVisible();
  }
  await page.route(`**${heldPath}`, async route => {
    start(); await held;
    const late = { ...second, version: 99, label: 'Late synthetic identity' };
    try { await route.fulfill({ json: pending === 'card' ? late : { connections: [late] } }); } catch { /* An aborted request can reject fulfillment. */ } finally { finish(); }
  });
  if (pending === 'card') await page.getByRole('article', { name: second.label }).getByRole('button', { name: 'Check API now' }).click();
  else await page.getByRole('button', { name: 'Retry connections', exact: true }).click();
  await started;
  await page.route('**/v2/web/session', route => route.fulfill({ status: 401, json: {} }));
  await page.route('**/v2/web/connections/synthetic-connection/refresh', route => route.fulfill({ status: 401, json: {} }));
  const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === heldPath);
  try {
    if (pending === 'card') await page.getByRole('article', { name: initial.label }).getByRole('button', { name: 'Check API now' }).click();
    else await page.getByRole('button', { name: 'Check session', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeFocused();
    await aborted;
  } finally { release(); }
  await finished;
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('Late synthetic');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
});
for (const width of [320, 1440]) for (const locale of ['en', 'ko'] as const) test(`API anonymous pages retain their existing presentation ${locale}/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page);
  for (const [mode, legalReady] of [['login', false], ['login', true], ['register', false], ['register', true], ['recover', false], ['recover', true]] as const) {
    await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, legalReady, custodyReady: false } }));
    await page.goto(mode === 'login' ? '/api-account' : `/api-account?mode=${mode}`);
    await selectLanguage(page, locale);
    const title = mode === 'register' ? locale === 'ko' ? '회원가입' : 'Create account' : mode === 'recover' ? locale === 'ko' ? '비밀번호 찾기' : 'Reset password' : locale === 'ko' ? '로그인' : 'Sign in';
    const heading = page.getByRole('heading', { level: 1, name: title, exact: true });
    await expect(heading).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.locator('.account-intro, .account-entry-benefits, .account-mode-nav, .account-readiness, .account-gate')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(/source preview|not a verified public beta|legal notices|finaliz|prepar|소스 미리보기|준비 상태|법적 안내|신규 가입 준비/i);
    await page.evaluate(async () => { await document.fonts.ready; });
    await expect(heading).toHaveCSS('font-family', /Pretendard Variable/);
    await expect(page.locator('.account-auth a').first()).toHaveCSS('font-family', /Pretendard Variable/);
    const submitLabel = mode === 'recover' ? locale === 'ko' ? '비밀번호 변경' : 'Change password' : title;
    const submit = page.getByRole('button', { name: submitLabel, exact: true });
    const closed = mode === 'register' && !legalReady;
    if (closed) {
      await expect(submit).toHaveCount(0);
      await expect(page.locator('main form')).toHaveCount(0);
      await expect(page.getByText(locale === 'ko' ? '신규 가입을 준비하고 있어요.' : 'Registration is coming soon.', { exact: true })).toBeVisible();
    } else {
      await expect(submit).toBeEnabled();
      await expect(page.locator('main form')).toHaveCount(1);
    }
    const form = await page.locator(closed ? '.registration-closed' : 'main form').boundingBox();
    const titleBox = await heading.boundingBox();
    expect(form!.width).toBeLessThanOrEqual(400);
    expect(Math.abs(form!.x + form!.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    expect(titleBox!.y + titleBox!.height).toBeLessThan(form!.y);
    const access = page.getByRole('navigation', { name: locale === 'ko' ? '계정 이용 방법' : 'Account access', exact: true });
    await expect(access.getByRole('button')).toHaveCount(0);
    await expect(access.getByRole('link', { name: locale === 'ko' ? '회원가입' : 'Create account', exact: true })).toHaveCount(mode !== 'register' && legalReady ? 1 : 0);
    const links = await page.locator('.account-access-links a, .account-recovery-link a').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return { width: r.width, height: r.height }; }));
    expect(links).toHaveLength(mode === 'register' || legalReady ? 2 : 1);
    expect(links.every(link => link.width >= 44 && link.height >= 44)).toBe(true);
    if (mode === 'login') {
      const password = await page.getByLabel(locale === 'ko' ? '비밀번호' : 'Password', { exact: true }).boundingBox();
      const recovery = await page.getByRole('link', { name: locale === 'ko' ? '비밀번호를 잊으셨나요?' : 'Forgot your password?', exact: true }).boundingBox();
      const button = await submit.boundingBox();
      expect(button!.y).toBeGreaterThanOrEqual(password!.y + password!.height);
      expect(recovery!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
      await expect(page.locator('.account-signup-note')).toHaveCount(legalReady ? 0 : 1);
      if (!legalReady) {
        const note = page.getByText(locale === 'ko' ? '신규 가입은 준비 중이에요.' : 'New registration is coming soon.', { exact: true });
        await expect(note).toBeVisible();
        expect((await note.boundingBox())!.y).toBeGreaterThanOrEqual(recovery!.y + recovery!.height);
      }
    }
    if (mode === 'recover') {
      await expect(page.locator('#account-auth-form .web-field label')).toHaveText(locale === 'ko'
        ? ['사용자 이름', '비밀번호 복구 코드', '새 비밀번호', '비밀번호 확인']
        : ['Username', 'Password recovery code', 'New password', 'Confirm password']);
      await expect(page.getByLabel(locale === 'ko' ? '비밀번호 복구 코드' : 'Password recovery code', { exact: true })).toHaveAttribute('autocomplete', 'off');
      await expect(page.locator('.account-form-description')).toContainText(locale === 'ko' ? 'MFA 복구 코드가 아닌 비밀번호 복구 코드' : 'password recovery code, not an MFA recovery code');
    }
    if (mode === 'register' && legalReady) {
      await expect(page.locator('#account-auth-form')).not.toContainText(/API key custody|API 키 보관/);
      await expect(page.getByRole('checkbox')).toHaveCount(4);
      for (const consent of await page.getByRole('checkbox').all()) {
        await expect(consent).not.toBeChecked();
        await expect(consent).toHaveAttribute('required', '');
      }
    }
    const policies = page.getByRole('navigation', { name: locale === 'ko' ? '공개 안내' : 'Public notices' });
    await expect(policies).toBeVisible();
    for (const path of ['/terms', '/privacy', '/support']) await expect(policies.locator(`a[href="${path}"]`)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-entry-${browserName}-${mode}-${legalReady ? 'open' : 'closed'}-${locale}-${width}.png`, fullPage: true });
  }
});
for (const width of [320, 1440]) for (const locale of ['en', 'ko'] as const) test(`mock account renders ${locale}/${width} dark keyboard and no overflow`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' }); await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  for (const state of ['populated', 'empty', 'error'] as const) {
    await page.route('**/v2/web/connections', route => state === 'error'
      ? route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } })
      : route.fulfill({ json: { connections: state === 'empty' ? [] : [initial] } }));
    await page.goto('/api-account'); await selectLanguage(page, locale);
    await expect(page.getByRole('heading', { level: 1, name: locale === 'ko' ? 'API 사용량.' : 'API usage.', exact: true })).toBeVisible();
    const retry = page.getByRole('button', { name: locale === 'ko' ? '연결 다시 불러오기' : 'Retry connections', exact: true });
    if (state === 'populated') await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    else {
      await expect(page.locator('.web-connection')).toHaveCount(0);
      if (state === 'empty') await expect(page.locator('.account-list-empty')).toBeVisible();
      else { await expect(retry).toBeVisible(); await expect(page.locator('.account-list-empty')).toHaveCount(0); }
    }
    await expect(page.getByRole('heading', { name: locale === 'ko' ? '보안 설정' : 'Security settings', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: locale === 'ko' ? 'API 키 추가' : 'Add API key', exact: true })).toHaveAttribute('href', '#add-connection');
    await expect(page.locator('#add-connection').getByLabel(locale === 'ko' ? '제공자' : 'Provider', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const check = state === 'populated' ? page.locator('.web-connection').getByRole('button').first() : state === 'error' ? retry : page.getByRole('button', { name: locale === 'ko' ? '연결 저장' : 'Save connection', exact: true });
    await check.focus(); await expect(check).toBeFocused();
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-mock-${locale}-${width}-dark${state === 'populated' ? '' : `-${state}`}.png`, fullPage: true });
  }
});
for (const width of [320, 1440]) for (const state of ['custody-closed', 'consent-closed'] as const) test(`signed-in closed gates ${state} Korean/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  const consentRequired = state === 'consent-closed';
  // Backend legal closure always requires renewed consent. Keep that source contract honest.
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, legalReady: !consentRequired, custodyReady: false } }));
  await page.route('**/v2/web/session', route => route.fulfill({ json: { ...session, consentRequired } }));
  const writes: string[] = [];
  page.on('request', request => { if (request.url().includes('/v2/web/') && request.method() !== 'GET') writes.push(request.url()); });
  await page.goto('/api-account'); await selectLanguage(page, 'ko');
  await expect(page.getByRole('heading', { name: '보안 설정', exact: true })).toBeVisible();
  await expect(page.getByLabel('현재 비밀번호', { exact: true })).toBeEnabled();
  await expect(page.locator('header a[href="#security-settings"]')).toHaveCount(1);
  await expect(page.locator('header a[href="#billing"]')).toHaveCount(consentRequired ? 0 : 1);
  if (consentRequired) {
    await expect(page.getByRole('heading', { name: '변경된 동의가 필요합니다', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '현재 버전에 동의', exact: true })).toBeDisabled();
    await expect(page.getByRole('heading', { name: 'API 키 추가', exact: true })).toHaveCount(0);
    await expect(page.getByRole('article')).toHaveCount(0);
  } else {
    await expect(page.getByRole('article', { name: initial.label })).toBeVisible();
    await expect(page.getByLabel('API 키', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '연결 저장', exact: true })).toHaveCount(0);
    await expect(page.getByText('키 추가·교체·검사는 닫혀 있습니다.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'API 지금 검사', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '키 교체', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '연결 삭제', exact: true })).toBeEnabled();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(writes).toEqual([]);
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-ko-${width}-${state}.png`, fullPage: true });
});
for (const width of [320, 1440]) test(`logout remains unconfirmed through pending and 503 until retry 204/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  let release!: () => void; let attempt = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/v2/web/auth/logout', async route => {
    if (++attempt === 1) { await held; return route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY_MUST_NOT_RENDER' } }); }
    return route.fulfill({ status: 204 });
  });
  await page.goto('/api-account'); await expect(page.locator('.web-connection')).toBeVisible();
  await page.getByLabel('API key', { exact: true }).fill('synthetic-unsubmitted-secret');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  try {
    await expect(page.getByRole('heading', { name: 'Signing out…', exact: true })).toBeVisible();
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
    await expect(page.locator('main form')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(user.username);
  } finally { release(); }
  await expect(page.getByRole('heading', { name: 'Sign-out not confirmed', exact: true })).toBeVisible();
  await expect(page.getByText('your server session may remain active', { exact: false })).toBeVisible();
  await expect(page.locator('main form')).toHaveCount(0);
  await expect(page.getByRole('status').first()).not.toContainText('Signed out.');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await expect(page.locator('body')).not.toContainText('synthetic-unsubmitted-secret');
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-${width}-logout-error.png`, fullPage: true });
  await page.getByRole('button', { name: 'Retry sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeFocused();
  await expect(page.getByRole('status').first()).toContainText('Signed out.');
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  expect(attempt).toBe(2);
});
for (const width of [320, 1440]) test(`failed positive budget remains stale throughout pending retry/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  const measured = { ...initial, metrics: [{ kind: 'key_budget', currency: 'USD', remaining: 3.5, limit: 10, used: 6.5, resetPeriod: 'weekly' }] };
  await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [measured] } }));
  let attempt = 0; let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/v2/web/connections/synthetic-connection/refresh', async route => {
    if (++attempt === 1) return route.fulfill({ status: 503, json: {} });
    await held;
    return route.fulfill({ json: { ...measured, version: 2, checkedAt: '2026-11-24T00:00:00Z', metrics: [{ ...measured.metrics[0], remaining: 8, used: 2 }] } });
  });
  await page.goto('/api-account'); const card = page.getByRole('article', { name: initial.label });
  const meter = card.getByRole('meter');
  await expect(meter).toHaveAttribute('aria-valuetext', 'Remaining: 3.5 / 10 USD');
  const metadata = await card.locator('.web-metadata').textContent();
  await card.getByRole('button', { name: 'Check API now', exact: true }).click();
  await expect(card.getByRole('status')).toContainText('503');
  await expect(meter).toHaveAttribute('aria-valuetext', 'Remaining: 3.5 / 10 USD; previous measurement, not current');
  await card.getByRole('button', { name: 'Check API now', exact: true }).click();
  try {
    await expect(card.getByRole('button', { name: 'Check API now', exact: true })).toBeDisabled();
    await expect(card.getByRole('status')).toBeEmpty();
    await expect(card.locator('.web-remaining')).toHaveClass(/is-stale/);
    await expect(meter).toHaveAttribute('value', '35');
    await expect(meter).toHaveAttribute('aria-valuetext', 'Remaining: 3.5 / 10 USD; previous measurement, not current');
    await expect(card).toContainText('Remaining: 3.5 USD');
    expect(await card.locator('.web-metadata').textContent()).toBe(metadata);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-${width}-stale-retry.png`, fullPage: true });
  } finally { release(); }
  await expect(meter).toHaveAttribute('value', '80');
  await expect(meter).toHaveAttribute('aria-valuetext', 'Remaining: 8 / 10 USD');
  await expect(card.locator('.web-remaining')).not.toHaveClass(/is-stale/);
  await expect(card.locator('.web-metadata')).not.toHaveText(metadata!);
});
for (const width of [320, 1440]) test(`closed custody empty list does not suggest unavailable key enrollment/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, custodyReady: false } }));
  await page.route('**/v2/web/connections', route => route.fulfill({ json: { connections: [] } }));
  await page.goto('/api-account');
  await expect(page.getByRole('heading', { name: 'API connections', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Add API key', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('API key', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save connection', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check session', exact: true })).toBeEnabled();
  await expect(page.locator('.web-connection')).toHaveCount(0);
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-${width}-closed-empty.png`, fullPage: true });
});

for (const renewal of [false, true]) test(`explicit terms and adult confirmation are unchecked and required for ${renewal ? 'renewal' : 'signup'}`, async ({ page }) => {
  await setup(page, renewal);
  if (renewal) await page.route('**/v2/web/session', route => route.fulfill({ json: { ...session, consentRequired: true } }));
  const writes: unknown[] = [];
  await page.route(`**/v2/web/${renewal ? 'consent' : 'auth/register'}`, route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 503, json: {} }); });
  await page.goto(renewal ? '/app' : '/api-account?mode=register');
  if (!renewal) {
    await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
    await page.getByLabel('Password', { exact: true }).fill('Synthetic-signup-password!73');
    await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-signup-password!73');
  }
  const submit = page.getByRole('button', { name: renewal ? 'Accept current version' : 'Create account', exact: true });
  const terms = page.getByRole('checkbox', { name: 'I have read and accept the Terms.', exact: true });
  const adult = page.getByRole('checkbox', { name: 'I confirm that I am at least 19 years old.', exact: true });
  await expect(terms).not.toBeChecked(); await expect(adult).not.toBeChecked();
  await acceptManualPolicy(page);
  const quota = page.getByRole('checkbox', { name: 'I consent to storing the manual usage reports I submit on the server.', exact: true });
  const processing = page.getByRole('checkbox', { name: 'I consent to sanitizing and processing my submitted reports for display, not automatic collection.', exact: true });
  for (const required of [terms, adult, quota, processing]) {
    await required.uncheck(); await submit.click();
    if (!renewal) {
      await expect(required).toHaveAttribute('aria-invalid', 'true');
      await expect(required).toHaveAccessibleDescription('Confirm this choice to create an account.');
      await expect(required).toBeFocused();
    }
    expect(writes).toEqual([]); await required.check();
  }
  await submit.click();
  await expect(page.locator('#account-status')).toContainText('503');
  expect(writes).toEqual([{ ...(renewal ? {} : { username: 'synthetic_user', password: 'Synthetic-signup-password!73' }), termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true }]);
});

test('password recovery enforces length and matching confirmation before sending a reset', async ({ page }) => {
  await setup(page); let attempts = 0;
  await page.route('**/v2/web/auth/recover', route => { attempts++; return route.fulfill({ json: { reauthenticate: true } }); });
  await page.goto('/api-account?mode=recover');
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  const password = page.getByLabel('New password', { exact: true }), confirmation = page.getByLabel('Confirm password', { exact: true });
  for (const input of [password, confirmation]) { await expect(input).toHaveAttribute('minlength', '12'); await expect(input).toHaveAttribute('maxlength', '256'); }
  await password.fill('short'); await confirmation.fill('short'); await page.getByLabel('Password recovery code').fill('synthetic-code');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(password).toHaveAccessibleDescription('Use 12–256 characters.'); expect(attempts).toBe(0);
  await password.fill('Synthetic-new-password!73'); await confirmation.fill('Synthetic-mismatched!94');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(confirmation).toHaveAccessibleDescription('Passwords do not match.'); expect(attempts).toBe(0);
  await confirmation.fill('Synthetic-new-password!73'); await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible(); expect(attempts).toBe(1);
});

for (const width of [320, 1440]) for (const locale of ['en', 'ko'] as const) test(`empty login has accessible inline errors, clears corrections and never submits/${locale}/${width}`, async ({ page, browserName }) => {
  await setup(page); await page.setViewportSize({ width, height: 1000 });
  const writes: unknown[] = [];
  await page.route('**/v2/web/auth/login', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 401, json: {} }); });
  await page.goto('/account'); await selectLanguage(page, locale);
  const username = page.getByLabel(locale === 'ko' ? '사용자 이름' : 'Username', { exact: true });
  const password = page.getByLabel(locale === 'ko' ? '비밀번호' : 'Password', { exact: true });
  const submit = page.getByRole('button', { name: locale === 'ko' ? '로그인' : 'Sign in', exact: true });
  await submit.click();
  await expect(username).toBeFocused();
  for (const input of [username, password]) {
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(input).toHaveAccessibleDescription(input === username ? locale === 'ko' ? '사용자 이름을 입력해 주세요.' : 'Enter your username.' : locale === 'ko' ? '비밀번호를 입력해 주세요.' : 'Enter your password.');
    await expect(input.locator('..')).toHaveCSS('border-bottom-color', 'rgb(210, 32, 48)');
  }
  expect(writes).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-inline-errors-${locale}-${width}.png`, fullPage: true });
  await username.fill('synthetic_user');
  await expect(username).not.toHaveAttribute('aria-invalid', 'true');
  await expect(password).toHaveAttribute('aria-invalid', 'true');
  await submit.click(); await expect(password).toBeFocused(); expect(writes).toEqual([]);
  // Login must not impose the new-password minimum on existing accounts.
  const legacyPassword = 'demo-short';
  await password.fill(legacyPassword); await submit.click();
  await expect(page.getByRole('alert')).toHaveText(locale === 'ko' ? '사용자 이름 또는 비밀번호를 확인해 주세요.' : 'Check your username or password.');
  expect(writes).toEqual([{ username: 'synthetic_user', password: legacyPassword }]);
  await expect(password).toHaveValue('');
  await expect(page.locator('[aria-invalid="true"]')).toHaveCount(0);
});

test('signup independently rejects short username and 11-character password before accepting the 12-character boundary', async ({ page }) => {
  await setup(page); const writes: unknown[] = [];
  await page.route('**/v2/web/auth/register', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 503, json: {} }); });
  await page.goto('/api-account?mode=register');
  const username = page.getByLabel('Username', { exact: true });
  const password = page.getByLabel('Password', { exact: true });
  const confirmation = page.getByLabel('Confirm password', { exact: true });
  const submit = page.getByRole('button', { name: 'Create account', exact: true });
  await acceptManualPolicy(page);
  await username.fill('ab'); await password.fill('Synthetic-strong-password!73'); await confirmation.fill('Synthetic-strong-password!73');
  await submit.click(); await expect(username).toHaveAccessibleDescription('Use 3–32 characters.');
  await expect(username).toBeFocused(); expect(writes).toEqual([]);
  await username.fill('abc'); await password.fill('Abcdefgh!12'); await confirmation.fill('Abcdefgh!12');
  await submit.click(); await expect(password).toHaveAccessibleDescription('Use 12–256 characters.');
  await expect(password).toBeFocused(); expect(writes).toEqual([]);
  await password.fill('Abcdefgh!123'); await confirmation.fill('Abcdefgh!123'); await submit.click();
  await expect(page.locator('#account-status')).toContainText('503');
  expect(writes).toEqual([{ username: 'abc', password: 'Abcdefgh!123', termsVersion: config.termsVersion, termsAccepted: true, adultConfirmed: true, quotaStorage: true, collectorProcessing: true }]);
});

test('password reset cannot submit without a password recovery code even with matching valid passwords', async ({ page }) => {
  await setup(page); const writes: unknown[] = [];
  await page.route('**/v2/web/auth/recover', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 401, json: {} }); });
  await page.goto('/api-account?mode=recover');
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  for (const label of ['New password', 'Confirm password']) await page.getByLabel(label, { exact: true }).fill('Synthetic-reset-password!73');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  const code = page.getByLabel('Password recovery code', { exact: true });
  await expect(code).toBeFocused(); await expect(code).toHaveAccessibleDescription('Enter this field.');
  expect(writes).toEqual([]);
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await expect(page.locator('[aria-invalid="true"], .field-error')).toHaveCount(0);
});

for (const path of ['/app', '/account']) for (const width of [320, 390, 1440]) for (const locale of ['en', 'ko'] as const) test(`V2 consumer entry, closed signup and recovery layout ${path}/${locale}/${width}`, async ({ page, browserName }) => {
  await setup(page); await page.setViewportSize({ width, height: 900 });
  const writes: string[] = [];
  page.on('request', request => { if (request.method() !== 'GET' && request.url().includes('/v2/web/')) writes.push(new URL(request.url()).pathname); });
  for (const mode of ['login', 'not-a-mode', 'register', 'recover'] as const) {
    await page.goto(`${path}${mode === 'login' ? '' : `?mode=${mode}`}`); await selectLanguage(page, locale);
    await expect(page.locator('.v2.auth')).toBeVisible();
    const heading = page.getByRole('heading', { level: 1 });
    await expect(heading).toHaveCount(1);
    await expect(heading).toHaveAccessibleName(mode === 'register' ? locale === 'ko' ? '아직 새 계정을 만들 수 없어요' : 'You can’t create a new account yet'
      : mode === 'recover' ? locale === 'ko' ? '복구 코드로 비밀번호를 바꿀게요' : 'Use a recovery code to change your password'
      : locale === 'ko' ? '사용자 이름과 비밀번호를 입력해 주세요' : 'Enter your username and password');
    await page.evaluate(async () => { await document.fonts.ready; });
    await expect(heading).toHaveCSS('font-family', /Noto Sans KR/);
    await expect(heading).toHaveCSS('color', 'rgb(25, 31, 40)');
    await expect(page.locator('.v2.auth')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(page.locator('.account-page, .site-header, .account-footer')).toHaveCount(0);
    const column = page.locator('main > .t-col');
    const box = await column.boundingBox();
    expect(box!.width).toBe(width <= 600 ? width - 40 : 400);
    expect(Math.abs(box!.x + box!.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    const cta = column.locator('.t-cta');
    await expect(cta).toHaveCSS('position', width <= 600 ? 'sticky' : 'static');
    if (mode === 'register') {
      await expect(column.locator('form, input, button')).toHaveCount(0);
      await expect(column.getByRole('link')).toHaveText(locale === 'ko' ? ['기존 계정으로 로그인', '사용량 예시 보기'] : ['Sign in to an existing account', 'View usage example']);
      await expect(column.getByRole('link').first()).toHaveAttribute('href', '/app');
      await expect(column.getByRole('link').last()).toHaveAttribute('href', '/#demo');
    } else {
      await expect(page.getByLabel(locale === 'ko' ? '사용자 이름' : 'Username', { exact: true })).toHaveAttribute('autocomplete', 'username');
      await expect(page.locator('main input:not([type="hidden"])')).toHaveCount(2);
      if (mode === 'recover') {
        await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '1');
        await expect(page.getByLabel(locale === 'ko' ? '복구 코드' : 'Password recovery code', { exact: true })).toHaveAttribute('autocomplete', 'off');
        const note = column.locator('.t-note');
        await expect(note).toHaveText(locale === 'ko' ? '이메일로는 재설정할 수 없어요.' : 'You can’t reset your password by email.');
        await expect(note).toHaveCSS('color', 'rgb(25, 31, 40)');
        await expect(note).toHaveCSS('background-color', 'rgb(247, 248, 250)');
      } else {
        await expect(page.getByLabel(locale === 'ko' ? '비밀번호' : 'Password', { exact: true })).toHaveAttribute('autocomplete', 'current-password');
        await expect(column.getByRole('link', { name: locale === 'ko' ? '가입 안내' : 'Signup information', exact: true })).toHaveAttribute('href', '/app?mode=register');
        await expect(column.getByRole('link', { name: locale === 'ko' ? '비밀번호 재설정' : 'Reset password', exact: true })).toHaveAttribute('href', '/app?mode=recover');
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-${path.slice(1)}-${mode}-${locale}-${width}.png`, fullPage: true });
  }
  expect(writes).toEqual([]);
});

for (const path of ['/app', '/account']) for (const legalReady of [false, true]) test(`consumer signup stays closed independently of legal readiness ${path}/${legalReady}`, async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, legalReady } }));
  const writes: unknown[] = [];
  await page.route('**/v2/web/auth/register', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 503, json: {} }); });
  await page.goto(`${path}?mode=register`);
  await expect(page.getByRole('heading', { name: 'You can’t create a new account yet', exact: true })).toBeVisible();
  await expect(page.locator('main form, main input, main button')).toHaveCount(0);
  await page.getByRole('link', { name: 'Sign in to an existing account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Signup information', exact: true }).click();
  await expect(page.locator('main form, main input')).toHaveCount(0); expect(writes).toEqual([]);
});

for (const path of ['/app', '/account']) test(`two-step recovery validates presence only, sends the original final body and never signs in ${path}`, async ({ page }) => {
  await setup(page); let sessionReads = 0; let attempts = 0; const writes: { path: string; body: unknown }[] = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/v2/web/session') sessionReads++;
    if (pathname.includes('/v2/web/auth/')) writes.push({ path: pathname, body: request.postDataJSON() });
  });
  await page.route('**/v2/web/auth/recover', route => ++attempts === 1 ? route.fulfill({ status: 401, json: { error: 'SENSITIVE_RAW_BODY' } }) : route.fulfill({ json: { reauthenticate: true } }));
  await page.goto(`${path}?mode=recover`);
  const username = ' unconfirmed+Name ', code = 'code-with-unconfirmed-format', password = 'Synthetic-new-password!73';
  const next = page.getByRole('button', { name: 'Next', exact: true });
  await next.click(); await expect(page.getByLabel('Username', { exact: true })).toBeFocused();
  await expect(page.getByLabel('Username', { exact: true })).toHaveAccessibleDescription('Enter your username.');
  await page.getByLabel('Username', { exact: true }).fill(username); await next.click();
  await expect(page.getByLabel('Password recovery code', { exact: true })).toBeFocused();
  expect(writes).toEqual([]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password recovery code', { exact: true }).fill(code); await next.click();
    await expect(page.getByRole('heading', { name: 'Create a new password', exact: true })).toBeFocused();
    await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2');
    expect(writes).toHaveLength(attempt);
    const newPassword = page.getByLabel('New password', { exact: true }), confirmation = page.getByLabel('Confirm password', { exact: true });
    await newPassword.fill('short'); await confirmation.fill('short');
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(newPassword).toBeFocused(); await expect(newPassword).toHaveAccessibleDescription('Use 12–256 characters.');
    await newPassword.fill(password); await confirmation.fill('Synthetic-mismatch!94');
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(confirmation).toBeFocused(); await expect(confirmation).toHaveAccessibleDescription('Passwords do not match. Enter the same password again.');
    expect(writes).toHaveLength(attempt);
    await confirmation.fill(password); await page.getByRole('button', { name: 'Change password', exact: true }).click();
    if (attempt === 0) {
      await expect(page.getByRole('alert')).toHaveText('Check your username or recovery code.'); await expect(page.getByRole('alert')).toBeFocused();
      await expect(page.getByLabel('Username', { exact: true })).toHaveValue('');
      await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('');
      await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);
      await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
    }
  }
  await expect(page.getByRole('heading', { name: 'Your password has been changed', exact: true })).toBeFocused();
  await expect(page.getByText('You aren’t signed in automatically. Sign in with your new password.', { exact: true })).toBeVisible();
  await expect(page.locator('main form, main input, .personal-usage, #security-settings')).toHaveCount(0);
  expect(sessionReads).toBe(1);
  expect(writes).toEqual(Array.from({ length: 2 }, () => ({ path: '/v2/web/auth/recover', body: { username, password, recoveryCode: code } })));
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
  await page.getByRole('link', { name: 'Sign in with your new password', exact: true }).click();
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
});

test('recovery back retains the draft in memory; cancel and reload clear it; lost-code help promises no recovery', async ({ page, browserName }) => {
  await setup(page); await page.setViewportSize({ width: 390, height: 844 }); const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
  await page.goto('/app?mode=recover');
  const lost = page.getByRole('link', { name: 'I lost my recovery code', exact: true });
  await lost.click(); await expect(lost).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#rc-lost')).toContainText('Don’t include passwords or recovery codes');
  await expect(page.locator('#rc-lost')).toHaveCSS('color', 'rgb(25, 31, 40)');
  await expect(page.locator('#rc-lost a')).toHaveAttribute('href', '/support');
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-lost-code-help-390.png`, fullPage: true });
  await page.getByLabel('Username', { exact: true }).fill('synthetic-draft');
  await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-code');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByLabel('New password', { exact: true }).fill('Synthetic-cleared-password!73');
  await page.getByRole('button', { name: 'Previous step', exact: true }).click();
  await expect(page.getByLabel('Username', { exact: true })).toHaveValue('synthetic-draft');
  await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('synthetic-code');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByLabel('New password', { exact: true })).toHaveValue('Synthetic-cleared-password!73');
  await page.reload(); await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('');
  await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-cancelled-code');
  await page.getByRole('link', { name: 'Back to sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Reset password', exact: true }).click();
  await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('');
  expect(writes).toEqual([]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
});

for (const mode of ['login', 'recover'] as const) test(`V2 password toggle and pending ${mode} keep inputs read-only, reject duplicates and focus failure`, async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page); let release!: () => void; let calls = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/v2/web/auth/${mode}`, async route => { calls++; await held; await route.fulfill({ status: 503, json: { error: 'SENSITIVE_RAW_BODY' } }); });
  await page.goto(`/app${mode === 'recover' ? '?mode=recover' : ''}`);
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  if (mode === 'recover') { await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-code'); await page.getByRole('button', { name: 'Next', exact: true }).click(); }
  const password = page.getByLabel(mode === 'recover' ? 'New password' : 'Password', { exact: true });
  await password.fill('Synthetic-password!73');
  await expect(password).toHaveAttribute('type', 'password');
  const show = page.getByRole('button', { name: mode === 'recover' ? 'New password Show' : 'Password Show', exact: true });
  await show.click(); await expect(password).toHaveAttribute('type', 'text'); await expect(password).toHaveValue('Synthetic-password!73');
  await page.getByRole('button', { name: mode === 'recover' ? 'New password Hide' : 'Password Hide', exact: true }).click(); await expect(password).toHaveAttribute('type', 'password');
  if (mode === 'recover') await page.getByLabel('Confirm password', { exact: true }).fill('Synthetic-password!73');
  await page.getByRole('button', { name: mode === 'recover' ? 'Change password' : 'Sign in', exact: true }).click();
  try {
    await expect(page.locator('#account-auth-form')).toHaveAttribute('aria-busy', 'true');
    const pending = page.getByRole('button', { name: mode === 'recover' ? 'Changing password…' : 'Signing in…', exact: true });
    await expect(pending).toBeDisabled();
    for (const input of await page.locator('main input:not([type="hidden"])').all()) await expect(input).toHaveJSProperty('readOnly', true);
    await expect(password).toHaveValue('');
    await password.press('Enter'); expect(calls).toBe(1);
    if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-${mode}-pending-390.png`, fullPage: true });
  } finally { release(); }
  await expect(page.getByRole('alert')).toBeFocused(); await expect(page.getByRole('alert')).toContainText('Please retry.');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
  await expect(page.locator('#account-auth-form')).toHaveAttribute('aria-busy', 'false');
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/auth-v2-${browserName}-${mode}-server-error-390.png`, fullPage: true });
});

test('a malformed recovery response cannot show completion or restore a session', async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/auth/recover', route => route.fulfill({ status: 200, json: { success: true, error: 'SENSITIVE_RAW_BODY' } }));
  await page.goto('/app?mode=recover');
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user');
  await page.getByLabel('Password recovery code', { exact: true }).fill('synthetic-code');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  for (const name of ['New password', 'Confirm password']) await page.getByLabel(name, { exact: true }).fill('Synthetic-password!73');
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
  await expect(page.getByRole('alert')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Your password has been changed', exact: true })).toHaveCount(0);
  await expect(page.locator('.personal-usage, #security-settings')).toHaveCount(0);
  await expect(page.getByLabel('Password recovery code', { exact: true })).toHaveValue('');
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY');
});

for (const locale of ['en', 'ko'] as const) test(`MFA rejects blank, short and six-character nonnumeric codes without requests/${locale}`, async ({ page }) => {
  await setup(page); const writes: { path: string; body: unknown }[] = [];
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname.includes('/v2/web/auth/')) writes.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() }); });
  await page.route('**/v2/web/auth/login', route => route.fulfill({ json: { mfaRequired: true, challenge: 'synthetic-challenge', expiresAt: '2099-01-01T00:00:00Z' } }));
  await page.route('**/v2/web/auth/mfa', route => route.fulfill({ status: 401, json: {} }));
  await page.goto('/account');
  await page.getByLabel('Username', { exact: true }).fill('synthetic_user'); await page.getByLabel('Password', { exact: true }).fill('Synthetic-password!73');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click(); await selectLanguage(page, locale);
  const submit = page.getByRole('button', { name: locale === 'ko' ? '인증' : 'Verify', exact: true });
  const code = page.getByLabel(locale === 'ko' ? '인증 앱 코드' : 'Authenticator code', { exact: true });
  for (const value of ['', '12345', '12a456']) {
    await code.fill(value); await submit.click();
    await expect(code).toBeFocused(); await expect(code).toHaveAttribute('aria-invalid', 'true');
    const message = !value ? locale === 'ko' ? '이 항목을 입력하세요.' : 'Enter this field.' : value.length < 6 ? locale === 'ko' ? '정확히 6자로 입력하세요.' : 'Use exactly 6 characters.' : locale === 'ko' ? '6자리 숫자 인증 코드를 입력하세요.' : 'Enter a 6-digit authenticator code.';
    await expect(code).toHaveAccessibleDescription(message); expect(writes).toHaveLength(1);
  }
  await code.fill('123456'); await submit.click();
  await expect(page.locator('#account-status')).toContainText('401');
  expect(writes[1]).toEqual({ path: '/v2/web/auth/mfa', body: { challenge: 'synthetic-challenge', code: '123456' } });
  await expect(code).toHaveValue('');
  await page.getByRole('button', { name: locale === 'ko' ? '인증 앱 분실 시 MFA 복구' : 'Lost authenticator? Use MFA recovery', exact: true }).click();
  const recovery = page.getByLabel(locale === 'ko' ? 'MFA 복구 코드' : 'MFA recovery code', { exact: true });
  await recovery.fill('x'.repeat(31)); await submit.click();
  await expect(recovery).toHaveAttribute('aria-invalid', 'true'); expect(writes).toHaveLength(2);
  await page.getByRole('button', { name: locale === 'ko' ? '인증 앱으로 인증' : 'Use authenticator instead', exact: true }).click();
  await expect(code).toHaveValue(''); await expect(page.locator('.field-error')).toHaveCount(0);
});

const syntheticEnrollment = { enrollmentToken: `11111111-1111-4111-8111-111111111111.${'a'.repeat(43)}`, otpauthUri: 'otpauth://totp/Allowmark%3Asynthetic?secret=JBSWY3DPEHPK3PXP&issuer=Allowmark', expiresAt: '2099-01-01T00:00:00.000Z', restricted: true };
const syntheticCodes = Array.from({ length: 10 }, (_, index) => `synthetic${index}`.padEnd(32, 'x'));
for (const width of [320, 1440]) test(`MFA setup requires recent authentication and a human confirmation before activation/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await setup(page, true);
  let recent = false; const confirmations: unknown[] = []; const external: string[] = [];
  await page.route('**/v2/web/auth/reauth', route => { recent = true; return route.fulfill({ status: 204 }); });
  await page.route('**/v2/web/security/totp/enroll', route => route.fulfill(recent ? { json: syntheticEnrollment } : { status: 403, json: { error: 'SENSITIVE_RAW_BODY' } }));
  await page.route('**/v2/web/security/totp/confirm', route => {
    const body = route.request().postDataJSON(); confirmations.push(body);
    return route.fulfill(body.code === '123456' ? { json: { recoveryCodes: syntheticCodes, reauthenticate: true } } : { status: 401, json: { error: 'SENSITIVE_RAW_BODY' } });
  });
  await page.goto('/app');
  const origin = new URL(page.url()).origin;
  page.on('request', request => { if (new URL(request.url()).origin !== origin) external.push(request.url()); });
  await page.getByRole('button', { name: 'Set up authenticator', exact: true }).click();
  await expect(page.getByText('Security change refused (403).', { exact: false })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Confirm your authenticator', exact: true })).toHaveCount(0);
  await page.getByLabel('Current password', { exact: true }).fill('Synthetic-current-password!73');
  await page.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Recent authentication confirmed');
  await page.getByRole('button', { name: 'Set up authenticator', exact: true }).click();
  await expect(page.getByText('Not activated yet.', { exact: false })).toBeVisible();
  await expect(page.locator('.account-enrollment')).toContainText('JBSWY3DPEHPK3PXP');
  await expect(page.getByText('MFA is enabled.', { exact: true })).toHaveCount(0);
  expect(confirmations).toEqual([]);
  await page.getByLabel('New authenticator code', { exact: true }).fill('654321');
  await page.getByRole('button', { name: 'Confirm and activate MFA', exact: true }).click();
  await expect(page.locator('#account-status')).toContainText('Request failed (401)');
  await expect(page.getByLabel('New authenticator code')).toHaveValue('');
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  const enrollment = await page.locator('.account-enrollment').boundingBox();
  const codeInput = await page.getByLabel('New authenticator code').boundingBox();
  expect(codeInput!.x - enrollment!.x).toBeGreaterThanOrEqual(16);
  expect(enrollment!.x + enrollment!.width - codeInput!.x - codeInput!.width).toBeGreaterThanOrEqual(16);
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/account-${browserName}-${width}-mfa-pending.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.getByLabel('New authenticator code').fill('123456'); await page.getByRole('button', { name: 'Confirm and activate MFA', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Save your one-time recovery codes now' })).toBeVisible();
  await expect(page.getByText('MFA recovery codes:', { exact: false })).toBeVisible();
  await expect(page.locator('body')).not.toContainText('JBSWY3DPEHPK3PXP');
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
  expect(confirmations).toEqual([{ enrollmentToken: syntheticEnrollment.enrollmentToken, code: '654321' }, { enrollmentToken: syntheticEnrollment.enrollmentToken, code: '123456' }]);
  await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeFocused();
  await expect(page.locator('body')).not.toContainText(syntheticCodes[0]);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY'); expect(external).toEqual([]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
});

test('lost-authenticator recovery uses only the restricted MFA grant, never password reset or automatic login', async ({ page }) => {
  await setup(page); const writes: { path: string; body: unknown }[] = [];
  const challenge = 'synthetic-login-challenge';
  page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/v2/web/')) writes.push({ path: new URL(request.url()).pathname, body: request.postDataJSON() }); });
  await page.route('**/v2/web/auth/login', route => route.fulfill({ json: { mfaRequired: true, challenge, expiresAt: syntheticEnrollment.expiresAt } }));
  await page.route('**/v2/web/auth/mfa/recover', route => route.fulfill({ json: syntheticEnrollment }));
  await page.route('**/v2/web/security/totp/confirm', route => route.fulfill({ json: { recoveryCodes: syntheticCodes, reauthenticate: true } }));
  await page.goto('/account'); await page.getByLabel('Username', { exact: true }).fill('synthetic_user'); await page.getByLabel('Password', { exact: true }).fill('Synthetic-current-password!73');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Lost authenticator? Use MFA recovery', exact: true }).click();
  await expect(page.getByText('Use an MFA recovery code, not a password recovery code.', { exact: false })).toBeVisible();
  await page.getByLabel('MFA recovery code', { exact: true }).fill(syntheticCodes[0]); await page.getByRole('button', { name: 'Verify', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Confirm your authenticator', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await page.getByLabel('New authenticator code').fill('123456'); await page.getByRole('button', { name: 'Confirm and activate MFA', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Save your one-time recovery codes now' })).toBeVisible();
  await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeVisible();
  expect(writes.map(write => write.path)).toEqual(['/v2/web/auth/login', '/v2/web/auth/mfa/recover', '/v2/web/security/totp/confirm']);
  expect(writes[1].body).toEqual({ challenge, recoveryCode: syntheticCodes[0] });
});

for (const kind of ['password', 'mfa'] as const) test(`${kind} recovery regeneration rejects missing recent proof, then displays codes once`, async ({ page }) => {
  await setup(page, true);
  await page.route('**/v2/web/security', route => route.fulfill({ json: { enabled: true, replacementRequired: false } }));
  let calls = 0;
  await page.route(`**/v2/web/${kind === 'password' ? 'auth' : 'security'}/recovery-codes`, route => ++calls === 1 ? route.fulfill({ status: 403, json: { error: 'SENSITIVE_RAW_BODY' } }) : route.fulfill({ json: { recoveryCodes: syntheticCodes } }));
  await page.goto('/app');
  const details = page.locator('details').filter({ has: page.getByText(kind === 'password' ? 'Regenerate password recovery codes' : 'Regenerate MFA recovery codes', { exact: true }) });
  await details.locator('summary').click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await details.getByRole('checkbox').check(); await details.getByRole('button', { name: kind === 'password' ? 'Issue new password recovery codes' : 'Issue new MFA recovery codes', exact: true }).click();
    if (attempt === 0) await expect(page.getByText('Security change refused (403).', { exact: false })).toBeVisible();
  }
  await expect(page.getByRole('heading', { name: 'Save your one-time recovery codes now' })).toBeVisible();
  await expect(page.getByText(kind === 'password' ? 'Password recovery codes:' : 'MFA recovery codes:', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'I have saved these codes', exact: true }).click();
  await expect(page.locator('body')).not.toContainText(syntheticCodes[0]);
  await expect(page.locator('body')).not.toContainText('SENSITIVE_RAW_BODY'); expect(calls).toBe(2);
});

test('MFA disable preserves operator refusal, then clears revoked account state only on success', async ({ page }) => {
  await setup(page, true); let calls = 0;
  await page.route('**/v2/web/security', route => route.fulfill({ json: { enabled: true, replacementRequired: false } }));
  await page.route('**/v2/web/security/totp/disable', route => ++calls === 1 ? route.fulfill({ status: 403, json: { error: 'operator_mfa_required' } }) : route.fulfill({ json: { reauthenticate: true } }));
  await page.goto('/app');
  const details = page.locator('details').filter({ has: page.getByText('Disable MFA', { exact: true }) }); await details.locator('summary').click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await details.getByRole('checkbox').check(); await details.getByRole('button', { name: 'Confirm disable MFA', exact: true }).click();
    if (attempt === 0) { await expect(page.getByText('Security change refused (403).', { exact: false })).toBeVisible(); await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible(); }
  }
  await expect(page.getByRole('heading', { name: 'Enter your username and password', exact: true })).toBeFocused();
  await expect(page.locator('#account-status')).toContainText('Sessions and machine credentials were revoked');
  await expect(page.getByRole('article')).toHaveCount(0); expect(calls).toBe(2);
});

test('closed custody retains existing connection deletion without an add or replacement form', async ({ page }) => {
  await setup(page, true);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { ...config, custodyReady: false } }));
  await page.route('**/v2/web/connections/synthetic-connection', route => route.fulfill({ status: 204 }));
  await page.goto('/api-account');
  const card = page.getByRole('article', { name: initial.label });
  await expect(card.getByRole('button', { name: 'Replace key', exact: true })).toBeDisabled();
  await expect(card.getByRole('button', { name: 'Check API now', exact: true })).toBeDisabled();
  await expect(page.locator('#add-connection')).toHaveCount(0);
  await card.getByRole('button', { name: 'Remove connection', exact: true }).click(); await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Confirm removal', exact: true }).click();
  await expect(card).toHaveCount(0); await expect(page.getByRole('heading', { name: 'API connections', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
});

for (const width of [320, 1440]) for (const locale of ['en', 'ko']) test(`public notices retain readable navigation without account requests ${locale}/${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 });
  await page.addInitScript(value => localStorage.setItem('quotadock.language', value), locale);
  const accountRequests: string[] = [];
  await page.route('**/v2/web/**', route => { accountRequests.push(route.request().url()); return route.fulfill({ status: 503 }); });
  for (const [path, en, ko] of [['terms', 'Terms of use', '이용약관'], ['privacy', 'Privacy policy', '개인정보처리방침'], ['support', 'Support and privacy requests', '지원 및 개인정보 요청']]) {
    await page.goto(`/${path}`);
    await expect(page.getByRole('heading', { level: 1, name: locale === 'ko' ? ko : en, exact: true })).toBeVisible();
    await page.evaluate(async () => { await document.fonts.ready; });
    await expect(page.getByRole('heading', { level: 1 })).toHaveCSS('font-family', /Pretendard Variable/);
    await expect(page.locator('.public-notices section p').first()).toHaveCSS('font-family', /Pretendard Variable/);
    if (path === 'support') {
      const contact = page.locator('.public-notices > p').filter({ has: page.getByRole('link', { name: 'mvtp-email@mvtp.cloud', exact: true }) });
      const instructions = page.getByText(locale === 'ko' ? '문의할 기능 이름·발생 시각·오류 설명을 적어 보내주세요.' : 'Include the affected feature, approximate time and an error description.', { exact: true });
      const warning = page.getByText(locale === 'ko' ? '비밀번호·API 키·인증 앱 비밀값·MFA 코드·복구 코드·원본 CLI 상태는 보내지 마세요. 공개 이슈에도 개인정보를 첨부하지 마세요.' : 'Never send passwords, API keys, authenticator secrets, MFA codes, recovery codes or raw CLI status. Public issues must not include personal information.', { exact: true });
      const policy = page.getByRole('region', { name: locale === 'ko' ? '서비스 정책 상태' : 'Service policy status', exact: true });
      await expect(contact.getByRole('link')).toHaveAttribute('href', 'mailto:mvtp-email@mvtp.cloud');
      for (const item of [contact, instructions, warning, policy]) await expect(item).toBeVisible();
      await expect(policy.getByRole('heading', { level: 2, name: locale === 'ko' ? '서비스 정책 상태' : 'Service policy status', exact: true })).toBeVisible();
      await expect(policy).toContainText(locale === 'ko' ? '정책 버전' : 'Policy version');
      await expect(page.locator('.public-notices .web-disclosure')).toHaveCount(1);
      await expect(page.locator('.public-notices > .web-disclosure')).toHaveCount(0);
      await expect(policy.locator('.web-disclosure')).toContainText(locale === 'ko' ? '아직 시행 전' : 'not yet effective');
      const blocks = await Promise.all([contact, instructions, warning, policy].map(item => item.boundingBox()));
      for (let index = 1; index < blocks.length; index++) expect(blocks[index]!.y).toBeGreaterThanOrEqual(blocks[index - 1]!.y + blocks[index - 1]!.height);
      await expect(page.locator('.public-notices section').last()).toHaveAccessibleName(locale === 'ko' ? '서비스 정책 상태' : 'Service policy status');
    }
    const contents = page.getByRole('navigation', { name: locale === 'ko' ? '이 페이지의 내용' : 'On this page', exact: true });
    await expect(contents).toBeVisible();
    const lastLink = contents.getByRole('link').last();
    const target = await lastLink.getAttribute('href');
    expect(target).toMatch(/^#notice-\d+$/);
    await lastLink.click();
    await expect(page.locator(target!)).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(accountRequests).toEqual([]);
    if (process.env.CAPTURE_WEB === '1') {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/public-${path}-${browserName}-${locale}-${width}.png`, fullPage: true });
    }
  }
});
