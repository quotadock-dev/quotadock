import type { ReactNode } from 'react';
import type { Language } from './locale';

export function SiteHeader({ language, control, authenticated = false, billingAvailable = true }: { language: Language; control: ReactNode; authenticated?: boolean; billingAvailable?: boolean }) {
  const ko = language === 'ko';
  const apiWorkspace = location.pathname === '/api-account';
  const workspace = apiWorkspace || location.pathname === '/app' || location.pathname === '/account';
  return <header className="masthead site-header" data-workspace={workspace || undefined}>
    <a className="brand" href="/"><img src="/allowmark.svg" width="28" height="28" alt="" />Allowmark</a>
    <div className="site-tools">{control}{!workspace && <a className="site-login" href="/app">{ko ? '로그인' : 'Sign in'}</a>}</div>
    <nav className="site-links" aria-label={ko ? '주 메뉴' : 'Main navigation'}>
      {workspace ? authenticated && <><a href={apiWorkspace ? '/api-account' : '/app'} aria-current={location.pathname !== '/account' ? 'page' : undefined}>{apiWorkspace ? (ko ? 'API 사용량' : 'API usage') : (ko ? '사용량' : 'Usage')}</a>{billingAvailable && <a href="#billing">{ko ? '요금제' : 'Plans'}</a>}<a href="#security-settings">{ko ? '계정·보안' : 'Account & security'}</a></> : <>
        <a href="/#example">{ko ? '사용량 예시' : 'Usage example'}</a>
      </>}
    </nav>
  </header>;
}
