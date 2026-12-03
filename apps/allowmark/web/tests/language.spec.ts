import { test, expect } from '@playwright/test';
import { selectLanguage } from './language-control';

test.use({ locale: 'en-US' });
for (const [languages, expected] of [[['fr-FR', 'ko-KR', 'en-US'], 'ko'], [['fr-FR', 'en-US', 'ko-KR'], 'en'], [['fr-FR'], 'en'], [[], 'ko']] as const) test(`silent system resolution ${languages.join(',')}`, async ({ page }) => {
  await page.addInitScript(languages => { Object.defineProperty(navigator, 'languages', { configurable: true, value: languages }); Object.defineProperty(navigator, 'language', { configurable: true, value: 'ko-KR' }); }, languages);
  await page.goto('/terms'); await expect(page.locator('html')).toHaveAttribute('lang', expected);
  await expect(page.locator('header select')).toHaveCount(0);
  const menu = page.locator('.language-menu');
  await expect(menu.locator('summary')).toContainText(expected === 'ko' ? '한국어' : 'English');
  await expect(menu.locator('summary')).toHaveAccessibleName(expected === 'ko' ? '한국어 — 언어 선택' : 'English — Choose language');
  await expect(menu).not.toHaveAttribute('open');
  await expect(menu.getByRole('button', { name: 'English', exact: true })).toBeHidden();
  await menu.locator('summary').click();
  await expect(menu.getByRole('button', { name: expected === 'ko' ? '한국어' : 'English', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await selectLanguage(page, 'en');
  await expect(menu).not.toHaveAttribute('open');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBe('en');
  await page.evaluate(() => { Object.defineProperty(navigator, 'languages', { configurable: true, value: ['ko-KR'] }); window.dispatchEvent(new Event('languagechange')); });
  await expect(page.locator('html')).toHaveAttribute('lang', 'en'); await page.reload(); await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('system remains responsive until an explicit choice', async ({ page }) => {
  await page.goto('/terms');
  await page.locator('.language-menu summary').click();
  await expect(page.getByRole('button', { name: 'English', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => { Object.defineProperty(navigator, 'languages', { configurable: true, value: ['ko-KR'] }); window.dispatchEvent(new Event('languagechange')); });
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.getByRole('button', { name: '한국어', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBeNull();
});

test('saved Korean preference overrides the system and survives reload', async ({ page }) => {
  await page.goto('/terms'); await selectLanguage(page, 'ko');
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page).toHaveTitle('Allowmark — AI 사용량 대시보드');
  await expect(page.locator('.language-menu summary')).toHaveAccessibleName('한국어 — 언어 선택');
  await page.locator('.language-menu summary').click();
  await expect(page.getByRole('button', { name: '한국어', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'English', exact: true })).toHaveAttribute('aria-pressed', 'false');
});

for (const mode of ['invalid', 'blocked']) test(`storage ${mode} does not break the language control`, async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(mode => { if (mode === 'blocked') Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } }); else localStorage.setItem('quotadock.language', 'unsupported'); }, mode);
  await page.goto('/terms'); await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await selectLanguage(page, 'ko'); await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.locator('.language-menu')).not.toHaveAttribute('open');
  if (mode === 'blocked') { await expect(page.locator('#language-save-status')).toContainText('저장하지 못했습니다'); await expect(page.locator('.language-menu summary')).toHaveAttribute('aria-describedby', 'language-save-status'); }
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'quotadock.language', newValue: 'en' })));
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko'); expect(errors).toEqual([]);
});

test('failed save keeps the current choice and a later save recovers', async ({ page }) => {
  await page.goto('/terms'); await selectLanguage(page, 'en');
  await page.evaluate(() => { const original = Storage.prototype.setItem; Storage.prototype.setItem = function(k, v) { if (k === 'quotadock.language' && v === 'ko') throw new Error('blocked'); return original.call(this, k, v); }; });
  await selectLanguage(page, 'ko'); await expect(page.locator('#language-save-status')).toHaveAttribute('role', 'status');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.locator('.language-menu')).not.toHaveAttribute('open');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBe('en');
  await page.locator('.language-menu summary').click();
  await expect(page.getByRole('button', { name: '한국어', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await selectLanguage(page, 'en'); await expect(page.locator('#language-save-status')).toBeEmpty();
  await expect(page.locator('.language-menu summary')).not.toHaveAttribute('aria-describedby');
  await page.reload(); await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('real cross-tab storage sync ignores sessionStorage, clear restores system', async ({ page, context }) => {
  await page.goto('/terms'); await selectLanguage(page, 'en');
  await page.evaluate(() => { const frame = document.createElement('iframe'); frame.src = 'about:blank'; document.body.append(frame); });
  for (const clear of [false, true]) {
    const receipt = page.evaluate(() => new Promise(resolve => window.addEventListener('storage', event => resolve(event.storageArea === sessionStorage), { once: true })));
    await page.frames()[1].evaluate(clear => { if (clear) sessionStorage.clear(); else sessionStorage.setItem('quotadock.language', 'ko'); }, clear);
    expect(await receipt).toBe(true); await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  }
  const second = await context.newPage(); await second.goto('/terms'); await selectLanguage(second, 'ko');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(page.locator('.language-menu summary')).toHaveAccessibleName('한국어 — 언어 선택');
  await second.evaluate(() => localStorage.clear()); await expect(page.locator('html')).toHaveAttribute('lang', 'en'); await second.close();
});

test('keyboard can open, choose either language, and dismiss with Escape', async ({ page }) => {
  await page.goto('/terms');
  const menu = page.locator('.language-menu');
  const trigger = menu.locator('summary');
  await trigger.focus(); await page.keyboard.press('Enter');
  await expect(menu).toHaveAttribute('open', '');
  await page.keyboard.press('Tab');
  await expect(menu.getByRole('button', { name: '한국어', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
  await expect(menu).not.toHaveAttribute('open'); await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAccessibleName('한국어 — 언어 선택');
  await page.keyboard.press('Space'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
  await expect(menu.getByRole('button', { name: 'English', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(menu).not.toHaveAttribute('open'); await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter'); await page.keyboard.press('Tab'); await page.keyboard.press('Escape');
  await expect(menu).not.toHaveAttribute('open'); await expect(trigger).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('outside interaction and a second trigger click close without changing language', async ({ page }) => {
  await page.goto('/terms');
  const menu = page.locator('.language-menu');
  const trigger = menu.locator('summary');
  await trigger.click(); await expect(menu).toHaveAttribute('open', '');
  await page.getByRole('heading', { level: 1 }).click();
  await expect(menu).not.toHaveAttribute('open');
  await trigger.click(); await expect(menu).toHaveAttribute('open', '');
  await trigger.click(); await expect(menu).not.toHaveAttribute('open');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  expect(await page.evaluate(() => localStorage.getItem('quotadock.language'))).toBeNull();
});

for (const width of [320, 390, 1440]) test(`language changes stay local without horizontal overflow ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); await page.goto('/terms');
  await expect(page.locator('.language-menu summary')).toBeVisible();
  const requests: string[] = []; page.on('request', r => requests.push(r.url()));
  for (const language of ['ko', 'en'] as const) {
    await page.locator('.language-menu summary').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await selectLanguage(page, language); await expect(page.locator('html')).toHaveAttribute('lang', language);
    await expect(page).toHaveTitle(language === 'ko' ? 'Allowmark — AI 사용량 대시보드' : 'Allowmark — AI usage dashboard');
    await expect(page.locator('.language-menu')).not.toHaveAttribute('open');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  expect(requests).toEqual([]);
});
