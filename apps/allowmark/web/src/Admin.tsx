import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { admin, type AdminSession, type Audit, type Member, type MemberDetail, type Overview, type Role, type Ticket, type TicketDetail } from './adminApi';
import { api, ApiError, empty, isAuth } from './webApi';
import type { Language } from './locale';
import { AdminPlans, AdminMemberBenefits } from './AdminBilling';
import './Admin.css';

type Copy = (en: string, ko: string) => string;
type View = 'overview' | 'users' | 'operators' | 'sessions' | 'connections' | 'plans' | 'tickets' | 'audit';
type Confirmation = { title: string; target: string; description: string; action: (reason: string) => Promise<unknown> };
const value = (form: HTMLFormElement, name: string) => String(new FormData(form).get(name) ?? '');
const koreanCodes = new Map<string, string>([
  ['ready', '정상'], ['unchecked', '확인 전'], ['invalid_key', '유효하지 않은 키'], ['permission_denied', '권한 없음'],
  ['rate_limited', '요청 한도 초과'], ['unavailable', '확인 불가'], ['free', '무료'], ['plus', '플러스'], ['pro', '프로'],
  ['active', '이용 중'], ['none', '없음'], ['apple', '애플'], ['open', '접수'], ['waiting', '대기'], ['resolved', '해결'],
  ['signup_coupon', '가입 쿠폰'], ['admin', '관리자 지급'], ['web_payment', '웹 결제'],
  ['account', '계정'], ['connections', 'API 연결'], ['billing', '결제'], ['bug', '오류'], ['other', '기타'],
  ['session', '운영 권한 확인'], ['overview', '운영 현황 조회'], ['users_page', '회원 목록 조회'], ['audit_page', '관리 이력 조회'],
  ['operator_set', '운영 권한 변경'], ['user_read', '회원 상세 조회'], ['user_status', '이용 제한 상태 변경'],
  ['user_revoke', '전체 세션 회수'], ['session_delete', '로그인 기록 회수'], ['connection_delete', 'API 연결 삭제'],
  ['plan_update', '요금제 변경'], ['benefit_grant', '기간 혜택 지급'], ['benefit_revoke', '기간 혜택 회수'],
  ['payment_orders', '결제 내역 조회'], ['payment_cancel', '결제 취소 요청'],
]);

export function Admin({ language, control }: { language: Language; control: ReactNode }) {
  const t: Copy = (en, ko) => language === 'ko' ? ko : en;
  const stamp = (date: string | null) => date === null ? t('Unknown', '알 수 없음') : new Date(date).toLocaleString(language === 'ko' ? 'ko-KR' : 'en-US');
  const codeLabel = (code: string) => language === 'ko' ? koreanCodes.get(code) ?? code : code;
  const [phase, setPhase] = useState<'loading' | 'ready' | 'signedout' | 'forbidden' | 'unavailable'>('loading');
  const [session, setSession] = useState<AdminSession>();
  const [authEpoch, setAuthEpoch] = useState(0);
  const [view, setView] = useState<View>('overview');
  const previousView = useRef(view);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [challenge, setChallenge] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [overview, setOverview] = useState<Overview>();
  const [users, setUsers] = useState<Member[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [events, setEvents] = useState<Audit[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [ticketFilter, setTicketFilter] = useState('');
  const [detail, setDetail] = useState<MemberDetail>();
  const [conversation, setConversation] = useState<TicketDetail>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const active = useRef<AbortController | null>(null);
  const detailActive = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const manager = session?.role === 'manager' || session?.role === 'admin';
  const canManage = session?.role === 'admin';
  const memberView = view === 'users' || view === 'operators' || view === 'sessions' || view === 'connections';
  const canOpen = (target: View) => target === 'tickets' || (manager && ((target !== 'audit' && target !== 'operators') || canManage));
  const clearData = (keepMember = false) => { active.current?.abort(); detailActive.current?.abort(); setOverview(undefined); setUsers([]); setTickets([]); setEvents([]); if (!keepMember) setDetail(undefined); setConversation(undefined); setConfirmation(undefined); setNext(null); };
  const resetAuth = () => { generation.current++; clearData(); setBusy(false); setLoading(false); setRecovering(false); setSession(undefined); setPhase('loading'); setAuthEpoch(n => n + 1); };
  const failure = (error: unknown) => {
    if (!mounted.current) return;
    setNotice(error instanceof ApiError ? error.status === 409 ? t('The record changed or this action is protected. Reload before retrying.', '정보가 변경됐거나 보호된 작업입니다. 새로고침 후 다시 확인하세요.') : error.status === 429 ? t('Too many requests. Wait before retrying.', '요청이 많습니다. 잠시 후 다시 시도하세요.') : t(`Request failed (${error.status}). Nothing is confirmed saved.`, `요청 실패 (${error.status}). 저장 성공으로 확인되지 않았습니다.`) : t('Request unavailable or invalid response. Reload to verify the current state.', '요청 불가 또는 잘못된 응답입니다. 새로고침해 현재 상태를 확인하세요.'));
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) resetAuth();
  };
  useEffect(() => { mounted.current = true; return () => { generation.current++; mounted.current = false; active.current?.abort(); detailActive.current?.abort(); }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    admin.session(controller.signal).then(current => {
      if (controller.signal.aborted) return;
      setSession(current); setPhase('ready');
      setView(previous => current.role === 'agent' ? 'tickets' : current.role === 'manager' && (previous === 'operators' || previous === 'audit') ? 'overview' : previous);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setSession(undefined); clearData();
      setPhase(error instanceof ApiError && error.status === 401 ? 'signedout' : error instanceof ApiError && error.status === 403 ? 'forbidden' : 'unavailable');
    });
    return () => controller.abort();
  }, [authEpoch]);
  const loadPage = async (before = '', append = false) => {
    active.current?.abort(); const controller = new AbortController(); active.current = controller;
    setLoading(true); setNotice('');
    try {
      if (view === 'overview') { const data = await admin.overview(controller.signal); if (!controller.signal.aborted) setOverview(data); }
      if (memberView) { const data = await admin.members(query, before, controller.signal); if (!controller.signal.aborted) { setUsers(old => append ? [...old, ...data.users] : data.users); setNext(data.nextCursor); } }
      if (view === 'tickets') { const data = await admin.tickets(ticketFilter, before, controller.signal); if (!controller.signal.aborted) { setTickets(old => append ? [...old, ...data.tickets] : data.tickets); setNext(data.nextCursor); } }
      if (view === 'audit') { const data = await admin.audit(before, controller.signal); if (!controller.signal.aborted) { setEvents(old => append ? [...old, ...data.events] : data.events); setNext(data.nextCursor); } }
    } catch (error) { if (!controller.signal.aborted) failure(error); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  useEffect(() => {
    const allowed = phase === 'ready' && session && !session.reauthRequired && canOpen(view);
    const keepMember = previousView.current !== view && memberView;
    previousView.current = view;
    clearData(!!allowed && keepMember);
    if (!allowed) return;
    void loadPage();
    return () => { active.current?.abort(); detailActive.current?.abort(); };
  }, [view, query, ticketFilter, session, phase, refresh]);
  const run = async (action: (current: () => boolean) => Promise<unknown>) => {
    const started = generation.current;
    const current = () => mounted.current && started === generation.current;
    setBusy(true); setNotice('');
    try { await action(current); }
    catch (error) { if (current()) failure(error); }
    finally { if (current()) setBusy(false); }
  };
  const signIn = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget;
    const body = challenge ? { challenge, code: value(form, 'code') } : { username: value(form, 'username'), password: value(form, 'password') }; form.reset();
    void run(async current => {
      const result = await api(challenge ? '/auth/mfa' : '/auth/login', 'POST', body, isAuth);
      if (!current()) return;
      if ('mfaRequired' in result) setChallenge(result.challenge);
      else { setChallenge(''); resetAuth(); }
    });
  };
  const reauth = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const form = event.currentTarget;
    const body = { password: value(form, 'password'), code: value(form, 'code') }; form.reset();
    void run(async current => { await api('/auth/reauth', 'POST', body, empty); if (current()) resetAuth(); });
  };
  const openMember = async (id: string, preserveSelection = false) => {
    detailActive.current?.abort(); const controller = new AbortController(); detailActive.current = controller;
    if (!preserveSelection) setDetail(undefined);
    setNotice(''); setLoading(true);
    try { const data = await admin.member(id, controller.signal); if (!controller.signal.aborted) setDetail(data); }
    catch (error) { if (!controller.signal.aborted) failure(error); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  const openTicket = async (id: string, saved = false) => {
    detailActive.current?.abort(); const controller = new AbortController(); detailActive.current = controller;
    setConversation(old => old?.ticket.id === id ? old : undefined); setLoading(true);
    try { const data = await admin.ticket(id, controller.signal); if (!controller.signal.aborted) setConversation(data); }
    catch (error) {
      if (!controller.signal.aborted) {
        if (saved && !(error instanceof ApiError && (error.status === 401 || error.status === 403))) setNotice(t('Message saved. Refresh failed; use Reload conversation, not Send message.', '메시지는 저장됐지만 조회에 실패했습니다. 다시 보내지 말고 대화 새로고침을 이용하세요.'));
        else failure(error);
      }
    }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  const requestChange = (title: string, description: string, action: (reason: string) => Promise<unknown>) => {
    setNotice('');
    if (detail) setConfirmation({ title, description, target: `${detail.user.username ?? t('Native account', '네이티브 계정')} · ${detail.user.id}`, action });
  };
  const confirm = async (reason: string) => {
    if (!confirmation) return;
    const target = detail?.user.id;
    await run(async current => {
      await confirmation.action(reason); if (!current()) return;
      setConfirmation(undefined);
      if (target) {
        detailActive.current?.abort(); const controller = new AbortController(); detailActive.current = controller;
        const fresh = await admin.member(target, controller.signal);
        if (!current() || controller.signal.aborted) return;
        setDetail(fresh); setUsers(old => old.map(u => u.id === target ? fresh.user : u));
      }
      setNotice(t('Change saved. Current server state reloaded.', '변경을 저장하고 서버의 현재 상태를 다시 확인했습니다.'));
    });
  };
  const names: Record<View, string> = {
    overview: t('Overview', '운영 현황'), users: t('Members', '회원 관리'), operators: t('Operators', '운영자 관리'),
    sessions: t('Login devices', '로그인 기기'), connections: t('API connections', 'API 연결'), plans: t('Plans & billing', '요금제·결제'),
    tickets: t('Support inbox', '고객 문의'), audit: t('Audit log', '관리 이력'),
  };
  const roles: Record<Role, string> = { admin: t('Administrator', '관리자'), manager: t('Manager', '매니저'), agent: t('Support agent', '지원 담당자') };
  return <div className="admin-shell">
    <a className="skip-link" href="#admin-main">{t('Skip to content', '본문으로 건너뛰기')}</a>
    <header className="masthead"><a className="brand" href="/"><img src="/allowmark.svg" width="32" height="32" alt="" />Allowmark</a>{control}<nav aria-label={t('Account navigation', '계정 탐색')}><a href="/account">{t('My account', '내 계정')}</a>{session && <button type="button" disabled={busy} onClick={() => void run(async current => { await api('/auth/logout', 'POST', {}, empty); if (current()) { setChallenge(''); resetAuth(); } })}>{t('Sign out', '로그아웃')}</button>}</nav></header>
    {phase !== 'ready' ? <main id="admin-main" className="admin-auth" tabIndex={-1}>
      <h1>{t('Administration', '관리자 콘솔')}</h1>
      <p role="status">{notice}</p>
      {phase === 'loading' && <p>{t('Checking administrator access…', '관리자 접근 권한 확인 중…')}</p>}
      {phase === 'unavailable' && <div className="admin-notice admin-error"><p>{t('Administration is unavailable. No data was loaded.', '관리 기능에 접근할 수 없습니다. 데이터를 불러오지 않았습니다.')}</p><button onClick={resetAuth}>{t('Retry access check', '접근 확인 재시도')}</button></div>}
      {phase === 'forbidden' && <div className="admin-notice admin-error"><h2>{t('Administrator access required', '운영자 권한이 필요합니다')}</h2><p>{t('Public signup never grants staff access. An operator must assign a confirmed-MFA account. Initial administrator bootstrap is an offline operation.', '일반 가입으로 운영 권한을 얻을 수 없습니다. 확인된 MFA 계정에 운영자가 권한을 부여해야 합니다. 최초 관리자 지정은 서버의 별도 초기화 절차로 진행합니다.')}</p><button onClick={resetAuth}>{t('Retry access check', '접근 확인 재시도')}</button></div>}
      {phase === 'signedout' && !recovering && <form onSubmit={signIn}><h2>{challenge ? t('MFA verification', '2단계 인증') : t('Operator sign in', '운영자 로그인')}</h2><p>{t('Use your web account. Staff access is verified on the server.', '웹 계정으로 로그인하세요. 운영 권한은 서버에서 확인합니다.')}</p>{challenge ? <label>{t('Authenticator code', '인증 앱 코드')}<input name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" /></label> : <><label>{t('Username', '사용자 이름')}<input name="username" required maxLength={32} autoComplete="username" /></label><label>{t('Password', '비밀번호')}<input name="password" type="password" required maxLength={256} autoComplete="current-password" /></label></>}<button disabled={busy}>{t('Continue', '계속')}</button>{challenge && <button type="button" disabled={busy} onClick={() => setChallenge('')}>{t('Back to sign in', '로그인으로 돌아가기')}</button>}</form>}
      <SelfSecurity key={authEpoch} t={t} challenge={challenge} onRecovery={active => { setRecovering(active); setChallenge(''); }} onFailure={failure} />
    </main> : session?.reauthRequired ? <main id="admin-main" className="admin-auth" tabIndex={-1}>
      <h1>{t('Verify operator access', '운영 권한 재확인')}</h1><p>{session.user.username} · {roles[session.role]}</p><p>{t('Enter your password and a new authenticator code. Login MFA codes cannot be reused; wait for the next code.', '비밀번호와 새 인증 앱 코드를 입력하세요. 로그인에 쓴 인증 코드는 재사용할 수 없으므로 다음 코드를 기다려 주세요.')}</p><p role="status">{notice}</p>
      <form onSubmit={reauth}><label>{t('Password', '비밀번호')}<input name="password" type="password" required maxLength={256} autoComplete="current-password" /></label><label>{t('Authenticator code', '인증 앱 코드')}<input name="code" required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" /></label><button disabled={busy}>{t('Verify access', '권한 확인')}</button></form>
    </main> : <div className="admin-layout">
      <aside className="admin-nav"><nav aria-label={t('Administration sections', '관리 메뉴')}>{(['overview', 'users', 'operators', 'sessions', 'connections', 'plans', 'tickets', 'audit'] as View[]).filter(canOpen).map(v => <button key={v} type="button" disabled={busy} aria-current={view === v ? 'page' : undefined} onClick={() => setView(v)}>{names[v]}</button>)}</nav><p>{session?.user.username}<br />{session && roles[session.role]}</p><p>{t('Every action is permission-checked. Secrets are never displayed.', '모든 작업은 권한을 재확인하며 비밀값을 표시하지 않습니다.')}</p></aside>
      <main id="admin-main" className="admin-content" tabIndex={-1} aria-busy={loading || busy}>
        <div className="admin-heading"><div><h1>{names[view]}</h1><p>{t('Allowmark operations', 'Allowmark 운영 관리')}</p></div><button type="button" disabled={busy || loading} onClick={() => setRefresh(n => n + 1)}>{t('Reload', '새로고침')}</button></div>
        <div role="status" aria-live="polite">{notice && <p className="admin-notice admin-error">{notice}</p>}{loading && <p>{t('Loading current server state…', '서버의 현재 상태를 불러오는 중…')}</p>}</div>
        {view === 'plans' && session && <AdminPlans key={`${authEpoch}-${refresh}`} language={language} role={session.role} onUnauthorized={resetAuth} />}
        {view === 'overview' && overview && <>
          <dl className="admin-grid"><div><dt>{t('Members', '전체 회원')}</dt><dd>{overview.users.total}</dd></div><div><dt>{t('Active members', '이용 가능 회원')}</dt><dd>{overview.users.active}</dd></div><div><dt>{t('Restricted members', '이용 제한 회원')}</dt><dd>{overview.users.suspended}</dd></div></dl>
          <section className="admin-section"><h2>{t('Connections & work', '연결과 처리 현황')}</h2><dl className="admin-meta"><div><dt>{t('Stored API connections', '저장된 API 연결')}</dt><dd>{overview.connections.total}</dd></div><div><dt>{t('Active sessions / collectors', '활성 세션 / 수집기')}</dt><dd>{overview.sessions.active} / {overview.sessions.collectors}</dd></div><div><dt>{t('Support: open / waiting / resolved', '문의: 열림 / 대기 / 해결')}</dt><dd>{overview.tickets.open} / {overview.tickets.waiting} / {overview.tickets.resolved}</dd></div></dl><div className="admin-table-wrap"><table className="admin-table"><caption>{t('API connection status', 'API 연결 상태')}</caption><thead><tr><th>{t('Status', '상태')}</th><th>{t('Connections', '연결 수')}</th></tr></thead><tbody>{Object.entries(overview.connections.byStatus).map(([status, count]) => <tr key={status}><td>{codeLabel(status)}</td><td>{count}</td></tr>)}</tbody></table></div></section>
          <section className="admin-section"><h2>{t('Launch readiness', '출시 준비 상태')}</h2><dl className="admin-meta">{Object.entries(overview.readiness).map(([key, ready]) => <div key={key}><dt>{key === 'webEnabled' ? t('Web authentication', '웹 인증') : key === 'legalReady' ? t('Legal readiness', '법적 준비') : t('Key custody readiness', '키 보관 준비')}</dt><dd>{ready ? t('Enabled', '활성') : t('Closed', '닫힘')}</dd></div>)}</dl><p className="admin-notice">{t('Billing is not enabled. Readiness is informational; this console cannot bypass legal consent, change encryption keys or activate sales.', '결제는 활성화되지 않았습니다. 준비 상태는 조회용이며, 이 화면으로 법적 동의·암호화 키·판매 여부를 임의 변경할 수 없습니다.')}</p></section>
        </>}
        {memberView && <>
          <p>{view === 'users' ? t('Search for a member to review their account or restrict access.', '회원을 검색하고 계정 정보와 이용 제한 상태를 관리하세요.') : view === 'operators' ? t('Select a member to grant or change operator permissions.', '회원을 선택해 운영자 권한을 부여하거나 변경하세요.') : view === 'sessions' ? t('Select a member to review login sessions and revoke access. Device names and locations are not collected.', '회원을 선택해 로그인 기록을 확인하거나 접속 권한을 회수하세요. 기기 이름과 접속 위치는 수집하지 않습니다.') : t('Select a member to review or remove their API connections. Secret keys are never displayed.', '회원을 선택해 API 연결을 확인하거나 삭제하세요. 비밀 키는 표시하지 않습니다.')}</p>
          <form className="admin-form" onSubmit={event => { event.preventDefault(); setQuery(search.trim()); setRefresh(n => n + 1); }}><label className="admin-search">{t('Search username or user ID', '사용자 이름 또는 회원 ID 검색')}<input value={search} onChange={e => setSearch(e.target.value)} maxLength={80} type="search" /></label><button disabled={busy || loading}>{t('Search', '검색')}</button></form>
          <div className="admin-table-wrap" role="region" aria-label={t('Member results', '회원 검색 결과')} tabIndex={0}><table className="admin-table"><thead><tr><th>{t('Member', '회원')}</th><th>{t('Status', '상태')}</th><th>{t('Staff role', '운영 권한')}</th><th>MFA</th><th>{t('Connections / sessions', '연결 / 세션')}</th></tr></thead><tbody>{users.map(user => <tr key={user.id}><td><button className="admin-link" disabled={busy || loading} onClick={() => void openMember(user.id)}>{user.username ?? t('Native account', '네이티브 계정')}</button><small>{user.id}</small></td><td><span className={`admin-status ${user.disabled ? 'admin-restricted' : ''}`}>{user.disabled ? t('Restricted', '제한됨') : t('Active', '이용 가능')}</span></td><td>{user.operator?.enabled ? roles[user.operator.role] : t('Member', '일반 회원')}</td><td>{user.mfaEnabled ? t('Enabled', '사용') : t('Off', '미사용')}</td><td>{user.connections} / {user.sessions}</td></tr>)}</tbody></table></div>
          {!loading && !users.length && <p>{t('No matching members.', '조건에 맞는 회원이 없습니다.')}</p>}
          {!loading && !detail && <p className="admin-notice">{t('Select a member from the results to see the controls for this menu.', '검색 결과에서 회원을 선택하면 이 메뉴의 관리 항목을 볼 수 있습니다.')}</p>}
          {detail && <section className="admin-section" aria-label={t('Member details', '회원 상세')}><h2>{detail.user.username ?? t('Native account', '네이티브 계정')}</h2><p className="admin-identity">{detail.user.id}</p><dl className="admin-meta"><div><dt>{t('Joined', '가입 시각')}</dt><dd>{stamp(detail.user.createdAt)}</dd></div><div><dt>{t('Status', '상태')}</dt><dd>{detail.user.disabled ? t('Restricted', '제한됨') : t('Active', '이용 가능')}</dd></div><div><dt>{t('Plan / source / status', '요금제 / 출처 / 상태')}</dt><dd>{codeLabel(detail.subscription.tier)} / {codeLabel(detail.subscription.source)} / {codeLabel(detail.subscription.status)}</dd></div><div><dt>{t('Subscription expiry', '구독 만료')}</dt><dd>{stamp(detail.subscription.expiresAt)}</dd></div></dl>
            {view === 'users' && session && <AdminMemberBenefits key={detail.user.id} language={language} role={session.role} userId={detail.user.id} actorId={session.user.id} onUnauthorized={resetAuth} onChanged={() => void openMember(detail.user.id, true)} />}
            {view === 'users' && canManage && <div className="admin-actions"><button disabled={busy || detail.user.id === session?.user.id} className="admin-danger" onClick={() => requestChange(detail.user.disabled ? t('Restore access', '이용 제한 해제') : t('Restrict access', '이용 제한'), t('This changes access, not stored provider subscriptions. Current credentials are revoked.', '이용 가능 상태를 변경하고 기존 자격을 회수합니다. 제공자 구독은 변경하지 않습니다.'), reason => admin.status(detail.user, !detail.user.disabled, reason))}>{detail.user.disabled ? t('Restore access', '이용 제한 해제') : t('Restrict access', '이용 제한')}</button></div>}
            {view === 'operators' && canManage && <section className="admin-section"><h3>{t('Operator permissions', '운영 권한')}</h3><p>{t('Agent: assigned tickets. Manager: all tickets and member lookup. Administrator: access, roles and audit. MFA is required for every staff role.', '지원 담당자: 배정 문의. 매니저: 전체 문의·회원 조회. 관리자: 이용 제한·권한·감사 관리. 모든 운영 권한에 MFA가 필요합니다.')}</p><p>{t('Current', '현재')}: {detail.user.operator ? roles[detail.user.operator.role] : t('Member', '일반 회원')} · {detail.user.operator?.enabled ? t('Enabled', '허용') : t('Disabled', '차단')}</p><form key={`${detail.user.id}-${detail.user.operator?.version ?? 0}`} className="admin-form" onSubmit={event => {
              event.preventDefault(); const form = event.currentTarget; const nextRole = value(form, 'role') as Role; const enabled = new FormData(form).has('enabled');
              const previous = detail.user.operator;
              const description = `${t('Current', '현재')}: ${previous ? roles[previous.role] : t('Member', '일반 회원')} / ${previous?.enabled ? t('Enabled', '허용') : t('Disabled', '차단')} → ${t('Requested', '변경 후')}: ${roles[nextRole]} / ${enabled ? t('Enabled', '허용') : t('Disabled', '차단')}. ${t('Credentials will be revoked. Self changes and removing the last administrator are protected.', '기존 자격을 회수합니다. 자기 권한 변경과 마지막 관리자 제거는 제한됩니다.')}`;
              requestChange(t('Change operator permissions', '운영 권한 변경'), description, reason => admin.operator(detail.user, nextRole, enabled, reason));
            }}><label>{t('Staff role', '운영 권한')}<select aria-label={t('Staff role', '운영 권한')} name="role" defaultValue={detail.user.operator?.role ?? 'agent'} disabled={busy || detail.user.id === session?.user.id}>{(['agent', 'manager', 'admin'] as Role[]).map(role => <option key={role} value={role}>{roles[role]}</option>)}</select></label><label className="admin-check"><input name="enabled" type="checkbox" defaultChecked={detail.user.operator?.enabled ?? false} disabled={busy || detail.user.id === session?.user.id} />{t('Staff access enabled', '운영 접근 허용')}</label><button disabled={busy || detail.user.id === session?.user.id}>{t('Review permission change', '권한 변경 검토')}</button></form></section>}
            {view === 'connections' && <section className="admin-section"><h3>{t('API connections', 'API 연결')}</h3><p>{t('Metadata only. Keys and balances are not available to staff. Removal does not revoke the provider key or erase backups.', '연결 정보만 표시합니다. 운영자에게 키와 잔액을 제공하지 않습니다. 연결 삭제는 제공자 키 폐기나 백업 삭제가 아닙니다.')}</p>{detail.connections.map(item => <article key={item.id}><strong>{item.label}</strong><p>{item.provider} · {codeLabel(item.status)} · {stamp(item.checkedAt)}</p>{canManage && <button className="admin-danger" disabled={busy} onClick={() => requestChange(t('Remove API connection', 'API 연결 삭제'), `${item.label} — ${t('Stored connection and its cached results will be removed.', '저장된 연결과 캐시 결과를 삭제합니다.')}`, reason => admin.removeConnection(detail.user.id, item, reason))}>{t('Remove API connection', 'API 연결 삭제')}</button>}</article>)}{!detail.connections.length && <p>{t('No API connections.', 'API 연결이 없습니다.')}</p>}</section>}
            {view === 'sessions' && <>
              {canManage && <div className="admin-actions"><button disabled={busy || detail.user.id === session?.user.id} onClick={() => requestChange(t('Revoke all sessions', '전체 세션 회수'), t('All login sessions and collector credentials for this member will be revoked. Sent provider requests cannot be recalled.', '이 회원의 로그인 세션과 수집기 자격을 회수합니다. 이미 전송된 제공자 요청을 되돌리지는 못합니다.'), reason => admin.revoke(detail.user.id, reason))}>{t('Revoke all sessions', '전체 세션 회수')}</button></div>}
              <section className="admin-section"><h3>{t('Session families', '로그인 기록')}</h3>{detail.sessions.map(family => <div key={family.id}><span className="admin-identity">{family.id}</span><p>{t('Expires', '만료')}: {stamp(family.expiresAt)}</p>{canManage && <button disabled={busy || detail.user.id === session?.user.id} onClick={() => requestChange(t('Revoke session family', '세션 계열 회수'), family.id, reason => admin.revokeFamily(detail.user.id, family.id, reason))}>{t('Revoke session family', '세션 계열 회수')}</button>}</div>)}{!detail.sessions.length && <p>{t('No session families. Legacy sessions are covered by revoke all.', '로그인 기록이 없습니다. 이전 방식의 로그인은 전체 세션 회수로 처리할 수 있습니다.')}</p>}</section>
              <section className="admin-section"><h3>{t('Collectors', '수집기')}</h3>{detail.collectors.map(item => <p key={item.id}><span className="admin-identity">{item.id}</span>{t('Last poll', '마지막 요청')}: {stamp(item.lastPolledAt)} · {t('Accounts', '계정 수')}: {item.accountCount} · {t('Expires', '만료')}: {stamp(item.expiresAt)}</p>)}{!detail.collectors.length && <p>{t('No collector credentials.', '수집기 자격이 없습니다.')}</p>}</section>
            </>}
          </section>}
        </>}
        {view === 'tickets' && <>
          <label>{t('Ticket status filter', '문의 상태 필터')}<select aria-label={t('Ticket status filter', '문의 상태 필터')} value={ticketFilter} disabled={busy || loading} onChange={e => setTicketFilter(e.target.value)}><option value="">{t('All statuses', '전체 상태')}</option><option value="open">{t('Open', '열림')}</option><option value="waiting">{t('Waiting', '대기')}</option><option value="resolved">{t('Resolved', '해결')}</option></select></label>
          {!manager && <p>{t('Only tickets assigned to you are visible.', '내게 배정된 문의만 표시합니다.')}</p>}
          <div className="admin-table-wrap" role="region" aria-label={t('Support tickets', '고객 문의 목록')} tabIndex={0}><table className="admin-table"><thead><tr><th>{t('Subject', '제목')}</th><th>{t('Status', '상태')}</th><th>{t('Updated', '최근 변경')}</th></tr></thead><tbody>{tickets.map(ticket => <tr key={ticket.id}><td><button className="admin-link" disabled={busy || loading} onClick={() => void openTicket(ticket.id)}>{ticket.subject}</button><small>{codeLabel(ticket.category)}</small></td><td>{codeLabel(ticket.status)}</td><td>{stamp(ticket.updatedAt)}</td></tr>)}</tbody></table></div>{!loading && !tickets.length && <p>{t('No visible tickets match this filter.', '표시할 수 있는 문의가 없습니다.')}</p>}
          {conversation && <TicketPanel key={conversation.ticket.id} data={conversation} manager={!!manager} busy={busy || loading} t={t} stamp={stamp} onReload={() => openTicket(conversation.ticket.id)} onReply={async (message, internal, key) => {
            let saved = false;
            await run(async current => { await admin.reply(conversation.ticket.id, message, internal, key); if (!current()) return; saved = true; setNotice(t('Message saved.', '메시지를 저장했습니다.')); await openTicket(conversation.ticket.id, true); });
            return saved;
          }} onUpdate={(status, assignee) => run(async current => { await admin.updateTicket(conversation.ticket.id, status, assignee); if (!current()) return; await openTicket(conversation.ticket.id); if (current()) await loadPage(); })} />}
        </>}
        {view === 'audit' && <><p>{t('Management access and changes are recorded. Secrets and raw request bodies are excluded.', '관리 접근과 변경을 기록합니다. 비밀값과 요청 본문 원문은 포함하지 않습니다.')}</p><div className="admin-table-wrap" role="region" aria-label={t('Audit events', '감사 기록')} tabIndex={0}><table className="admin-table"><thead><tr><th>{t('Time', '시각')}</th><th>{t('Action', '작업')}</th><th>{t('Actor / target', '실행자 / 대상')}</th><th>{t('Reason', '사유')}</th></tr></thead><tbody>{events.map(item => <tr key={item.id}><td>{stamp(item.createdAt)}</td><td>{codeLabel(item.action)}</td><td><span className="admin-identity">{item.actorId ?? '—'}</span><span className="admin-identity">{item.targetId ?? '—'}</span></td><td>{item.reason ?? '—'}</td></tr>)}</tbody></table></div>{!loading && !events.length && <p>{t('No audit events.', '감사 기록이 없습니다.')}</p>}</>}
        {next && <button disabled={loading || busy} onClick={() => void loadPage(next, true)}>{t('Load next page', '다음 페이지 불러오기')}</button>}
      </main>
    </div>}
    <footer><p>{t('Grant, plan and test-payment actions require administrator verification. Key export, password lookup, user impersonation, MFA bypass and permanent member deletion are not available here. Live sales remain disabled.', '이용권·요금제·테스트 결제 변경에는 관리자 인증이 필요합니다. 키 내보내기·비밀번호 조회·사용자 사칭 로그인·MFA 우회·회원 영구삭제는 제공하지 않습니다. 실결제 판매는 닫혀 있습니다.')}</p></footer>
    {confirmation && <Confirm change={confirmation} t={t} busy={busy} notice={notice} onCancel={() => setConfirmation(undefined)} onConfirm={confirm} />}
  </div>;
}

function Confirm({ change, t, busy, notice, onCancel, onConfirm }: { change: Confirmation; t: Copy; busy: boolean; notice: string; onCancel: () => void; onConfirm: (reason: string) => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const previous = document.activeElement as HTMLElement | null; dialog.current?.showModal(); return () => { dialog.current?.close(); previous?.focus(); }; }, []);
  return <dialog ref={dialog} className="admin-dialog" aria-labelledby="admin-confirm-title" onCancel={event => { event.preventDefault(); if (!busy) onCancel(); }}><h2 id="admin-confirm-title">{change.title}</h2><p className="admin-identity"><strong>{change.target}</strong></p><p>{change.description}</p>{notice && <p role="alert" className="admin-notice admin-error">{notice}</p>}<form onSubmit={event => { event.preventDefault(); void onConfirm(value(event.currentTarget, 'reason').trim()); }}><label>{t('Change reason', '변경 사유')}<textarea name="reason" required minLength={3} maxLength={500} rows={3} autoFocus disabled={busy} /></label><label className="admin-check"><input type="checkbox" required disabled={busy} />{t('I checked the target and consequences.', '대상과 영향을 확인했습니다.')}</label><div className="admin-actions"><button disabled={busy} className="admin-danger">{t('Confirm change', '변경 확정')}</button><button type="button" disabled={busy} onClick={onCancel}>{t('Cancel', '취소')}</button></div></form></dialog>;
}

function TicketPanel({ data, manager, busy, t, stamp, onReply, onUpdate, onReload }: { data: TicketDetail; manager: boolean; busy: boolean; t: Copy; stamp: (date: string | null) => string; onReply: (message: string, internal: boolean, key: string) => Promise<boolean>; onUpdate: (status: Ticket['status'], assignee: string | null) => Promise<void>; onReload: () => Promise<void> }) {
  const replyKey = useRef<{ content: string; key: string } | undefined>(undefined);
  return <section className="admin-section" aria-label={t('Ticket details', '문의 상세')}><h2>{data.ticket.subject}</h2><p className="admin-identity">{data.ticket.id} · {data.ticket.ownerId}</p><button disabled={busy} onClick={() => void onReload()}>{t('Reload conversation', '대화 새로고침')}</button>
    {manager && <form className="admin-form" key={`${data.ticket.status}-${data.ticket.assigneeId}`} onSubmit={event => { event.preventDefault(); const form = event.currentTarget; void onUpdate(value(form, 'status') as Ticket['status'], value(form, 'assignee').trim() || null); }}><label>{t('Ticket status', '문의 상태')}<select aria-label={t('Ticket status', '문의 상태')} name="status" defaultValue={data.ticket.status}><option value="open">{t('Open', '열림')}</option><option value="waiting">{t('Waiting', '대기')}</option><option value="resolved">{t('Resolved', '해결')}</option></select></label><label>{t('Assignee user ID (blank to unassign)', '담당자 회원 ID (비우면 배정 해제)')}<input name="assignee" defaultValue={data.ticket.assigneeId ?? ''} maxLength={36} pattern="[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}" /></label><button disabled={busy}>{t('Save ticket settings', '문의 설정 저장')}</button></form>}
    {data.messages.map(message => <article className={`admin-message ${message.internal ? 'is-internal' : ''}`} key={message.id}><header>{message.internal ? t('Internal note — staff only', '내부 메모 — 운영자 전용') : message.staff ? t('Staff reply', '운영자 답변') : t('Member message', '회원 메시지')} · {stamp(message.createdAt)}</header><p>{message.message}</p></article>)}
    <form onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const message = value(form, 'message'); const internal = new FormData(form).has('internal'); const content = JSON.stringify([message, internal]); if (replyKey.current?.content !== content) replyKey.current = { content, key: crypto.randomUUID() }; void onReply(message, internal, replyKey.current.key).then(saved => { if (saved) { form.reset(); replyKey.current = undefined; } }); }}><label>{t('Reply or internal note', '답변 또는 내부 메모')}<textarea name="message" maxLength={4000} rows={4} required disabled={busy} /></label><label className="admin-check"><input name="internal" type="checkbox" disabled={busy} />{t('Internal note (not shown to member)', '내부 메모 (회원에게 표시하지 않음)')}</label><button disabled={busy}>{t('Send message', '메시지 저장')}</button></form>
  </section>;
}

function SelfSecurity({ t, challenge, onRecovery, onFailure }: { t: Copy; challenge: string; onRecovery: (active: boolean) => void; onFailure: (error: unknown) => void }) {
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<{ enrollmentToken: string; otpauthUri: string; expiresAt: string }>();
  const [codes, setCodes] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [showSetup, setShowSetup] = useState(true);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const run = async (action: () => Promise<void>) => { setBusy(true); try { await action(); } catch (error) { if (live.current) onFailure(error); } finally { if (live.current) setBusy(false); } };
  const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
  const isEnrollment = (v: unknown): v is { enrollmentToken: string; otpauthUri: string; expiresAt: string } => object(v) && typeof v.enrollmentToken === 'string' && v.enrollmentToken.length === 80 && typeof v.otpauthUri === 'string' && v.otpauthUri.startsWith('otpauth://totp/') && v.otpauthUri.length <= 4096 && typeof v.expiresAt === 'string' && Number.isFinite(Date.parse(v.expiresAt));
  return <details className="admin-section"><summary>{challenge || recovery ? t('Lost authenticator / replace MFA', '인증기 분실 · MFA 교체') : t('Prepare my account MFA', '내 계정 MFA 준비')}</summary><p>{t('Self-service MFA setup and recovery never grant staff access. Keep the authenticator setup URI and recovery codes private.', '내 계정 MFA 설정·복구는 운영 권한을 부여하지 않습니다. 인증 앱 설정 URI와 복구 코드는 공개하지 마세요.')}</p>
    {challenge && !enrollment && <form onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const recoveryCode = value(form, 'recoveryCode'); form.reset(); void run(async () => { const result = await api('/auth/mfa/recover', 'POST', { challenge, recoveryCode }, isEnrollment); if (live.current) { setEnrollment(result); setRecovery(true); onRecovery(true); } }); }}><h2>{t('Lost authenticator', '인증기 분실 복구')}</h2><p>{t('A one-time MFA recovery code permits factor replacement only. It does not sign you in or bypass staff authorization.', '일회용 MFA 복구 코드는 인증기 교체만 허용합니다. 로그인하거나 운영 권한을 우회하지 않습니다.')}</p><label>{t('MFA recovery code', 'MFA 복구 코드')}<input name="recoveryCode" type="password" required minLength={32} maxLength={32} autoComplete="off" /></label><button disabled={busy}>{t('Use MFA recovery code', 'MFA 복구 코드 사용')}</button></form>}
    {!challenge && !recovery && !enrollment && !codes.length && !done && <form onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const password = value(form, 'password'); const code = value(form, 'code'); form.reset(); void run(async () => { await api('/auth/reauth', 'POST', { password, ...(code ? { code } : {}) }, empty); if (!live.current) return; const result = await api('/security/totp/enroll', 'POST', {}, isEnrollment); if (live.current) setEnrollment(result); }); }}><label>{t('Account password', '계정 비밀번호')}<input name="password" type="password" autoComplete="current-password" required maxLength={256} /></label><label>{t('Current MFA code (if enabled)', '현재 MFA 코드 (사용 중인 경우)')}<input name="code" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} /></label><button disabled={busy}>{t('Start my MFA setup', '내 MFA 설정 시작')}</button></form>}
    {enrollment && <>
      {showSetup && <><label htmlFor="admin-mfa-setup-uri">{t('Private authenticator setup URI', '비공개 인증 앱 설정 URI')}</label><textarea id="admin-mfa-setup-uri" readOnly value={enrollment.otpauthUri} rows={4} /></>}
      <button disabled={busy} onClick={() => setShowSetup(show => !show)}>{showSetup ? t('Hide setup URI', '설정 URI 숨기기') : t('Show setup URI', '설정 URI 보기')}</button>
      <form onSubmit={event => { event.preventDefault(); const form = event.currentTarget; const code = value(form, 'code'); form.reset(); void run(async () => { const result = await api('/security/totp/confirm', 'POST', { enrollmentToken: enrollment.enrollmentToken, code }, (v): v is { recoveryCodes: string[] } => object(v) && Array.isArray(v.recoveryCodes) && v.recoveryCodes.length <= 20 && v.recoveryCodes.every(c => typeof c === 'string' && c.length === 32)); if (live.current) { setCodes(result.recoveryCodes); setEnrollment(undefined); setDone(true); onRecovery(false); } }); }}><label>{t('Code from the new authenticator', '새 인증 앱의 코드')}<input name="code" required pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" /></label><button disabled={busy}>{t('Confirm my MFA', '내 MFA 확인')}</button></form>
    </>}
    {codes.length > 0 && <><p>{t('Save these one-time MFA recovery codes securely. They are not password-recovery codes.', '일회용 MFA 복구 코드를 안전하게 보관하세요. 비밀번호 복구 코드와 다릅니다.')}</p><pre>{codes.join('\n')}</pre><button onClick={() => setCodes([])}>{t('I saved the codes — hide', '코드를 보관했습니다 — 숨기기')}</button></>}
    {done && <p>{t('MFA confirmed. Sign in again before requesting staff access.', 'MFA를 확인했습니다. 운영 권한 요청 전에 다시 로그인하세요.')}</p>}
  </details>;
}
