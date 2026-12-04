import type { Page } from '@playwright/test';

export async function selectLanguage(page: Page, language: 'en' | 'ko') {
  const footer = page.locator('.landing .lang');
  if (await footer.count()) { await footer.getByRole('button', { name: language === 'ko' ? '한국어' : 'English', exact: true }).click(); return; }
  const menu = page.locator('.language-menu');
  if (await menu.getAttribute('open') === null) await menu.locator('summary').click();
  await menu.getByRole('button', { name: language === 'ko' ? '한국어' : 'English', exact: true }).click();
}
