import type { Page } from '@playwright/test';

export async function selectLanguage(page: Page, language: 'en' | 'ko') {
  const menu = page.locator('.language-menu');
  if (await menu.getAttribute('open') === null) await menu.locator('summary').click();
  await menu.getByRole('button', { name: language === 'ko' ? '한국어' : 'English', exact: true }).click();
}
