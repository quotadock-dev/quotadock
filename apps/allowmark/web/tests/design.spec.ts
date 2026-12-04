import { test, expect, type Locator, type Page } from '@playwright/test';
import type { UsageReport } from '../src/usage';
import { selectLanguage } from './language-control';

// Synthetic account only. Run through the existing isolated browser wrapper, not on the host.
test.use({ locale: 'en-US' });
test.setTimeout(60_000);
const oldReceipt = '2026-01-02T03:04:05.000Z';
const raw = (version = '0.172.0') => `>_ OpenAI Codex (v${version})\nModel provider: openai\nAccount: synthetic-private@example.invalid (Pro 200)\nDirectory: /synthetic/private\n5h limit: 23% left (resets 10:32 on 24 Nov)\nWeekly limit: 87% left\n`;
function saved(provider: 'codex' | 'claude' = 'codex', receivedAt = new Date().toISOString()): UsageReport {
  return { provider, source: provider === 'codex' ? 'official_status_copy' : 'claude_code_statusline', identity: 'unverified', providerObservedAt: null, receivedAt, importedAt: receivedAt, plan: provider === 'codex' ? 'Pro 200' : null,
    windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: provider === 'codex' ? '10:32 on 24 Nov' : null }, { label: 'sevenDay', remainingPercent: 87, resetText: null }] };
}
const claudeFile = () => ({ experimental: true, provider: 'claude', source: 'claude_code_statusline', identity: 'unknown', receivedAt: new Date().toISOString(), providerObservedAt: null,
  quota: { fiveHour: { usedPercentage: 100, remainingPercentage: 0, resetsAt: 0 }, sevenDay: { usedPercentage: null, remainingPercentage: null, resetsAt: null } } });
async function account(page: Page, reports: UsageReport[] = []) {
  await page.route('**/v2/web/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = path.endsWith('/config') ? { enabled: true, termsVersion: 'test-v1', legalReady: true, custodyReady: false, providers: [] }
      : path.endsWith('/session') ? { user: { id: 'design-owner', username: 'design_owner' }, termsVersion: 'test-v1', consentRequired: false }
        : path.endsWith('/usage') ? { reports } : path.endsWith('/connections') ? { connections: [] } : null;
    return json === null ? route.fulfill({ status: 204 }) : route.fulfill({ json });
  });
}
async function open(page: Page, width = 390, reports: UsageReport[] = []) {
  await page.setViewportSize({ width, height: 1000 }); await account(page, reports); await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload saved reports', exact: true })).toBeEnabled();
}
const shell = (page: Page) => page.locator('#usage-import');
const input = (page: Page) => page.getByLabel('Codex Whole status copy', { exact: true });
const providers = (page: Page) => page.getByRole('group', { name: 'Provider to import', exact: true });
const previewButton = (page: Page) => page.getByRole('button', { name: 'Preview usage', exact: true });
const saveButton = (page: Page) => page.getByRole('button', { name: 'Save to my account', exact: true });
const backButton = (page: Page) => page.getByRole('button', { name: 'Choose a different report', exact: true });
const notice = (page: Page) => page.locator('.personal-usage > [role="status"]').last();
const board = (page: Page) => page.locator('.personal-usage > .usage-cards');
async function showImport(page: Page) {
  if (await shell(page).getAttribute('open') === null) await page.getByRole('link', { name: 'Import usage', exact: true }).click();
  await expect(input(page)).toBeVisible();
}
async function preview(page: Page) {
  await showImport(page); await input(page).fill(raw()); await previewButton(page).click();
  await expect(page.getByRole('heading', { name: 'Sanitized preview · not saved yet', exact: true })).toBeFocused();
}
async function item(id: string, title: string, assertions: () => Promise<void>) {
  await test.step(`${id} ${title}`, async () => { await assertions(); console.log(`DESIGN_QA_PASS ${id}`); });
}
async function rect(locator: Locator) {
  await expect(locator).toBeVisible(); const box = await locator.boundingBox(); expect(box).not.toBeNull(); return box!;
}
async function target(locator: Locator) {
  const box = await rect(locator); expect(box.height).toBeGreaterThanOrEqual(44); expect(box.width).toBeGreaterThanOrEqual(44);
}
async function contained(child: Locator, parent: Locator) {
  const c = await rect(child), p = await rect(parent);
  expect(c.x).toBeGreaterThanOrEqual(p.x - 1); expect(c.x + c.width).toBeLessThanOrEqual(p.x + p.width + 1);
  expect(c.y).toBeGreaterThanOrEqual(p.y - 1); expect(c.y + c.height).toBeLessThanOrEqual(p.y + p.height + 1);
}
async function noOverflow(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}
async function capture(page: Page, browserName: string, state: string) {
  if (process.env.CAPTURE_WEB) await page.locator('.personal-usage').screenshot({ path: `.amp/in/artifacts/design-${browserName}-${state}.png` });
}
async function noClipping(locator: Locator) {
  await expect(locator).toBeVisible();
  expect(await locator.evaluate(n => n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1)).toBe(true);
}
// Resolve real rendered foreground/background pairs, including transparent ancestors and opacity.
async function contrast(locator: Locator, kind: 'text' | 'border' | 'outline' = 'text') {
  return locator.evaluate((node, mode) => {
    type RGB = [number, number, number];
    const rgba = (s: string) => { const values = s.match(/[\d.]+/g)?.map(Number) ?? []; return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0, values[3] ?? 1]; };
    const blend = (c: number[], bg: RGB): RGB => bg.map((v, i) => c[i] * c[3] + v * (1 - c[3])) as RGB;
    const background = (element: Element | null): RGB => element ? blend(rgba(getComputedStyle(element).backgroundColor), background(element.parentElement)) : [255, 255, 255];
    const style = getComputedStyle(node), bg = background(mode === 'border' || mode === 'outline' ? node.parentElement : node);
    const fg = rgba(mode === 'border' ? style.borderTopColor : mode === 'outline' ? style.outlineColor : style.color);
    let opacity = 1; for (let n: Element | null = node; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    fg[3] *= opacity;
    const luminance = (rgb: RGB) => rgb.map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
    const a = luminance(blend(fg, bg)), b = luminance(bg);
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  }, kind);
}
async function doubleText(page: Page, selector: string) {
  await page.locator(selector).evaluateAll(nodes => {
    const sizes = nodes.map(n => ({ n: n as HTMLElement, size: parseFloat(getComputedStyle(n).fontSize) }));
    for (const { n, size } of sizes) n.style.fontSize = `${size * 2}px`;
  });
}

test('G01 desktop task hierarchy', async ({ page }) => {
  await open(page, 1440, [saved('claude'), saved()]);
  await item('D001', 'Usage precedes session administration', async () => { expect((await rect(board(page))).y).toBeLessThan((await rect(page.getByRole('button', { name: 'Check session', exact: true }))).y); });
  await item('D002', 'First reading is available in first screen', async () => { const b = await rect(board(page).getByRole('meter').first()); expect(b.y + b.height).toBeLessThan(1000); });
  await item('D003', 'Two provider cards have distinct desktop columns', async () => { const a = await rect(board(page).getByRole('article', { name: 'Claude Code', exact: true })), b = await rect(board(page).getByRole('article', { name: 'Codex', exact: true })); expect(Math.abs(a.y - b.y)).toBeLessThan(2); expect(b.x).toBeGreaterThanOrEqual(a.x + a.width); });
  await item('D004', 'Saved dashboard keeps import secondary and collapsed', async () => { await expect(shell(page)).not.toHaveAttribute('open'); await expect(input(page)).not.toBeVisible(); await expect(board(page).getByRole('meter')).toHaveCount(4); });
  await item('D005', 'Import action has stronger fill than reload', async () => { const link = page.getByRole('link', { name: 'Import usage', exact: true }), reload = page.getByRole('button', { name: 'Reload saved reports', exact: true }); expect(await link.evaluate(n => getComputedStyle(n).backgroundColor)).not.toBe(await reload.evaluate(n => getComputedStyle(n).backgroundColor)); expect(await contrast(link)).toBeGreaterThanOrEqual(4.5); });
  await item('D006', 'Window names precede separate numbers', async () => { const card = board(page).getByRole('article', { name: 'Codex', exact: true }); await expect(card.locator('.usage-window-heading')).toHaveText(['5-hour', '7-day']); expect((await rect(card.locator('.usage-window-heading').first())).y).toBeLessThan((await rect(card.locator('strong').first())).y); await expect(card.locator('strong')).toHaveText(['23% left', '87% left']); });
  await item('D007', 'Import link opens actual task without losing readings', async () => { await page.getByRole('link', { name: 'Import usage', exact: true }).click(); await expect(shell(page)).toHaveAttribute('open', ''); await expect(input(page)).toBeVisible(); await expect(board(page).getByRole('meter')).toHaveCount(4); await expect(page).toHaveURL(/#usage-import$/); });
});

test('G02 narrow input boundaries', async ({ page, browserName }) => {
  await open(page, 320);
  await capture(page, browserName, 'codex-input-320-en');
  await item('D008', 'Import shell is bounded on all sides', async () => { await expect(shell(page)).toHaveCSS('border-top-style', 'solid'); for (const side of ['Top', 'Right', 'Bottom', 'Left']) expect(await shell(page).evaluate((n, s) => parseFloat(getComputedStyle(n).getPropertyValue(`border-${s.toLowerCase()}-width`)), side)).toBeGreaterThanOrEqual(1); await contained(shell(page), page.locator('main')); });
  await item('D009', 'Textarea has a visible control edge', async () => { await expect(input(page)).toHaveCSS('border-top-style', 'solid'); expect(await contrast(input(page), 'border')).toBeGreaterThanOrEqual(3); });
  await item('D010', 'Textarea avoids mobile zoom-sized text', async () => { expect(await input(page).evaluate(n => parseFloat(getComputedStyle(n).fontSize))).toBeGreaterThanOrEqual(16); });
  await item('D011', 'Textarea fits import content without horizontal clipping', async () => { await contained(input(page), shell(page).locator('.personal-import-content')); await input(page).fill('A complete synthetic line'); await noClipping(input(page)); });
  await item('D012', 'Preview and clear are separated vertically on narrow screen', async () => { const a = await rect(previewButton(page)), b = await rect(page.getByRole('button', { name: 'Clear', exact: true })); expect(b.y).toBeGreaterThanOrEqual(a.y + a.height); expect(Math.abs(a.width - b.width)).toBeLessThan(2); });
  await item('D013', 'Main input actions have touch-sized hit regions', async () => { await target(previewButton(page)); await target(page.getByRole('button', { name: 'Clear', exact: true })); });
  await item('D014', 'Open import does not expand document width', async () => { await noOverflow(page, 320); await contained(providers(page), shell(page)); });
});

test('G03 provider choice and draft lifecycle', async ({ page, browserName }) => {
  await open(page, 390, [saved()]); await capture(page, browserName, 'default-390'); await showImport(page);
  const choices = providers(page), codex = choices.getByRole('button', { name: /^Codex/ }), claude = choices.getByRole('button', { name: /^Claude Code/ });
  await item('D015', 'Exactly one provider starts pressed', async () => { await expect(codex).toHaveAttribute('aria-pressed', 'true'); await expect(claude).toHaveAttribute('aria-pressed', 'false'); await expect(choices.locator('[aria-pressed="true"]')).toHaveCount(1); });
  await item('D016', 'Selected provider has a non-color selection cue', async () => { expect(await codex.evaluate(n => { const s = getComputedStyle(n); const mark = [n.textContent, getComputedStyle(n, '::before').content, getComputedStyle(n, '::after').content].join(' '); return parseFloat(s.borderTopWidth) >= 1 && s.borderTopStyle !== 'none' && /Selected|선택|✓|✔|☑/.test(mark); })).toBe(true); await expect(codex.locator('.import-selected-mark')).toBeVisible(); await expect(codex.locator('.import-selected-mark')).toHaveText('✓'); await expect(claude.locator('.import-selected-mark')).toHaveText(''); });
  await item('D017', 'Provider methods are concise and differentiated', async () => { await expect(codex.locator('small')).toHaveText('Paste'); await expect(claude.locator('small')).toHaveText('JSON file'); await noClipping(codex); await noClipping(claude); });
  await item('D018', 'Both provider hit areas support touch', async () => { await target(codex); await target(claude); const a = await rect(codex), b = await rect(claude); expect(b.y >= a.y + a.height || b.x >= a.x + a.width).toBe(true); await contained(codex, choices); await contained(claude, choices); });
  await item('D019', 'Changing provider removes the raw draft and changes input mode', async () => { await input(page).fill('synthetic-draft-to-discard'); await claude.click(); await expect(input(page)).toHaveCount(0); await expect(page.getByLabel('Sanitized usage JSON', { exact: true })).toBeVisible(); await expect(claude).toHaveAttribute('aria-pressed', 'true'); await expect(codex).toHaveAttribute('aria-pressed', 'false'); });
  await item('D020', 'Returning to Codex cannot recover discarded raw text', async () => { await codex.click(); await expect(input(page)).toHaveValue(''); await expect(page.locator('.import-preview')).toHaveCount(0); });
  await item('D021', 'Clear erases input without switching provider or navigating', async () => { const url = page.url(); await input(page).fill('another-private-draft'); await page.getByRole('button', { name: 'Clear', exact: true }).click(); await expect(input(page)).toHaveValue(''); await expect(codex).toHaveAttribute('aria-pressed', 'true'); expect(page.url()).toBe(url); });
});

test('G04 English progressive help', async ({ page }) => {
  await open(page, 768);
  await item('D022', 'Three ordered commands explain the paste path', async () => { const list = shell(page).locator('ol.import-instructions'); await expect(list.locator('li')).toHaveCount(3); await expect(list.locator('li').nth(0)).toContainText('/status'); await expect(list.locator('li').nth(1)).toContainText('/copy'); await expect(list.locator('li').nth(2)).toContainText('Whole status'); const versions = shell(page).locator('.import-version'); await expect(versions).toContainText('0.169.0'); await expect(versions).toContainText('0.172.0'); expect((await rect(versions)).y).toBeLessThan((await rect(input(page))).y); });
  await item('D023', 'Secret warning is explicit and outside command list', async () => { const warning = shell(page).getByText(/Never paste passwords, API keys or cookies/); await expect(warning).toBeVisible(); expect(await warning.evaluate(n => !n.closest('ol.import-instructions'))).toBe(true); });
  await item('D024', 'Privacy note states local processing and save-only upload', async () => { const note = shell(page).locator('.import-local-note'); await expect(note).toContainText('Raw text is sanitized and cleared here.'); await expect(note).toContainText('Only usage is uploaded when you save.'); expect((await rect(note)).y).toBeGreaterThan((await rect(previewButton(page))).y); });
  await item('D025', 'Alternate file controls are hidden until disclosed', async () => { const file = page.getByLabel('Sanitized usage JSON', { exact: true }); await expect(file).not.toBeVisible(); await shell(page).locator('.import-file-option > summary').click(); await expect(file).toBeVisible(); await expect(file).toHaveAttribute('accept', '.json,application/json'); });
  await item('D026', 'Setup and boundary disclosures have separate visual rules', async () => { for (const selector of ['.import-file-option', '.import-setup', '.import-boundaries']) { const section = shell(page).locator(selector); expect(await section.evaluate(n => parseFloat(getComputedStyle(n).borderTopWidth))).toBeGreaterThanOrEqual(1); await target(section.locator('summary')); } });
  await item('D027', 'Setup explains optional local runtime rather than account login', async () => { await shell(page).locator('.import-setup > summary').click(); const guide = shell(page).locator('.import-setup'); await expect(guide).toContainText('Node.js 22+'); await expect(guide).toContainText('do not log in or change CLI settings'); await expect(guide.getByRole('link', { name: 'Codex parser', exact: true })).toHaveAttribute('download', ''); });
  await item('D028', 'Supported boundaries deny freshness and automatic sync', async () => { await shell(page).locator('.import-boundaries > summary').click(); const bounds = shell(page).locator('.import-boundaries'); await expect(bounds).toContainText('0.169.0'); await expect(bounds).toContainText('0.172.0'); await expect(bounds).toContainText('not guaranteed fresh'); await expect(bounds).toContainText('automatic synchronization are not connected'); await noOverflow(page, 768); });
});

test('G05 Korean localized task clarity', async ({ page, browserName }) => {
  await open(page, 390); await selectLanguage(page, 'ko');
  await capture(page, browserName, 'codex-input-390-ko');
  await item('D029', 'Korean title and actions describe usage task', async () => { await expect(page.getByRole('heading', { name: '남은 사용량', exact: true })).toBeVisible(); await expect(page.getByRole('link', { name: '사용량 가져오기', exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: '저장값 다시 읽기', exact: true })).toBeEnabled(); });
  await item('D030', 'Korean primary and reset labels fit narrow buttons', async () => { const primary = page.getByRole('button', { name: '미리보기', exact: true }), reset = page.getByRole('button', { name: '지우기', exact: true }); await noClipping(primary); await noClipping(reset); await target(primary); });
  await item('D031', 'Korean provider method labels preserve distinct mechanisms', async () => { const group = page.getByRole('group', { name: '가져올 제공자', exact: true }); await expect(group.getByRole('button', { name: /^Codex/ }).locator('small')).toHaveText('붙여넣기'); await expect(group.getByRole('button', { name: /^Claude Code/ }).locator('small')).toHaveText('JSON 파일'); await contained(group, shell(page)); });
  await item('D032', 'Korean secret warning names all three unsafe inputs', async () => { const text = await shell(page).innerText(); expect(text).toMatch(/비밀번호/); expect(text).toMatch(/API 키/); expect(text).toMatch(/쿠키/); const commands = shell(page).locator('ol.import-instructions li'); await expect(commands).toHaveCount(3); await expect(commands.last()).toContainText('Whole status'); });
  await item('D033', 'Korean textarea retains an accessible localized name', async () => { const field = page.getByLabel('Codex Whole status 복사본', { exact: true }); await expect(field).toBeVisible(); await expect(field).toHaveAttribute('aria-describedby', /\S+/); await field.fill(raw()); await page.getByRole('button', { name: '미리보기', exact: true }).click(); await expect(page.getByRole('heading', { name: '정제 미리보기 · 아직 저장하지 않음', exact: true })).toBeFocused(); });
  await item('D034', 'Korean preview consent and report values remain understandable', async () => { const previewCard = shell(page).getByRole('article', { name: 'Codex', exact: true }); await expect(previewCard.locator('strong')).toHaveText(['23% 남음', '87% 남음']); await expect(shell(page).getByRole('checkbox')).not.toBeChecked(); await expect(shell(page).locator('.web-check')).toContainText('같은 제공자의 이전 보고서는 교체'); await noOverflow(page, 390); });
  await item('D035', 'Korean back returns focus to localized input task', async () => { await page.getByRole('button', { name: '다른 보고서 선택', exact: true }).click(); await expect(page.getByRole('heading', { name: 'Codex 상태를 붙여넣으세요', exact: true })).toBeFocused(); await expect(page.getByLabel('Codex Whole status 복사본', { exact: true })).toHaveValue(''); });
});

test('G06 keyboard and focus affordances', async ({ page }) => {
  await open(page, 390);
  await item('D036', 'Import disclosure can close and open by keyboard', async () => { const summary = shell(page).locator(':scope > summary'); await summary.focus(); await page.keyboard.press('Enter'); await expect(input(page)).not.toBeVisible(); await page.keyboard.press('Space'); await expect(input(page)).toBeVisible(); await expect(summary).toBeFocused(); });
  await item('D037', 'Provider activation works with keyboard', async () => { const claude = providers(page).getByRole('button', { name: /^Claude Code/ }); await claude.focus(); await page.keyboard.press('Space'); await expect(claude).toHaveAttribute('aria-pressed', 'true'); await expect(page.getByLabel('Sanitized usage JSON', { exact: true })).toBeVisible(); const codex = providers(page).getByRole('button', { name: /^Codex/ }); await codex.focus(); await page.keyboard.press('Enter'); await expect(input(page)).toBeVisible(); });
  await item('D038', 'Textarea focus has a visible contrasting ring', async () => { await input(page).focus(); await page.keyboard.press('ArrowRight'); await expect(input(page)).toBeFocused(); expect(await input(page).evaluate(n => { const s = getComputedStyle(n); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2; })).toBe(true); expect(await contrast(input(page), 'outline')).toBeGreaterThanOrEqual(3); });
  await item('D039', 'Tab order follows textarea then preview then clear', async () => { await input(page).focus(); await page.keyboard.press('Tab'); await expect(previewButton(page)).toBeFocused(); await page.keyboard.press('Tab'); await expect(page.getByRole('button', { name: 'Clear', exact: true })).toBeFocused(); });
  await item('D040', 'Keyboard clear preserves a usable next input', async () => { await input(page).fill('discard-by-keyboard'); await page.getByRole('button', { name: 'Clear', exact: true }).focus(); await page.keyboard.press('Enter'); await expect(input(page)).toHaveValue(''); await input(page).focus(); await page.keyboard.type(raw()); await expect(input(page)).toHaveValue(raw()); });
  await item('D041', 'Keyboard submit moves focus to preview heading', async () => { await previewButton(page).focus(); await page.keyboard.press('Enter'); await expect(page.getByRole('heading', { name: 'Sanitized preview · not saved yet', exact: true })).toBeFocused(); });
  await item('D042', 'Consent can be toggled with Space without mouse', async () => { const checkbox = shell(page).getByRole('checkbox'); await checkbox.focus(); await page.keyboard.press('Space'); await expect(checkbox).toBeChecked(); await page.keyboard.press('Space'); await expect(checkbox).not.toBeChecked(); await expect(checkbox).toBeFocused(); });
});

test('G07 preview review hierarchy', async ({ page, browserName }) => {
  await open(page, 320); await preview(page);
  await capture(page, browserName, 'preview-320');
  await item('D043', 'Preview heading explicitly denies completed save', async () => { const heading = page.getByRole('heading', { name: 'Sanitized preview · not saved yet', exact: true }); await expect(heading).toBeVisible(); expect((await rect(heading)).y).toBeLessThan((await rect(shell(page).getByRole('article'))).y); });
  await item('D044', 'Progress indicates review instead of input', async () => { const steps = shell(page).getByRole('list', { name: 'Import steps', exact: true }); await expect(steps.locator('[aria-current="step"]')).toHaveText('2. Review & save'); await expect(steps.locator('[aria-current="step"]')).toHaveCount(1); });
  await item('D045', 'Preview hides input and setup distractions', async () => { await expect(input(page)).not.toBeVisible(); await expect(shell(page).getByText('Prepare an export', { exact: true })).not.toBeVisible(); await expect(shell(page).locator('.import-file-option > summary')).not.toBeVisible(); });
  await item('D046', 'Sanitized report shows independent window readings', async () => { const card = shell(page).getByRole('article', { name: 'Codex', exact: true }); await expect(card.locator('strong')).toHaveText(['23% left', '87% left']); expect(await card.getByRole('meter').evaluateAll(nodes => nodes.map(n => (n as HTMLMeterElement).value))).toEqual([23, 87]); });
  await item('D047', 'Private paste material is absent from visible review', async () => { await expect(shell(page)).not.toContainText('synthetic-private@example.invalid'); await expect(shell(page)).not.toContainText('/synthetic/private'); await expect(shell(page).getByRole('article')).toContainText('Pro 200'); await expect(input(page)).toHaveValue(''); });
  await item('D048', 'Consent sits between report and save action', async () => { const card = await rect(shell(page).getByRole('article')), consent = await rect(shell(page).locator('.web-check')), save = await rect(saveButton(page)); expect(consent.y).toBeGreaterThanOrEqual(card.y + card.height); expect(save.y).toBeGreaterThanOrEqual(consent.y + consent.height); await target(shell(page).locator('.web-check')); });
  await item('D049', 'Preview actions fit narrow layout and retain touch size', async () => { await target(saveButton(page)); await target(backButton(page)); await contained(saveButton(page), shell(page)); await contained(backButton(page), shell(page)); await noOverflow(page, 320); });
});

test('G08 consent guard and back lifecycle', async ({ page }) => {
  await open(page); let writes = 0;
  await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ status: 503 }); }); await preview(page);
  await item('D050', 'Consent is unchecked and required by default', async () => { await expect(shell(page).getByRole('checkbox')).not.toBeChecked(); await expect(shell(page).getByRole('checkbox')).toHaveAttribute('required', ''); await expect(shell(page).locator('.web-check')).toContainText('replacing my previous report for this provider'); });
  await item('D051', 'Unchecked save reports invalid consent and sends nothing', async () => { await saveButton(page).click(); expect(writes).toBe(0); expect(await shell(page).getByRole('checkbox').evaluate(n => (n as HTMLInputElement).validity.valueMissing)).toBe(true); await expect(shell(page).getByRole('article')).toBeVisible(); });
  await item('D052', 'Back discards review and returns focused input heading', async () => { await shell(page).getByRole('checkbox').check(); await backButton(page).click(); await expect(page.getByRole('heading', { name: 'Paste your Codex status', exact: true })).toBeFocused(); await expect(shell(page).locator('.import-preview')).toHaveCount(0); });
  await item('D053', 'Back does not restore raw draft or leave hidden consent', async () => { await expect(input(page)).toHaveValue(''); await expect(shell(page).getByRole('checkbox')).toHaveCount(0); await expect(shell(page).getByRole('list', { name: 'Import steps', exact: true }).locator('[aria-current="step"]')).toHaveText('1. Import'); });
  await item('D054', 'A second preview requires fresh consent', async () => { await preview(page); await expect(shell(page).getByRole('checkbox')).not.toBeChecked(); await saveButton(page).click(); expect(writes).toBe(0); });
  await item('D055', 'Switching provider during review drops preview and consent', async () => { await shell(page).getByRole('checkbox').check(); await providers(page).getByRole('button', { name: /^Claude Code/ }).click(); await expect(shell(page).getByRole('article')).toHaveCount(0); await expect(shell(page).getByRole('checkbox')).toHaveCount(0); await expect(page.getByLabel('Sanitized usage JSON', { exact: true })).toBeVisible(); });
  await item('D056', 'Switching back cannot resurrect approved review', async () => { await providers(page).getByRole('button', { name: /^Codex/ }).click(); await expect(input(page)).toHaveValue(''); await expect(saveButton(page)).toHaveCount(0); expect(writes).toBe(0); });
});

test('G09 save progress and successful return', async ({ page, browserName }) => {
  await open(page, 390); let writes = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/v2/web/usage/codex', async route => { writes++; const body = route.request().postDataJSON(); await gate; await route.fulfill({ json: { ...body, importedAt: new Date().toISOString() } }); });
  await preview(page); await shell(page).getByRole('checkbox').check(); await saveButton(page).click();
  try {
    await item('D057', 'Saving communicates in-progress action', async () => { await expect(page.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled(); await expect(shell(page).getByRole('article')).toContainText('23%'); });
    await item('D058', 'Saving locks provider and review mutation', async () => { for (const choice of await providers(page).getByRole('button').all()) await expect(choice).toBeDisabled(); await expect(backButton(page)).toBeDisabled(); await expect(shell(page).getByRole('checkbox')).toBeDisabled(); });
    await item('D059', 'Busy action cannot accidentally submit twice', async () => { await expect(page.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled(); expect(writes).toBe(1); await expect(page.getByRole('button', { name: 'Reload saved reports', exact: true })).toBeDisabled(); });
  } finally { release(); }
  await item('D060', 'Successful save focuses the usage board title', async () => { await expect(page.getByRole('heading', { name: 'Remaining usage', exact: true })).toBeFocused(); await expect(board(page).getByRole('article', { name: 'Codex', exact: true })).toBeVisible(); });
  await item('D061', 'Saved feedback rejects authentication or auto-refresh inference', async () => { await expect(notice(page)).toContainText('Saved to your account.'); await expect(notice(page)).toContainText('not automatic refresh or provider authentication'); await expect(notice(page)).toHaveAttribute('aria-atomic', 'true'); });
  await item('D062', 'Completed save closes review and removes consent', async () => { await expect(shell(page)).not.toHaveAttribute('open'); await expect(shell(page).getByRole('checkbox')).toHaveCount(0); await expect(page.locator('.usage-empty')).toHaveCount(0); await expect(board(page).getByRole('meter')).toHaveCount(2); });
  await capture(page, browserName, 'successful-save-390');
  await item('D063', 'Reopened importer starts clean after save', async () => { await showImport(page); await expect(input(page)).toHaveValue(''); await expect(saveButton(page)).toHaveCount(0); await expect(previewButton(page)).toBeEnabled(); expect(writes).toBe(1); });
});

test('G10 failed save recovery', async ({ page }) => {
  const previous = saved(); previous.windows[0].remainingPercent = 9; await open(page, 320, [previous]); let writes = 0;
  await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ status: 503 }); }); await preview(page); await shell(page).getByRole('checkbox').check(); await saveButton(page).click();
  await item('D064', 'Failed save gives a concrete recovery instruction', async () => { await expect(notice(page)).toContainText('Could not save.'); await expect(notice(page)).toContainText('Check the server connection and current consent, then retry'); });
  await item('D065', 'Failure feedback follows actions within nearby reading distance', async () => { const message = await rect(notice(page)), save = await rect(saveButton(page)); expect(message.y).toBeGreaterThanOrEqual(save.y + save.height); expect(message.y - save.y - save.height).toBeLessThan(240); });
  await item('D066', 'Failed save retains review instead of falsely completing', async () => { await expect(shell(page).getByRole('article')).toContainText('23%'); await expect(shell(page)).toHaveAttribute('open', ''); await expect(saveButton(page)).toBeEnabled(); await expect(notice(page)).not.toContainText('Saved to your account.'); });
  await item('D067', 'Failed save preserves previous saved reading', async () => { const card = board(page).getByRole('article', { name: 'Codex', exact: true }); await expect(card.locator('strong').first()).toHaveText('9% left'); await expect(card.getByRole('meter').first()).toHaveAttribute('value', '9'); });
  await item('D068', 'Failure status is visually distinguishable and fits narrow screen', async () => { expect(await notice(page).evaluate(n => parseFloat(getComputedStyle(n).borderLeftWidth))).toBeGreaterThanOrEqual(2); expect(await contrast(notice(page))).toBeGreaterThanOrEqual(4.5); await noOverflow(page, 320); });
  await item('D069', 'Retry can save the same sanitized review', async () => { await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ json: { ...route.request().postDataJSON(), importedAt: new Date().toISOString() } }); }); await saveButton(page).click(); await expect(notice(page)).toContainText('Saved to your account.'); await expect(board(page).getByRole('meter').first()).toHaveAttribute('value', '23'); expect(writes).toBe(2); });
  await item('D070', 'Retry replaces one provider rather than duplicating cards', async () => { await expect(board(page).getByRole('article', { name: 'Codex', exact: true })).toHaveCount(1); await expect(notice(page)).not.toContainText('Could not save.'); await expect(page.getByRole('button', { name: 'Reload saved reports', exact: true })).toBeEnabled(); });
});

test('G11 loading and empty account distinctions', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 1000 }); await account(page); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/v2/web/usage', async route => { await gate; await route.fulfill({ json: { reports: [] } }); }); await page.goto('/app');
  try {
    await item('D071', 'Loading uses announced report-reading status', async () => { await expect(page.locator('.personal-usage').getByRole('status').filter({ hasText: 'Reading your reports…' })).toBeVisible(); await expect(page.locator('.usage-empty')).toHaveCount(0); });
    await item('D072', 'Loading disables reload rather than stacking requests', async () => { await expect(page.getByRole('button', { name: 'Reload saved reports', exact: true })).toBeDisabled(); await expect(previewButton(page)).toBeDisabled(); });
    await item('D073', 'Loading prevents data entry while preserving explanation', async () => { await expect(input(page)).toBeDisabled(); await expect(shell(page).locator('.import-local-note')).toContainText('Only usage is uploaded when you save.'); await expect(board(page).getByRole('meter')).toHaveCount(0); });
    await capture(page, browserName, 'loading-390');
  } finally { release(); }
  await item('D074', 'Confirmed empty account gives first-reading next action', async () => { await expect(page.getByRole('heading', { name: 'Bring in your first reading.', exact: true })).toBeVisible(); await expect(page.locator('.usage-empty')).toContainText('Choose a provider below'); await expect(previewButton(page)).toBeEnabled(); });
  await item('D075', 'Empty state cannot look like measured zero', async () => { await expect(board(page).getByRole('meter')).toHaveCount(0); await expect(board(page).locator('strong')).toHaveCount(0); await expect(page.locator('.usage-empty')).toContainText('without sharing your AI login or API key'); });
  await item('D076', 'Empty account opens input and marks first step current', async () => { await expect(shell(page)).toHaveAttribute('open', ''); await expect(input(page)).toBeEnabled(); await expect(shell(page).locator('.import-steps [aria-current="step"]')).toHaveText('1. Import'); });
  await item('D077', 'Empty textarea submission stays local with required-field feedback', async () => { let writes = 0; await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ status: 503 }); }); await previewButton(page).click(); expect(await input(page).evaluate(n => (n as HTMLTextAreaElement).validity.valueMissing)).toBe(true); await expect(shell(page).getByRole('article')).toHaveCount(0); expect(writes).toBe(0); });
});

test('G12 reload failure truth and recovery', async ({ page, browserName }) => {
  const previous = saved('codex', oldReceipt); await open(page, 390, [previous]);
  await page.route('**/v2/web/usage', route => route.fulfill({ status: 503 })); await page.getByRole('button', { name: 'Reload saved reports', exact: true }).click();
  const card = board(page).getByRole('article', { name: 'Codex', exact: true });
  await item('D078', 'Reload error explicitly rejects empty-account inference', async () => { const error = page.locator('.personal-usage').getByRole('status').filter({ hasText: 'Could not read reports.' }); await expect(error).toContainText('does not mean the account is empty'); await expect(page.locator('.usage-empty')).toHaveCount(0); });
  await capture(page, browserName, 'reload-error-390');
  await item('D079', 'Reload failure retains original receipt', async () => { await expect(card.locator('time')).toHaveAttribute('datetime', oldReceipt); await expect(card.locator('.usage-provenance')).toContainText('Local receipt'); });
  await item('D080', 'Reload failure never refills old gauges', async () => { expect(await card.getByRole('meter').evaluateAll(nodes => nodes.map(n => (n as HTMLMeterElement).value))).toEqual([23, 87]); await expect(card).toHaveClass(/usage-stale/); });
  await item('D081', 'Reload error keeps a reachable retry control', async () => { const reload = page.getByRole('button', { name: 'Reload saved reports', exact: true }); await expect(reload).toBeEnabled(); await target(reload); await reload.focus(); await expect(reload).toBeFocused(); });
  await item('D082', 'Importer cannot preview while report state is error', async () => { await page.getByRole('link', { name: 'Import usage', exact: true }).click(); await expect(input(page)).toBeDisabled(); await expect(previewButton(page)).toBeDisabled(); });
  await item('D083', 'Reload retry restores actual updated reading', async () => { const updated = saved(); updated.windows[0].remainingPercent = 31; await page.route('**/v2/web/usage', route => route.fulfill({ json: { reports: [updated] } })); await page.getByRole('button', { name: 'Reload saved reports', exact: true }).click(); await expect(card.getByRole('meter').first()).toHaveAttribute('value', '31'); await expect(card.locator('.usage-origin')).toHaveText('Manual import'); });
  await item('D084', 'Recovered reload removes error and restores clean input', async () => { await expect(page.getByText('Could not read reports.', { exact: false })).toHaveCount(0); await showImport(page); await expect(input(page)).toBeEnabled(); await expect(previewButton(page)).toBeEnabled(); await noOverflow(page, 390); });
});

test('G13 zero unknown absent and stale semantics', async ({ page }) => {
  const claude = saved('claude', oldReceipt); claude.windows = [{ label: 'fiveHour', remainingPercent: 0, resetText: '1970-01-01T00:00:00.000Z' }, { label: 'sevenDay', remainingPercent: null, resetText: null }];
  const codex = saved('codex', oldReceipt); codex.windows = [{ label: 'sevenDay', remainingPercent: 87, resetText: null }]; await open(page, 390, [claude, codex]);
  const a = board(page).getByRole('article', { name: 'Claude Code', exact: true }), b = board(page).getByRole('article', { name: 'Codex', exact: true });
  await item('D085', 'Measured zero keeps numeric meter and no-remaining wording', async () => { await expect(a.locator('strong').first()).toHaveText('0% left'); await expect(a.getByRole('meter')).toHaveAttribute('value', '0'); await expect(a.locator('.usage-quota-state').first()).toHaveText('At export: None left'); });
  await item('D086', 'Null reading is not a zero-valued meter', async () => { const unknown = a.locator('.usage-window').last(); await expect(unknown.locator('strong')).toHaveText('Unknown left'); await expect(unknown.getByRole('meter')).toHaveCount(0); await expect(unknown.locator('.quota-unknown')).toHaveCSS('border-top-style', 'dashed'); await expect(unknown.locator('.usage-quota-state')).toHaveText('At export: No reading'); });
  await item('D087', 'Absent window explains omission rather than unlimited quota', async () => { await expect(b.locator('.usage-window')).toHaveCount(1); await expect(b.locator('.usage-missing')).toHaveText('5-hour not supplied in this report. This does not mean your plan has no such limit.'); await expect(a.locator('.usage-missing')).toHaveCount(0); });
  await item('D088', 'Stale reading has visible and accessible historic qualifiers', async () => { await expect(a.locator('.usage-origin')).toHaveText('Older export'); await expect(a.locator('.usage-reading-note')).toContainText('Current remaining usage is unknown'); await expect(a.getByRole('meter')).toHaveAttribute('aria-valuetext', '0% · previous export / 이전 내보내기'); });
  await item('D089', 'Past reset text stays literal and cannot imply refill', async () => { await expect(a.locator('.usage-reset').first()).toContainText('1970-01-01T00:00:00.000Z'); await expect(a.getByRole('meter')).toHaveAttribute('value', '0'); await expect(a.locator('.usage-provenance')).toContainText('Provider freshness and account attribution unverified'); });
  await item('D090', 'Meter names identify provider window and remaining direction', async () => { await expect(a.getByRole('meter')).toHaveAccessibleName('Claude Code fiveHour remaining'); await expect(b.getByRole('meter')).toHaveAccessibleName('Codex sevenDay remaining'); await expect(b.getByRole('meter')).toHaveAttribute('min', '0'); await expect(b.getByRole('meter')).toHaveAttribute('max', '100'); });
  await item('D091', 'Korean preserves unknown missing and historic distinctions', async () => { await selectLanguage(page, 'ko'); await expect(a.locator('strong')).toHaveText(['0% 남음', '알 수 없음 남음']); await expect(a.locator('.usage-origin')).toHaveText('이전 내보내기'); await expect(b.locator('.usage-missing')).toContainText('해당 한도가 없다는 뜻은 아닙니다'); await noOverflow(page, 390); });
});

test('G14 measured contrast and non-color reading cues', async ({ page }) => {
  const a = saved('claude'); a.windows[0].remainingPercent = 0; a.windows[1].remainingPercent = 11; await open(page, 1440, [a, saved()]); await showImport(page);
  await item('D092', 'Input instruction text meets normal-text contrast', async () => { const commands = shell(page).locator('ol.import-instructions li'); await expect(commands).toHaveCount(3); for (const node of await commands.all()) { await expect(node).toBeVisible(); expect(await contrast(node)).toBeGreaterThanOrEqual(4.5); } expect(await contrast(shell(page).locator('.import-local-note'))).toBeGreaterThanOrEqual(4.5); });
  await item('D093', 'Provider method text is readable on both selection fills', async () => { const methods = providers(page).locator('small'); await expect(methods).toHaveCount(2); for (const node of await methods.all()) { await expect(node).toBeVisible(); expect(await contrast(node)).toBeGreaterThanOrEqual(4.5); } });
  await item('D094', 'Primary preview text meets contrast against actual fill', async () => { expect(await contrast(previewButton(page))).toBeGreaterThanOrEqual(4.5); expect(await contrast(page.getByRole('button', { name: 'Clear', exact: true }))).toBeGreaterThanOrEqual(4.5); });
  await item('D095', 'Textarea text and edge are independently distinguishable', async () => { await input(page).fill('Synthetic readable input'); expect(await contrast(input(page))).toBeGreaterThanOrEqual(4.5); expect(await contrast(input(page), 'border')).toBeGreaterThanOrEqual(3); });
  await item('D096', 'File selector edge and text remain distinguishable', async () => { await shell(page).locator('.import-file-option > summary').click(); const file = page.getByLabel('Sanitized usage JSON', { exact: true }); await target(file); expect(await file.evaluate(n => { const s = getComputedStyle(n, '::file-selector-button'); const rgb = (v: string) => (v.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number); const lum = (v: number[]) => v.map(c => { c /= 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0); const ratio = (a: string, b: string) => { const x = lum(rgb(a)), y = lum(rgb(b)); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); }; return parseFloat(s.borderTopWidth) >= 1 && ratio(s.borderTopColor, s.backgroundColor) >= 3 && ratio(s.color, s.backgroundColor) >= 4.5; })).toBe(true); });
  await item('D097', 'Quota states convey low warning and normal without color alone', async () => { const states = board(page).locator('.usage-quota-state'); await expect(states).toHaveText(['None left', 'Getting low', 'Getting low', 'Plenty left']); for (const state of await states.all()) expect(await contrast(state)).toBeGreaterThanOrEqual(4.5); });
  await item('D098', 'Provenance and reset metadata meet readable contrast', async () => { for (const node of await board(page).locator('.usage-reset, .usage-provenance, .usage-provenance time').all()) expect(await contrast(node)).toBeGreaterThanOrEqual(4.5); });
});

test('G15 doubled text reflow', async ({ page, browserName }) => {
  await open(page, 320); const original = await input(page).evaluate(n => parseFloat(getComputedStyle(n).fontSize)); await doubleText(page, '.personal-usage, .personal-usage *');
  await item('D099', 'Doubled textarea font is real and document still fits', async () => { expect(await input(page).evaluate(n => parseFloat(getComputedStyle(n).fontSize))).toBeGreaterThanOrEqual(original * 2 - .1); await noOverflow(page, 320); });
  await capture(page, browserName, 'doubled-text-320');
  await item('D100', 'Enlarged provider names and methods are not clipped', async () => { for (const choice of await providers(page).getByRole('button').all()) { await noClipping(choice); await contained(choice, shell(page)); } });
  await item('D101', 'Enlarged instructions keep each command readable', async () => { for (const command of await shell(page).locator('ol.import-instructions li').all()) { await noClipping(command); await contained(command, shell(page)); } });
  await item('D102', 'Enlarged primary and clear labels remain usable', async () => { await noClipping(previewButton(page)); await noClipping(page.getByRole('button', { name: 'Clear', exact: true })); await target(previewButton(page)); await input(page).fill('clear this'); await page.getByRole('button', { name: 'Clear', exact: true }).click(); await expect(input(page)).toHaveValue(''); });
  // Navigate to a fresh document so preview enlargement is exactly 200%, not compounded.
  await page.goto('about:blank'); await page.goto('/app'); await expect(previewButton(page)).toBeEnabled(); await preview(page); await doubleText(page, '.personal-usage, .personal-usage *');
  await item('D103', 'Enlarged preview values do not overlap quota state labels', async () => { for (const window of await shell(page).locator('.usage-window').all()) { const number = await rect(window.locator('strong')), state = await rect(window.locator('.usage-quota-state')); const separate = state.y >= number.y + number.height - 1 || state.x >= number.x + number.width - 1; expect(separate).toBe(true); await contained(window, shell(page)); } });
  await item('D104', 'Enlarged consent stays inside shell above actions', async () => { await contained(shell(page).locator('.web-check'), shell(page)); const label = await rect(shell(page).locator('.web-check')), button = await rect(saveButton(page)); expect(button.y).toBeGreaterThanOrEqual(label.y + label.height); await noClipping(saveButton(page)); await noClipping(backButton(page)); });
  await item('D105', 'Enlarged preview still supports back and focus recovery', async () => { await noOverflow(page, 320); await backButton(page).focus(); await page.keyboard.press('Enter'); await expect(page.getByRole('heading', { name: 'Paste your Codex status', exact: true })).toBeFocused(); await expect(input(page)).toHaveValue(''); });
});

test('G16 reduced motion and local file recovery', async ({ page, browserName }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); await open(page, 390); let writes = 0;
  await page.route('**/v2/web/usage/*', route => { writes++; return route.fulfill({ status: 503 }); });
  await item('D106', 'Reduced-motion preference suppresses decorative movement', async () => { expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true); expect(await shell(page).locator('*').evaluateAll(nodes => nodes.every(n => { const s = getComputedStyle(n); const seconds = (v: string) => v.split(',').map(x => x.trim().endsWith('ms') ? parseFloat(x) / 1000 : parseFloat(x)); return seconds(s.animationDuration).every(v => v <= .01) && seconds(s.transitionDuration).every(v => v <= .01); }))).toBe(true); });
  await item('D107', 'Unsupported paste returns actionable local rejection', async () => { await input(page).fill(raw('0.173.0')); await previewButton(page).click(); const error = page.getByRole('status').filter({ hasText: 'Unsupported Codex version.' }); await expect(error).toContainText('Nothing was uploaded.'); await expect(input(page)).toHaveValue(''); await expect(saveButton(page)).toHaveCount(0); expect(writes).toBe(0); });
  await providers(page).getByRole('button', { name: /^Claude Code/ }).click(); const file = page.getByLabel('Sanitized usage JSON', { exact: true });
  await item('D108', 'Claude mode opens file choice without Codex paste action', async () => { await expect(file).toBeVisible(); await expect(input(page)).toHaveCount(0); await expect(previewButton(page)).toHaveCount(0); await expect(page.getByRole('heading', { name: 'Choose your Claude Code export', exact: true })).toBeVisible(); });
  if (process.env.CAPTURE_WEB) { await shell(page).locator('.import-setup > summary').click(); await capture(page, browserName, 'claude-file-setup-390'); await shell(page).locator('.import-setup > summary').click(); }
  await item('D109', 'Malformed file is rejected with no false preview', async () => { await file.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{broken') }); const error = page.getByRole('status').filter({ hasText: 'Not a supported sanitized JSON.' }); await expect(error).toContainText('Nothing was uploaded.'); await expect(shell(page).getByRole('article')).toHaveCount(0); expect(writes).toBe(0); });
  await item('D110', 'Same file field supports valid retry after rejection', async () => { await file.setInputFiles({ name: 'claude.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(claudeFile())) }); await expect(page.getByRole('heading', { name: 'Sanitized preview · not saved yet', exact: true })).toBeFocused(); await expect(page.getByText('Not a supported sanitized JSON.', { exact: false })).toHaveCount(0); await expect(file).toHaveValue(''); });
  await item('D111', 'File review retains zero and unknown without automatic save', async () => { const card = shell(page).getByRole('article', { name: 'Claude Code', exact: true }); await expect(card.locator('strong')).toHaveText(['0% left', 'Unknown left']); await expect(card.getByRole('meter')).toHaveCount(1); await expect(shell(page).getByRole('checkbox')).not.toBeChecked(); expect(writes).toBe(0); });
  await item('D112', 'Reduced-motion file back restores usable clean file choice', async () => { await backButton(page).click(); await expect(page.getByRole('heading', { name: 'Choose your Claude Code export', exact: true })).toBeFocused(); await expect(file).toBeVisible(); await expect(file).toHaveValue(''); await expect(shell(page).getByRole('checkbox')).toHaveCount(0); await noOverflow(page, 390); });
});

test('G17 persistent feedback follows language changes', async ({ page }) => {
  await open(page, 320); let writes = 0;
  await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ status: 503 }); });
  await preview(page); await shell(page).getByRole('checkbox').check(); await saveButton(page).click();
  await item('D113', 'Existing failure translates without losing review or sending again', async () => {
    await expect(notice(page)).toContainText('Could not save.'); await selectLanguage(page, 'ko');
    await expect(notice(page)).toContainText('저장하지 못했습니다.'); await expect(notice(page)).not.toContainText('Could not save.');
    await expect(shell(page).getByRole('article').locator('strong')).toHaveText(['23% 남음', '87% 남음']); await expect(shell(page).getByRole('checkbox')).toBeChecked();
    await selectLanguage(page, 'en'); await expect(notice(page)).toContainText('Could not save.');
    await expect(notice(page)).toHaveClass(/usage-error/); await expect(saveButton(page)).toBeEnabled(); expect(writes).toBe(1); await noOverflow(page, 320);
  });
  await page.route('**/v2/web/usage/codex', route => { writes++; return route.fulfill({ json: { ...route.request().postDataJSON(), importedAt: new Date().toISOString() } }); }); await saveButton(page).click();
  await item('D114', 'Existing success translates outside closed importer without error styling', async () => {
    await expect(notice(page)).toContainText('Saved to your account.'); await expect(notice(page)).toHaveClass(/usage-success/); await expect(notice(page)).not.toHaveClass(/usage-error/);
    await selectLanguage(page, 'ko'); await expect(notice(page)).toContainText('내 계정에 저장했습니다.'); await expect(notice(page)).toContainText('자동 갱신이나 제공자 인증을 의미하지 않습니다.'); await expect(notice(page)).not.toContainText('Saved to your account.');
    await expect(shell(page)).not.toHaveAttribute('open'); await expect(notice(page)).toBeVisible(); await expect(notice(page)).toHaveAttribute('aria-atomic', 'true');
    await selectLanguage(page, 'en'); await expect(notice(page)).toContainText('Saved to your account.'); expect(writes).toBe(2); await noOverflow(page, 320);
  });
});

test('G18 paste error with expanded help', async ({ page, browserName }) => {
  await open(page, 320);
  await shell(page).locator('.import-setup > summary').click();
  await shell(page).locator('.import-boundaries > summary').click();
  await input(page).fill(raw('0.173.0')); await previewButton(page).click();
  const error = page.getByRole('status').filter({ hasText: 'Unsupported Codex version.' });
  await expect(error).toBeVisible(); await capture(page, browserName, 'expanded-help-paste-error-320');
  await item('D115', 'Expanded help cannot separate paste failure from its action', async () => {
    const a = await rect(previewButton(page)), b = await rect(error);
    console.log(`DESIGN_QA_GEOMETRY D115 gap=${b.y - a.y - a.height}`);
    expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
    expect(b.y - a.y - a.height).toBeLessThan(240);
    await expect(error).toContainText('Nothing was uploaded.'); await expect(input(page)).toHaveValue('');
    await expect(saveButton(page)).toHaveCount(0);
  });
});

test('G19 file error with expanded help', async ({ page, browserName }) => {
  await open(page, 320); await providers(page).getByRole('button', { name: /^Claude Code/ }).click();
  await shell(page).locator('.import-setup > summary').click();
  await shell(page).locator('.import-boundaries > summary').click();
  const file = page.getByLabel('Sanitized usage JSON', { exact: true });
  await file.setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{broken') });
  const error = page.getByRole('status').filter({ hasText: 'Not a supported sanitized JSON.' });
  await expect(error).toBeVisible(); await capture(page, browserName, 'expanded-help-file-error-320');
  await item('D116', 'Expanded help cannot separate file failure from its input', async () => {
    const a = await rect(file), b = await rect(error);
    const gap = Math.max(a.y - b.y - b.height, b.y - a.y - a.height, 0);
    console.log(`DESIGN_QA_GEOMETRY D116 gap=${gap}`);
    expect(gap).toBeLessThan(160); await expect(error).toContainText('Nothing was uploaded.');
    await expect(file).toHaveValue(''); await expect(shell(page).getByRole('article')).toHaveCount(0);
  });
});

test('G20 provider names at mobile breakpoint', async ({ page }) => {
  await open(page, 401);
  await item('D117', 'Provider names fit naturally at401 and430 pixels', async () => {
    for (const width of [401, 430]) {
      await page.setViewportSize({ width, height: 1000 });
      const claude = providers(page).getByRole('button', { name: /^Claude Code/ });
      const lines = await claude.locator('span').first().evaluate(n => {
        const range = document.createRange(); range.selectNode(n.firstChild!); return range.getClientRects().length;
      });
      expect(lines).toBe(1); await target(claude); await noOverflow(page, width);
    }
  });
});

for (const language of ['en', 'ko'] as const) for (const { width, height } of [{ width: 320, height: 1000 }, { width: 390, height: 844 }, { width: 768, height: 1000 }, { width: 1280, height: 720 }, { width: 1440, height: 1000 }]) test(`G21 honest landing ${language} ${width}x${height}`, async ({ page, browserName }) => {
  const ko = language === 'ko', requests: string[] = [], errors: string[] = [];
  page.on('request', request => requests.push(request.url()));
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(value => localStorage.setItem('quotadock.language', value), language);
  await page.goto('/');
  await page.evaluate(async () => { await document.fonts.ready; });

  const root = page.locator('.landing'), example = root.locator('#demo');
  await expect(example).toHaveAccessibleName(ko ? '사용량 예시' : 'Usage example');
  const primary = root.locator('.cta-row a').first();
  const steps = root.locator('#how').getByRole('listitem');
  await expect(page).toHaveTitle(ko ? 'Allowmark — AI 사용량 대시보드' : 'Allowmark — AI usage dashboard');
  await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /보고서를 수동으로 가져와.*가져온 시점의 기록/);
  await expect(root.getByRole('heading', { level: 1 })).toContainText(ko ? 'AI 사용량을' : 'AI usage.');
  await expect(root.locator('.lead')).toContainText('Claude Code');
  await expect(root.locator('.cta-note')).toContainText(ko ? '자동으로 갱신되지 않습니다.' : 'do not update automatically.');
  await expect(root.locator('.caption')).toHaveText(ko ? '예시 값입니다. 실제 계정 값이 아닙니다.' : 'Example values, not readings from a real account.');
  await expect(root.locator('main > section')).toHaveCount(5);
  await expect(example.getByRole('article')).toHaveCount(2);
  await expect(example).toHaveCSS('border-top-width', '0px');
  expect(Math.abs((await rect(example.getByRole('article').first())).y - (await rect(example)).y)).toBeLessThanOrEqual(1);
  for (const [provider, values] of [['Claude Code', [72, 91]], ['Codex', [84, 24]]] as const) {
    const card = example.getByRole('article', { name: provider, exact: true });
    expect(await card.locator('.meter').evaluateAll(nodes => nodes.map(node => Number((node as HTMLElement).dataset.value)))).toEqual([...values]);
    await expect(card.getByRole('img').first()).toHaveAccessibleName(new RegExp(`${ko ? '5시간' : '5 hours'} ${values[0]}%`));
    await expect(card.getByRole('img').last()).toHaveAccessibleName(new RegExp(`${ko ? '7일' : '7 days'} ${values[1]}%`));
    await expect(card.locator('.ai-foot')).toContainText(ko ? '보고서 기준' : 'Report as of');
  }
  for (const meter of await example.locator('.meter').all()) {
    expect((await rect(meter.locator('.bar'))).width).toBeGreaterThan((await rect(meter)).width * .9);
    expect(await meter.locator('.bar > span').evaluate(node => getComputedStyle(node).backgroundImage)).toBe('none');
  }
  expect(await example.locator('[data-value="24"] .bar > span').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(244, 155, 14)');
  const caution = example.getByText(ko ? '잔량 주의' : 'Watch your usage', { exact: true });
  await expect(caution).toHaveCount(1); await expect(caution).toBeVisible();
  expect(await contrast(caution)).toBeGreaterThanOrEqual(4.5);
  await expect(example.locator('article').first()).toContainText(ko ? '요금제 미확인' : 'Plan unknown');
  await expect(example.locator('.meter-foot')).toHaveCount(4);
  const states = root.locator('.state-list');
  await expect(states.locator('.state-row')).toHaveCount(7);
  await expect(states.locator('[data-value="0"]')).toHaveClass('bar empty');
  await expect(states.locator('[data-value="unknown"]')).toHaveClass('bar unknown');
  await expect(states.locator('[data-value="unknown"]').locator('..').locator('.v')).toHaveText('—');
  await expect(root.locator('input, textarea, form')).toHaveCount(0);
  await expect(root.locator('main')).not.toContainText(/Gemini|Grok|OAuth/);
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('Claude Code');
  await expect(steps.nth(0)).toContainText('Codex');
  await expect(steps.nth(1)).toContainText(ko ? '계정에 저장' : 'save it to your account');
  await expect(root.locator('#how .sec-head')).toContainText(ko ? '비밀번호와 쿠키는 웹으로 보내지 않습니다.' : 'passwords and cookies never go to the web app.');
  await expect(root.locator('.plan')).toHaveCount(3);
  await expect(root.locator('#pricing')).toContainText('2,990');
  await expect(root.locator('#pricing')).toContainText('5,990');
  await expect(root.locator('#pricing')).toContainText(ko ? '신규 가입은 준비 중' : 'Public signup is closed');
  await expect(root.locator('#pricing button')).toHaveCount(0);
  await expect(root.locator('.plan:not(.now) a')).toHaveCount(0);
  const footer = root.getByRole('navigation', { name: ko ? '운영 안내' : 'Service information', exact: true });
  for (const href of ['/terms', '/privacy', '/support', 'https://github.com/quotadock-dev/quotadock', '/THIRD_PARTY_NOTICES.md']) {
    await expect(footer.locator(`a[href="${href}"]`)).toHaveCount(1);
  }
  await target(primary);
  await contained(example, root.locator('main'));
  const openingBox = await rect(root.locator('.hero-copy')), exampleBox = await rect(example);
  if (width >= 1280) expect(exampleBox.x).toBeGreaterThanOrEqual(openingBox.x + openingBox.width);
  else if (width <= 768) expect(exampleBox.y).toBeGreaterThanOrEqual(openingBox.y + openingBox.height);
  if (ko && width >= 1280) {
    const plans = await rect(root.locator('.plans'));
    expect(plans.width).toBeLessThanOrEqual(800);
    expect(Math.abs(plans.x + plans.width / 2 - width / 2)).toBeLessThanOrEqual(1);
  }
  expect(await root.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(242, 244, 246)');
  for (const selector of ['h1', 'h2', 'h3', '.lead', '.cta-note', '.caption', '.steps p', '.pct-u', '.btn', '.desc']) {
    for (const node of await root.locator(selector).all()) expect(await contrast(node)).toBeGreaterThanOrEqual(4.5);
  }
  await noOverflow(page, width);
  if (process.env.CAPTURE_WEB) {
    await page.screenshot({ path: `.amp/in/artifacts/design-${browserName}-landing-final-${language}-${width}x${height}.png`, fullPage: true });
    if (width === 390 || width === 1280) await page.screenshot({ path: `.amp/in/artifacts/design-${browserName}-landing-first-screen-${language}-${width}x${height}.png` });
  }

  await expect(root.locator('.lang button[aria-pressed=true]')).toHaveText(ko ? '한국어' : 'English');
  await selectLanguage(page, language === 'ko' ? 'en' : 'ko');
  await expect(page.locator('html')).toHaveAttribute('lang', language === 'ko' ? 'en' : 'ko');
  await primary.focus(); await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#demo$/);
  await expect(example).toBeInViewport(); await expect(example).toBeFocused();
  expect(requests.every(url => new URL(url).origin === new URL(page.url()).origin && !/\/v[12]\//.test(url))).toBe(true);
  expect(errors).toEqual([]);
});

for (const language of ['en', 'ko'] as const) test(`G22 landing doubled text ${language}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 1000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(value => localStorage.setItem('quotadock.language', value), language);
  await page.goto('/'); await page.evaluate(async () => { await document.fonts.ready; });
  const root = page.locator('.landing'), title = root.getByRole('heading', { level: 1 });
  const original = await title.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  await doubleText(page, '.landing, .landing *');
  expect(await title.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(original * 2 - .1);
  await noOverflow(page, 320);
  for (const selector of ['h1', '.lead', '.cta-note', '.btn', '.steps li', '.ai-card', '.meter', '.footer']) {
    for (const node of await root.locator(selector).all()) await noClipping(node);
  }
  await expect(root.locator('.ai-card .bar')).toHaveCount(4);
  await expect(root.locator('.caption')).toBeVisible();
  const primary = root.locator('.cta-row a').first();
  await target(primary); await primary.focus(); await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#demo$/);
  await expect(root.locator('#demo')).toBeInViewport(); await expect(root.locator('#demo')).toBeFocused();
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/design-${browserName}-landing-double-text-${language}-320.png`, fullPage: true });
});

test('V2 gauges animate current width/color but announce final readings, and respect motion changes', async ({ page }) => {
  await page.clock.install(); await page.goto('/');
  const gauge = page.locator('#demo [data-value="72"]');
  await expect(gauge.locator('.pct-n')).toHaveText('0%');
  await expect(gauge.getByRole('img')).toHaveAccessibleName(/72%.*Plenty left/);
  await page.clock.runFor(850);
  const partial = Number((await gauge.locator('.pct-n').innerText()).replace('%', ''));
  expect(partial).toBeGreaterThan(0); expect(partial).toBeLessThan(72);
  expect(await gauge.locator('.bar > span').evaluate(node => getComputedStyle(node).backgroundImage)).toBe('none');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(gauge.locator('.pct-n')).toHaveText('72%');
  await expect(page.locator('.landing')).not.toHaveAttribute('data-motion', 'active');
  for (const section of await page.locator('[data-reveal]').all()) expect(await section.evaluate(node => getComputedStyle(node).opacity)).toBe('1');
});

for (const fallback of ['reduced', 'no-observer'] as const) test(`V2 effect fallback ${fallback} keeps final values and all sections visible`, async ({ page }) => {
  if (fallback === 'reduced') await page.emulateMedia({ reducedMotion: 'reduce' });
  else await page.addInitScript(() => { delete (window as unknown as Record<string, unknown>).IntersectionObserver; });
  await page.goto('/');
  await expect(page.locator('#demo .pct-n')).toHaveText(['72%', '91%', '84%', '24%']);
  await expect(page.locator('.landing')).not.toHaveAttribute('data-motion', 'active');
  for (const section of await page.locator('[data-reveal]').all()) expect(await section.evaluate(node => getComputedStyle(node).opacity)).toBe('1');
});

test('V2 footer language keeps failed storage choices local and recovers persistence', async ({ page }) => {
  await page.addInitScript(() => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) { if (key === 'quotadock.language' && value === 'ko') throw new Error('blocked'); return original.call(this, key, value); }; });
  await page.goto('/');
  const korean = page.locator('.lang').getByRole('button', { name: '한국어' });
  await korean.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.locator('#language-save-status')).toHaveAttribute('role', 'status');
  await expect(page.locator('#language-save-status')).toContainText('저장하지 못했습니다');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBeNull();
  await selectLanguage(page, 'en'); await expect(page.locator('#language-save-status')).toBeEmpty();
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

for (const path of ['/terms', '/privacy', '/support', '/api-account?mode=register']) test(`existing example link from ${path} reaches the V2 cards`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('quotadock.language', 'en'));
  await page.route('**/v2/web/**', route => new URL(route.request().url()).pathname.endsWith('/config')
    ? route.fulfill({ json: { enabled: true, termsVersion: 'synthetic-v1', legalReady: false, custodyReady: false, providers: [] } })
    : route.fulfill({ status: 401 }));
  await page.goto(path);
  await page.getByRole('link', { name: path.startsWith('/api-account') ? 'View usage example' : 'Usage example', exact: true }).click();
  await expect(page).toHaveURL(/\/#example$/);
  await expect(page.locator('#demo')).toBeInViewport();
  await expect(page.locator('#demo .ai-card')).toHaveCount(2);
});
