import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@astryxdesign/core/Button';
import type { Language } from './locale';
import { SiteHeader } from './SiteHeader';
import { PublicNotices } from './PublicNotices';
import { api, ApiError, empty, isAuth, isCodes, isConfirmed, isConfig, isConnection, isConnections, isEnrollment, isRecovery, isSecurity, isSession, type Config, type Connection, type Enrollment, type SecurityStatus, type Session } from './webApi';
import { PersonalUsage, reportRemovalError } from './PersonalUsage';
import { CliConnections } from './CliConnections';
import { Billing } from './Billing';
import './Account.css';

type Copy = (en: string, ko: string) => string;
type AuthMode = 'login' | 'register' | 'recover';
const initialMode = (): AuthMode => {
  const value = new URLSearchParams(location.search).get('mode');
  return value === 'register' || value === 'recover' ? value : 'login';
};
const updateModeUrl = (mode: AuthMode) => {
  const url = new URL(location.href);
  if (mode === 'login') url.searchParams.delete('mode');
  else url.searchParams.set('mode', mode);
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
};
const field = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '');
const checked = (form: HTMLFormElement, name: string) => new FormData(form).get(name) === 'on';
const emptyRecoveryDraft = () => ({ username: '', code: '', password: '', confirmPassword: '' });
function AuthInput({ name, label, password = false, autoComplete, error, hint, busy, t, minLength, maxLength, defaultValue }: { name: string; label: string; password?: boolean; autoComplete: string; error?: string; hint?: string; busy: boolean; t: Copy; minLength?: number; maxLength?: number; defaultValue?: string }) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return <div className={`t-field${error ? ' err' : ''}`}>
    <label className="t-label" htmlFor={id}>{label}</label>
    <div className="t-inrow"><input className="t-input" id={id} name={name} type={password && !shown ? 'password' : 'text'} autoComplete={autoComplete} autoCapitalize="none" spellCheck={false} required readOnly={busy} minLength={minLength} maxLength={maxLength} defaultValue={defaultValue} aria-invalid={Boolean(error)} aria-describedby={[hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined} />
      {password && <button className="t-eye" type="button" aria-controls={id} aria-pressed={shown} onClick={() => setShown(value => !value)}><span className="sr">{label} </span>{shown ? t('Hide', '숨기기') : t('Show', '표시')}</button>}
    </div>
    {hint && <p className="t-hint" id={`${id}-hint`}>{hint}</p>}
    {error && <p className="t-err field-error" id={`${id}-error`}>{error}</p>}
  </div>;
}
const BackIcon = () => <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true"><path d="M14 4l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
function Input({ name, label, type = 'text', autoComplete, required = true, minLength, maxLength, pattern, error }: { name: string; label: string; type?: string; autoComplete?: string; required?: boolean; minLength?: number; maxLength?: number; pattern?: string; error?: string }) {
  const id = useId();
  return <div className="web-field"><label htmlFor={id}>{label}</label><input id={id} name={name} type={type} autoComplete={autoComplete} required={required} minLength={minLength} maxLength={maxLength ?? (type === 'password' ? 1024 : 256)} pattern={pattern} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} onInput={event => event.currentTarget.setCustomValidity('')} />{error && <p className="field-error" id={`${id}-error`}>{error}</p>}</div>;
}
function Check({ name, children, error }: { name: string; children: ReactNode; error?: string }) {
  const id = useId();
  return <><label className="web-check"><input type="checkbox" name={name} required aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} />{children}</label>{error && <p className="field-error" id={`${id}-error`}>{error}</p>}</>;
}
function ConsentChecks({ t, errors = {}, signup = false }: { t: Copy; errors?: Record<string, string>; signup?: boolean }) {
  return <><p className="account-form-note"><a href="/terms" target="_blank" rel="noopener noreferrer">{t('Terms', '이용약관')}</a> · <a href="/privacy" target="_blank" rel="noopener noreferrer">{t('Privacy', '개인정보 처리방침')}</a> {t('(opens in a new tab)', '(새 탭에서 열림)')}</p><Check name="termsAccepted" error={errors.termsAccepted}>{t('I have read and accept the Terms.', '이용약관을 읽고 동의합니다.')}</Check><Check name="adultConfirmed" error={errors.adultConfirmed}>{t('I confirm that I am at least 19 years old.', '만 19세 이상임을 확인합니다.')}</Check><Check name="quotaStorage" error={errors.quotaStorage}>{t('I consent to storing the manual usage reports I submit on the server.', '직접 제출한 수동 사용량 보고서를 서버에 저장하는 데 동의합니다.')}</Check><Check name="collectorProcessing" error={errors.collectorProcessing}>{t('I consent to sanitizing and processing my submitted reports for display, not automatic collection.', '제출한 보고서를 표시 목적으로 정제·처리하는 데 동의합니다. 자동 수집 동의가 아닙니다.')}</Check><p className="account-form-note">{t('Free manual reports only. No verified provider identity or automatic collection.', '무료 수동 보고서 서비스입니다. 제공자 신원을 검증하거나 자동 수집하지 않습니다.')}{!signup && t(' API key custody is a separate choice and is currently closed unless explicitly available.', ' API 키 보관은 별도 동의이며 명시적으로 제공되는 경우 외에는 닫혀 있습니다.')}</p></>;
}
const consentFields = (form: HTMLFormElement, termsVersion: string | undefined) => ({ termsVersion, termsAccepted: checked(form, 'termsAccepted'), adultConfirmed: checked(form, 'adultConfirmed'), quotaStorage: checked(form, 'quotaStorage'), collectorProcessing: checked(form, 'collectorProcessing') });
export function Account({ language, control }: { language: Language; control: ReactNode }) {
  const t: Copy = (en, ko) => language === 'ko' ? ko : en;
  const providerId = useId();
  const removalProviderId = useId();
  const [config, setConfig] = useState<Config>();
  const [session, setSession] = useState<Session>();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [challenge, setChallenge] = useState('');
  const [mfaRecovery, setMfaRecovery] = useState(false);
  const [enrollment, setEnrollment] = useState<Enrollment>();
  const [codes, setCodes] = useState<string[]>([]);
  const [codeKind, setCodeKind] = useState<'password' | 'mfa'>('password');
  const [notice, setNotice] = useState('');
  const [authErrors, setAuthErrors] = useState<Record<string, string>>({});
  const [recoveryStep, setRecoveryStep] = useState<1 | 2 | 3>(1);
  const recoveryDraft = useRef(emptyRecoveryDraft());
  const [lostCode, setLostCode] = useState(false);
  const [authFailure, setAuthFailure] = useState(false);
  const authAlert = useRef<HTMLParagraphElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [logoutState, setLogoutState] = useState<'idle' | 'pending' | 'error'>('idle');
  const [loading, setLoading] = useState(true);
  const [sessionState, setSessionState] = useState<'checking' | 'anonymous' | 'ready' | 'error'>('checking');
  const [accountAttempt, setAccountAttempt] = useState(0);
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [listError, setListError] = useState<number | null>(null);
  const [listAttempt, setListAttempt] = useState(0);
  const listLoading = listState === 'loading';
  const [epoch, setEpoch] = useState(0);
  const active = useRef<AbortController | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const connectionRequests = useRef(new AbortController());
  const authHeading = useRef<HTMLHeadingElement | null>(null);
  const enrollmentHeading = useRef<HTMLHeadingElement | null>(null);
  const focusAuth = useRef(false);
  const apiWorkspace = location.pathname === '/api-account';
  const cliManagementSupported = config?.cliReady !== undefined;
  const signInPath = apiWorkspace ? '/api-account' : '/app';
  const publicPage = !['/app', '/account', '/api-account'].includes(location.pathname);
  const consumerAuth = !publicPage && !apiWorkspace && !session && !challenge && !enrollment && codes.length === 0;
  const resetRecovery = () => { recoveryDraft.current = emptyRecoveryDraft(); setRecoveryStep(1); setLostCode(false); setAuthFailure(false); };
  const fail = (error: unknown) => {
    if (consumerAuth && sessionState === 'anonymous') {
      setAuthFailure(true);
      if (mode === 'recover') { recoveryDraft.current = emptyRecoveryDraft(); setRecoveryStep(1); setEpoch(value => value + 1); }
      setNotice(error instanceof ApiError && (error.status === 400 || error.status === 401 || error.status === 403)
        ? mode === 'recover' ? t('Check your username or recovery code.', '사용자 이름 또는 복구 코드를 확인해 주세요.') : t('Check your username or password.', '사용자 이름 또는 비밀번호를 확인해 주세요.')
        : t('Request unavailable or invalid response. Please retry.', '요청을 완료하지 못했어요. 다시 시도해 주세요.'));
      return;
    }
    setNotice(error instanceof ApiError ? t(`Request failed (${error.status}). Check your input or sign in again.`, `요청 실패 (${error.status}). 입력을 확인하거나 다시 로그인하세요.`) : t('Request unavailable or invalid response. Please retry.', '요청 불가 또는 올바르지 않은 응답입니다. 다시 시도하세요.'));
  };
  const clear = () => { resetRecovery(); active.current?.abort(); listRequest.current?.abort(); connectionRequests.current.abort(); connectionRequests.current = new AbortController(); setBusy(false); setListState('loading'); setListError(null); setSession(undefined); setSessionState('anonymous'); setConnections([]); setChallenge(''); setMfaRecovery(false); setEnrollment(undefined); setCodes([]); setMode('login'); updateModeUrl('login'); setEpoch(v => v + 1); };
  const expireSession = () => { clear(); setLoading(false); focusAuth.current = true; setNotice(t('Session expired or no longer valid. Sign in again.', '세션이 만료되었거나 더 이상 유효하지 않습니다. 다시 로그인하세요.')); };
  const retryAccount = () => { setLoading(true); setSessionState('checking'); setNotice(''); setAccountAttempt(v => v + 1); };
  const selectMode = (value: AuthMode) => {
    resetRecovery();
    setMode(value); updateModeUrl(value); setChallenge(''); setMfaRecovery(false); setNotice(''); setEpoch(v => v + 1); focusAuth.current = true;
  };
  useEffect(() => {
    if (focusAuth.current && authHeading.current) { authHeading.current.focus(); focusAuth.current = false; }
  }, [mode, challenge, epoch, logoutState]);
  useEffect(() => { setAuthErrors({}); }, [mode, challenge, epoch, language]);
  useEffect(() => { if (authFailure && notice) authAlert.current?.focus(); }, [authFailure, notice, epoch]);
  useEffect(() => { if (consumerAuth && mode === 'recover' && recoveryStep !== 1) authHeading.current?.focus(); }, [consumerAuth, mode, recoveryStep]);
  useEffect(() => { if (enrollment) enrollmentHeading.current?.focus(); }, [enrollment]);
  useEffect(() => {
    if (connectionRequests.current.signal.aborted) connectionRequests.current = new AbortController();
    return () => { recoveryDraft.current = emptyRecoveryDraft(); active.current?.abort(); listRequest.current?.abort(); connectionRequests.current.abort(); };
  }, []);
  useEffect(() => {
    if (publicPage) return;
    const controller = new AbortController(); active.current = controller;
    setLoading(true); setConfig(undefined); setSessionState('checking');
    (async () => {
      try {
        const cfg = await api('/config', 'GET', undefined, isConfig, controller.signal); if (controller.signal.aborted) return; setConfig(cfg);
        if (!cfg.enabled) return;
        try { const current = await api('/session', 'GET', undefined, isSession, controller.signal); if (!controller.signal.aborted) { setSession(current); setSessionState('ready'); } }
        catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof ApiError && error.status === 401) { setSession(undefined); setSessionState('anonymous'); }
          else throw error;
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setSessionState('error');
          setNotice(error instanceof ApiError ? t(`Account check failed (${error.status}). Retry to verify your session.`, `계정 확인 실패 (${error.status}). 세션을 다시 확인하세요.`) : t('Account check unavailable or invalid response. Retry to verify your session.', '계정을 확인할 수 없거나 올바르지 않은 응답입니다. 세션을 다시 확인하세요.'));
        }
      }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [publicPage, accountAttempt]); // Language changes never retry requests.
  useEffect(() => {
    if (!apiWorkspace || !session || session.consentRequired) return;
    const controller = new AbortController(); listRequest.current = controller;
    setListState('loading'); setListError(null);
    api('/connections', 'GET', undefined, isConnections, controller.signal).then(v => {
      if (!controller.signal.aborted) { setConnections(v.connections); setListState('ready'); }
    }).catch(error => {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) { expireSession(); return; }
        setListError(error instanceof ApiError ? error.status : null); setListState('error');
      }
    });
    return () => controller.abort();
  }, [apiWorkspace, session, listAttempt]);
  const run = async (action: (signal: AbortSignal) => Promise<void>, expireOnUnauthorized = Boolean(session)) => {
    active.current?.abort(); const controller = new AbortController(); active.current = controller; setBusy(true); setNotice('');
    try { await action(controller.signal); } catch (error) {
      if (!controller.signal.aborted) {
        if (expireOnUnauthorized && error instanceof ApiError && error.status === 401) expireSession();
        else fail(error);
      }
    }
    finally { if (!controller.signal.aborted) setBusy(false); }
  };
  const loadSession = async (signal: AbortSignal) => {
    try { const current = await api('/session', 'GET', undefined, isSession, signal); if (!signal.aborted) { setSession(current); setSessionState('ready'); } }
    catch (error) {
      if (!signal.aborted) {
        if (error instanceof ApiError && error.status === 401) expireSession();
        else if (!session) setSessionState('error');
      }
      throw error;
    }
  };
  const reauthenticate = async (body: { password: string; code?: string }, signal: AbortSignal) => {
    try { await api('/auth/reauth', 'POST', body, empty, signal); }
    catch (error) {
      // Reauth 401 can mean a wrong password, not an expired cookie. Error bodies stay private.
      if (!signal.aborted && error instanceof ApiError && error.status === 401) await loadSession(signal);
      throw error;
    }
  };
  const signOut = async () => {
    clear(); setLoading(false); setNotice(''); setLogoutState('pending');
    const controller = new AbortController(); active.current = controller;
    try {
      await api('/auth/logout', 'POST', {}, empty, controller.signal);
      if (!controller.signal.aborted) { focusAuth.current = true; setLogoutState('idle'); setNotice(t('Signed out.', '로그아웃했습니다.')); }
    } catch {
      if (!controller.signal.aborted) setLogoutState('error');
    }
  };
  const auth = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget;
    if (busy || loading || logoutState !== 'idle' || sessionState !== 'anonymous' || (mode === 'register' && !canRegister)) return;
    const errors: Record<string, string> = {};
    const inputs = Array.from(form.elements).filter((element): element is HTMLInputElement => element instanceof HTMLInputElement);
    if (consumerAuth && mode === 'recover' && recoveryStep === 1) {
      // TODO(contract): early code verification is unconfirmed; presence only, no request.
      if (!field(form, 'username').trim()) errors.username = t('Enter your username.', '사용자 이름을 입력해 주세요.');
      if (!field(form, 'code').trim()) errors.code = t('Enter your recovery code.', '복구 코드를 입력해 주세요.');
      setAuthErrors(errors); setAuthFailure(false); setNotice('');
      if (Object.keys(errors).length) { inputs.find(input => errors[input.name])?.focus(); return; }
      recoveryDraft.current = { ...recoveryDraft.current, username: field(form, 'username'), code: field(form, 'code') };
      setRecoveryStep(2); return;
    }
    for (const input of inputs) {
      if (input.type === 'hidden') continue;
      if (input.required && (input.type === 'checkbox' ? !input.checked : !input.value)) errors[input.name] = input.type === 'checkbox' ? t('Confirm this choice to create an account.', '회원가입하려면 이 항목을 확인하세요.') : t('Enter this field.', '이 항목을 입력하세요.');
      else if ((input.minLength >= 0 && input.value.length < input.minLength) || (input.maxLength >= 0 && input.value.length > input.maxLength)) errors[input.name] = input.minLength === input.maxLength
        ? t(`Use exactly ${input.maxLength} characters.`, `정확히 ${input.maxLength}자로 입력하세요.`)
        : t(`Use ${input.minLength >= 0 ? `${input.minLength}–` : 'at most '}${input.maxLength} characters.`, `${input.minLength >= 0 ? `${input.minLength}–` : '최대 '}${input.maxLength}자로 입력하세요.`);
      else if (input.validity.patternMismatch) errors[input.name] = input.name === 'username' ? t('Start with a letter or digit. Use only letters, digits, dots, underscores or hyphens.', '영문·숫자로 시작하고 영문·숫자·점·밑줄·하이픈만 사용하세요.') : t('Enter a 6-digit authenticator code.', '6자리 숫자 인증 코드를 입력하세요.');
    }
    if (consumerAuth && mode === 'login') {
      if (!field(form, 'username').trim()) errors.username = t('Enter your username.', '사용자 이름을 입력해 주세요.');
      if (!field(form, 'password')) errors.password = t('Enter your password.', '비밀번호를 입력해 주세요.');
    }
    if (!challenge && mode !== 'login' && !errors.confirmPassword && field(form, 'password') !== field(form, 'confirmPassword')) errors.confirmPassword = t('Passwords do not match.', '비밀번호가 일치하지 않습니다.');
    if (consumerAuth && mode === 'recover') {
      if (errors.password) errors.password = t('Use 12–256 characters.', '12자 이상 256자 이하로 입력해 주세요.');
      if (errors.confirmPassword) errors.confirmPassword = t('Passwords do not match. Enter the same password again.', '비밀번호가 서로 달라요. 같은 비밀번호를 다시 입력해 주세요.');
    }
    setAuthErrors(errors);
    if (Object.keys(errors).length > 0) { setAuthFailure(false); setNotice(consumerAuth ? '' : t('Check the highlighted fields.', '표시된 입력 항목을 확인하세요.')); inputs.find(input => errors[input.name])?.focus(); return; }
    const username = field(form, 'username'), password = field(form, 'password'), code = field(form, 'code'), consent = consentFields(form, config?.termsVersion); form.reset();
    if (consumerAuth) {
      setAuthFailure(false); recoveryDraft.current = emptyRecoveryDraft();
      // A previous UI step can supply defaults; reset must still clear secrets
      // immediately, just as the original form reset did before transport.
      for (const input of inputs) { input.value = ''; input.defaultValue = ''; }
    }
    void run(async signal => {
      if (challenge && mfaRecovery) {
        const result = await api('/auth/mfa/recover', 'POST', { challenge, recoveryCode: code }, isEnrollment, signal);
        if (!signal.aborted) { clear(); setEnrollment(result); setNotice(t('MFA recovery revoked existing credentials. Confirm a new authenticator below; you are not signed in.', 'MFA 복구로 기존 자격을 회수했습니다. 아래에서 새 인증 앱을 확인하세요. 로그인된 상태가 아닙니다.')); }
        return;
      }
      if (mode === 'recover' && !challenge) {
        await api('/auth/recover', 'POST', { username, password, recoveryCode: code }, isRecovery, signal);
        if (!signal.aborted) { clear(); setBusy(false); if (consumerAuth) { setMode('recover'); setRecoveryStep(3); } else setMode('login'); setNotice(t('Password reset. Sign in with your new password; recovery does not sign you in.', '비밀번호를 재설정했습니다. 새 비밀번호로 로그인하세요. 자동 로그인되지 않습니다.')); } return;
      }
      const result = await api(challenge ? '/auth/mfa' : `/auth/${mode}`, 'POST', challenge ? { challenge, code } : { username, password, ...(mode === 'register' ? consent : {}) }, isAuth, signal);
      if (signal.aborted) return;
      if ('mfaRequired' in result) { focusAuth.current = true; setChallenge(result.challenge); return; }
      setChallenge(''); if (result.recoveryCodes) { setCodeKind('password'); setCodes(result.recoveryCodes); } await loadSession(signal);
    });
  };
  const canRegister = config?.enabled && config.legalReady && Boolean(config.termsVersion);
  if (consumerAuth && !loading && logoutState === 'idle' && config?.enabled && sessionState === 'anonymous') {
    const recovering = mode === 'recover';
    const done = recovering && recoveryStep === 3;
    const heading = <h1 className="t-title" id="account-auth-title" ref={authHeading} tabIndex={-1}>{mode === 'register'
      ? <>{t('You can’t create', '아직 새 계정을')}<br />{t('a new account yet', '만들 수 없어요')}</>
      : done ? t('Your password has been changed', '비밀번호를 바꿨어요')
      : recovering ? recoveryStep === 1 ? <>{t('Use a recovery code', '복구 코드로')}<br />{t('to change your password', '비밀번호를 바꿀게요')}</> : <>{t('Create a', '새 비밀번호를')}<br />{t('new password', '만들어 주세요')}</>
      : <>{t('Enter your username', '사용자 이름과 비밀번호를')}<br />{t('and password', '입력해 주세요')}</>}</h1>;
    return <div className="v2 auth t-page">
      <a className="skip-link" href="#main">{t('Skip to content', '본문으로 건너뛰기')}</a>
      <header className="t-top">
        {recovering && recoveryStep === 2 ? <button className="t-back" type="button" disabled={busy} aria-label={t('Previous step', '이전 단계로')} onClick={() => { setRecoveryStep(1); setAuthErrors({}); setNotice(''); setAuthFailure(false); focusAuth.current = true; setEpoch(value => value + 1); }}><BackIcon /></button>
          : <a className="t-back" href={recovering ? signInPath : '/'} aria-label={recovering ? t('Back to sign in', '로그인으로 돌아가기') : t('Back to introduction', '소개 페이지로 돌아가기')}><BackIcon /></a>}
        <a className="brand t-brand" href="/"><svg width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><rect x="1" y="1" width="26" height="26" rx="7" fill="none" stroke="currentColor" strokeWidth="1.8" /><path d="M9 9.5v9M19 9.5v9M9 14h10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>Allowmark</a>
        <div className="auth-language">{control}</div>
      </header>
      <main className="t-main" id="main" tabIndex={-1}>
        {mode === 'register' ? <section className="t-col registration-closed" aria-labelledby="account-auth-title">
          <div className="t-icon" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 34 34"><path d="M10 4h14M10 30h14M11 4c0 6 6 8 6 13s-6 7-6 13M23 4c0 6-6 8-6 13s6 7 6 13M13.5 27.5h7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg></div>
          {heading}<p className="t-sub">{t('Only existing accounts can sign in right now.', '지금은 이미 만든 계정으로만 로그인할 수 있어요.')}</p>
          <div className="t-cta"><a className="t-btn t-btn-primary" href={signInPath}>{t('Sign in to an existing account', '기존 계정으로 로그인')}</a><a className="t-btn t-btn-ghost" href="/#demo">{t('View usage example', '사용량 예시 보기')}</a></div>
        </section> : done ? <section className="t-col" aria-labelledby="account-auth-title">
          <div className="t-icon ok" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 34 34"><path d="M9 17.5l5.5 5.5L25 12" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg></div>
          {heading}<p className="t-sub">{t('You aren’t signed in automatically. Sign in with your new password.', '자동으로 로그인되지 않아요. 새 비밀번호로 로그인해 주세요.')}</p>
          <div className="t-cta"><a className="t-btn t-btn-primary" href={signInPath}>{t('Sign in with your new password', '새 비밀번호로 로그인')}</a></div>
        </section> : <form className="t-col" id="account-auth-form" key={`${epoch}-${mode}-${recoveryStep}`} noValidate onSubmit={auth} aria-busy={busy} aria-labelledby="account-auth-title" onInput={event => {
          const input = event.target; if (!(input instanceof HTMLInputElement)) return;
          if (recovering && recoveryStep === 2 && (input.name === 'password' || input.name === 'confirmPassword')) recoveryDraft.current[input.name] = input.value;
          setAuthErrors(previous => { const next = { ...previous }; delete next[input.name]; if (input.name === 'password') delete next.confirmPassword; return next; });
        }}>
          {recovering && <div className="t-progress" role="progressbar" aria-label={t('Password reset progress', '비밀번호 재설정 진행')} aria-valuemin={1} aria-valuemax={2} aria-valuenow={recoveryStep} aria-valuetext={t(`Step ${recoveryStep} of 2`, `2단계 중 ${recoveryStep}단계`)}><span style={{ width: `${recoveryStep * 50}%` }} /></div>}
          {heading}
          {recovering && <p className="t-sub">{recoveryStep === 1 ? t('You’ll need the recovery code you saved when you signed up.', '가입할 때 받아 보관한 복구 코드가 필요해요.') : t('Use 12–256 characters and a password you don’t use elsewhere.', '12–256자, 다른 곳에서 쓰지 않는 비밀번호로 만들어 주세요.')}</p>}
          <div className="t-fields">
            {!recovering || recoveryStep === 1 ? <>
              <AuthInput name="username" label={t('Username', '사용자 이름')} autoComplete="username" defaultValue={recoveryDraft.current.username} maxLength={recovering ? undefined : 256} error={authErrors.username} busy={busy} t={t} />
              {recovering ? <AuthInput name="code" label={t('Password recovery code', '복구 코드')} autoComplete="off" defaultValue={recoveryDraft.current.code} hint={t('You can paste it.', '붙여넣어도 돼요.')} error={authErrors.code} busy={busy} t={t} /> : <AuthInput name="password" label={t('Password', '비밀번호')} password autoComplete="current-password" maxLength={1024} error={authErrors.password} busy={busy} t={t} />}
            </> : <>
              <input type="hidden" name="username" value={recoveryDraft.current.username} /><input type="hidden" name="code" value={recoveryDraft.current.code} />
              <AuthInput name="password" label={t('New password', '새 비밀번호')} password autoComplete="new-password" defaultValue={recoveryDraft.current.password} minLength={12} maxLength={256} error={authErrors.password} busy={busy} t={t} />
              <AuthInput name="confirmPassword" label={t('Confirm password', '새 비밀번호 확인')} password autoComplete="new-password" defaultValue={recoveryDraft.current.confirmPassword} minLength={12} maxLength={256} error={authErrors.confirmPassword} busy={busy} t={t} />
            </>}
          </div>
          {recovering && recoveryStep === 1 && <p className="t-note">{t('You can’t reset your password by email.', '이메일로는 재설정할 수 없어요.')}</p>}
          <div className="t-cta">
            <p id="account-status" className={authFailure && notice ? 't-alert' : 'auth-status'} role={authFailure ? 'alert' : 'status'} ref={authAlert} tabIndex={-1}>{notice}</p>
            <button className="t-btn t-btn-primary" type="submit" disabled={busy}>{busy ? recovering ? t('Changing password…', '비밀번호를 바꾸는 중…') : t('Signing in…', '로그인하는 중…') : recovering ? recoveryStep === 1 ? t('Next', '다음') : t('Change password', '비밀번호 변경') : t('Sign in', '로그인')}</button>
            {recovering ? recoveryStep === 1 && <><div className="t-links"><a href="#lost" aria-expanded={lostCode} aria-controls="rc-lost" onClick={event => { event.preventDefault(); setLostCode(value => !value); }}>{t('I lost my recovery code', '복구 코드를 잃어버렸어요')}</a></div>{lostCode && <p className="t-note" id="rc-lost">{t('Without a recovery code, check ', '복구 코드가 없다면 ')}<a href="/support">{t('support guidance', '문의 안내')}</a>{t('. Don’t include passwords or recovery codes when contacting support.', '를 확인해 주세요. 문의할 때 비밀번호나 복구 코드는 적지 마세요.')}</p>}</> : <nav className="t-links" aria-label={t('Account access', '계정 이용 방법')}><a href={`${signInPath}?mode=recover`}>{t('Reset password', '비밀번호 재설정')}</a><i aria-hidden="true" /><a href={`${signInPath}?mode=register`}>{t('Signup information', '가입 안내')}</a></nav>}
          </div>
        </form>}
      </main>
    </div>;
  }
  return <div className="web-account account-page"><a className="skip-link" href="#main">{t('Skip to content', '본문으로 건너뛰기')}</a>
    <SiteHeader language={language} control={control} authenticated={Boolean(session) && codes.length === 0} billingAvailable={apiWorkspace && !session?.consentRequired} />
    <main id="main" className={`account-content${publicPage ? ' account-public' : session ? ' account-signed-in' : ' account-anonymous'}`} tabIndex={-1}>
      {publicPage ? <PublicNotices language={language} /> : <div className={session ? 'account-workspace' : 'account-entry'}>
      {session && <div className="account-intro">
        <h1>{apiWorkspace ? t('API usage.', 'API 사용량.') : t('Your usage.', '내 사용량.')}</h1>
        <p>{apiWorkspace ? t('Manage API connections separately from consumer subscriptions.', '소비자 구독과 별도로 API 연결을 관리합니다.') : t('Your saved usage and account security, in one place.', '저장한 사용량과 계정 보안을 한곳에서 관리하세요.')}</p>
      </div>}
      <div className="account-body">
      <p className="account-status" id="account-status" role="status" aria-live="polite">{notice}</p>
      {logoutState !== 'idle' && <section className="account-check-state" aria-busy={logoutState === 'pending'}><h2>{logoutState === 'pending' ? t('Signing out…', '로그아웃 확인 중…') : t('Sign-out not confirmed', '로그아웃을 확인하지 못했습니다')}</h2><p role="status">{t('Private data has been cleared from this page, but your server session may remain active until sign-out is confirmed. Retry before using another account.', '이 페이지의 비공개 정보는 지웠지만 로그아웃이 확인될 때까지 서버 세션은 남아 있을 수 있습니다. 다른 계정을 이용하기 전에 다시 시도하세요.')}</p>{logoutState === 'error' && <button type="button" onClick={() => void signOut()}>{t('Retry sign out', '로그아웃 다시 시도')}</button>}</section>}
      {loading && <section className="account-check-state" aria-busy="true"><h2>{t('Checking your account…', '계정을 확인하는 중…')}</h2><p role="status">{t('Loading account configuration…', '계정 설정을 불러오는 중…')}</p></section>}
      {!loading && !config && <section className="account-check-state"><p>{t('Configuration unavailable. Retry to check again; registration is disabled.', '설정을 불러오지 못했습니다. 다시 확인하세요. 가입은 비활성화됩니다.')}</p><button type="button" disabled={busy} onClick={retryAccount}>{t('Retry account', '계정 다시 확인')}</button></section>}
      {!loading && config && !config.enabled && <p>{t('Web accounts are not enabled.', '웹 계정이 활성화되지 않았습니다.')}</p>}
      {!loading && config?.enabled && sessionState === 'error' && !session && <section className="account-check-state"><h2>{t('Session not verified', '세션을 확인하지 못했습니다')}</h2><p>{t('We could not verify whether you are signed in. Retry before entering your password; this error does not mean you are signed out.', '로그인 여부를 확인하지 못했습니다. 비밀번호를 입력하기 전에 다시 확인하세요. 이 오류가 로그아웃을 뜻하지는 않습니다.')}</p><button type="button" disabled={busy} onClick={retryAccount}>{t('Retry account', '계정 다시 확인')}</button></section>}
      {!loading && logoutState === 'idle' && config?.enabled && sessionState === 'anonymous' && !session && !enrollment && codes.length === 0 && <section className="account-auth" aria-labelledby="account-auth-title">
        <h1 id="account-auth-title" ref={authHeading} tabIndex={-1}>{challenge ? t('MFA verification', '2단계 인증') : mode === 'register' ? t('Create account', '회원가입') : mode === 'recover' ? t('Reset password', '비밀번호 찾기') : t('Sign in', '로그인')}</h1>
        {(challenge || (mode === 'register' && canRegister) || mode === 'recover') && <p className="account-form-description" id="account-form-description">{challenge ? t('Enter a code from your authenticator. Your password input has been cleared.', '인증 앱의 코드를 입력하세요. 입력한 비밀번호는 지웠습니다.') : mode === 'register' ? t('Read the terms and privacy notice before choosing your consent.', '이용약관과 개인정보처리방침을 읽고 동의 여부를 선택하세요.') : t('Use a password recovery code, not an MFA recovery code, to set a new password. This does not sign you in.', 'MFA 복구 코드가 아닌 비밀번호 복구 코드로 새 비밀번호를 설정하세요. 자동 로그인되지 않습니다.')}</p>}
        {mode === 'register' && !canRegister ? <div className="registration-closed"><p>{t('Registration is coming soon.', '신규 가입을 준비하고 있어요.')}</p><div className="account-access-links"><a href="/#example">{t('View usage example', '사용량 예시 보기')}</a><a href={signInPath}>{t('Sign in to an existing account', '기존 계정 로그인')}</a></div></div> : <form id="account-auth-form" key={epoch} noValidate onSubmit={auth} onInput={event => {
          const input = event.target;
          if (!(input instanceof HTMLInputElement)) return;
          setAuthErrors(previous => { const next = { ...previous }; delete next[input.name]; if (input.name === 'password') delete next.confirmPassword; return next; });
        }} aria-describedby={challenge || mode !== 'login' ? 'account-form-description account-status' : 'account-status'} aria-busy={busy}><fieldset disabled={busy || loading}>
          {!challenge ? <>
            <Input name="username" label={t('Username', '사용자 이름')} error={authErrors.username} autoComplete="username" minLength={mode === 'register' ? 3 : undefined} maxLength={mode === 'register' ? 32 : undefined} pattern={mode === 'register' ? '[A-Za-z0-9][A-Za-z0-9_.\\-]{2,31}' : undefined} />
            {mode === 'register' && <p className="field-hint">{t('3–32 letters, digits, dots, underscores or hyphens. Start with a letter or digit.', '영문·숫자로 시작하는 3–32자. 점·밑줄·하이픈을 쓸 수 있습니다.')}</p>}
            {mode === 'recover' && <Input name="code" label={t('Password recovery code', '비밀번호 복구 코드')} error={authErrors.code} autoComplete="off" />}
            <Input name="password" type="password" error={authErrors.password} label={mode === 'recover' ? t('New password', '새 비밀번호') : t('Password', '비밀번호')} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode !== 'login' ? 12 : undefined} maxLength={mode !== 'login' ? 256 : undefined} />
            {mode !== 'login' && <><p className="field-hint">{t('Use a unique password of 12–256 characters.', '다른 곳에서 쓰지 않는 12–256자 비밀번호를 사용하세요.')}</p><Input name="confirmPassword" type="password" error={authErrors.confirmPassword} label={t('Confirm password', '비밀번호 확인')} autoComplete="new-password" minLength={12} maxLength={256} /></>}
            {mode === 'register' && <p className="account-recovery-warning">{t('No email recovery. Save the recovery codes shown after signup; without them, a lost password cannot be reset.', '이메일 복구를 제공하지 않습니다. 가입 후 표시되는 복구 코드를 보관해야 비밀번호를 잊었을 때 복구할 수 있습니다.')}</p>}
          </> : mfaRecovery ? <><p>{t('Use an MFA recovery code, not a password recovery code. This revokes existing credentials and only permits setting up a replacement authenticator; it does not sign you in.', '비밀번호 복구 코드가 아닌 MFA 복구 코드를 사용하세요. 기존 자격을 회수하며 새 인증 앱 설정만 허용합니다. 자동 로그인되지 않습니다.')}</p><Input name="code" label={t('MFA recovery code', 'MFA 복구 코드')} error={authErrors.code} autoComplete="off" minLength={32} maxLength={32} /></> : <Input name="code" label={t('Authenticator code', '인증 앱 코드')} error={authErrors.code} autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} />}
          {!challenge && mode === 'register' && <><p>{t('Consent version', '동의 버전')}: <strong>{config?.termsVersion}</strong></p><ConsentChecks t={t} errors={authErrors} signup /></>}
          <Button type="submit" className="allowmark-action account-continue" label={challenge ? t('Verify', '인증') : mode === 'register' ? t('Create account', '회원가입') : mode === 'recover' ? t('Change password', '비밀번호 변경') : t('Sign in', '로그인')} />
        </fieldset></form>}
        {!challenge && mode === 'login' && <><div className="account-recovery-link"><a href={`${apiWorkspace ? signInPath : '/account'}?mode=recover`}>{t('Forgot your password?', '비밀번호를 잊으셨나요?')}</a></div>{!canRegister && <p className="account-signup-note">{t('New registration is coming soon.', '신규 가입은 준비 중이에요.')}</p>}</>}
        {challenge && <button type="button" disabled={busy} onClick={() => { setMfaRecovery(value => !value); setEpoch(value => value + 1); setNotice(''); }}>{mfaRecovery ? t('Use authenticator instead', '인증 앱으로 인증') : t('Lost authenticator? Use MFA recovery', '인증 앱 분실 시 MFA 복구')}</button>}
        {!(mode === 'register' && !canRegister) && (mode !== 'login' || challenge || canRegister) && <nav className="account-access-links" aria-label={t('Account access', '계정 이용 방법')}>
          {(mode !== 'login' || challenge) && <a href={signInPath}>{t('Sign in', '로그인')}</a>}
          {!challenge && mode !== 'register' && canRegister && <a href={`${signInPath}?mode=register`}>{t('Create account', '회원가입')}</a>}
          {!challenge && mode === 'register' && <a href={`${apiWorkspace ? signInPath : '/account'}?mode=recover`}>{t('Reset password', '비밀번호 찾기')}</a>}
        </nav>}
      </section>}
      {enrollment && <section className="web-panel account-enrollment" aria-labelledby="enrollment-title"><h2 id="enrollment-title" ref={enrollmentHeading} tabIndex={-1}>{t('Confirm your authenticator', '인증 앱 확인')}</h2><p>{t('Not activated yet. In your authenticator, add a time-based (TOTP) account named Allowmark and enter this setup key. No QR service or external transfer is used.', '아직 활성화되지 않았습니다. 인증 앱에서 Allowmark라는 시간 기반(TOTP) 계정을 추가하고 아래 설정 키를 입력하세요. 외부 QR 서비스나 외부 전송을 사용하지 않습니다.')}</p><p>{t('Secret setup key', '비밀 설정 키')}: <code>{new URLSearchParams(enrollment.otpauthUri.split('?')[1]).get('secret')}</code></p><p>{t('Setup expires', '설정 만료')}: {new Date(enrollment.expiresAt).toLocaleString()}</p><form onSubmit={event => {
        event.preventDefault(); const code = field(event.currentTarget, 'code'); event.currentTarget.reset();
        void run(async signal => {
          const result = await api('/security/totp/confirm', 'POST', { enrollmentToken: enrollment.enrollmentToken, code }, isConfirmed, signal);
          if (!signal.aborted) { clear(); setCodeKind('mfa'); setCodes(result.recoveryCodes); focusAuth.current = true; setNotice(t('Authenticator confirmed. Existing sessions were revoked. Save your MFA recovery codes, then sign in again.', '인증 앱을 확인하고 기존 세션을 회수했습니다. MFA 복구 코드를 보관한 뒤 다시 로그인하세요.')); }
        }, false);
      }}><fieldset disabled={busy}><Input name="code" label={t('New authenticator code', '새 인증 앱 코드')} autoComplete="one-time-code" pattern="[0-9]{6}" minLength={6} maxLength={6} /><button type="submit">{t('Confirm and activate MFA', '확인하고 MFA 활성화')}</button></fieldset></form><button type="button" disabled={busy} onClick={() => { setEnrollment(undefined); selectMode('login'); setNotice(t('Setup key cleared from this page. Unconfirmed setup expires after five minutes; MFA recovery did not restore a session. Restart sign-in/recovery if needed.', '이 페이지의 설정 키를 지웠습니다. 미확인 설정은 5분 뒤 만료되며 MFA 복구로 세션이 복원되지는 않습니다. 필요하면 로그인·복구를 다시 시작하세요.')); }}>{t('Cancel and clear setup', '설정 취소 및 지우기')}</button></section>}
      {codes.length > 0 && <section className="web-panel" aria-labelledby="recovery-title"><h2 id="recovery-title">{t('Save your one-time recovery codes now', '일회용 복구 코드를 지금 보관하세요')}</h2><p>{codeKind === 'mfa' ? t('MFA recovery codes: only for replacing a lost authenticator after password verification. These do not reset your password.', 'MFA 복구 코드: 비밀번호 확인 후 분실한 인증 앱을 교체할 때만 사용합니다. 비밀번호를 재설정하지 않습니다.') : t('Password recovery codes: reset a lost password, but never bypass MFA.', '비밀번호 복구 코드: 잊은 비밀번호를 재설정하며 MFA를 우회하지 않습니다.')}</p><p>{t('Shown only once. Store independently of your password and authenticator. Each code is single-use.', '한 번만 표시됩니다. 비밀번호·인증 앱과 별도로 안전하게 보관하세요. 각 코드는 한 번만 사용할 수 있습니다.')}</p><ul>{codes.map(code => <li key={code}><code>{code}</code></li>)}</ul><button type="button" onClick={() => { setCodes([]); focusAuth.current = true; setEpoch(value => value + 1); }}>{t('I have saved these codes', '코드를 보관했습니다')}</button>{session && <button type="button" onClick={() => void signOut()}>{t('Sign out and clear codes', '로그아웃 및 코드 지우기')}</button>}</section>}
      {session && codes.length === 0 && <>
        {session.consentRequired ? <section className="web-panel"><h2>{t('Updated consent required', '변경된 동의가 필요합니다')}</h2><p>{t('Consent version', '동의 버전')}: <strong>{config?.termsVersion}</strong></p>{!canRegister && <p className="account-gate">{t('Consent cannot be renewed until legal notices are ready. You can still manage your session and security or delete your account below.', '법적 안내가 준비되기 전에는 동의를 갱신할 수 없습니다. 세션·보안 관리와 아래 계정 삭제는 계속 이용할 수 있습니다.')}</p>}<form onSubmit={event => { event.preventDefault(); const consent = consentFields(event.currentTarget, config?.termsVersion); if (!canRegister) return; void run(async signal => { await api('/consent', 'POST', consent, empty, signal); await loadSession(signal); }); }}><fieldset disabled={busy || !canRegister}><ConsentChecks t={t} /><button type="submit">{t('Accept current version', '현재 버전에 동의')}</button></fieldset></form></section> : <>
          {!apiWorkspace && <PersonalUsage key={epoch} language={language} sessionSignal={connectionRequests.current.signal} onUnauthorized={expireSession} autoRefresh={config?.cliReady === true} cliManagementSupported={cliManagementSupported} />}
          {apiWorkspace && <>
          {(config?.custodyReady || listState !== 'ready' || connections.length > 0) && <section className={`web-panel account-connections${!config?.custodyReady ? ' account-connections-manage' : ''}`}><div className="account-connections-heading"><h2>{t('API connections', 'API 연결')}</h2>{config?.custodyReady && <a href="#add-connection">{t('Add API key', 'API 키 추가')}</a>}</div><p>{t('API keys validate API access, not consumer subscriptions. No Pro, 5-hour or weekly quota estimates. Checks run only when requested.', 'API 키는 API 접근을 검증하며 소비자 구독 한도가 아닙니다. Pro·5시간·주간 한도를 추정하지 않습니다. 검사는 수동 요청으로만 실행합니다.')}</p>{!config?.custodyReady && <p>{t('Adding, replacing and checking keys are closed. You can view previous connection metadata or remove a connection after recent authentication.', '키 추가·교체·검사는 닫혀 있습니다. 기존 연결의 이전 메타데이터 조회와 최근 인증 후 삭제는 가능합니다.')}</p>}
            {listLoading && <p role="status">{t('Loading connections…', '연결을 불러오는 중…')}</p>}
            {listState === 'error' && <div className="account-list-error"><p role="status">{t('Could not load connections. This is not a confirmed empty list. Previously loaded items may be incomplete; retry to check the list.', '연결 목록을 불러오지 못했습니다. 연결이 없는 것으로 확인된 것은 아닙니다. 이전에 불러온 항목은 불완전할 수 있으니 다시 확인하세요.')}{listError !== null && ` (${listError})`}</p><button type="button" disabled={busy} onClick={() => { setListState('loading'); setListAttempt(v => v + 1); }}>{t('Retry connections', '연결 다시 불러오기')}</button></div>}
            {listState === 'ready' && connections.length === 0 && <p className="account-list-empty">{config?.custodyReady ? t('No connections loaded. Add a provider or check the session to retry loading.', '불러온 연결이 없습니다. 제공자를 추가하거나 세션을 확인하여 다시 불러오세요.') : t('No connections loaded. Adding API keys is currently closed. You can still manage your session and security.', '불러온 연결이 없습니다. 현재 API 키 추가는 닫혀 있습니다. 세션과 보안 설정은 계속 관리할 수 있습니다.')}</p>}
            {!listLoading && connections.map(connection => <ConnectionPanel key={`${epoch}-${connection.id}`} connection={connection} config={config!} t={t} sessionSignal={connectionRequests.current.signal} onUnauthorized={expireSession} onUpdate={value => setConnections(previous => previous.map(c => c.id === value.id && value.version >= c.version ? value : c))} onDelete={() => setConnections(previous => previous.filter(c => c.id !== connection.id))} />)}
          </section>}
          {config?.custodyReady && <section className="web-panel account-add" id="add-connection"><h2>{t('Add API key', 'API 키 추가')}</h2><form key={epoch} onSubmit={event => {
            event.preventDefault(); const form = event.currentTarget; const provider = field(form, 'provider'), label = field(form, 'label'), key = field(form, 'key'), custodyConsent = checked(form, 'custody'); form.reset();
            if (!config?.providers.some(p => p.id === provider) || !custodyConsent) return;
            void run(async signal => { const value = await api('/connections', 'POST', { provider, label, key, custodyConsent }, isConnection, signal); if (!signal.aborted) setConnections(previous => [...previous, value]); });
          }}><fieldset disabled={busy || listLoading || !config?.custodyReady}><div className="web-field"><label htmlFor={providerId}>{t('Provider', '제공자')}</label><select id={providerId} name="provider" required defaultValue=""><option value="" disabled>{t('Choose provider', '제공자 선택')}</option>{config?.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div><Input name="label" label={t('Connection label', '연결 이름')} autoComplete="off" /><Input name="key" type="password" label={t('API key', 'API 키')} autoComplete="off" /><Check name="custody">{t('I separately consent to server custody of this API key using the dedicated AES-GCM custody key.', '이 API 키를 전용 AES-GCM 키로 서버에 보관하는 데 별도로 동의합니다.')}</Check><div className="actions"><button type="submit">{t('Save connection', '연결 저장')}</button><button type="reset">{t('Cancel and clear', '취소 및 지우기')}</button></div></fieldset></form></section>}
          </>}
        </>}
        {!apiWorkspace && cliManagementSupported && config && <CliConnections key={`cli-${epoch}`} language={language} termsVersion={config.termsVersion} admissionOpen={config.cliReady === true} consentCurrent={!session.consentRequired} sessionSignal={connectionRequests.current.signal} onUnauthorized={expireSession} />}
        {apiWorkspace && !session.consentRequired && <Billing key={`billing-${epoch}`} language={language} userId={session.user.id} onUnauthorized={status => { if (status === 403) void run(loadSession); else expireSession(); }} />}
        <section className="web-panel account-session"><h2>{session.user.username}</h2><div className="actions"><button type="button" disabled={busy} onClick={() => void run(loadSession)}>{t('Check session', '세션 확인')}</button><button type="button" disabled={busy} onClick={() => void run(async signal => { await api('/auth/refresh', 'POST', {}, isAuth, signal); await loadSession(signal); })}>{t('Renew session', '세션 갱신')}</button><button type="button" onClick={() => void signOut()}>{t('Sign out', '로그아웃')}</button></div></section>
        <section className="web-panel" id="security-settings"><h2>{t('Security settings', '보안 설정')}</h2><p>{t('Sensitive changes, including report removal and account deletion, require password/MFA confirmation within the last five minutes. Signing in or registering alone does not grant this proof.', '보고서 삭제와 계정 삭제 등 민감한 변경에는 최근 5분 이내 비밀번호/MFA 확인이 필요합니다. 로그인·가입만으로 이 인증이 부여되지 않습니다.')}</p><form key={epoch} onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const password = field(form, 'password'), code = field(form, 'code'); form.reset(); void run(async signal => { await reauthenticate({ password, ...(code ? { code } : {}) }, signal); if (!signal.aborted) setNotice(t('Recent authentication confirmed.', '최근 인증을 확인했습니다.')); }, false); }}><fieldset disabled={busy}><legend>{t('Confirm recent authentication', '최근 인증 확인')}</legend><Input name="password" type="password" label={t('Current password', '현재 비밀번호')} autoComplete="current-password" /><Input name="code" label={t('MFA code, if enabled', 'MFA 사용 시 인증 코드')} autoComplete="one-time-code" required={false} /><button type="submit">{t('Authenticate again', '다시 인증')}</button></fieldset></form>
          <SecurityControls key={`security-${epoch}`} t={t} busy={busy} run={run} sessionSignal={connectionRequests.current.signal} onUnauthorized={expireSession} onEnrollment={setEnrollment} onCodes={(value, kind) => { setEnrollment(undefined); setCodeKind(kind); setCodes(value); }} onDisabled={() => { clear(); focusAuth.current = true; setNotice(t('MFA disabled. Sessions and machine credentials were revoked. Sign in again.', 'MFA를 해제하고 세션·기계 자격을 회수했습니다. 다시 로그인하세요.')); }} />
          {session.consentRequired && <details id="usage-erasure"><summary>{t('Remove a saved usage report', '저장된 사용량 보고서 삭제')}</summary><p>{t('You can remove a report without renewing consent or reading its contents. First authenticate above, select the provider and confirm. This does not remove your provider account. Repeating removal is safe even if no report remains.', '동의를 갱신하거나 내용을 조회하지 않고 보고서를 삭제할 수 있습니다. 먼저 위에서 최근 인증하고 제공자를 지정해 확인하세요. 제공자 계정은 삭제되지 않으며 보고서가 이미 없어도 안전하게 재시도할 수 있습니다.')}{cliManagementSupported && <> {t('Removing a Claude report also revokes all Claude uploader grants, preventing automatic uploads from recreating it. To sync again, give fresh consent and reconnect. Local files are not changed.', 'Claude 보고서를 삭제하면 모든 Claude 업로더 권한도 회수하여 자동 업로드로 보고서가 다시 생기지 않습니다. 다시 동기화하려면 새로 동의하고 연결하세요. 로컬 파일은 바뀌지 않습니다.')}</>}</p><form key={epoch} onSubmit={event => {
            event.preventDefault(); const provider = field(event.currentTarget, 'reportProvider');
            if (provider !== 'claude' && provider !== 'codex') return;
            void run(async signal => {
              try { await api(`/usage/${provider}`, 'DELETE', {}, empty, signal); if (!signal.aborted) setNotice(t(`${provider === 'claude' ? 'Claude Code' : 'Codex'} report removal confirmed. No report for this provider remains in your account.`, `${provider === 'claude' ? 'Claude Code' : 'Codex'} 보고서 삭제를 확인했습니다. 내 계정에 해당 제공자의 보고서가 남아 있지 않습니다.`)); }
              catch (error) { if (error instanceof ApiError && error.status === 401) throw error; if (!signal.aborted) setNotice(reportRemovalError(error, language)); }
            });
          }}><fieldset disabled={busy}><div className="web-field"><label htmlFor={removalProviderId}>{t('Report provider to remove', '삭제할 보고서 제공자')}</label><select id={removalProviderId} name="reportProvider" required defaultValue=""><option value="" disabled>{t('Choose provider', '제공자 선택')}</option><option value="claude">Claude Code</option><option value="codex">Codex</option></select></div><Check name="reportConfirm">{cliManagementSupported ? t('Remove my saved report for the selected provider and, for Claude, revoke all Claude uploader grants.', '선택한 제공자의 내 보고서를 삭제하며, Claude이면 모든 Claude 업로더 권한도 회수합니다.') : t('Remove only my saved report for the selected provider.', '선택한 제공자의 내 보고서만 삭제합니다.')}</Check><button type="submit">{t('Confirm saved report removal', '저장된 보고서 삭제 확인')}</button></fieldset></form></details>}
          <details><summary>{t('Delete account', '계정 삭제')}</summary><p>{t('First authenticate above. Deletion removes account access and stored connections. Backup deletion policy remains unconfirmed.', '먼저 위에서 최근 인증하세요. 계정 접근과 저장된 연결을 삭제합니다. 백업 삭제 정책은 아직 확인되지 않았습니다.')}</p><form key={epoch} onSubmit={event => { event.preventDefault(); void run(async signal => { await api('/me', 'DELETE', {}, empty, signal); if (!signal.aborted) { clear(); setBusy(false); setNotice(t('Account deleted.', '계정을 삭제했습니다.')); } }); }}><Check name="confirm">{t('I confirm permanent account deletion.', '계정 영구 삭제를 확인합니다.')}</Check><button type="submit" disabled={busy}>{t('Permanently delete account', '계정 영구 삭제')}</button></form></details>
        </section>
      </>}
      </div></div>}
    </main>
    <footer className="account-footer">
      <nav className="account-policy-nav" aria-label={t('Public notices', '공개 안내')}><a href="/terms">{t('Terms', '이용 안내')}</a><a href="/privacy">{t('Privacy', '개인정보')}</a><a href="/support">{t('Support', '지원')}</a><a href="/">{t('Home', '홈')}</a></nav>
    </footer>
  </div>;
}

function SecurityControls({ t, busy, run, sessionSignal, onUnauthorized, onEnrollment, onCodes, onDisabled }: {
  t: Copy; busy: boolean; run: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  sessionSignal: AbortSignal; onUnauthorized: () => void; onEnrollment: (value: Enrollment) => void;
  onCodes: (codes: string[], kind: 'password' | 'mfa') => void; onDisabled: () => void;
}) {
  const [status, setStatus] = useState<SecurityStatus>();
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0), [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController(); const abort = () => controller.abort();
    sessionSignal.addEventListener('abort', abort, { once: true }); if (sessionSignal.aborted) controller.abort();
    setStatus(undefined); setFailed(false);
    api('/security', 'GET', undefined, isSecurity, controller.signal).then(value => { if (!controller.signal.aborted) setStatus(value); }).catch(cause => {
      if (!controller.signal.aborted) { if (cause instanceof ApiError && cause.status === 401) onUnauthorized(); else setFailed(true); }
    });
    return () => { controller.abort(); sessionSignal.removeEventListener('abort', abort); };
  }, [attempt, sessionSignal]);
  const change = (action: (signal: AbortSignal) => Promise<void>) => void run(async signal => {
    setError('');
    try { await action(signal); }
    catch (cause) {
      if (cause instanceof ApiError && cause.status === 403 && !signal.aborted) setError(t('Security change refused (403). Confirm your password and, if enabled, a fresh unused MFA code above, then retry within less than five minutes. Operator accounts cannot disable MFA.', '보안 변경이 거절되었습니다 (403). 위에서 비밀번호와 MFA 사용 시 아직 쓰지 않은 새 코드를 확인하고 5분 미만에 재시도하세요. 운영자 계정은 MFA를 해제할 수 없습니다.'));
      else throw cause;
    }
  });
  return <div className="account-security-controls"><h3>{t('Authenticator and recovery', '인증 앱 및 복구')}</h3>
    {!status && !failed && <p role="status">{t('Checking MFA status…', 'MFA 상태 확인 중…')}</p>}
    {failed && <p role="status">{t('MFA status unavailable. This does not mean MFA is disabled.', 'MFA 상태를 확인하지 못했습니다. 비활성화된 것으로 간주하지 않습니다.')}</p>}
    {status && <p>{status.replacementRequired ? t('Authenticator replacement required. Sign out and use MFA recovery after password verification.', '인증 앱 교체가 필요합니다. 로그아웃한 뒤 비밀번호 확인 후 MFA 복구를 사용하세요.') : status.enabled ? t('MFA is enabled.', 'MFA가 활성화되어 있습니다.') : t('MFA is not enabled.', 'MFA가 활성화되지 않았습니다.')}</p>}
    <button type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>{t('Reload MFA status', 'MFA 상태 다시 확인')}</button>
    <p>{t('Security changes and recovery-code regeneration require recent password/MFA confirmation above (less than five minutes). Codes used to sign in cannot be reused for confirmation; wait for the next authenticator code.', '보안 변경·복구 코드 재발급은 위에서 최근 비밀번호/MFA 확인(5분 미만)을 먼저 해야 합니다. 로그인에 쓴 코드는 재사용할 수 없으므로 인증 앱의 다음 코드를 기다리세요.')}</p><p role="status">{error}</p>
    {status && !status.replacementRequired && <button type="button" disabled={busy} onClick={() => change(async signal => { const value = await api('/security/totp/enroll', 'POST', {}, isEnrollment, signal); if (!signal.aborted) onEnrollment(value); })}>{status.enabled ? t('Replace authenticator', '인증 앱 교체') : t('Set up authenticator', '인증 앱 설정')}</button>}
    {(['password', ...(status?.enabled && !status.replacementRequired ? ['mfa'] : [])] as ('password' | 'mfa')[]).map(kind => <details key={kind}><summary>{kind === 'password' ? t('Regenerate password recovery codes', '비밀번호 복구 코드 재발급') : t('Regenerate MFA recovery codes', 'MFA 복구 코드 재발급')}</summary><p>{t('This invalidates all previous codes of this type. New codes appear once; save them before leaving this page.', '이 종류의 이전 코드를 모두 무효화합니다. 새 코드는 한 번만 표시되므로 페이지를 떠나기 전에 보관하세요.')}</p><form onSubmit={event => { event.preventDefault(); event.currentTarget.reset(); change(async signal => { const value = await api(kind === 'password' ? '/auth/recovery-codes' : '/security/recovery-codes', 'POST', {}, isCodes, signal); if (!signal.aborted) onCodes(value.recoveryCodes, kind); }); }}><fieldset disabled={busy}><Check name="confirmCodes">{t('Invalidate my previous codes of this type.', '이 종류의 이전 코드를 무효화합니다.')}</Check><button type="submit">{kind === 'password' ? t('Issue new password recovery codes', '새 비밀번호 복구 코드 발급') : t('Issue new MFA recovery codes', '새 MFA 복구 코드 발급')}</button></fieldset></form></details>)}
    {status?.enabled && <details><summary>{t('Disable MFA', 'MFA 해제')}</summary><p>{t('Disabling revokes existing sessions and machine credentials. You must sign in again. Operator accounts must keep MFA enabled.', '해제 시 기존 세션과 기계 자격을 회수하며 다시 로그인해야 합니다. 운영자 계정은 MFA를 유지해야 합니다.')}</p><form onSubmit={event => { event.preventDefault(); event.currentTarget.reset(); change(async signal => { await api('/security/totp/disable', 'POST', {}, isRecovery, signal); if (!signal.aborted) onDisabled(); }); }}><fieldset disabled={busy}><Check name="confirmDisable">{t('I confirm disabling MFA and revoking my credentials.', 'MFA 해제와 내 자격 회수를 확인합니다.')}</Check><button type="submit">{t('Confirm disable MFA', 'MFA 해제 확인')}</button></fieldset></form></details>}
  </div>;
}

function ConnectionPanel({ connection: c, config, t, sessionSignal, onUnauthorized, onUpdate, onDelete }: { connection: Connection; config: Config; t: Copy; sessionSignal: AbortSignal; onUnauthorized: () => void; onUpdate: (c: Connection) => void; onDelete: () => void }) {
  const [rotate, setRotate] = useState(false), [deleting, setDeleting] = useState(false), [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [measurementFailed, setMeasurementFailed] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const execute = async (method: 'POST' | 'PUT' | 'DELETE', body: unknown) => {
    active.current?.abort(); const controller = new AbortController(); active.current = controller; setBusy(true); setNotice('');
    const abort = () => controller.abort();
    sessionSignal.addEventListener('abort', abort, { once: true });
    if (sessionSignal.aborted) controller.abort();
    const path = `/connections/${encodeURIComponent(c.id)}${method === 'POST' ? '/refresh' : ''}`;
    try {
      if (method === 'DELETE') { await api(path, method, body, empty, controller.signal); if (!controller.signal.aborted) onDelete(); }
      else { const result = await api(path, method, body, isConnection, controller.signal); if (!controller.signal.aborted) { if (result.id !== c.id || result.version < c.version) throw new Error('Outdated response'); setMeasurementFailed(result.status !== 'ready'); onUpdate(method === 'POST' && result.status !== 'ready' ? { ...result, checkedAt: c.checkedAt, metrics: c.metrics, modelCount: c.modelCount } : result); } }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) { onUnauthorized(); return; }
        setMeasurementFailed(true);
        setNotice(error instanceof ApiError && error.status === 403 && method !== 'POST' ? t('Connection request failed (403). Confirm recent password/MFA authentication in Security settings, then retry. The key input has been cleared.', '연결 요청 실패 (403). 보안 설정에서 최근 비밀번호/MFA 인증을 확인한 뒤 다시 시도하세요. 키 입력은 지웠습니다.') : error instanceof ApiError ? t(`Connection request failed (${error.status}). Previous measurements retained, not current.`, `연결 요청 실패 (${error.status}). 이전 측정값을 유지하며 현재 값이 아닙니다.`) : t('Connection unavailable. Previous measurements retained, not current.', '연결 요청이 불가합니다. 이전 측정값을 유지하며 현재 값이 아닙니다.'));
      }
    }
    finally { sessionSignal.removeEventListener('abort', abort); if (!controller.signal.aborted) setBusy(false); }
  };
  const provider = config.providers.find(p => p.id === c.provider);
  const unknown = t('Unknown', '알 수 없음');
  const status: Record<string, string> = { unchecked: t('Not checked', '미검사'), ready: t('API key verified', 'API 키 검증됨'), invalid_key: t('Invalid key', '잘못된 키'), permission_denied: t('Permission denied', '권한 없음'), rate_limited: t('Rate limited', '요청 제한'), unavailable: t('Unavailable', '사용 불가') };
  return <article className="web-connection" aria-label={c.label}><div className="section-head"><h3>{c.label}</h3><span>{provider?.name ?? c.provider}</span></div>
    <dl className="web-metadata"><div><dt>{t('Status', '상태')}</dt><dd>{status[c.status]}</dd></div><div><dt>{t('API check time', 'API 검사 시각')}</dt><dd>{c.checkedAt ? new Date(c.checkedAt).toLocaleString() : unknown}</dd></div><div><dt>{t('Accessible model count', '접근 가능한 모델 수')}</dt><dd>{c.modelCount ?? unknown}</dd></div><div><dt>{t('Metrics', '수치')}</dt><dd>{c.metricsState === 'not_exposed' ? t('Not exposed by provider', '제공자가 공개하지 않음') : c.metricsState === 'unavailable' ? t('Unavailable', '사용 불가') : t('Available', '확인 가능')}</dd></div></dl>
    <div className="web-metrics">{c.metrics.map((metric, index) => {
      const ratio = c.provider === 'openrouter' && metric.kind === 'key_budget' && metric.limit !== null && Number.isFinite(metric.limit) && metric.limit > 0 && metric.remaining !== null && Number.isFinite(metric.remaining)
        ? Math.min(100, Math.max(0, metric.remaining / metric.limit * 100)) : null;
      const stale = c.status !== 'ready' || measurementFailed;
      return <div key={index} className="web-budget">
        {ratio !== null && <div className={`web-remaining${stale ? ' is-stale' : ''}`}>
          <strong>{t('Remaining', '잔여')} {Math.round(ratio * 10) / 10}%</strong>
          <meter className="web-remaining-meter" min={0} max={100} value={ratio} aria-label={t('API key budget remaining', 'API 키 예산 잔여')} aria-valuetext={`${t('Remaining', '잔여')}: ${metric.remaining} / ${metric.kind === 'key_budget' ? metric.limit : ''} ${metric.currency}${stale ? t('; previous measurement, not current', '; 이전 측정값, 현재 값 아님') : ''}`} />
        </div>}
        <dl><dt>{metric.kind === 'balance' ? t('API balance', 'API 잔액') : t('API key budget', 'API 키 예산')}</dt><dd>{t('Remaining', '잔여')}: {metric.remaining ?? unknown} {metric.currency}</dd>{metric.kind === 'key_budget' && <><dd>{t('Limit', '한도')}: {metric.limit ?? unknown} {metric.currency}</dd><dd>{t('Used', '사용')}: {metric.used} {metric.currency}</dd><dd>{t('Reset period', '초기화 주기')}: {metric.resetPeriod ?? unknown}</dd></>}</dl>
      </div>;
    })}</div>
    {(c.status !== 'ready' || measurementFailed) && c.checkedAt && <p>{t('Previous check values retained; these values are not current.', '이전 검사값을 유지합니다. 현재 값이 아닙니다.')}</p>}
    <details><summary>{t('Measurement meaning', '측정값 의미')}</summary><p>{t('Check time is local check-completion time, not a provider observation timestamp. Ready and model count confirm API key access only; model count counts the returned page, not necessarily all models. Unknown is not zero; an unknown limit is not unlimited. No consumer plan quota or inference capability is proven.', '검사 시각은 조회 완료의 로컬 시각이며 제공자 관측 시각이 아닙니다. 검증 상태·모델 수는 API 키 접근만 확인하며 모델 수는 응답 페이지의 개수로 전체 모델 수가 아닐 수 있습니다. 알 수 없음은 0이 아니며 알 수 없는 한도는 무제한이 아닙니다. 소비자 구독 한도나 추론 가능 여부를 증명하지 않습니다.')}</p><p>{t('OpenRouter reports the key’s own USD budget, not an organization/effective budget, account balance or proof that inference works. Remaining is the reported limit_remaining (or Unknown), never limit minus cumulative usage. Reset periods may be daily, weekly or monthly. DeepSeek balance is total_balance in USD/CNY; an unavailable balance is not by itself an invalid key.', 'OpenRouter 수치는 키 자체의 USD 예산이며 조직/effective 예산·계정 잔액·추론 가능 증명이 아닙니다. 잔여는 보고된 limit_remaining 또는 알 수 없음이며 누적 사용량을 한도에서 빼서 계산하지 않습니다. 초기화는 일간·주간·월간일 수 있습니다. DeepSeek 잔액은 USD/CNY total_balance이며 잔액 사용 불가 자체가 잘못된 키를 뜻하지 않습니다.')}</p>{provider && <a href={provider.docsUrl} target="_blank" rel="noreferrer noopener">{t('Provider API documentation ↗', '제공자 API 문서 ↗')}</a>}</details>
    <p role="status">{notice}</p><p className="small"><a href="#security-settings">{t('Confirm recent password/MFA before replacing or removing a key', '키 교체·삭제 전에 최근 비밀번호/MFA 인증 확인')}</a></p><div className="actions"><button type="button" disabled={busy || rotate || deleting || !config.custodyReady} onClick={() => void execute('POST', {})}>{t('Check API now', 'API 지금 검사')}</button><button type="button" disabled={!config.custodyReady} onClick={() => { active.current?.abort(); setBusy(false); setRotate(v => !v); setDeleting(false); }}>{rotate ? t('Cancel replacement', '교체 취소') : t('Replace key', '키 교체')}</button><button type="button" onClick={() => { active.current?.abort(); setBusy(false); setRotate(false); setDeleting(v => !v); }}>{t('Remove connection', '연결 삭제')}</button></div>
    {rotate && <form onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const key = field(form, 'key'), custodyConsent = checked(form, 'custody'); form.reset(); setRotate(false); if (custodyConsent) void execute('PUT', { key, custodyConsent }); }}><fieldset disabled={busy || !config.custodyReady}><Input name="key" label={t('Replacement API key', '교체할 API 키')} type="password" autoComplete="off" /><Check name="custody">{t('I consent to server custody of the replacement key.', '교체 키의 서버 보관에 동의합니다.')}</Check><button type="submit">{t('Save replacement', '교체 저장')}</button></fieldset></form>}
    {deleting && <form onSubmit={event => { event.preventDefault(); void execute('DELETE', {}); }}><Check name="confirm">{t('Confirm removal of this stored API key.', '저장된 API 키 삭제를 확인합니다.')}</Check><button type="submit" disabled={busy}>{t('Confirm removal', '삭제 확인')}</button></form>}
  </article>;
}
