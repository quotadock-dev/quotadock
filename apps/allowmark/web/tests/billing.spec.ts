import { test, expect, type Page } from '@playwright/test';
import { selectLanguage } from './language-control';

// Browser UI contracts with synthetic route fixtures only. These do NOT verify
// Toss/PG, cookie authorization, persistence, refunds or real payment readiness.
// Run only through the parent's offline vm101 runner, never on the host.
test.use({ locale: 'en-US' });
const memberId = '20000000-0000-4000-8000-000000000002';
const actorId = '10000000-0000-4000-8000-000000000001';
const user = { id: memberId, username: 'synthetic_member' };
const member = { ...user, createdAt: '2026-01-01T00:00:00Z', disabled: false, version: 1, mfaEnabled: true, connections: 0, sessions: 0, collectors: 0, tier: 'free', operator: null };
const plans = [
  { tier: 'free', monthlyPrice: 0, annualPrice: 0, enabled: true, version: 1, accounts: 3, collectors: 1 },
  { tier: 'plus', monthlyPrice: 5000, annualPrice: 50000, enabled: true, version: 7, accounts: 10, collectors: 3 },
  { tier: 'pro', monthlyPrice: 10000, annualPrice: 100000, enabled: false, version: 4, accounts: 25, collectors: 5 },
];
const issued = { id: '30000000-0000-4000-8000-000000000003', tier: 'plus', status: 'issued', startsAt: null, expiresAt: null, source: 'signup_coupon' };
const active = { id: '40000000-0000-4000-8000-000000000004', tier: 'pro', status: 'active', startsAt: '2026-01-01T15:00:00Z', expiresAt: '2099-02-01T15:00:00Z', source: 'admin' };
const expired = { ...active, id: '50000000-0000-4000-8000-000000000005', expiresAt: '2026-02-01T15:00:00Z' };
const revoked = { ...active, id: '50000000-0000-4000-8000-000000000010', status: 'revoked' };
const apple = { ...active, id: '50000000-0000-4000-8000-000000000011', source: 'apple' };
const snapshot = { subscription: { tier: 'free', source: 'none', expiresAt: null }, plans, coupons: [issued, active, expired, revoked], activationAvailable: false };
const order = { id: '60000000-0000-4000-8000-000000000006', tier: 'plus', cycle: 'month', amount: 7100, currency: 'KRW', status: 'pending', createdAt: '2026-01-01T15:00:00Z', paidAt: null, expiresAt: null };
const paid = { ...order, id: '60000000-0000-4000-8000-000000000007', status: 'paid', paidAt: '2026-01-01T15:01:00Z', expiresAt: '2099-02-01T15:00:00Z' };
const testKey = 'test_ck_SyntheticOnly1234567890';
const checkoutKey = 'test_ck_OrderOnlyRandom_1234567890';
const customerKey = 'am_1234567890abcdef1234567890abcdef';
const overview = { users: { total: 1, active: 1, suspended: 0 }, connections: { total: 0, byProvider: {}, byStatus: {} }, sessions: { active: 0, collectors: 0 }, tickets: { open: 0, waiting: 0, resolved: 0 }, readiness: { webEnabled: true, legalReady: false, custodyReady: false }, billing: { mode: 'not_enabled' } };
type Options = { role?: string; self?: boolean; activation?: boolean; clientKey?: string | null };
async function setup(page: Page, options: Options = {}) {
  const reads: string[] = []; const writes: { path: string; body: Record<string, unknown> }[] = []; const scripts: string[] = [];
  await page.addInitScript(() => localStorage.setItem('quotadock.language', 'en'));
  page.on('request', request => { if (request.url().startsWith('https://js.tosspayments.com/')) scripts.push(request.url()); });
  await page.route('**/v2/web/**', route => {
    const path = new URL(route.request().url()).pathname.replace('/v2/web', '');
    if (route.request().method() !== 'GET') { writes.push({ path, body: route.request().postDataJSON() }); return route.fulfill({ status: 503, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } }); }
    reads.push(path);
    const result = path === '/config' ? { enabled: true, termsVersion: 'synthetic-v1', legalReady: true, custodyReady: false, providers: [] }
      : path === '/session' ? { user, consentRequired: false, termsVersion: 'synthetic-v1' }
      : path === '/connections' ? { connections: [] }
      : path === '/usage' ? { reports: [] }
      : path === '/security' ? { enabled: false, replacementRequired: false }
      : path === '/billing' ? { ...snapshot, activationAvailable: options.activation ?? false }
      : path === '/billing/payments' ? { mode: 'test', available: true, clientKey: options.clientKey ?? null, orders: [order, paid, { ...order, id: 'test_order_canceled', status: 'canceled' }, { ...order, id: 'test_order_failed', status: 'failed' }] }
      : path === '/admin/session' ? { user: { id: options.self ? memberId : actorId, username: 'synthetic_admin' }, role: options.role ?? 'admin', reauthRequired: false }
      : path === '/admin/overview' ? overview
      : path === '/admin/users/page' ? { users: [member], nextCursor: null }
      : path === `/admin/users/${memberId}` ? { user: member, connections: [], sessions: [], collectors: [], subscription: { tier: 'free', source: 'none', status: 'none', expiresAt: null } }
      : path === `/admin/users/${memberId}/benefits` ? { plans, grants: [active, expired, apple, revoked] }
      : path === '/admin/plans' ? { plans }
      : path === '/admin/payments/orders' ? { orders: [{ ...paid, userId: memberId }] }
      : path.startsWith('/admin/tickets/page') ? { tickets: [], nextCursor: null }
      : undefined;
    return result ? route.fulfill({ json: result }) : route.fulfill({ status: 503, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } });
  });
  return { reads, writes, scripts };
}
async function openBilling(page: Page) { await page.goto('/api-account'); await page.locator('.billing-panel > summary').click(); await expect(page.getByRole('heading', { name: 'Current plan', exact: true })).toBeVisible(); }
async function openPlans(page: Page) { await page.goto('/admin'); await page.locator('.admin-nav').getByRole('button', { name: 'Plans & billing', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Plan management', exact: true })).toBeVisible(); }
async function openMember(page: Page) { await page.goto('/admin'); await page.locator('.admin-nav').getByRole('button', { name: 'Members', exact: true }).click(); await page.getByRole('button', { name: user.username, exact: true }).click(); await expect(page.getByRole('region', { name: 'Member plan benefits', exact: true })).toBeVisible(); }

test('billing stays secondary and fetches only on disclosure; custody closure prevents coupon activation', async ({ page }) => {
  const calls = await setup(page);
  await page.goto('/api-account');
  const panel = page.locator('.billing-panel');
  await expect(panel).not.toHaveAttribute('open', '');
  await expect(panel.locator('summary')).toBeVisible();
  expect(calls.reads.filter(path => path.startsWith('/billing'))).toEqual([]);
  await panel.locator('summary').click();
  await expect(panel.getByText('Issued · not started', { exact: true })).toBeVisible();
  await expect(panel.getByText(/Activation is closed/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Review activation', exact: true })).toBeDisabled();
  await expect(panel.getByText(/one calendar month, once per account/)).toBeVisible();
  await expect(panel.getByText(/No automatic charge after expiry/)).toBeVisible();
  await expect(panel.getByText('10 API connections', { exact: true })).toBeVisible();
  await expect(panel.getByText('Collector capacity: 3 · not available yet', { exact: true })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Security settings', exact: true })).toHaveAttribute('href', '#security-settings');
  await expect(panel.getByText(/Signing in alone is not enough/)).toBeVisible();
  expect(calls.writes).toEqual([]);
  expect(calls.scripts).toEqual([]);
});

for (const width of [320, 390, 1440]) test(`EN/KO billing states and bounded controls remain readable at ${width}`, async ({ page }) => {
  const calls = await setup(page);
  await page.setViewportSize({ width, height: 1000 });
  await openBilling(page);
  const panel = page.locator('.billing-panel');
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(panel.locator(':scope > summary')).toHaveCSS('font-family', /Pretendard Variable/);
  await expect(panel.locator('.billing-total strong')).toHaveCSS('font-family', /Pretendard Variable/);
  await expect(panel.locator('.billing-total strong')).toHaveCSS('font-variant-numeric', 'proportional-nums');
  const expectCouponColumns = async () => {
    if (width < 1000) return;
    const columns = await panel.locator('.billing-coupon-records > li').evaluateAll(rows => rows.map(row => [row.children[1].getBoundingClientRect().x, row.children[2].getBoundingClientRect().x]));
    expect(columns).toHaveLength(4);
    for (const index of [0, 1]) expect(Math.max(...columns.map(row => row[index])) - Math.min(...columns.map(row => row[index]))).toBeLessThan(1);
  };
  await expect(panel.locator('.billing-status').getByText('Expired', { exact: true })).toBeVisible();
  await expect(panel.getByText('Revoked', { exact: true })).toBeVisible();
  await expect(panel.getByText('Canceled', { exact: true })).toBeVisible();
  await expect(panel.getByText('Pending · not confirmed', { exact: true })).toBeVisible();
  await expect(panel.getByText('Failed or approval withdrawn', { exact: true })).toBeVisible();
  await expect(panel.getByText(/02 Jan 2026, 00:00 KST/).first()).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
  await expectCouponColumns();
  if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `.amp/in/artifacts/billing-en-${width}.png` });
  const reads = calls.reads.filter(path => path.startsWith('/billing')).length;
  await selectLanguage(page, 'ko');
  await expect(panel.locator(':scope > summary')).toHaveText('요금제·쿠폰');
  await expect(panel.getByText('발급됨 · 시작 전', { exact: true })).toBeVisible();
  await expect(panel.getByText('만료됨', { exact: true })).toBeVisible();
  await expectCouponColumns();
  expect(calls.reads.filter(path => path.startsWith('/billing')).length).toBe(reads);
  expect(calls.writes).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const targets = await panel.locator('button:visible, summary:visible, .billing-choice:visible, .billing-period-options label:visible, .billing-check:visible').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height));
  expect(targets.every(height => height >= 44)).toBe(true);
  if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `.amp/in/artifacts/billing-ko-${width}.png` });
});

test('coupon activation requires explicit confirmation, localizes failure, and never displays raw errors', async ({ page }) => {
  const calls = await setup(page, { activation: true });
  await openBilling(page);
  await page.getByRole('button', { name: 'Review activation', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm coupon activation', exact: true });
  await expect(form).toContainText('The coupon period begins immediately');
  expect(calls.writes).toEqual([]);
  await form.getByRole('button', { name: 'Activate coupon', exact: true }).click();
  expect(calls.writes).toEqual([]);
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Activate coupon', exact: true }).click();
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('Request failed (503)');
  await expect(form).toBeVisible();
  expect(calls.writes).toEqual([{ path: `/billing/coupons/${issued.id}/redeem`, body: {} }]);
  await selectLanguage(page, 'ko');
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('요청 실패 (503)');
  expect(calls.writes).toHaveLength(1);
  await expect(page.locator('body')).not.toContainText('DO_NOT_RENDER_UPSTREAM_SECRET');
});

test('successful redemption renders the server snapshot instead of inventing an expiry', async ({ page }) => {
  await setup(page, { activation: true });
  await page.route(`**/billing/coupons/${issued.id}/redeem`, route => route.fulfill({ json: { ...snapshot, activationAvailable: true, coupons: [{ ...issued, status: 'active', startsAt: '2026-01-31T15:00:00Z', expiresAt: '2026-02-28T15:00:00Z' }] } }));
  await openBilling(page);
  await page.getByRole('button', { name: 'Review activation', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm coupon activation', exact: true });
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Activate coupon', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator('.billing-panel').getByText(/01 Mar 2026, 00:00 KST/)).toBeVisible();
});

for (const path of ['/account', '/app']) test(`consumer ${path} never mounts or fetches billing even at its old fragment`, async ({ page }) => {
  const calls = await setup(page, { activation: true, clientKey: testKey });
  await page.goto(`${path}#billing`);
  await expect(page.locator('.personal-usage')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Security settings', exact: true })).toBeVisible();
  await expect(page.locator('.billing-panel, #billing')).toHaveCount(0);
  await expect(page.locator('header').getByRole('link', { name: 'Plans', exact: true })).toHaveCount(0);
  expect(calls.reads.filter(path => path.startsWith('/billing') || path === '/connections')).toEqual([]);
  expect(calls.writes).toEqual([]);
  expect(calls.scripts).toEqual([]);
});

test('billing anchor and authenticated API header Plans reopen collapsed billing', async ({ page }) => {
  const path = '/api-account';
  const calls = await setup(page);
  await page.goto(`${path}#billing`);
  const panel = page.locator('#billing');
  const plansLink = page.locator('header').getByRole('link', { name: 'Plans', exact: true });
  await expect(panel).toHaveAttribute('open', '');
  await expect(panel.getByRole('heading', { name: 'Choose your plan', exact: true })).toBeVisible();
  await expect.poll(() => calls.reads.filter(path => path === '/billing').length).toBeGreaterThan(0);
  await panel.locator(':scope > summary').click();
  await expect(panel).not.toHaveAttribute('open', '');
  await expect(page).toHaveURL(new RegExp(`${path}#billing$`));
  await plansLink.click(); // Same fragment: no hashchange event to rely on.
  await expect(panel).toHaveAttribute('open', '');
  await expect(panel.getByRole('radio', { name: 'Plus', exact: true })).toBeChecked();
  await page.goto(path);
  await expect(panel).not.toHaveAttribute('open', '');
  await plansLink.click();
  await expect(panel).toHaveAttribute('open', '');
  await expect(page).toHaveURL(new RegExp(`${path}#billing$`));
  await expect(panel.getByRole('region', { name: 'Order review', exact: true })).toBeVisible();
  expect(calls.writes).toEqual([]);
  expect(calls.scripts).toEqual([]);
});

test('native plan and period radios support keyboard selection; unavailable plans never enable checkout', async ({ page }) => {
  const calls = await setup(page, { clientKey: testKey });
  await openBilling(page);
  const panel = page.locator('#billing');
  const plus = panel.getByRole('radio', { name: 'Plus', exact: true });
  const pro = panel.getByRole('radio', { name: 'Pro', exact: true });
  const review = panel.getByRole('region', { name: 'Order review', exact: true });
  await expect(panel.getByRole('combobox')).toHaveCount(0);
  await review.getByRole('checkbox').check();
  await plus.focus();
  await page.keyboard.press('ArrowRight');
  await expect(pro).toBeFocused();
  await expect(pro).toBeChecked();
  await expect(plus).not.toBeChecked();
  await expect(review.getByRole('checkbox')).not.toBeChecked();
  await expect(review.getByRole('checkbox')).toBeDisabled();
  await expect(review.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
  const month = panel.getByRole('radio', { name: 'One calendar month', exact: true });
  const year = panel.getByRole('radio', { name: 'One year', exact: true });
  await month.focus();
  await page.keyboard.press('ArrowRight');
  await expect(year).toBeChecked();
  await expect(year).toBeFocused();
  await expect(review.locator('.billing-total strong')).toHaveText('₩100,000');
  const reads = calls.reads.filter(path => path.startsWith('/billing')).length;
  await selectLanguage(page, 'ko');
  await expect(panel.getByRole('radio', { name: '프로', exact: true })).toBeChecked();
  await expect(panel.getByRole('radio', { name: '1년', exact: true })).toBeChecked();
  await expect(panel.getByRole('region', { name: '주문 요약', exact: true }).locator('.billing-total strong')).toHaveText('₩100,000');
  expect(calls.reads.filter(path => path.startsWith('/billing')).length).toBe(reads);
  expect(calls.writes).toEqual([]);
  expect(calls.scripts).toEqual([]);
});

for (const width of [320, 1440]) test(`plan and period selection matches exact review and synthetic checkout at ${width}px`, async ({ page }) => {
  await setup(page, { clientKey: testKey });
  await page.setViewportSize({ width, height: 1000 });
  await page.route('**/v2/web/billing', route => route.fulfill({ json: { ...snapshot, plans: plans.map(plan => ({ ...plan, enabled: true })) } }));
  const bodies: Record<string, unknown>[] = [];
  const amounts: Record<string, number> = { plus_month: 5000, plus_year: 50000, pro_month: 10000, pro_year: 100000 };
  await page.route('**/billing/orders', route => {
    const body = route.request().postDataJSON(); bodies.push(body);
    const origin = new URL(route.request().url()).origin;
    return route.fulfill({ json: { order: { ...order, id: `matrix_${body.tier}_${body.cycle}`, tier: body.tier, cycle: body.cycle, amount: amounts[`${body.tier}_${body.cycle}`], customerKey, clientKey: checkoutKey, name: 'Synthetic selected plan', successUrl: `${origin}/api-account?payment=success`, failUrl: `${origin}/api-account?payment=fail` } } });
  });
  await page.route('https://js.tosspayments.com/v2/standard', route => route.fulfill({ contentType: 'application/javascript', body: `window.TossPayments = () => ({payment: () => ({requestPayment: async options => { window.__selectedCheckout = options; throw new Error('Synthetic cancellation'); }})});` }));
  await openBilling(page);
  const panel = page.locator('#billing');
  const review = panel.getByRole('region', { name: 'Order review', exact: true });
  for (const [tier, cycle, total, period] of [
    ['plus', 'month', '₩5,000', 'One calendar month'], ['plus', 'year', '₩50,000', 'One year'],
    ['pro', 'month', '₩10,000', 'One calendar month'], ['pro', 'year', '₩100,000', 'One year'],
  ] as const) {
    await panel.getByRole('radio', { name: tier === 'plus' ? 'Plus' : 'Pro', exact: true }).check();
    await panel.getByRole('radio', { name: period, exact: true }).check();
    await expect(review.getByRole('checkbox')).not.toBeChecked();
    await expect(review.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
    await expect(review.locator('dd')).toHaveText([tier === 'plus' ? 'Plus' : 'Pro', period, 'One-time test card']);
    await expect(review.locator('.billing-total strong')).toHaveText(total);
    if (cycle === 'year') await expect(review).toContainText('Full annual payment, not a monthly charge.');
    await review.getByRole('checkbox').check();
    await review.getByRole('button', { name: 'Open test checkout', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __selectedCheckout?: { orderId: string } }).__selectedCheckout?.orderId)).toBe(`matrix_${tier}_${cycle}`);
    const checkout = await page.evaluate(() => (window as unknown as { __selectedCheckout: unknown }).__selectedCheckout);
    expect(checkout).toMatchObject({ method: 'CARD', orderId: `matrix_${tier}_${cycle}`, amount: { currency: 'KRW', value: amounts[`${tier}_${cycle}`] } });
    expect(bodies.at(-1)).toMatchObject({ tier, cycle });
    await expect(panel.getByRole('alert')).toContainText('No change is confirmed');
    await expect(panel).not.toContainText('Server-confirmed test payment');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(bodies).toHaveLength(4);
  expect(new Set(bodies.map(body => body.idempotencyKey)).size).toBe(4);
  if (process.env.CAPTURE_WEB === '1') await panel.screenshot({ path: `.amp/in/artifacts/billing-selected-pro-annual-en-${width}.png` });
});

for (const clientKey of [null, 'live_ck_SyntheticOnly12345', 'test_sk_SecretMustNeverLoad']) test(`checkout rejects missing or unsafe key ${clientKey?.slice(0, 7) ?? 'null'}`, async ({ page }) => {
  const calls = await setup(page, { clientKey });
  await openBilling(page);
  await expect(page.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
  expect(calls.scripts).toEqual([]);
  expect(calls.writes).toEqual([]);
  await expect(page.locator('body')).not.toContainText(clientKey ?? 'null_key_value');
});

test('uncertain checkout reuses its idempotency key; SDK loads only explicitly and uses server amount', async ({ page }) => {
  const calls = await setup(page, { clientKey: testKey });
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/billing/orders', route => {
    bodies.push(route.request().postDataJSON());
    const origin = new URL(route.request().url()).origin;
    return bodies.length === 1 ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { order: { ...order, customerKey, clientKey: checkoutKey, name: 'Synthetic server order name', successUrl: `${origin}/api-account?payment=success`, failUrl: `${origin}/api-account?payment=fail` } } });
  });
  await page.route('https://js.tosspayments.com/v2/standard', route => route.fulfill({ contentType: 'application/javascript', body: `window.TossPayments = key => ({payment: customer => ({requestPayment: async options => { window.__syntheticCheckout = {key, customer, options}; throw new Error('Synthetic SDK cancellation'); }})});` }));
  await openBilling(page);
  expect(calls.scripts).toEqual([]);
  await page.getByRole('checkbox', { name: 'I want to open a test card checkout for this plan and period.', exact: true }).check();
  await page.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('Request failed (503)');
  expect(calls.scripts).toEqual([]);
  await selectLanguage(page, 'ko');
  expect(bodies).toHaveLength(1);
  await selectLanguage(page, 'en');
  await page.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  const review = page.getByRole('region', { name: 'Order review', exact: true });
  await expect(review.getByRole('status').filter({ hasText: 'server order amount differs' })).toBeVisible();
  await expect(review.locator('.billing-total strong')).toHaveText('₩7,100');
  await expect(review.getByRole('checkbox')).not.toBeChecked();
  await expect(review.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
  expect(bodies).toHaveLength(2);
  expect(calls.scripts).toEqual([]);
  expect(bodies[1].idempotencyKey).toBe(bodies[0].idempotencyKey);
  expect(bodies[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  // The changed server quote survives locale changes without another write.
  await selectLanguage(page, 'ko');
  const koreanReview = page.getByRole('region', { name: '주문 요약', exact: true });
  await expect(koreanReview.locator('.billing-total strong')).toHaveText('₩7,100');
  await expect(page.getByRole('radio', { name: '플러스', exact: true })).toBeChecked();
  await expect(page.getByRole('radio', { name: '달력 한 달', exact: true })).toBeChecked();
  expect(bodies).toHaveLength(2);
  await koreanReview.getByRole('checkbox').check();
  await selectLanguage(page, 'en');
  await expect(review.getByRole('checkbox')).toBeChecked();
  await review.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('No change is confirmed');
  expect(bodies).toHaveLength(3);
  expect(bodies[2]).toEqual(bodies[0]);
  const sdkCall = await page.evaluate(() => (window as unknown as { __syntheticCheckout: { key: string; customer: unknown; options: unknown } }).__syntheticCheckout);
  expect(sdkCall.key).toBe(checkoutKey);
  expect(sdkCall.customer).toEqual({ customerKey });
  expect(sdkCall.options).toMatchObject({ method: 'CARD', amount: { currency: 'KRW', value: 7100 }, orderId: order.id, orderName: 'Synthetic server order name', successUrl: `${new URL(page.url()).origin}/api-account?payment=success`, failUrl: `${new URL(page.url()).origin}/api-account?payment=fail` });
  await expect(page.locator('.billing-panel')).not.toContainText('Server-confirmed test payment');
});

test('a revised server quote is rechecked before SDK loading; a settled order never reopens checkout', async ({ page }) => {
  const calls = await setup(page, { clientKey: testKey });
  const bodies: Record<string, unknown>[] = [];
  await page.route('**/billing/orders', route => {
    bodies.push(route.request().postDataJSON());
    const origin = new URL(route.request().url()).origin;
    return route.fulfill({ json: { order: bodies.length === 1
      ? { ...order, customerKey, clientKey: checkoutKey, name: 'Synthetic changed price', successUrl: `${origin}/api-account?payment=success`, failUrl: `${origin}/api-account?payment=fail` }
      : { ...order, status: 'paid', benefitStatus: 'deferred', paidAt: '2026-01-01T15:01:00Z' } } });
  });
  await openBilling(page);
  const review = page.getByRole('region', { name: 'Order review', exact: true });
  await review.getByRole('checkbox').check();
  await review.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  await expect(review.getByRole('status').filter({ hasText: 'server order amount differs' })).toBeVisible();
  await expect(review.locator('.billing-total strong')).toHaveText('₩7,100');
  await review.getByRole('checkbox').check();
  await review.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Server-confirmed test payment' })).toContainText('Not issued · eligibility pending');
  await expect(page.locator('.billing-meta dd').first()).toHaveText('Free');
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(calls.scripts).toEqual([]);
});

for (const bad of ['missing', 'legacy-route', 'consumer-route', 'cross-origin', 'secret-key', 'customer-key']) test(`checkout refuses ${bad} server metadata before loading any SDK`, async ({ page }) => {
  const calls = await setup(page, { clientKey: testKey });
  await page.route('**/billing/orders', route => {
    const origin = new URL(route.request().url()).origin;
    const checkout: Record<string, unknown> = { customerKey, clientKey: checkoutKey, name: 'Synthetic order', successUrl: `${origin}/api-account?payment=success`, failUrl: `${origin}/api-account?payment=fail` };
    if (bad === 'missing') delete checkout.customerKey;
    if (bad === 'legacy-route') checkout.successUrl = `${origin}/billing/success`;
    if (bad === 'consumer-route') checkout.successUrl = `${origin}/account?payment=success`;
    if (bad === 'cross-origin') checkout.failUrl = 'https://untrusted.invalid/account?payment=fail';
    if (bad === 'secret-key') checkout.clientKey = 'test_sk_SyntheticNotAClientKey';
    if (bad === 'customer-key') checkout.customerKey = 'email@example.invalid';
    return route.fulfill({ json: { order: { ...order, ...checkout } } });
  });
  await openBilling(page);
  await page.getByRole('checkbox', { name: 'I want to open a test card checkout for this plan and period.', exact: true }).check();
  await page.getByRole('button', { name: 'Open test checkout', exact: true }).click();
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('invalid response');
  expect(calls.scripts).toEqual([]);
  await expect(page.locator('.billing-panel')).not.toContainText('Server-confirmed test payment');
});

test('not-enabled mode cannot open checkout even with a syntactically safe test key', async ({ page }) => {
  const calls = await setup(page);
  await page.route('**/billing/payments', route => route.fulfill({ json: { mode: 'not_enabled', available: true, clientKey: testKey, orders: [] } }));
  await openBilling(page);
  await expect(page.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
  expect(calls.writes).toEqual([]);
  expect(calls.scripts).toEqual([]);
});

for (const path of ['/api-account', '/account', '/app']) test(`payment return at ${path} is scrubbed into API workspace, confirmed only by server, and not repeated`, async ({ page }) => {
  await setup(page);
  const confirms: unknown[] = [], navigations: string[] = [];
  page.on('request', request => { if (request.isNavigationRequest()) navigations.push(request.url()); });
  await page.route('**/billing/confirm', route => { confirms.push(route.request().postDataJSON()); return route.fulfill({ json: { order: { ...order, status: 'paid', paidAt: '2026-01-01T15:01:00Z' } } }); });
  await page.goto(`${path}?payment=success&paymentKey=syntheticPaymentKey&orderId=${order.id}&amount=7100&code=privateCode&message=privateMessage`);
  await expect(page).toHaveURL(/\/api-account$/);
  await expect(page.locator('.personal-usage')).toHaveCount(0);
  await expect(page.locator('.billing-panel')).toHaveAttribute('open', '');
  await expect(page.getByRole('status').filter({ hasText: 'Server-confirmed test payment' })).toBeVisible();
  expect(confirms).toEqual([{ paymentKey: 'syntheticPaymentKey', orderId: order.id, amount: 7100 }]);
  await selectLanguage(page, 'ko');
  await expect(page.getByRole('status').filter({ hasText: '서버에서 확인한 테스트 결제' })).toBeVisible();
  expect(confirms).toHaveLength(1);
  expect(navigations).toHaveLength(1);
  await expect(page.locator('body')).not.toContainText('privateMessage');
});

test('server confirmation failure remains unconfirmed and retries only by explicit action', async ({ page }) => {
  const calls = await setup(page);
  const confirms: unknown[] = [];
  await page.route('**/billing/confirm', route => { confirms.push(route.request().postDataJSON()); return route.fulfill({ status: 503, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } }); });
  await page.goto(`/api-account?payment=success&paymentKey=syntheticPaymentKey&orderId=${order.id}&amount=7100`);
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('Request failed (503)');
  await expect(page.getByRole('status').filter({ hasText: 'Payment is not confirmed.' })).toBeVisible();
  await expect(page.locator('.billing-meta dd').first()).toHaveText('Free');
  await selectLanguage(page, 'ko');
  expect(confirms).toHaveLength(1);
  await page.getByRole('button', { name: '서버 승인 다시 확인', exact: true }).click();
  await expect.poll(() => confirms.length).toBe(2);
  expect(confirms[1]).toEqual(confirms[0]);
  expect(calls.scripts).toEqual([]);
  await expect(page.locator('body')).not.toContainText('DO_NOT_RENDER_UPSTREAM_SECRET');
  await expect(page).toHaveURL(/\/api-account$/);
});

test('failed and forged returns are unconfirmed, with no benefits granted from the query', async ({ page }) => {
  const calls = await setup(page);
  await page.goto('/api-account?payment=fail&paymentKey=secret&orderId=unknown&amount=7100&code=SECRET&message=SECRET');
  await expect(page).toHaveURL(/\/api-account$/);
  await expect(page.getByRole('status').filter({ hasText: 'Payment is not confirmed.' })).toBeVisible();
  expect(calls.writes).toEqual([]);
  await page.goto('/api-account?payment=success&paymentKey=syntheticPaymentKey&orderId=test_order_0001&amount=-1');
  await expect(page.locator('.billing-panel').getByRole('alert')).toContainText('No change is confirmed');
  await expect(page.getByRole('status').filter({ hasText: 'Payment is not confirmed.' })).toBeVisible();
  expect(calls.writes).toEqual([]);
});

test('billing read failure and malformed fixed limits are visible, with independent order recovery', async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/billing', route => route.fulfill({ json: { ...snapshot, plans: plans.map(plan => plan.tier === 'plus' ? { ...plan, accounts: 99 } : plan) } }));
  await openBilling(page);
  await expect(page.getByRole('region', { name: 'Current plan overview', exact: true }).getByRole('alert')).toContainText('invalid response');
  await expect(page.getByText('Pending · not confirmed', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open test checkout', exact: true })).toBeDisabled();
});

test('manager can read plans, payments and benefits but has no mutation controls', async ({ page }) => {
  const calls = await setup(page, { role: 'manager' });
  await openPlans(page);
  const view = page.locator('.billing-admin');
  await expect(view.getByText(/Read-only access/)).toBeVisible();
  await expect(view.getByText(/Fixed API connection limits: Free 3, Plus 10, Pro 25/)).toBeVisible();
  await expect(view.locator('form')).toHaveCount(0);
  await expect(view.getByText('Paid', { exact: true })).toBeVisible();
  await openMember(page);
  const benefits = page.getByRole('region', { name: 'Member plan benefits', exact: true });
  await expect(benefits.getByText(/Read-only\./)).toBeVisible();
  await expect(benefits.getByText('Apple · managed separately', { exact: true })).toBeVisible();
  await expect(benefits.getByRole('button', { name: /Review/ })).toHaveCount(0);
  expect(calls.writes).toEqual([]);
});

test('admin plan and order loading failures are independent', async ({ page }) => {
  await setup(page);
  await page.route('**/admin/payments/orders', route => route.fulfill({ status: 503, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } }));
  await openPlans(page);
  await expect(page.getByRole('region', { name: 'Plan management', exact: true }).getByRole('region', { name: 'Plus plan', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Test payment orders', exact: true }).getByRole('alert')).toContainText('Request failed (503)');
  await expect(page.locator('body')).not.toContainText('DO_NOT_RENDER_UPSTREAM_SECRET');
});

test('admin edits integer prices with expectedVersion and confirmation; failed refresh is not success', async ({ page }) => {
  await setup(page);
  const writes: unknown[] = []; let written = false;
  await page.route('**/admin/plans', route => written ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { plans } }));
  await page.route('**/admin/plans/plus', route => { writes.push(route.request().postDataJSON()); written = true; return route.fulfill({ json: { plans } }); });
  await openPlans(page);
  const plan = page.getByRole('region', { name: 'Plus plan', exact: true });
  await plan.locator('summary').click();
  await plan.getByLabel('Monthly price (KRW)', { exact: true }).fill('5000.5');
  await plan.getByLabel('Change reason', { exact: true }).fill('Synthetic price review');
  await plan.getByRole('checkbox', { name: 'I confirm these prices and availability for this tier.', exact: true }).check();
  await expect(plan.getByRole('button', { name: 'Save plan', exact: true })).toBeDisabled();
  await plan.getByLabel('Monthly price (KRW)', { exact: true }).fill('6000');
  await plan.getByRole('button', { name: 'Save plan', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Plan management', exact: true }).getByRole('alert')).toContainText('No change is confirmed');
  expect(writes).toEqual([{ monthlyPrice: 6000, annualPrice: 50000, enabled: true, expectedVersion: 7, reason: 'Synthetic price review' }]);
  await expect(page.getByText('Server plans reloaded after saving.', { exact: true })).toHaveCount(0);
});

test('uncertain benefit grant retries with the same key and only succeeds after reload', async ({ page }) => {
  await setup(page);
  const writes: Record<string, unknown>[] = []; let granted = false;
  await page.route(`**/admin/users/${memberId}/benefits`, route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { plans, grants: granted ? [active] : [] } });
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) return route.fulfill({ status: 503, json: {} });
    granted = true; return route.fulfill({ json: { plans, grants: [active] } });
  });
  await openMember(page);
  await page.getByRole('button', { name: 'Review benefit grant', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm benefit change', exact: true });
  await expect(form).toContainText(memberId);
  await form.getByLabel('Benefit plan', { exact: true }).selectOption('pro');
  await form.getByLabel('Calendar months (1–12)', { exact: true }).fill('13');
  await form.getByLabel('Benefit change reason', { exact: true }).fill('Synthetic grant review');
  await form.getByRole('checkbox').check();
  await expect(form.getByRole('button', { name: 'Confirm grant', exact: true })).toBeDisabled();
  await form.getByLabel('Calendar months (1–12)', { exact: true }).fill('1');
  await form.getByRole('button', { name: 'Confirm grant', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Member plan benefits', exact: true }).getByRole('alert')).toContainText('Request failed (503)');
  await selectLanguage(page, 'ko');
  await expect(form).toHaveCount(0); // Its accessible name follows locale, not a remount.
  if (process.env.CAPTURE_WEB === '1') await page.locator('.billing-admin').screenshot({ path: '.amp/in/artifacts/admin-benefit-ko-retry.png' });
  const koreanForm = page.getByRole('form', { name: '혜택 변경 확인', exact: true });
  await expect(koreanForm.getByLabel('지급 요금제', { exact: true })).toHaveValue('pro');
  await expect(koreanForm.getByLabel('혜택 변경 사유', { exact: true })).toHaveValue('Synthetic grant review');
  expect(writes).toHaveLength(1);
  await koreanForm.getByRole('button', { name: '지급 확인', exact: true }).click();
  await expect(koreanForm).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
  expect(writes[1]).toMatchObject({ tier: 'pro', months: 1, reason: 'Synthetic grant review' });
  await expect(page.getByRole('region', { name: '회원 요금제 혜택', exact: true }).getByText('이용 중', { exact: true })).toBeVisible();
});

for (const benefitStatus of ['deferred', 'unsupported'] as const) test(`paid order does not imply an activated benefit: ${benefitStatus}`, async ({ page }) => {
  await setup(page);
  await page.setViewportSize({ width: 320, height: 1000 });
  await page.route('**/v2/web/billing', route => route.fulfill({ json: { ...snapshot, coupons: [] } }));
  await page.route('**/billing/payments', route => route.fulfill({ json: { mode: 'test', available: false, clientKey: null, orders: [{ ...paid, benefitStatus }] } }));
  await openBilling(page);
  const payments = page.getByRole('region', { name: 'Previous orders', exact: true });
  await expect(payments.getByText('Paid', { exact: true })).toBeVisible();
  await expect(payments.getByText(benefitStatus === 'deferred' ? 'Benefit record: Not issued · eligibility pending' : 'Benefit record: Not issued · unsupported payment method', { exact: true })).toBeVisible();
  await expect(page.locator('.billing-meta')).toContainText('Free');
  await selectLanguage(page, 'ko');
  const koreanPayments = page.getByRole('region', { name: '이전 주문', exact: true });
  await expect(koreanPayments.getByText('결제 완료', { exact: true })).toBeVisible();
  await expect(koreanPayments.getByText(benefitStatus === 'deferred' ? '혜택 지급 기록: 미지급 · 이용 조건 확인 대기' : '혜택 지급 기록: 미지급 · 지원하지 않는 결제수단', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  if (process.env.CAPTURE_WEB === '1') await koreanPayments.screenshot({ path: `.amp/in/artifacts/payment-benefit-${benefitStatus}-ko-320.png` });
  await page.route('**/admin/payments/orders', route => route.fulfill({ json: { orders: [{ ...paid, userId: memberId, benefitStatus }] } }));
  await openPlans(page);
  await selectLanguage(page, 'ko');
  await expect(page.getByRole('region', { name: '테스트 결제 주문', exact: true })).toContainText(benefitStatus === 'deferred' ? '미지급 · 이용 조건 확인 대기' : '미지급 · 지원하지 않는 결제수단');
});

test('self grant and Apple revocation are absent; ordinary revocation requires reason and preserves retry key', async ({ page }) => {
  await setup(page, { self: true });
  const writes: Record<string, unknown>[] = [];
  await page.route(`**/admin/users/${memberId}/benefits/${active.id}/revoke`, route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 503, json: {} }); });
  await openMember(page);
  const panel = page.getByRole('region', { name: 'Member plan benefits', exact: true });
  await expect(panel.getByText('You cannot grant benefits to yourself.', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Review benefit grant', exact: true })).toHaveCount(0);
  const appleRow = panel.locator('li').filter({ hasText: 'Apple · managed separately' });
  await expect(appleRow.getByRole('button')).toHaveCount(0);
  await panel.getByRole('button', { name: 'Review revocation', exact: true }).click();
  const form = panel.getByRole('form', { name: 'Confirm benefit change', exact: true });
  await form.getByLabel('Benefit change reason', { exact: true }).fill('Synthetic revoke reason');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Confirm revocation', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Request failed (503)');
  await form.getByRole('button', { name: 'Confirm revocation', exact: true }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
});

test('full refund preserves its key after failed refresh and never reports premature success', async ({ page }) => {
  await setup(page);
  const writes: Record<string, unknown>[] = []; let canceled = false; let failReload = true;
  await page.route('**/admin/payments/orders', route => canceled && failReload ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { orders: [{ ...paid, userId: memberId, status: canceled ? 'canceled' : 'paid', cancellationType: canceled ? 'full' : null }] } }));
  await page.route(`**/admin/payments/orders/${paid.id}/cancel`, route => { writes.push(route.request().postDataJSON()); canceled = true; return route.fulfill({ json: { order: { ...paid, status: 'canceled', cancellationType: 'full' } } }); });
  await openPlans(page);
  await page.getByRole('button', { name: 'Review full refund', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm full refund', exact: true });
  await expect(form).toContainText(memberId);
  await expect(form).toContainText(paid.id);
  await form.getByLabel('Refund reason (3–200 characters)', { exact: true }).fill('Synthetic refund reason');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Confirm full refund', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Test payment orders', exact: true }).getByRole('alert')).toContainText('No change is confirmed');
  await expect(form).toBeVisible();
  await expect(page.getByText('Canceled status confirmed by server reload.', { exact: true })).toHaveCount(0);
  failReload = false;
  await form.getByRole('button', { name: 'Confirm full refund', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByText('Canceled status confirmed by server reload.', { exact: true })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1].idempotencyKey).toBe(writes[0].idempotencyKey);
  expect(Object.keys(writes[0]).sort()).toEqual(['idempotencyKey', 'reason']);
});

for (const status of ['pending', 'failed', 'partial'] as const) test(`admin can review provider recovery for local ${status} without submitting a guessed amount`, async ({ page, browserName }) => {
  await setup(page); await page.setViewportSize({ width: 320, height: 1000 });
  const writes: Record<string, unknown>[] = []; let canceled = false;
  await page.route('**/admin/payments/orders', route => route.fulfill({ json: { orders: [{ ...paid, userId: memberId, status: canceled ? 'canceled' : status === 'partial' ? 'canceled' : status, cancellationType: canceled ? 'full' : status === 'partial' ? 'partial' : null }] } }));
  await page.route(`**/admin/payments/orders/${paid.id}/cancel`, route => { writes.push(route.request().postDataJSON()); canceled = true; return route.fulfill({ json: { order: { ...paid, status: 'canceled', cancellationType: 'full' } } }); });
  await openPlans(page);
  await page.getByRole('button', { name: status === 'partial' ? 'Review remaining refund' : 'Review payment recovery', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm full refund', exact: true });
  await expect(form).toContainText('Original order amount');
  await expect(form).toContainText('may differ from the original amount after a partial refund');
  await form.getByLabel('Refund reason (3–200 characters)', { exact: true }).fill('Synthetic recovery review');
  await form.getByRole('checkbox').check();
  if (process.env.CAPTURE_WEB && status === 'partial') await form.screenshot({ path: `.amp/in/artifacts/admin-${browserName}-remaining-refund-320.png` });
  await form.getByRole('button', { name: 'Confirm full refund', exact: true }).click();
  await expect(page.getByText('Canceled status confirmed by server reload.', { exact: true })).toBeVisible();
  expect(writes).toHaveLength(1); expect(Object.keys(writes[0]).sort()).toEqual(['idempotencyKey', 'reason']);
  await expect(page.getByRole('button', { name: /Review .*refund|Review payment recovery/ })).toHaveCount(0);
});

test('refund 409 requires explicit review and a new intent while retaining the reason', async ({ page }) => {
  await setup(page); const writes: Record<string, unknown>[] = [];
  await page.route(`**/admin/payments/orders/${paid.id}/cancel`, route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status: 409, json: { error: 'payment_cancel_rejected' } }); });
  await openPlans(page); await page.getByRole('button', { name: 'Review full refund', exact: true }).click();
  const form = page.getByRole('form', { name: 'Confirm full refund', exact: true });
  const reason = form.getByLabel('Refund reason (3–200 characters)', { exact: true });
  await reason.fill('Synthetic reviewed retry'); await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Confirm full refund', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('409');
  await expect(form.getByRole('checkbox')).not.toBeChecked();
  await expect(form.getByRole('button', { name: 'Confirm full refund', exact: true })).toBeDisabled();
  await expect(reason).toHaveValue('Synthetic reviewed retry');
  await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Confirm full refund', exact: true }).click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1].idempotencyKey).not.toBe(writes[0].idempotencyKey);
  expect(writes[1].reason).toBe(writes[0].reason);
});

test('401 billing read returns to parent authentication without exposing the stale coupon', async ({ page }) => {
  await setup(page);
  await page.route('**/v2/web/billing', route => route.fulfill({ status: 401, json: {} }));
  await page.goto('/api-account');
  await page.locator('.billing-panel > summary').click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.locator('.billing-panel')).toHaveCount(0);
});

test('403 recent-authentication denial keeps the confirmation and supports retry after authentication', async ({ page }) => {
  const calls = await setup(page, { activation: true });
  let attempts = 0;
  await page.route(`**/billing/coupons/${issued.id}/redeem`, route => {
    attempts++;
    return attempts === 1 ? route.fulfill({ status: 403, json: {} })
      : route.fulfill({ json: { ...snapshot, activationAvailable: true, coupons: [{ ...issued, status: 'active', startsAt: '2026-01-31T15:00:00Z', expiresAt: '2099-02-28T15:00:00Z' }] } });
  });
  await page.route('**/v2/web/auth/reauth', route => route.fulfill({ status: 204 }));
  await openBilling(page);
  const panel = page.locator('.billing-panel');
  await panel.getByRole('button', { name: 'Review activation', exact: true }).click();
  const form = panel.getByRole('form', { name: 'Confirm coupon activation', exact: true });
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Activate coupon', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Request failed (403)');
  await expect.poll(() => calls.reads.filter(path => path === '/session').length).toBe(2);
  await expect(form.getByRole('checkbox')).toBeChecked();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
  const security = page.getByRole('group', { name: 'Confirm recent authentication', exact: true });
  await security.getByLabel('Current password', { exact: true }).fill('Synthetic-only-passphrase!');
  await security.getByRole('button', { name: 'Authenticate again', exact: true }).click();
  await expect(page.getByText('Recent authentication confirmed.', { exact: true })).toBeVisible();
  await form.getByRole('button', { name: 'Activate coupon', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(panel.getByText('Active', { exact: true })).toBeVisible();
  expect(attempts).toBe(2);
});
