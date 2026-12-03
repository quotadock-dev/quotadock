import { useLanguage } from './locale';
import { Account } from './Account';
import { Admin } from './Admin';
import './Landing.css';

const source = 'https://github.com/quotadock-dev/quotadock';
const exampleProviders = [
  { id: 'claude', name: 'Claude Code', remaining: [72, 91] },
  { id: 'codex', name: 'Codex', remaining: [84, 24] },
];
export function App() {
  const { language, control } = useLanguage(location.pathname === '/admin' ? 'ko' : 'system');
  const ko = language === 'ko';
  const accountRoute = ['/app', '/account', '/api-account', '/terms', '/privacy', '/support'].includes(location.pathname);
  if (location.pathname === '/admin') return <Admin language={language} control={control} />;
  if (accountRoute) return <Account language={language} control={control} />;
  return <><a className="skip-link" href="#main">{ko ? '본문으로 건너뛰기' : 'Skip to content'}</a><div className="shell landing">
    <header className="masthead landing-header">
      <a className="brand" href="/"><img src="/allowmark.svg" width="28" height="28" alt="" />Allowmark</a>
      <div className="site-tools">{control}</div>
      <div className="landing-access"><a className="landing-login" href="/app">{ko ? '로그인' : 'Sign in'}</a><span className="landing-admission">{ko ? '신규 가입 준비 중' : 'Public signup is closed'}</span></div>
    </header>
    <main id="main" tabIndex={-1}>
      <section className="landing-hero" aria-labelledby="hero-title">
        <div className="landing-opening">
          <h1 id="hero-title">{ko ? <>Claude Code와 Codex,<br />얼마나 더 쓸 수 있을까?</> : <>Claude Code and Codex.<br />How much can you still use?</>}</h1>
          <p className="landing-lead">{ko ? '내 컴퓨터에서 사용량 보고서를 직접 가져오면 두 서비스의 5시간·7일 한도를 한눈에 볼 수 있어요.' : 'Manually import usage reports from your computer to compare the 5-hour and 7-day limits for both services.'}</p>
          <p className="landing-freshness">{ko ? '보고서를 가져온 시점의 값이에요.' : 'These are snapshots from the time you import.'}</p>
          <div className="landing-actions"><a className="landing-primary" href="#example">{ko ? '사용량 예시 보기' : 'View usage example'}</a></div>
        </div>
        <figure className="landing-example" id="example" tabIndex={-1} aria-labelledby="example-title" aria-describedby="example-label">
          <figcaption><span id="example-title">{ko ? '사용량 예시' : 'Usage example'}</span><span id="example-label">{ko ? '화면 예시 · 가상 수치' : 'Example · synthetic values'}</span></figcaption>
          {exampleProviders.map(provider => <article className="landing-example-provider" key={provider.id} aria-labelledby={`example-${provider.id}`}>
            <h2 id={`example-${provider.id}`}><img src={`/icons/${provider.id}.svg`} width="24" height="24" alt="" />{provider.name}</h2>
            <div className="landing-example-windows">{provider.remaining.map((remaining, index) => {
              const label = `example-${provider.id}-${index}`, warning = remaining <= 30;
              return <div className="landing-example-window" key={index}>
                <p id={label}>{index === 0 ? ko ? '5시간 한도' : '5-hour limit' : ko ? '7일 한도' : '7-day limit'}</p>
                <div className="landing-example-reading"><strong>{remaining}%</strong><span>{ko ? '남음' : 'left'}</span>{warning && <span className="landing-example-caution">{ko ? '주의' : 'Caution'}</span>}</div>
                <meter className="landing-gauge" data-level={warning ? 'warning' : undefined} min="0" max="100" value={remaining} aria-labelledby={`example-${provider.id} ${label}`} aria-valuetext={ko ? `${remaining}% 남음${warning ? ' · 주의' : ''} · 가상 수치` : `${remaining}% left${warning ? ' · Caution' : ''} · synthetic value`}>{remaining}%</meter>
              </div>;
            })}</div>
          </article>)}
        </figure>
      </section>
      <section className="landing-features" id="features" aria-labelledby="features-title">
        <h2 id="features-title">{ko ? '직접 가져와, 한곳에서 확인하세요.' : 'Bring in a reading. Keep it in one place.'}</h2>
        <p>{ko ? '수동 보고서 가져오기는 무료예요.' : 'Manual report imports are free.'}</p>
        <ol className="landing-steps" role="list">
          <li><h3>{ko ? '보고서 만들기' : 'Prepare a report'}</h3><p>{ko ? '내 컴퓨터에서 Claude Code 또는 Codex의 사용량 보고서를 준비합니다.' : 'Prepare a Claude Code or Codex usage report on your computer.'}</p></li>
          <li><h3>{ko ? '가져오기' : 'Import and save'}</h3><p>{ko ? '웹에서 보고서를 가져와 미리보기를 확인하고 저장합니다.' : 'Import the report in the web app, review the preview, then save.'}</p></li>
          <li><h3>{ko ? '남은 한도 확인' : 'Read your allowances'}</h3><p>{ko ? '5시간·7일 한도를 비교합니다. 최신 값이 필요하면 다시 가져옵니다.' : 'Compare the 5-hour and 7-day limits. Import again when you need a newer reading.'}</p></li>
        </ol>
      </section>
      <section className="landing-trust" aria-labelledby="trust-title">
        <div><h2 id="trust-title">{ko ? 'AI 로그인 정보 대신, 사용량만.' : 'Your usage, not your AI credentials.'}</h2><p>{ko ? 'AI 제공자의 비밀번호·API 키·쿠키는 웹에 보내지 않습니다. 저장할 때 사용량 보고서만 전송합니다.' : 'Keep provider passwords, API keys and cookies off the web app. Only the usage report is uploaded when you save.'}</p></div>
      </section>
    </main>
    <footer className="landing-footer"><strong>Allowmark</strong><nav aria-label={ko ? '웹 안내' : 'Web notices'}><a href="/terms">{ko ? '이용약관' : 'Terms'}</a><a href="/privacy">{ko ? '개인정보' : 'Privacy'}</a><a href="/support">{ko ? '문의' : 'Support'}</a><a href={source}>GitHub</a><a href="/THIRD_PARTY_NOTICES.md">{ko ? '라이선스' : 'Licenses'}</a></nav><p>{ko ? '제공자와 제휴하거나 보증받은 제품이 아닙니다.' : 'Not affiliated with or endorsed by the providers.'}</p></footer>
  </div></>;
}
