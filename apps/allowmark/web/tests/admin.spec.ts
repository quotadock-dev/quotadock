import { test, expect, type Page } from '@playwright/test';
import { selectLanguage } from './language-control';

// UI contract fixtures only; real database/cookie authorization is admin-beta.spec.ts.
test.use({ locale: 'en-US' });
const actor = { id: '10000000-0000-4000-8000-000000000001', username: 'synthetic_admin' };
const member = { id: '20000000-0000-4000-8000-000000000002', username: 'synthetic_member', createdAt: '2026-11-01T03:04:05Z', disabled: false, version: 1, mfaEnabled: true, connections: 1, sessions: 1, collectors: 0, tier: 'free', operator: null as null | { role: string; enabled: boolean; version: number } };
const connection = { id: '30000000-0000-4000-8000-000000000003', provider: 'openrouter', label: 'Synthetic workspace', keyConfigured: true, status: 'ready', version: 7, checkedAt: '2026-11-23T02:00:00Z', metricsState: 'available', lastError: null };
const family = { id: '40000000-0000-4000-8000-000000000004', expiresAt: '2026-12-01T03:04:05Z' };
const ticket = { id: '50000000-0000-4000-8000-000000000005', ownerId: member.id, assigneeId: actor.id, subject: 'Synthetic connection question', category: 'connections', status: 'open', createdAt: member.createdAt, updatedAt: member.createdAt };
const overview = { users: { total: 37, active: 35, suspended: 2 }, connections: { total: 61, byProvider: { openrouter: 29, gemini: 32 }, byStatus: { ready: 44, invalid_key: 3, unchecked: 14 } }, sessions: { active: 19, collectors: 4 }, tickets: { open: 7, waiting: 2, resolved: 31 }, readiness: { webEnabled: true, legalReady: false, custodyReady: false }, billing: { mode: 'not_enabled' } };
async function setup(page: Page, role = 'admin', explicitEnglish = true) {
  if (explicitEnglish) await page.addInitScript(() => {
    if (localStorage.getItem('quotadock.language') === null) localStorage.setItem('quotadock.language', 'en');
  });
  await page.route('**/v2/web/**', route => {
    const path = new URL(route.request().url()).pathname;
    const result = path.endsWith('/admin/session') ? { user: actor, role, reauthRequired: false }
      : path.endsWith('/admin/overview') ? overview
      : path.endsWith('/users/page') ? { users: [member], nextCursor: null }
      : path.endsWith(`/users/${member.id}`) ? { user: member, connections: [connection], sessions: [family], collectors: [], subscription: { tier: 'free', status: 'none', source: 'none', expiresAt: null } }
      : path.endsWith('/tickets/page') ? { tickets: [ticket], nextCursor: null }
      : path.endsWith(`/tickets/${ticket.id}`) ? { ticket, messages: [{ id: 1, message: '<img src=x onerror=alert(1)> plain text', staff: false, internal: false, createdAt: member.createdAt }] }
      : path.endsWith('/audit/page') ? { events: [{ id: '1', actorId: actor.id, targetId: member.id, action: 'restrict', reason: 'Synthetic security test', createdAt: member.createdAt }], nextCursor: null }
      : undefined;
    return result ? route.fulfill({ json: result }) : route.fulfill({ status: 503, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } });
  });
}
const capture = async (page: Page, name: string) => {
  if (process.env.CAPTURE_WEB === '1') await page.screenshot({ path: `/scratch/app/.amp/in/artifacts/admin-${name}.png`, fullPage: true });
};

test('admin defaults to Korean without valid storage and preserves explicit English or system preferences', async ({ page }) => {
  await setup(page, 'admin', false);
  await page.goto('/admin');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBeNull();
  await expect(page.locator('.language-menu button[aria-label="한국어"]')).toHaveAttribute('aria-pressed', 'true');
  await selectLanguage(page, 'en');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBe('en');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await expect(page.locator('.language-menu button[aria-label="English"]')).toHaveAttribute('aria-pressed', 'true');
  await selectLanguage(page, 'ko');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBe('ko');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  // System remains a supported stored preference, not an option in the language menu.
  await page.evaluate(() => localStorage.setItem('quotadock.language', 'system'));
  await page.reload();
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBe('system');
  await expect(page.locator('.language-menu button[aria-label="English"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.setItem('quotadock.language', 'unsupported'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  await page.evaluate(() => localStorage.removeItem('quotadock.language'));
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.lang').getByRole('button', { name: 'English', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBeNull();
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
});

test('blocked storage keeps the Korean admin default usable and explains temporary English selection', async ({ page }) => {
  await setup(page, 'admin', false);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  await selectLanguage(page, 'en');
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await expect(page.locator('#language-save-status')).toHaveAttribute('role', 'status');
  await expect(page.locator('#language-save-status')).toHaveText('Could not save your language. Your choice may reset on reload.');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

for (const width of [1440, 390]) test(`Korean default has separate actionable member panels and retains selection at ${width}`, async ({ page }) => {
  await setup(page, 'admin', false);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
  await page.emulateMedia({ colorScheme: width === 390 ? 'light' : 'dark' });
  const requests: URL[] = [];
  const writes: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/v2/web/admin/')) {
      if (request.method() === 'GET') requests.push(url);
      else writes.push(request.method() + ' ' + url.pathname);
    }
  });
  const detailReads = () => requests.filter(url => url.pathname.endsWith(`/users/${member.id}`)).length;
  const nav = page.getByRole('navigation', { name: '관리 메뉴', exact: true });
  await page.goto('/admin');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  await expect(nav.getByRole('button')).toHaveText(['운영 현황', '회원 관리', '운영자 관리', '로그인 기기', 'API 연결', '요금제·결제', '고객 문의', '관리 이력']);
  await expect(page.getByText('37', { exact: true })).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toHaveCSS('font-family', /Pretendard Variable/);
  await expect(page.locator('.admin-grid dd').first()).toHaveCSS('font-family', /Pretendard Variable/);
  await expect(page.locator('.admin-grid dd').first()).toHaveCSS('font-variant-numeric', 'tabular-nums');
  await capture(page, `default-overview-ko-${width}`);
  await nav.getByRole('button', { name: '회원 관리', exact: true }).click();
  await expect(page.getByText('검색 결과에서 회원을 선택하면 이 메뉴의 관리 항목을 볼 수 있습니다.', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '회원 상세', exact: true })).toHaveCount(0);
  await page.getByLabel('사용자 이름 또는 회원 ID 검색', { exact: true }).fill('synthetic');
  await page.getByRole('button', { name: '검색', exact: true }).click();
  await expect.poll(() => requests.filter(url => url.pathname.endsWith('/users/page') && url.searchParams.get('q') === 'synthetic').length).toBeGreaterThan(0);
  await page.getByRole('button', { name: member.username, exact: true }).click();
  const panel = page.getByRole('region', { name: '회원 상세', exact: true });
  const actions = [
    { view: '회원 관리', name: 'members', buttons: ['이용 제한'], dialog: '이용 제한' },
    { view: '운영자 관리', name: 'operators', buttons: ['권한 변경 검토'], dialog: '운영 권한 변경' },
    { view: '로그인 기기', name: 'devices', buttons: ['전체 세션 회수', '세션 계열 회수'], dialog: '전체 세션 회수' },
    { view: 'API 연결', name: 'connections', buttons: ['API 연결 삭제'], dialog: 'API 연결 삭제' },
  ];
  for (const state of actions) {
    await nav.getByRole('button', { name: state.view, exact: true }).click();
    await expect(page.getByRole('heading', { name: state.view, exact: true, level: 1 })).toBeVisible();
    await expect(nav.getByRole('button', { name: state.view, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByLabel('사용자 이름 또는 회원 ID 검색', { exact: true })).toHaveValue('synthetic');
    await expect(page.getByRole('region', { name: '회원 검색 결과', exact: true }).getByRole('button', { name: member.username, exact: true })).toBeVisible();
    await expect(panel.getByRole('heading', { name: member.username, exact: true })).toBeVisible();
    await expect(panel).toContainText(member.id);
    for (const action of actions.flatMap(item => item.buttons)) {
      if (state.buttons.includes(action)) await expect(panel.getByRole('button', { name: action, exact: true })).toBeVisible();
      else await expect(panel.getByRole('button', { name: action, exact: true })).toHaveCount(0);
    }
    if (state.name === 'operators') {
      await panel.getByLabel('운영 권한', { exact: true }).selectOption('manager');
      await panel.getByLabel('운영 접근 허용', { exact: true }).check();
    }
    if (state.name === 'devices') {
      await expect(panel).toContainText(family.id);
      await expect(panel.getByRole('heading', { name: '로그인 기록', exact: true })).toBeVisible();
      await expect(panel.getByRole('heading', { name: '수집기', exact: true })).toBeVisible();
    }
    if (state.name === 'connections') await expect(panel).toContainText(connection.label);
    else await expect(panel).not.toContainText(connection.label);
    expect(detailReads()).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await capture(page, `default-${state.name}-selected-ko-${width}`);
    await panel.getByRole('button', { name: state.buttons[0], exact: true }).click();
    const dialog = page.getByRole('dialog', { name: state.dialog, exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(member.username);
    await expect(dialog).toContainText(member.id);
    await dialog.getByRole('button', { name: '취소', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    if (state.name === 'devices') {
      await panel.getByRole('button', { name: '세션 계열 회수', exact: true }).click();
      const familyDialog = page.getByRole('dialog', { name: '세션 계열 회수', exact: true });
      await expect(familyDialog).toContainText(family.id);
      await familyDialog.getByRole('button', { name: '취소', exact: true }).click();
      await expect(familyDialog).toHaveCount(0);
    }
  }
  // Leaving the shared member workspace must not restore old details on return.
  await nav.getByRole('button', { name: '고객 문의', exact: true }).click();
  await expect(page.getByRole('heading', { name: '고객 문의', exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(member.id);
  await nav.getByRole('button', { name: 'API 연결', exact: true }).click();
  await expect(page.getByRole('region', { name: '회원 검색 결과', exact: true }).getByRole('button', { name: member.username, exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText('검색 결과에서 회원을 선택하면 이 메뉴의 관리 항목을 볼 수 있습니다.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'API 연결 삭제', exact: true })).toHaveCount(0);
  expect(detailReads()).toBe(1);
  expect(writes).toEqual([]);
});

test('Korean member views explain empty results and require selecting a member before showing actions', async ({ page }) => {
  await setup(page, 'admin', false);
  const requests: URL[] = [];
  await page.route('**/v2/web/admin/users/page?*', route => {
    requests.push(new URL(route.request().url()));
    return route.fulfill({ json: { users: [], nextCursor: null } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: '운영 현황', exact: true })).toBeVisible();
  for (const [index, name] of ['회원 관리', '운영자 관리', '로그인 기기', 'API 연결'].entries()) {
    await page.getByRole('navigation', { name: '관리 메뉴', exact: true }).getByRole('button', { name, exact: true }).click();
    await expect(page.getByRole('heading', { name, exact: true, level: 1 })).toBeVisible();
    const query = `empty-${index}`;
    await page.getByLabel('사용자 이름 또는 회원 ID 검색', { exact: true }).fill(query);
    await page.getByRole('button', { name: '검색', exact: true }).click();
    await expect.poll(() => requests.some(url => url.searchParams.get('q') === query)).toBe(true);
    await expect(page.getByText('조건에 맞는 회원이 없습니다.', { exact: true })).toBeVisible();
    await expect(page.getByText('검색 결과에서 회원을 선택하면 이 메뉴의 관리 항목을 볼 수 있습니다.', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: '회원 검색 결과', exact: true }).getByRole('button')).toHaveCount(0);
    await expect(page.getByRole('region', { name: '회원 상세', exact: true })).toHaveCount(0);
    for (const action of ['이용 제한', '권한 변경 검토', '전체 세션 회수', '세션 계열 회수', 'API 연결 삭제']) await expect(page.getByRole('button', { name: action, exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await capture(page, `default-empty-${index}-ko-390`);
  }
});

for (const role of ['manager', 'agent']) test(`Korean default navigation excludes unauthorized sections for ${role}`, async ({ page }) => {
  await setup(page, role, false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/admin');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('heading', { name: role === 'manager' ? '운영 현황' : '고객 문의', exact: true })).toBeVisible();
  const nav = page.getByRole('navigation', { name: '관리 메뉴', exact: true });
  await expect(nav.getByRole('button')).toHaveText(role === 'manager' ? ['운영 현황', '회원 관리', '로그인 기기', 'API 연결', '요금제·결제', '고객 문의'] : ['고객 문의']);
  for (const name of ['운영자 관리', '관리 이력']) await expect(nav.getByRole('button', { name, exact: true })).toHaveCount(0);
  if (role === 'agent') {
    await expect(page.getByText('내게 배정된 문의만 표시합니다.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: member.username, exact: true })).toHaveCount(0);
  }
});

test('administrator searches members, confirms versioned changes, pages and reads audit without secret access', async ({ page }) => {
  await setup(page); await page.setViewportSize({ width: 1440, height: 1000 }); await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/admin'); await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await expect(page.getByText('37', { exact: true })).toBeVisible(); await expect(page.getByText('Billing is not enabled.', { exact: false })).toBeVisible();
  await capture(page, 'overview-en-1440-dark');
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  await page.getByRole('button', { name: member.username, exact: true }).click();
  const panel = page.getByRole('region', { name: 'Member details', exact: true }); await expect(panel).toContainText(member.id);
  await page.getByRole('button', { name: 'API connections', exact: true }).click();
  await expect(panel).toContainText('Synthetic workspace');
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  const writes: unknown[] = [];
  await page.route(`**/v2/web/admin/users/${member.id}/status`, async route => { writes.push(route.request().postDataJSON()); await route.fulfill({ status: 204 }); });
  await panel.getByRole('button', { name: 'Restrict access', exact: true }).click();
  const dialog = page.getByRole('dialog'); await expect(dialog).toBeVisible();
  await dialog.getByLabel('Change reason', { exact: true }).fill('Synthetic restriction review');
  await dialog.getByRole('checkbox').check();
  await capture(page, 'confirmation-en-1440-dark');
  await page.route(`**/v2/web/admin/users/${member.id}`, route => route.fulfill({ json: { user: { ...member, disabled: true, version: 2 }, connections: [connection], sessions: [], collectors: [], subscription: { tier: 'free', status: 'none', source: 'none', expiresAt: null } } }));
  await dialog.getByRole('button', { name: 'Confirm change', exact: true }).click();
  await expect(dialog).toHaveCount(0); await expect(panel.getByRole('button', { name: 'Restore access', exact: true })).toBeVisible();
  expect(writes).toEqual([{ disabled: true, expectedVersion: 1, reason: 'Synthetic restriction review' }]);
  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'light' }); await selectLanguage(page, 'ko');
  await expect(page.getByRole('region', { name: '회원 상세', exact: true }).getByRole('button', { name: '이용 제한 해제', exact: true })).toBeVisible(); await capture(page, 'member-ko-390-light');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.getByRole('region', { name: '회원 검색 결과', exact: true }).evaluate(e => { e.scrollLeft = e.scrollWidth; const moved = e.scrollLeft > 0; e.scrollLeft = 0; return moved; })).toBe(true);
  await selectLanguage(page, 'en');
  await page.getByRole('button', { name: 'Audit log', exact: true }).click(); await expect(page.getByRole('table')).toContainText('Synthetic security test');
  expect(await page.getByRole('region', { name: 'Audit events', exact: true }).evaluate(e => { e.scrollLeft = e.scrollWidth; const moved = e.scrollLeft > 0; e.scrollLeft = 0; return moved; })).toBe(true);
  await capture(page, 'audit-en-390-light');
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key !== 'quotadock.language'))).toEqual([]);
});
test('manager sees member metadata but no management writes; agent has assigned support only and text is not HTML', async ({ page }) => {
  await setup(page, 'manager'); await page.goto('/admin');
  await page.getByRole('button', { name: 'Members', exact: true }).click(); await page.getByRole('button', { name: member.username, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Member details' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restrict access', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review permission change', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Operators', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Login devices', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Member details', exact: true })).toContainText(family.id);
  await expect(page.getByRole('button', { name: 'Revoke session family', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Revoke all sessions', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'API connections', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Member details', exact: true })).toContainText(connection.label);
  await expect(page.getByRole('button', { name: 'Remove API connection', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Audit log', exact: true })).toHaveCount(0);
  await setup(page, 'agent'); await page.goto('/admin'); await expect(page.getByRole('heading', { name: 'Support inbox', exact: true })).toBeVisible();
  for (const name of ['Overview', 'Members', 'Operators', 'Login devices', 'API connections', 'Audit log']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: ticket.subject, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Ticket details' })).toContainText('<img src=x onerror=alert(1)> plain text');
  await expect(page.locator('.admin-message img')).toHaveCount(0); await expect(page.getByRole('button', { name: 'Save ticket settings', exact: true })).toHaveCount(0);
  const messages: unknown[] = []; await page.route(`**/tickets/${ticket.id}/messages`, async route => { messages.push(route.request().postDataJSON()); await route.fulfill({ json: { ok: true } }); });
  await page.getByLabel('Reply or internal note', { exact: true }).fill('Synthetic internal note'); await page.getByLabel('Internal note (not shown to member)', { exact: true }).check();
  await page.getByRole('button', { name: 'Send message', exact: true }).click(); await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatchObject({ message: 'Synthetic internal note', internal: true });
  await capture(page, 'agent-support-en');
});
test('permission loss clears member information and raw errors; reauthentication gates all data', async ({ page }) => {
  await setup(page); await page.goto('/admin'); await page.getByRole('button', { name: 'Members', exact: true }).click();
  await page.getByRole('button', { name: member.username, exact: true }).click(); await expect(page.getByRole('region', { name: 'Member details' })).toBeVisible();
  await page.route('**/admin/session', route => route.fulfill({ status: 403, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } }));
  await page.route('**/admin/users/page?*', route => route.fulfill({ status: 403, json: { error: 'DO_NOT_RENDER_UPSTREAM_SECRET' } }));
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Administrator access required', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Member details' })).toHaveCount(0); await expect(page.locator('body')).not.toContainText(member.username); await expect(page.locator('body')).not.toContainText('DO_NOT_RENDER');
  await page.setViewportSize({ width: 320, height: 800 }); await selectLanguage(page, 'ko'); await capture(page, 'forbidden-ko-320');
  let sensitiveReads = 0;
  await page.route('**/admin/session', route => route.fulfill({ json: { user: actor, role: 'admin', reauthRequired: true } }));
  await page.route('**/admin/overview', route => { sensitiveReads++; return route.fulfill({ json: overview }); });
  await page.goto('/admin'); await expect(page.getByRole('heading', { name: '운영 권한 재확인', exact: true })).toBeVisible();
  expect(sensitiveReads).toBe(0); await capture(page, 'reauth-ko-320');
});

test('member cursor pages append unique rows and encoded searches replace earlier results', async ({ page }) => {
  await setup(page);
  const second = { ...member, id: '20000000-0000-4000-8000-000000000003', username: 'synthetic_second_page' };
  const match = { ...member, id: '20000000-0000-4000-8000-000000000004', username: 'synthetic_search_match' };
  const nextMatch = { ...member, id: '20000000-0000-4000-8000-000000000005', username: 'synthetic_search_next' };
  const cursor = '2026-11-01T03:04:05Z|member+/=';
  const query = 'needle+&/=?# 한';
  const requests: URL[] = [];
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>(resolve => { releaseSearch = resolve; });
  await page.route('**/v2/web/admin/users/page?*', async route => {
    const url = new URL(route.request().url()); requests.push(url);
    const searching = url.searchParams.has('q');
    const paging = url.searchParams.has('before');
    if (searching && !paging) await searchGate;
    await route.fulfill({ json: { users: [searching ? paging ? nextMatch : match : paging ? second : member], nextCursor: paging ? null : cursor } });
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  const results = page.getByRole('region', { name: 'Member results', exact: true });
  await expect(results.getByRole('button', { name: member.username, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Load next page', exact: true }).click();
  await expect(results.getByRole('button')).toHaveText([member.username, second.username]);
  await expect(results.getByRole('row')).toHaveCount(3);
  expect(requests[1].searchParams.get('before')).toBe(cursor);
  expect(requests[1].search).toContain('before=2026-11-01T03%3A04%3A05Z%7Cmember%2B%2F%3D');
  await expect(page.getByRole('button', { name: 'Load next page', exact: true })).toHaveCount(0);

  await page.getByLabel('Search username or user ID', { exact: true }).fill(query);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect.poll(() => requests.length).toBe(3);
  await expect(results.getByRole('button')).toHaveCount(0);
  expect(requests[2].searchParams.get('q')).toBe(query);
  expect(requests[2].searchParams.has('before')).toBe(false);
  expect(requests[2].search).toContain('q=needle%2B%26%2F%3D%3F%23+%ED%95%9C');
  releaseSearch();
  await expect(results.getByRole('button')).toHaveText([match.username]);
  await page.getByRole('button', { name: 'Load next page', exact: true }).click();
  await expect(results.getByRole('button')).toHaveText([match.username, nextMatch.username]);
  expect(requests).toHaveLength(4);
  expect(requests[3].searchParams.get('q')).toBe(query);
  expect(requests[3].searchParams.get('before')).toBe(cursor);
  expect(requests[3].search).toContain('q=needle%2B%26%2F%3D%3F%23+%ED%95%9C');
  expect(requests[3].search).toContain('before=2026-11-01T03%3A04%3A05Z%7Cmember%2B%2F%3D');
  await expect(results).not.toContainText(member.username);
  await expect(results).not.toContainText(second.username);
});

test('permission review identifies both states, keeps conflicts in the active dialog and restores Cancel focus', async ({ page }) => {
  await setup(page);
  const operator = { ...member, operator: { role: 'agent', enabled: true, version: 4 } };
  await page.route(`**/v2/web/admin/users/${member.id}`, route => route.fulfill({ json: { user: operator, connections: [], sessions: [], collectors: [], subscription: { tier: 'free', status: 'none', source: 'none', expiresAt: null } } }));
  const writes: unknown[] = [];
  await page.route(`**/v2/web/admin/operators/${member.id}`, async route => {
    expect(route.request().method()).toBe('PUT'); writes.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: 'SYNTHETIC_CONFLICT_BODY_DO_NOT_RENDER' } });
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Operators', exact: true }).click();
  await page.getByRole('button', { name: member.username, exact: true }).click();
  const panel = page.getByRole('region', { name: 'Member details', exact: true });
  await panel.getByLabel('Staff role', { exact: true }).selectOption('manager');
  await panel.getByLabel('Staff access enabled', { exact: true }).uncheck();
  const trigger = panel.getByRole('button', { name: 'Review permission change', exact: true });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Change operator permissions', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(member.id);
  await expect(dialog).toContainText(member.username);
  await expect(dialog).toContainText(/Current(?: role)?:\s*Support agent\s*\/\s*Enabled\s*→\s*Requested(?: role)?:\s*Manager\s*\/\s*Disabled/i);
  await dialog.getByLabel('Change reason', { exact: true }).fill('Synthetic permission conflict review');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Confirm change', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('The record changed or this action is protected. Reload before retrying.');
  await expect(dialog.getByLabel('Change reason', { exact: true })).toHaveValue('Synthetic permission conflict review');
  await capture(page, 'permission-conflict-en');
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_CONFLICT_BODY_DO_NOT_RENDER');
  expect(writes).toEqual([{ role: 'manager', enabled: false, expectedVersion: 4, reason: 'Synthetic permission conflict review' }]);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(writes).toHaveLength(1);
});

test('a pagination 401 invalidates a pending member mutation before it can read or restore details', async ({ page }) => {
  await setup(page);
  let releasePage!: () => void;
  const pageGate = new Promise<void>(resolve => { releasePage = resolve; });
  let releaseMutation!: () => void;
  const mutationGate = new Promise<void>(resolve => { releaseMutation = resolve; });
  let pagePending = false; let mutationPending = false; let detailReads = 0;
  await page.route('**/v2/web/admin/users/page?*', async route => {
    if (!new URL(route.request().url()).searchParams.has('before')) {
      await route.fulfill({ json: { users: [member], nextCursor: 'synthetic-next-cursor' } }); return;
    }
    pagePending = true; await pageGate;
    await route.fulfill({ status: 401, json: { error: 'SYNTHETIC_EXPIRED_BODY_DO_NOT_RENDER' } });
  });
  await page.route(`**/v2/web/admin/users/${member.id}`, route => {
    detailReads++;
    return route.fulfill({ json: { user: member, connections: [connection], sessions: [family], collectors: [], subscription: { tier: 'free', status: 'none', source: 'SYNTHETIC_PRIVATE_DETAIL_CANARY', expiresAt: null } } });
  });
  await page.route(`**/v2/web/admin/users/${member.id}/status`, async route => {
    mutationPending = true; await mutationGate; await route.fulfill({ status: 204 });
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  await page.getByRole('button', { name: member.username, exact: true }).click();
  const panel = page.getByRole('region', { name: 'Member details', exact: true });
  await expect(panel).toContainText('SYNTHETIC_PRIVATE_DETAIL_CANARY');
  await expect(panel).toContainText(member.id);
  expect(detailReads).toBe(1);
  await page.getByRole('button', { name: 'Load next page', exact: true }).click();
  await expect.poll(() => pagePending).toBe(true);
  await panel.getByRole('button', { name: 'Restrict access', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Change reason', { exact: true }).fill('Synthetic delayed mutation');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Confirm change', exact: true }).click();
  await expect.poll(() => mutationPending).toBe(true);
  await page.route('**/v2/web/admin/session', route => route.fulfill({ status: 401, json: { error: 'SYNTHETIC_EXPIRED_BODY_DO_NOT_RENDER' } }));
  releasePage();
  await expect(page.getByRole('heading', { name: 'Operator sign in', exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  const mutationResponse = page.waitForResponse(response => response.url().endsWith(`/users/${member.id}/status`) && response.request().method() === 'PUT');
  releaseMutation();
  await (await mutationResponse).finished();
  // Flush response processing and rendering, not a time-based sleep or private-state probe.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(detailReads).toBe(1);
  await expect(page.getByRole('heading', { name: 'Operator sign in', exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_PRIVATE_DETAIL_CANARY');
  await expect(page.locator('body')).not.toContainText(member.username);
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_EXPIRED_BODY_DO_NOT_RENDER');
  await expect(page.locator('body')).not.toContainText('Change saved.');
});

test('support retries an ambiguous POST with its key and recovers a saved-message refresh using GET only', async ({ page }) => {
  await setup(page, 'agent');
  const text = 'Synthetic reply retained until server acknowledgment';
  const writes: { message: string; internal: boolean; idempotencyKey: string }[] = [];
  let releaseSave!: () => void;
  const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  let detailReads = 0;
  await page.route(`**/v2/web/admin/tickets/${ticket.id}`, async route => {
    expect(route.request().method()).toBe('GET'); detailReads++;
    if (detailReads === 2) {
      await refreshGate;
      await route.fulfill({ status: 503, json: { error: 'SYNTHETIC_REFRESH_BODY_DO_NOT_RENDER' } }); return;
    }
    await route.fulfill({ json: { ticket, messages: [{ id: 1, message: 'Synthetic original conversation', staff: false, internal: false, createdAt: member.createdAt }, ...(detailReads > 2 ? [{ id: 2, message: text, staff: true, internal: true, createdAt: member.createdAt }] : [])] } });
  });
  await page.route(`**/v2/web/admin/tickets/${ticket.id}/messages`, async route => {
    expect(route.request().method()).toBe('POST'); writes.push(route.request().postDataJSON());
    if (writes.length === 1) { await route.abort('failed'); return; }
    await saveGate; await route.fulfill({ json: { ok: true } });
  });
  await page.goto('/admin');
  await page.getByRole('button', { name: ticket.subject, exact: true }).click();
  const panel = page.getByRole('region', { name: 'Ticket details', exact: true });
  const reply = panel.getByLabel('Reply or internal note', { exact: true });
  const internal = panel.getByLabel('Internal note (not shown to member)', { exact: true });
  const send = panel.getByRole('button', { name: 'Send message', exact: true });
  await reply.fill(text); await internal.check(); await send.click();
  await expect(page.getByRole('status')).toContainText('Request unavailable or invalid response. Reload to verify the current state.');
  await expect(reply).toHaveValue(text); await expect(internal).toBeChecked();
  await expect(send).toBeEnabled();
  expect(detailReads).toBe(1);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ message: text, internal: true });
  expect(writes[0].idempotencyKey).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);

  await send.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toEqual(writes[0]);
  await expect(reply).toHaveValue(text);
  await expect(internal).toBeChecked();
  releaseSave();
  await expect.poll(() => detailReads).toBe(2);
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Synthetic original conversation');
  await expect(reply).toBeVisible();
  releaseRefresh();
  await expect(page.getByRole('status')).toContainText('Message saved. Refresh failed');
  await expect(panel).toBeVisible(); await expect(reply).toBeVisible();
  await expect(reply).toHaveValue('');
  await capture(page, 'saved-message-refresh-error-en');
  await expect(internal).not.toBeChecked();
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_REFRESH_BODY_DO_NOT_RENDER');
  const reload = panel.getByRole('button', { name: 'Reload conversation', exact: true });
  await expect(reload).toBeEnabled(); await reload.click();
  await expect(panel.getByText(text, { exact: true })).toBeVisible();
  await expect(reply).toHaveValue('');
  expect(detailReads).toBe(3);
  expect(writes).toHaveLength(2);
});

test('auth invalidation also cancels a member reload already started after a successful mutation', async ({ page }) => {
  await setup(page);
  let releasePage!: () => void; const pageGate = new Promise<void>(resolve => { releasePage = resolve; });
  let releaseDetail!: () => void; const detailGate = new Promise<void>(resolve => { releaseDetail = resolve; });
  let settled!: () => void; const detailSettled = new Promise<void>(resolve => { settled = resolve; });
  let detailReads = 0;
  await page.route('**/admin/users/page?*', async route => {
    if (new URL(route.request().url()).searchParams.has('before')) { await pageGate; await route.fulfill({ status: 401 }); }
    else await route.fulfill({ json: { users: [member], nextCursor: 'next' } });
  });
  await page.route(`**/admin/users/${member.id}`, async route => {
    detailReads++;
    if (detailReads > 1) await detailGate;
    try { await route.fulfill({ json: { user: member, connections: [connection], sessions: [], collectors: [], subscription: { tier: 'free', status: 'free', source: 'SYNTHETIC_PENDING_RELOAD_CANARY', expiresAt: null } } }); }
    finally { if (detailReads > 1) settled(); }
  });
  await page.route(`**/admin/users/${member.id}/status`, route => route.fulfill({ status: 204 }));
  await page.goto('/admin'); await page.getByRole('button', { name: 'Members', exact: true }).click();
  await page.getByRole('button', { name: member.username, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Member details', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Member details', exact: true })).toContainText('SYNTHETIC_PENDING_RELOAD_CANARY');
  await page.getByRole('button', { name: 'Load next page', exact: true }).click();
  await page.getByRole('button', { name: 'Restrict access', exact: true }).click();
  const dialog = page.getByRole('dialog'); await dialog.getByLabel('Change reason').fill('Synthetic in-flight reload');
  await dialog.getByRole('checkbox').check(); await dialog.getByRole('button', { name: 'Confirm change', exact: true }).click();
  await expect.poll(() => detailReads).toBe(2);
  await page.route('**/admin/session', route => route.fulfill({ status: 401 }));
  const cancelled = page.waitForEvent('requestfailed', request => request.url().endsWith(`/admin/users/${member.id}`));
  releasePage(); await cancelled;
  await expect(page.getByRole('heading', { name: 'Operator sign in', exact: true })).toBeVisible();
  releaseDetail(); await detailSettled;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(detailReads).toBe(2); await expect(page.getByRole('region', { name: 'Member details', exact: true })).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText('SYNTHETIC_PENDING_RELOAD_CANARY'); await expect(page.locator('body')).not.toContainText('Change saved.');
});
