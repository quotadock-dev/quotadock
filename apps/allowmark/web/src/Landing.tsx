import { useEffect, useRef, useState } from 'react';
import type { Language } from './locale';

const source = 'https://github.com/quotadock-dev/quotadock';
const samples = [
  { id: 'claude', name: 'Claude Code', plan: ['Plan unknown', '요금제 미확인'], time: ['Dec 3, 09:12', '12월 3일 09:12'], values: [72, 91] },
  { id: 'codex', name: 'Codex', plan: ['Plus', 'Plus'], time: ['Dec 3, 09:15', '12월 3일 09:15'], values: [84, 24] },
];

function colorFor(value: number) {
  const red = [240, 68, 56], yellow = [245, 184, 0], green = [22, 179, 100];
  const [from, to, ratio]: [number[], number[], number] = value <= 12 ? [red, red, 0] : value < 28 ? [red, yellow, (value - 12) / 16] : value <= 42 ? [yellow, yellow, 0] : value < 58 ? [yellow, green, (value - 42) / 16] : [green, green, 0];
  return `rgb(${from.map((channel, index) => Math.round(channel + (to[index] - channel) * ratio)).join(',')})`;
}

function Gauge({ value, progress, label, ko, compact = false }: { value: number | null; progress: number; label: string; ko: boolean; compact?: boolean }) {
  const level = value === null ? 'unknown' : value >= 50 ? 'ok' : value >= 20 ? 'warn' : 'empty';
  const status = value === null ? ko ? '값 미확인' : 'Value unknown' : value >= 50 ? ko ? '잔량 여유' : 'Plenty left' : value >= 20 ? ko ? '잔량 주의' : 'Watch your usage' : value > 0 ? ko ? '잔량 부족' : 'Running low' : ko ? '소진' : 'Exhausted';
  const current = value === null ? 0 : value * progress;
  const description = `${label} ${value === null ? status : `${value}% ${ko ? '남음' : 'left'}, ${status}`}`;
  if (compact) return <><div><div className="v num">{value === null ? '—' : `${Math.round(current)}%`}</div><span className={`lvl lvl-${level}`}>{status}</span></div><div className={`bar${value === null ? ' unknown' : value === 0 ? ' empty' : ''}`} data-value={value ?? 'unknown'} role="img" aria-label={description}><span style={{ width: `${current}%`, background: colorFor(current) }} /></div></>;
  return <div className="meter" data-value={value ?? 'unknown'}>
    <div className="meter-top"><span className="win">{label}</span><span className="pct-n">{value === null ? '—' : `${Math.round(current)}%`}</span>{value !== null && <span className="pct-u">{ko ? '남음' : 'left'}</span>}</div>
    <div className={`bar${value === null ? ' unknown' : value === 0 ? ' empty' : ''}`} role="img" aria-label={description}><span style={{ width: `${current}%`, background: colorFor(current) }} /></div>
    <div className="meter-foot"><span className={`lvl lvl-${level}`}>{status}</span><span>{ko ? '리셋 시각 미확인' : 'Reset time unknown'}</span></div>
  </div>;
}

export function Landing({ language, choose, saveFailed }: { language: Language; choose: (language: Language) => void; saveFailed: boolean }) {
  const ko = language === 'ko', t = (en: string, korean: string) => ko ? korean : en;
  const root = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState({ hero: 1, states: 1 });
  const [seen, setSeen] = useState<string[]>(['states', 'how', 'pricing', 'faq']);
  const [motion, setMotion] = useState(false);
  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (preference.matches || !('IntersectionObserver' in window)) return;
    const frames = new Set<number>(), timers = new Set<ReturnType<typeof setTimeout>>();
    const animate = (key: 'hero' | 'states') => {
      const start = performance.now();
      const tick = (now: number) => {
        const elapsed = Math.min(1, (now - start) / 1500);
        setProgress(previous => ({ ...previous, [key]: 1 - (1 - elapsed) ** 3 }));
        if (elapsed < 1) { const frame = requestAnimationFrame(tick); frames.add(frame); }
      };
      frames.add(requestAnimationFrame(tick));
    };
    setProgress({ hero: 0, states: 0 }); setSeen([]); setMotion(true);
    timers.add(setTimeout(() => animate('hero'), 250));
    const observer = new IntersectionObserver(entries => entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const key = (entry.target as HTMLElement).dataset.reveal!;
      observer.unobserve(entry.target); setSeen(previous => previous.includes(key) ? previous : [...previous, key]);
      if (key === 'states') timers.add(setTimeout(() => animate('states'), 300));
    }), { threshold: .15 });
    root.current?.querySelectorAll('[data-reveal]').forEach(section => observer.observe(section));
    const stop = () => {
      timers.forEach(clearTimeout); frames.forEach(cancelAnimationFrame); observer.disconnect();
      setMotion(false); setProgress({ hero: 1, states: 1 }); setSeen(['states', 'how', 'pricing', 'faq']);
    };
    preference.addEventListener('change', stop);
    return () => { timers.forEach(clearTimeout); frames.forEach(cancelAnimationFrame); observer.disconnect(); preference.removeEventListener('change', stop); };
  }, []);
  const reveal = (key: string) => `screen reveal${seen.includes(key) ? ' in' : ''}`;
  return <div className="v2 landing" ref={root} data-motion={motion ? 'active' : undefined}>
    <a className="skip-link" href="#main">{t('Skip to content', '본문으로 건너뛰기')}</a>
    <header className="topbar"><div className="wrap topbar-in">
      <a className="brand" href="/" aria-label={t('Allowmark home', 'Allowmark 홈')}><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><rect x="1" y="1" width="26" height="26" rx="7" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M9 9.5v9M19 9.5v9M9 14h10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>Allowmark</a>
      <nav className="nav" aria-label={t('Main menu', '주 메뉴')}><a href="#demo">{t('Usage example', '사용량 예시')}</a><a href="#how">{t('How to import', '가져오는 방법')}</a><a href="#pricing">{t('Plans', '요금제')}</a><a className="nav-login" href="/app">{t('Sign in', '로그인')}</a></nav>
    </div></header>
    <main id="main" tabIndex={-1}>
      <section className="screen" aria-labelledby="hero-title"><div className="wrap hero2">
        <div className="hero-copy"><h1 className="h1" id="hero-title">{ko ? <>AI 사용량을<br />한곳에서</> : <>AI usage.<br />All together.</>}</h1><p className="lead">{t('Compare the 5-hour and 7-day limits in usage reports exported from Claude Code and Codex.', 'Claude Code와 Codex에서 내보낸 사용량 보고서로 5시간·7일 한도를 한눈에 비교하세요.')}</p>
          <div className="cta-row"><a className="btn btn-primary" href="#demo">{t('View usage example', '사용량 예시 보기')}</a><a className="btn btn-secondary" href="/app">{t('Sign in', '로그인')}</a></div>
          <p className="cta-note"><span aria-hidden="true">ⓘ</span>{t('Reports are imported manually and do not update automatically.', '보고서는 직접 가져오며 자동으로 갱신되지 않습니다.')}</p>
        </div>
        <div id="example" tabIndex={-1}><div id="demo" className="hero-stack" role="group" aria-label={t('Usage example', '사용량 예시')} tabIndex={-1}>
          {samples.map(card => <article className="ai-card" key={card.id} aria-labelledby={`sample-${card.id}`}><div className="ai-head"><span className="logo" aria-hidden="true"><img src={`/icons/${card.id}.svg`} width="24" height="24" alt="" /></span><div><h2 className="ai-name" id={`sample-${card.id}`}>{card.name}</h2><p className="ai-plan">{card.plan[ko ? 1 : 0]}</p></div></div>
            <div className="meters">{card.values.map((value, index) => <Gauge key={index} value={value} progress={progress.hero} label={index === 0 ? t('5 hours', '5시간') : t('7 days', '7일')} ko={ko} />)}</div><p className="ai-foot">{t('Report as of', '보고서 기준')} <b className="num">{card.time[ko ? 1 : 0]}</b></p>
          </article>)}<p className="caption">{t('Example values, not readings from a real account.', '예시 값입니다. 실제 계정 값이 아닙니다.')}</p>
        </div></div>
      </div><div className="wrap"><p className="scroll-hint" aria-hidden="true">{t('Scroll to explore', '내려서 더 보기')} ﹀</p></div></section>
      <section id="states" className={reveal('states')} data-reveal="states" aria-labelledby="states-title"><div className="wrap split">
        <div className="sec-head"><h2 className="h2" id="states-title">{ko ? <>남은 양은 색으로,<br />정확한 값은 숫자로</> : <>Color for the balance.<br />Numbers for precision.</>}</h2><p>{t('Green for plenty, yellow as it falls, red when running low. Exhausted and unknown are different states.', '많이 남으면 초록, 줄어들면 노랑, 얼마 안 남으면 빨강으로 바뀝니다. 다 쓴 것과 값을 모르는 것은 다르게 보여줍니다.')}</p><div className="scale"><span><i style={{ background: '#16B364' }} />{t('50% or more', '50% 이상')}</span><span><i style={{ background: '#F5B800' }} />20–49%</span><span><i style={{ background: '#F04438' }} />{t('Below 20%', '20% 미만')}</span></div></div>
        <div className="state-list">{[72, 34, 8, 0, null].map((value, index) => <div className="state-row" key={value ?? 'unknown'}><Gauge value={value} progress={progress.states} label="" ko={ko} compact /><p className="desc">{[
          t('At least 50% remains.', '50% 이상 남았습니다.'), t('20–49% remains. Watch your pace.', '20–49% 남았습니다. 쓰는 속도를 확인하세요.'), t('Less than 20% remains.', '20% 미만 남았습니다.'), t('The entire allowance has been used.', '한도를 모두 썼습니다.'), t('This window is absent from the report. It is not shown as 0%.', '보고서에 이 구간 값이 없습니다. 0%로 표시하지 않습니다.'),
        ][index]}</p></div>)}
          <div className="state-row"><div><div className="v" style={{ fontSize: 16 }}>{t('Nov 28', '11월 28일')}</div><span className="stale">{t('Older report', '오래된 보고서')}</span></div><p className="desc">{t('The report timestamp is old. Import a new report to replace it.', '보고서 기준 시각이 오래됐습니다. 새 보고서를 가져오면 바뀝니다.')}</p></div>
          <div className="state-row"><div><div className="v" style={{ fontSize: 16 }}>{t('Reset', '리셋')}</div><span className="lvl lvl-unknown">{t('Time unknown', '시각 미확인')}</span></div><p className="desc">{t('When a report has no reset time, we leave it unknown instead of estimating.', '보고서에 리셋 시각이 없으면 추정하지 않고 그대로 알려줍니다.')}</p></div>
        </div>
      </div></section>
      <section id="how" className={reveal('how')} data-reveal="how" aria-labelledby="how-title"><div className="wrap split"><div className="sec-head"><h2 className="h2" id="how-title">{t('Three steps are enough', '세 단계면 됩니다')}</h2><p>{t('AI service passwords and cookies never go to the web app. Import only usage readings.', 'AI 서비스 비밀번호와 쿠키는 웹으로 보내지 않습니다. 사용량 숫자만 가져갑니다.')}</p><p className="small">{t('See the report instructions in the ', '보고서를 만드는 자세한 방법은 ')}<a href={source}>{t('GitHub documentation', 'GitHub 문서')}</a>{ko && '에 있습니다.'}</p></div>
        <div className="panel"><ol className="steps" role="list"><li><h3 className="h3">{t('Prepare a report', '보고서 만들기')}</h3><p>{t('Create a usage-only report on your computer from Claude Code statusline or a supported Codex status report.', '내 컴퓨터에서 Claude Code statusline이나 지원 버전 Codex의 상태 정보로 사용량만 담은 보고서를 만듭니다.')}</p></li><li><h3 className="h3">{t('Import', '가져오기')}</h3><p>{t('Sign in to the web app, review the report and save it to your account.', '웹 앱에 로그인해 보고서 내용을 확인하고 계정에 저장합니다.')}</p></li><li><h3 className="h3">{t('Compare allowances', '잔량 비교하기')}</h3><p>{t('See the 5-hour and 7-day limits beside the original report timestamp.', '5시간·7일 한도를 보고서 기준 시각과 함께 나란히 봅니다.')}</p></li></ol></div>
      </div></section>
      <section id="pricing" className={reveal('pricing')} data-reveal="pricing" aria-labelledby="pricing-title"><div className="wrap"><div className="sec-head"><h2 className="h2" id="pricing-title">{t('Plans', '요금제')}</h2><p>{t('Manual imports are free. Paid plans are not released, and payments are not accepted here. Public signup is closed.', '수동 가져오기는 무료입니다. 유료 요금제는 출시 전이며 여기서는 결제를 받지 않습니다. 신규 가입은 준비 중입니다.')}</p></div>
        <div className="plans">{[['Free', '0', '3', '1'], ['Plus', '2,990', '10', '3'], ['Pro', '5,990', '25', '5']].map(([name, price, connections, collectors], index) => <div className={`plan${index === 0 ? ' now' : ''}`} key={name}><div className="plan-name">{name}<span className="plan-badge">{index === 0 ? t('Existing accounts', '기존 계정 이용 가능') : t('Planned', '출시 예정')}</span></div><div className="price">₩{price}<small>{t('/ month', '/ 월')}</small></div><ul><li><span>{t('Manual report imports', '보고서 직접 가져오기')}</span><b>{t('Included', '포함')}</b></li><li><span>{t('API connections (planned)', 'API 연결 (출시 예정)')}</span><b>{connections}{ko && '개'}</b></li><li><span>{t('Collectors (planned)', '자동 수집기 (출시 예정)')}</span><b>{collectors}{ko && '대'}</b></li></ul>{index === 0 && <a className="btn btn-primary" href="/app">{t('Sign in', '로그인해서 쓰기')}</a>}</div>)}</div>
        <p className="plan-note">{t('API connections and automatic collectors are not offered here yet. Connection counts are not AI subscription counts. Prices and capacities are proposals and may change before release.', 'API 연결과 자동 수집기는 여기서 아직 제공하지 않습니다. API 연결 수는 사용하는 AI 구독 수와 다릅니다. 가격과 용량은 출시 전 계획이며 바뀔 수 있습니다.')}</p>
      </div></section>
      <section id="faq" className={reveal('faq')} data-reveal="faq" aria-labelledby="faq-title"><div className="wrap split"><div className="sec-head"><h2 className="h2" id="faq-title">{t('Frequently asked questions', '자주 묻는 질문')}</h2><div className="closing"><a className="btn btn-primary" href="/app">{t('Sign in', '로그인')}</a><a className="btn btn-secondary" href="#demo">{t('View the example again', '사용량 예시 다시 보기')}</a></div></div><div className="panel"><dl className="faq"><dt>{t('Do readings change automatically?', '값이 자동으로 바뀌나요?')}</dt><dd id="refresh-policy">{t('No. These are imported snapshots. Import another report to see newer readings.', '아니요. 가져온 보고서 기준 값만 보여줍니다. 새 값을 보려면 보고서를 다시 가져오세요.')}</dd><dt>{t('Can I sign up now?', '지금 가입할 수 있나요?')}</dt><dd>{t('Public signup is being prepared. Existing accounts can ', '신규 가입은 준비 중입니다. 이미 만든 계정은 ')}<a href="/app">{t('sign in', '로그인')}</a>{ko && '할 수 있습니다.'}</dd><dt>{t('What if I forget my password?', '비밀번호를 잊으면 어떻게 하나요?')}</dt><dd>{t('Use a saved recovery code to ', '가입할 때 받은 복구 코드로 ')}<a href="/app?mode=recover">{t('reset your password', '비밀번호를 재설정')}</a>{t('. Email recovery is not available.', '합니다. 이메일로는 재설정할 수 없습니다.')}</dd></dl></div></div></section>
    </main>
    <p id="language-save-status" role={saveFailed ? 'status' : undefined} aria-live="polite" className="wrap small">{saveFailed ? t('Could not save your language. Your choice may reset on reload.', '언어 설정을 저장하지 못했습니다. 새로고침하면 선택이 유지되지 않을 수 있습니다.') : ''}</p>
    <footer className="footer"><div className="wrap footer-in"><div className="footer-row"><nav className="footer-links" aria-label={t('Service information', '운영 안내')}><a href="/terms">{t('Terms', '이용 안내')}</a><a href="/privacy">{t('Privacy', '개인정보')}</a><a href="/support">{t('Support', '문의')}</a><a href="/#refresh-policy">{t('Refresh policy', '갱신 정책')}</a><a href={source}>GitHub</a><a href="/THIRD_PARTY_NOTICES.md">{t('Licenses', '라이선스')}</a></nav><div className="lang" role="group" aria-label={t('Language', '언어')}><button type="button" lang="ko" aria-pressed={ko} onClick={() => choose('ko')}>한국어</button><button type="button" lang="en" aria-pressed={!ko} onClick={() => choose('en')}>English</button></div></div><p className="small">{t('Allowmark is not affiliated with or endorsed by Anthropic, OpenAI or Google. Logos are trademarks of their respective owners.', 'Allowmark는 Anthropic, OpenAI, Google과 제휴하거나 보증받은 제품이 아닙니다. 각 로고는 해당 회사의 상표입니다.')}</p></div></footer>
  </div>;
}
