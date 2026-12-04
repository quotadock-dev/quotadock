import { test, expect, type Page } from '@playwright/test';
import type { UsageReport } from '../src/usage';
import { selectLanguage } from './language-control';
test.use({ locale: 'ko-KR' });

async function waitForFonts(page: Page) {
  await page.evaluate(async () => { await document.fonts.ready; });
}

const introductionTextBlocks = '.hero-copy h1, .hero-copy .lead, .cta-note, .cta-row a, .caption, .ai-name, .ai-plan, .meter-top span, .meter-foot span, .ai-foot, .sec-head h2, .sec-head p, .state-row .v, .state-row .lvl, .state-row .stale, .state-row .desc, .steps h3, .steps p, .plan-name, .price, .plan li span, .plan li b, .plan .btn, .plan-note, .closing a, .faq dt, .faq dd, .footer-links a, .lang button, .footer .small';

async function expectTextFits(page: Page, selector: string) {
  // Inspect rendered text fragments, not just document width: overflow:hidden and
  // fixed-height boxes can hide a bad wrap without creating a page scrollbar.
  const clipped = await page.locator(selector).evaluateAll(elements => elements.flatMap(element => {
    const box = element.getBoundingClientRect();
    const clipsVertically = ['hidden', 'clip'].includes(getComputedStyle(element).overflowY);
    const range = document.createRange(); range.selectNodeContents(element);
    // Ink can extend beyond a tight line-height without being clipped. Only
    // reject vertical overhang when the element actually clips its contents.
    return [...range.getClientRects()].some(rect => rect.width > 0 && rect.height > 0 &&
      (rect.left < box.left - 1 || rect.right > box.right + 1 ||
        (clipsVertically && (rect.top < box.top - 1 || rect.bottom > box.bottom + 1))))
      ? [element.textContent] : [];
  }));
  expect(clipped, 'Text must wrap inside its own box without clipping').toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function boardAccount(page: Page, reports: () => UsageReport[]) {
  await page.route('**/v2/web/**', route => {
    const path = new URL(route.request().url()).pathname;
    const json = path.endsWith('/config') ? { enabled: true, termsVersion: 'test-v1', legalReady: true, custodyReady: false, providers: [] }
      : path.endsWith('/session') ? { user: { id: 'test-owner', username: 'test_owner' }, termsVersion: 'test-v1', consentRequired: false }
        : path.endsWith('/usage') ? { reports: reports() } : path.endsWith('/connections') ? { connections: [] } : null;
    return json === null ? route.fulfill({ status: 204 }) : route.fulfill({ json });
  });
}

for (const language of ['en', 'ko'] as const) for (const width of [320, 1440]) for (const fontUnavailable of [false, true]) test(`local webfont ${fontUnavailable ? 'failure fallback' : 'loaded'} ${language} ${width}`, async ({ page, browserName }) => {
  const fontPath = '/fonts/NotoSansKR-variable.ttf';
  const requests: string[] = [], blocked: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.setViewportSize({ width, height: 1000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Select the language before first paint so both scripts exercise font loading.
  await page.addInitScript(language => localStorage.setItem('quotadock.language', language), language);
  if (fontUnavailable) await page.route('**/fonts/**', route => {
    blocked.push(new URL(route.request().url()).pathname);
    return route.abort('failed');
  });
  const response = fontUnavailable ? null : page.waitForResponse(response => new URL(response.url()).pathname === fontPath);
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', language);
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText(language === 'ko' ? 'AI 사용량을한곳에서' : 'AI usage.All together.');
  // document load/preload may finish before React renders text. Exercise the
  // registered face explicitly before observing its decoding/failure state.
  const decoded = await page.evaluate(() => document.fonts.load('400 16px "Noto Sans KR"', '한글 Allowmark 123').then(faces => faces.length > 0, () => false));
  await waitForFonts(page);
  const faces = await page.evaluate(() => [...document.fonts]
    .filter(face => face.family.replace(/["']/g, '') === 'Noto Sans KR')
    .map(face => face.status));
  if (fontUnavailable) {
    expect(blocked).toContain(fontPath);
    expect(decoded).toBe(false);
    expect(faces).toContain('error');
    expect(faces).not.toContain('loaded');
  } else {
    const fontResponse = await response!;
    expect(fontResponse.status()).toBe(200);
    expect([...((await fontResponse.body()).subarray(0, 4))]).toEqual([0, 1, 0, 0]); // TrueType signature, not an HTML SPA fallback.
    expect(decoded).toBe(true);
    expect(faces).toContain('loaded'); // A URL or computed font-family alone does not prove decoding.
    const families = await page.locator('h1, .hero-copy .lead, .steps h3').evaluateAll(elements =>
      elements.map(element => getComputedStyle(element).fontFamily.split(',')[0].trim().replace(/["']/g, '')));
    expect(families).toHaveLength(5);
    expect(families.every(family => family === 'Noto Sans KR')).toBe(true);
    expect(await page.locator('.v2 p').evaluateAll(elements => elements.every(element => getComputedStyle(element).fontFamily.split(',')[0].trim().replace(/["']/g, '') === 'Noto Sans KR'))).toBe(true);
  }
  await expect(heading).toBeVisible();
  await expect(page.locator('.hero-copy .lead')).toHaveText(language === 'ko' ? 'Claude Code와 Codex에서 내보낸 사용량 보고서로 5시간·7일 한도를 한눈에 비교하세요.' : 'Compare the 5-hour and 7-day limits in usage reports exported from Claude Code and Codex.');
  await expect(page.locator('.cta-note')).toContainText(language === 'ko' ? '보고서는 직접 가져오며 자동으로 갱신되지 않습니다.' : 'Reports are imported manually and do not update automatically.');
  await expect(page.locator('#demo .caption')).toHaveText(language === 'ko' ? '예시 값입니다. 실제 계정 값이 아닙니다.' : 'Example values, not readings from a real account.');
  await expectTextFits(page, introductionTextBlocks);
  if (width === 320) {
    // Supporting copy must wrap, not be truncated or forced onto one line.
    const lines = await page.locator('.hero-copy .lead').evaluate(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      return new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size;
    });
    expect(lines).toBeGreaterThanOrEqual(2);
  }
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/introduction-${browserName}-font-${fontUnavailable ? 'fallback' : 'loaded'}-${language}-${width}.png`, fullPage: true });
  // One narrow representative per language, without another full-page capture.
  if (!fontUnavailable && width === 320) {
    await page.evaluate(() => {
      const original = [...document.querySelectorAll<HTMLElement>('.hero-copy, .hero-copy *')].map(element => ({ element, size: parseFloat(getComputedStyle(element).fontSize) }));
      for (const { element, size } of original) element.style.fontSize = `${size * 2}px`;
    });
    await waitForFonts(page);
    await expectTextFits(page, '.hero-copy h1, .hero-copy .lead, .cta-note, .cta-row a');
    if (language === 'ko') {
      // Explanatory sentences must not strand punctuation at large text sizes.
      const punctuationSharesLine = await page.locator('.hero-copy').evaluate(element => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const results: boolean[] = [];
        while (walker.nextNode()) {
          const node = walker.currentNode, text = node.textContent ?? '';
          for (let i = 1; i < text.length; i++) if (text[i] === '.') {
            const previous = document.createRange(), punctuation = document.createRange();
            previous.setStart(node, i - 1); previous.setEnd(node, i);
            punctuation.setStart(node, i); punctuation.setEnd(node, i + 1);
            results.push(Math.abs(previous.getBoundingClientRect().top - punctuation.getBoundingClientRect().top) < 1);
          }
        }
        return results;
      });
      expect(punctuationSharesLine).toEqual([true, true]);
    }
    // Preserve page margins around enlarged glyph ink, not a tight element crop.
    if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/introduction-${browserName}-font-double-text-${language}-${width}.png`, fullPage: true });
  }
  await page.getByRole('link', { name: language === 'ko' ? '사용량 예시 보기' : 'View usage example', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#demo$/);
  await expect(page.locator('#demo')).toBeInViewport();
  await expect(page.locator('#demo')).toBeFocused();
  await expect(page.locator('#refresh-policy')).toHaveText(language === 'ko' ? '아니요. 가져온 보고서 기준 값만 보여줍니다. 새 값을 보려면 보고서를 다시 가져오세요.' : 'No. These are imported snapshots. Import another report to see newer readings.');
  await expect(page.locator('#how .steps').getByRole('listitem')).toHaveCount(3);
  // Stronger than a provider denylist: no font stylesheet, font, or other request
  // may leave this origin, even when the local font fails.
  expect(requests.every(url => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
});

for (const width of [320, 390, 1440]) test(`service introduction with labeled synthetic usage and truthful navigation ${width}`, async ({ page, browserName }) => {
  const requests: string[] = [], errors: string[] = [];
  page.on('request', r => requests.push(r.url())); page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ reducedMotion: 'reduce' }); await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('AI 사용량을한곳에서');
  await expect(page.locator('.hero-copy .lead')).toHaveText('Claude Code와 Codex에서 내보낸 사용량 보고서로 5시간·7일 한도를 한눈에 비교하세요.');
  await expect(page.locator('.cta-note')).toContainText('보고서는 직접 가져오며 자동으로 갱신되지 않습니다.');
  const example = page.getByRole('group', { name: '사용량 예시', exact: true });
  await expect(example).toHaveCount(1);
  await expect(example.locator('.caption')).toHaveText('예시 값입니다. 실제 계정 값이 아닙니다.');
  await expect(example.getByRole('article')).toHaveCount(2);
  await expect(example.getByRole('img')).toHaveCount(4);
  for (const [provider, values, plan, time] of [['Claude Code', [72, 91], '요금제 미확인', '12월 3일 09:12'], ['Codex', [84, 24], 'Plus', '12월 3일 09:15']] as const) {
    const card = example.getByRole('article', { name: provider, exact: true });
    await expect(card.locator('.pct-n')).toHaveText(values.map(value => `${value}%`));
    await expect(card.locator('.ai-plan')).toHaveText(plan);
    await expect(card.locator('.ai-foot')).toHaveText(`보고서 기준 ${time}`);
    await expect(card.locator('.ai-foot b')).toHaveCSS('font-variant-numeric', /\btabular-nums\b/);
    for (const [index, value] of values.entries()) {
      const gauge = card.getByRole('img').nth(index);
      await expect(gauge).toHaveAccessibleName(`${index === 0 ? '5시간' : '7일'} ${value}% 남음, ${value >= 50 ? '잔량 여유' : '잔량 주의'}`);
      expect(await gauge.locator('span').evaluate(element => (element as HTMLElement).style.width)).toBe(`${value}%`);
    }
    await expect(card.locator('.meter-foot span:last-child')).toHaveText(['리셋 시각 미확인', '리셋 시각 미확인']);
  }
  await expect(example.getByText('잔량 주의', { exact: true })).toBeVisible();
  await expect(page.getByRole('slider')).toHaveCount(0);
  await expect(page.locator('.product-preview')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(/Gemini|Grok|리셋:|Max 요금제/);
  await expect(page.locator('#how h3')).toHaveText(['보고서 만들기', '가져오기', '잔량 비교하기']);
  await expect(page.locator('#how')).toContainText('AI 서비스 비밀번호와 쿠키는 웹으로 보내지 않습니다.');
  await expect(page.locator('#pricing .plan')).toHaveCount(3);
  await expect(page.locator('#pricing .price')).toHaveText(['₩0/ 월', '₩2,990/ 월', '₩5,990/ 월']);
  await expect(page.locator('#pricing .plan-badge')).toHaveText(['기존 계정 이용 가능', '출시 예정', '출시 예정']);
  await expect(page.locator('#pricing .sec-head')).toContainText('유료 요금제는 출시 전이며 여기서는 결제를 받지 않습니다. 신규 가입은 준비 중입니다.');
  await expect(page.locator('#pricing .plan-note')).toContainText('API 연결과 자동 수집기는 여기서 아직 제공하지 않습니다.');
  await expect(page.locator('#pricing').getByRole('button')).toHaveCount(0);
  await expect(page.locator('#pricing').getByRole('link')).toHaveCount(1);
  await expect(page.locator('#pricing').getByRole('link')).toHaveAttribute('href', '/app');
  await expect(page.locator('.cta-row .btn-primary')).toHaveText('사용량 예시 보기');
  await expect(page.locator('.cta-row .btn-primary')).toHaveAttribute('href', '#demo');
  await expect(page.locator('.cta-row .btn-secondary')).toHaveText('로그인');
  await expect(page.locator('.cta-row .btn-secondary')).toHaveAttribute('href', '/app');
  await waitForFonts(page);
  await expectTextFits(page, introductionTextBlocks);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.CAPTURE_WEB) {
    await page.screenshot({ path: `.amp/in/artifacts/introduction-${browserName}-main-ko-${width}.png`, fullPage: true });
    await page.locator('.lang').screenshot({ path: `.amp/in/artifacts/introduction-${browserName}-language-ko-${width}.png` });
  }
  await page.getByRole('link', { name: '사용량 예시 보기', exact: true }).click(); await expect(page).toHaveURL(/#demo$/);
  await expect(example).toBeInViewport();
  // Mobile cards may extend below the first viewport; inspect each after scrolling.
  for (const card of await example.getByRole('article').all()) {
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport();
  }
  await example.locator('.caption').scrollIntoViewIfNeeded();
  await expect(example.locator('.caption')).toBeVisible();
  expect(requests.every(url => new URL(url).origin === new URL(page.url()).origin && !/\/v[12]\//.test(url))).toBe(true);
  expect(errors).toEqual([]);
  await page.route('**/v2/web/config', route => route.fulfill({ json: { enabled: false, legalReady: false, custodyReady: false, termsVersion: '', providers: [] } }));
  await page.locator('.cta-row').getByRole('link', { name: '로그인', exact: true }).click(); await expect(page).toHaveURL(/\/app$/); await page.reload();
  await expect(page.getByText('웹 계정이 활성화되지 않았습니다.')).toBeVisible();
  // Keep the disabled-account gate above, then verify the real anonymous login
  // entry with disposable API responses, not a landing-page imitation form.
  await page.route('**/v2/web/config', route => route.fulfill({ json: { enabled: true, legalReady: true, custodyReady: false, termsVersion: 'test-v1', providers: [] } }));
  await page.route('**/v2/web/session', route => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
  await page.goto('/');
  await page.locator('.cta-row').getByRole('link', { name: '로그인', exact: true }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByLabel('사용자 이름', { exact: true })).toBeVisible();
  await expect(page.getByLabel('비밀번호', { exact: true })).toHaveAttribute('type', 'password');
  await expect(page.getByRole('button', { name: '로그인', exact: true })).toBeEnabled();
  expect(errors).toEqual([]);
});

for (const language of ['en', 'ko'] as const) for (const width of [320, 1440]) test(`independent quota color and text boundaries ${language} ${width}`, async ({ page, browserName }) => {
  const receivedAt = new Date().toISOString();
  const report: UsageReport = { provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', providerObservedAt: null, receivedAt, importedAt: receivedAt, plan: null, windows: [] };
  const codex: UsageReport = { ...report, provider: 'codex', source: 'official_status_copy', plan: 'Pro 200', windows: [{ label: 'fiveHour', remainingPercent: 23, resetText: '10:32 on 24 Nov' }, { label: 'sevenDay', remainingPercent: 87, resetText: null }] };
  const cases = [
    { value: 0, level: 'low', color: 'rgb(240, 149, 145)', en: 'None left', ko: '잔량 없음' },
    { value: 10, level: 'low', color: 'rgb(240, 149, 145)', en: 'Low remaining', ko: '잔량 부족' },
    { value: 11, level: 'warning', color: 'rgb(240, 206, 126)', en: 'Getting low', ko: '잔량 주의' },
    { value: 30, level: 'warning', color: 'rgb(240, 206, 126)', en: 'Getting low', ko: '잔량 주의' },
    { value: 31, level: 'normal', color: 'rgb(185, 231, 208)', en: 'Plenty left', ko: '잔량 여유' },
    { value: 100, level: 'normal', color: 'rgb(185, 231, 208)', en: 'Plenty left', ko: '잔량 여유' },
    { value: 10.01, level: 'warning', color: 'rgb(240, 206, 126)', en: 'Getting low', ko: '잔량 주의' },
    { value: 30.01, level: 'normal', color: 'rgb(185, 231, 208)', en: 'Plenty left', ko: '잔량 여유' },
  ];
  await page.setViewportSize({ width, height: 1000 });
  await boardAccount(page, () => [report, codex]);
  for (let i = 0; i < cases.length; i += 2) {
    const pair = cases.slice(i, i + 2);
    report.windows = pair.map((c, index) => ({ label: index === 0 ? 'fiveHour' : 'sevenDay', remainingPercent: c.value, resetText: null }));
    await page.goto('/app');
    await selectLanguage(page, language);
    const card = page.getByRole('article', { name: 'Claude Code', exact: true });
    await expect(card.locator('.usage-window')).toHaveCount(2);
    for (const [index, c] of pair.entries()) {
      const window = card.locator('.usage-window').nth(index), meter = window.getByRole('meter'), state = window.locator('.usage-quota-state');
      await expect(window.locator('strong')).toHaveText(`${c.value}%${language === 'ko' ? ' 남음' : ' left'}`);
      await expect(state).toHaveText(c[language]);
      await expect(state).toHaveCSS('color', c.color);
      await expect(meter).toHaveAttribute('data-level', c.level);
      await expect(meter).toHaveAttribute('value', String(c.value));
      await expect(meter).toHaveAttribute('aria-label', `Claude Code ${index === 0 ? 'fiveHour' : 'sevenDay'} ${language === 'ko' ? '남은 사용량' : 'remaining'}`);
      const gaugeColor = await meter.evaluate(n => getComputedStyle(n).getPropertyValue('--gauge-color').trim());
      expect(gaugeColor).toBe(c.level === 'low' ? '#f09591' : c.level === 'warning' ? '#f0ce7e' : '#b9e7d0');
      expect((await meter.boundingBox())!.height).toBeGreaterThanOrEqual(18);
      expect(Math.abs((await meter.boundingBox())!.width - (await window.boundingBox())!.width)).toBeLessThanOrEqual(1);
    }
    const codexCard = page.getByRole('article', { name: 'Codex', exact: true });
    await expect(codexCard).toContainText('Pro 200');
    await expect(codexCard.locator('.usage-window strong')).toHaveText(language === 'ko' ? ['23% 남음', '87% 남음'] : ['23% left', '87% left']);
    await expect(card.locator('.usage-provider p')).toHaveCount(0);
    await expect(card.locator('.usage-reset')).toHaveCount(0);
    await expect(codexCard.locator('.usage-reset')).toHaveCount(1);
    await expect(codexCard.locator('.usage-reset')).toContainText('10:32 on 24 Nov');
    await expect(card.locator('.usage-reading strong').first()).toHaveCSS('font-variant-numeric', 'tabular-nums');
    await expect(card.locator('.usage-provenance time')).toHaveAttribute('datetime', receivedAt);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (process.env.CAPTURE_WEB) {
      await waitForFonts(page);
      await page.locator('.personal-usage > .usage-cards').screenshot({ path: `.amp/in/artifacts/rework-${browserName}-quota-boundaries-${language}-${width}-${i}.png` });
    }
  }
});

for (const language of ['en', 'ko'] as const) for (const width of [320, 1440]) test(`unknown and absent differ from zero in older reports ${language} ${width}`, async ({ page, browserName }) => {
  const receivedAt = '2026-01-02T03:04:05.000Z';
  const claude: UsageReport = { provider: 'claude', source: 'claude_code_statusline', identity: 'unverified', providerObservedAt: null, receivedAt, importedAt: '2026-01-03T00:00:00.000Z', plan: null, windows: [{ label: 'fiveHour', remainingPercent: 0, resetText: '1970-01-01T00:00:00.000Z' }, { label: 'sevenDay', remainingPercent: null, resetText: null }] };
  const codex: UsageReport = { ...claude, provider: 'codex', source: 'official_status_copy', plan: 'Pro 200', windows: [{ label: 'sevenDay', remainingPercent: 87, resetText: null }] };
  await boardAccount(page, () => [claude, codex]); await page.setViewportSize({ width, height: 1000 }); await page.goto('/app');
  await selectLanguage(page, language);
  const card = page.getByRole('article', { name: 'Claude Code', exact: true });
  await expect(card).toHaveClass(/usage-stale/);
  await expect(card.locator('.usage-origin')).toHaveText(language === 'ko' ? '이전 내보내기' : 'Older export');
  await expect(card.locator('.usage-reading-note')).toContainText(language === 'ko' ? '현재 잔량은 알 수 없습니다' : 'Current remaining usage is unknown');
  await expect(card.locator('.usage-window strong')).toHaveText(language === 'ko' ? ['0% 남음', '알 수 없음 남음'] : ['0% left', 'Unknown left']);
  await expect(card.getByRole('meter')).toHaveCount(1);
  await expect(card.getByRole('meter')).toHaveAttribute('value', '0');
  await expect(card.getByRole('meter')).toHaveAttribute('aria-valuetext', '0% · previous export / 이전 내보내기');
  await expect(card.locator('.usage-quota-state')).toHaveText(language === 'ko' ? ['당시: 잔량 없음', '당시: 수치 없음'] : ['At export: None left', 'At export: No reading']);
  await expect(card.locator('.usage-quota-state').last()).toHaveCSS('color', 'rgb(161, 161, 170)');
  await expect(card.locator('.usage-missing')).toHaveCount(0); // Supplied with no reading is not an absent window.
  await expect(card.locator('.usage-provenance')).toContainText(language === 'ko' ? '제공자 최신성·계정 귀속 미검증' : 'Provider freshness and account attribution unverified');
  await expect(card.locator('.usage-provenance time')).toHaveAttribute('datetime', receivedAt);
  await expect(card.locator('.usage-reset').first()).toContainText('1970-01-01T00:00:00.000Z');
  await expect(card.locator('.usage-reset')).toHaveCount(1);
  const codexCard = page.getByRole('article', { name: 'Codex', exact: true });
  await expect(codexCard.locator('.usage-reset')).toHaveCount(0);
  await expect(codexCard.locator('.usage-window')).toHaveCount(1);
  await expect(codexCard.locator('.usage-quota-state')).toHaveText(language === 'ko' ? '당시: 잔량 여유' : 'At export: Plenty left');
  await expect(codexCard.locator('.usage-missing')).toHaveText(language === 'ko' ? '이 보고서에는 5시간 값이 없습니다. 요금제에 해당 한도가 없다는 뜻은 아닙니다.' : '5-hour not supplied in this report. This does not mean your plan has no such limit.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await waitForFonts(page);
  await expectTextFits(page, '.personal-usage .usage-reading, .personal-usage .usage-reading-note, .personal-usage .usage-missing, .personal-usage .usage-provenance');
  if (process.env.CAPTURE_WEB) await page.locator('.personal-usage > .usage-cards').screenshot({ path: `.amp/in/artifacts/rework-${browserName}-quota-older-unknown-${language}-${width}.png` });
  codex.windows = [{ label: 'fiveHour', remainingPercent: 0, resetText: null }]; await page.reload();
  await expect(codexCard.locator('.usage-missing')).toHaveText(language === 'ko' ? '이 보고서에는 7일 값이 없습니다. 요금제에 해당 한도가 없다는 뜻은 아닙니다.' : '7-day not supplied in this report. This does not mean your plan has no such limit.');
  await expect(card.locator('.usage-provenance time')).toHaveAttribute('datetime', receivedAt);
  await waitForFonts(page);
  await page.evaluate(() => {
    const original = [...document.querySelectorAll<HTMLElement>('.usage-card, .usage-card *')].map(element => ({ element, size: parseFloat(getComputedStyle(element).fontSize) }));
    for (const { element, size } of original) element.style.fontSize = `${size * 2}px`;
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.CAPTURE_WEB) await page.locator('.personal-usage > .usage-cards').screenshot({ path: `.amp/in/artifacts/rework-${browserName}-quota-double-text-${language}-${width}.png` });
});

for (const width of [320, 768, 1440]) test(`service introduction whole-page text scaling ${width}`, async ({ page, browserName }) => {
  await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ reducedMotion: 'reduce' }); await page.goto('/');
  await waitForFonts(page);
  await page.evaluate(() => {
    const original = [...document.querySelectorAll<HTMLElement>('body, body *')].map(element => ({ element, size: parseFloat(getComputedStyle(element).fontSize) }));
    for (const { element, size } of original) element.style.fontSize = `${size * 2}px`;
  });
  await expectTextFits(page, introductionTextBlocks);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.CAPTURE_WEB) await page.screenshot({ path: `.amp/in/artifacts/introduction-${browserName}-double-text-${width}.png`, fullPage: true });
});

for (const width of [320, 1440]) test(`navigation keyboard order ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('Tab'); await expect(page.getByRole('link', { name: '본문으로 건너뛰기' })).toBeFocused();
  // The V2 mobile header hides in-page navigation at 420px. Hidden links must
  // not become expected Tab stops; continue through the visible hero actions.
  const targets = page.locator('header a:visible, .cta-row a:visible');
  await expect(targets).toHaveText(width === 320
    ? ['Allowmark', '로그인', '사용량 예시 보기', '로그인']
    : ['Allowmark', '사용량 예시', '가져오는 방법', '요금제', '로그인', '사용량 예시 보기', '로그인']);
  for (const target of await targets.all()) {
    await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    const box = (await target.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }
  // A same-URL navigation may retain the focused header control. Start a new document.
  await page.goto('about:blank'); await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: '본문으로 건너뛰기' })).toBeFocused();
  await page.keyboard.press('Enter'); await expect(page.locator('main')).toBeFocused();
});
