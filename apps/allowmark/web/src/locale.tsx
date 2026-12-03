import { useEffect, useRef, useState } from 'react';

export type Language = 'en' | 'ko';
type Preference = Language | 'system';
const key = 'quotadock.language';
const systemLanguage = (): Language => {
  const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
  for (const locale of languages) {
    const language = locale.toLowerCase().split('-')[0];
    if (language === 'en' || language === 'ko') return language;
  }
  return 'en';
};
const valid = (value: string | null, fallback: Preference = 'system'): Preference => value === 'en' || value === 'ko' || value === 'system' ? value : fallback;
export function useLanguage(defaultPreference: Preference = 'system') {
  const menu = useRef<HTMLDetailsElement>(null);
  const [preference, setPreference] = useState<Preference>(() => { try { return valid(localStorage.getItem(key), defaultPreference); } catch { return defaultPreference; } });
  const [saveFailed, setSaveFailed] = useState(false);
  const [system, setSystem] = useState(systemLanguage);
  const language = preference === 'system' ? system : preference;
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (menu.current?.open && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !menu.current?.open) return;
      event.preventDefault();
      menu.current.open = false;
      menu.current.querySelector('summary')?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  useEffect(() => {
    const changed = () => setSystem(systemLanguage());
    const stored = (event: StorageEvent) => {
      try {
        if (event.storageArea === localStorage && (event.key === key || event.key === null)) setPreference(valid(event.newValue, defaultPreference));
      } catch { /* Storage access may be blocked; keep the current preference. */ }
    };
    window.addEventListener('languagechange', changed); window.addEventListener('storage', stored);
    return () => { window.removeEventListener('languagechange', changed); window.removeEventListener('storage', stored); };
  }, [defaultPreference]);
  useEffect(() => { document.documentElement.lang = language; document.title = language === 'ko' ? 'Allowmark — AI 사용량 대시보드' : 'Allowmark — AI usage dashboard'; }, [language]);
  const choose = (next: Language) => {
    setPreference(next);
    try { localStorage.setItem(key, next); setSaveFailed(false); } catch { setSaveFailed(true); }
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector('summary')?.focus();
    }
  };
  const control = <div className="language-setting"><details className="language-menu" ref={menu}>
    <summary className="language-trigger" aria-label={language === 'ko' ? '한국어 — 언어 선택' : 'English — Choose language'} aria-describedby={saveFailed ? 'language-save-status' : undefined}>
      <span>{language === 'ko' ? '한국어' : 'English'}</span><span aria-hidden="true">▾</span>
    </summary>
    <div className="language-options language-switch" role="group" aria-label={language === 'ko' ? '언어' : 'Language'}>
      <button type="button" aria-label="한국어" aria-pressed={language === 'ko'} onClick={() => choose('ko')}>한국어</button>
      <button type="button" aria-label="English" aria-pressed={language === 'en'} onClick={() => choose('en')}>English</button>
    </div>
  </details>
    <p id="language-save-status" role={saveFailed ? 'status' : undefined} aria-live="polite" className="small">{saveFailed ? language === 'ko' ? '언어 설정을 저장하지 못했습니다. 새로고침하면 선택이 유지되지 않을 수 있습니다.' : 'Could not save your language. Your choice may reset on reload.' : ''}</p>
  </div>;
  return { language, control, choose, saveFailed };
}
