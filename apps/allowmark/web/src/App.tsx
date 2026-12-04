import { useLanguage } from './locale';
import { Account } from './Account';
import { Admin } from './Admin';
import { Landing } from './Landing';
import './DesignV2.css';

export function App() {
  const { language, control, choose, saveFailed } = useLanguage(location.pathname === '/admin' ? 'ko' : 'system');
  if (location.pathname === '/admin') return <Admin language={language} control={control} />;
  if (['/app', '/account', '/api-account', '/terms', '/privacy', '/support'].includes(location.pathname)) return <Account language={language} control={control} />;
  return <Landing language={language} choose={choose} saveFailed={saveFailed} />;
}
