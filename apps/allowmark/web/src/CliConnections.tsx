import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Language } from './locale';
import { api, ApiError, empty } from './webApi';
import { isCliConnections, isCliPairing, validCliLabel, type CliConnections as CliList } from './cliApi';
import './CliConnections.css';

export function CliConnections({ language, termsVersion, admissionOpen, consentCurrent, sessionSignal, onUnauthorized }: { language: Language; termsVersion: string; admissionOpen: boolean; consentCurrent: boolean; sessionSignal: AbortSignal; onUnauthorized: () => void }) {
  const t = (en: string, ko: string) => language === 'ko' ? ko : en;
  const [list, setList] = useState<CliList | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [busy, setBusy] = useState(false), [remove, setRemove] = useState<string | null>(null);
  const [notice, setNotice] = useState<'recent' | 'uncertain' | 'removed' | 'label' | null>(null);
  const [secret, setSecret] = useState<{ code: string; id: string; expiresAt: string; language: Language } | null>(null);
  const [now, setNow] = useState(Date.now);
  const active = useRef<AbortController | null>(null), mutating = useRef(false);
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;
  const currentLanguage = useRef(language); currentLanguage.current = language;
  const canIssue = admissionOpen && consentCurrent;
  const issuanceAllowed = useRef(canIssue); issuanceAllowed.current = canIssue;

  function begin(mutation: boolean) {
    active.current?.abort();
    const controller = new AbortController(); active.current = controller; mutating.current = mutation;
    const abort = () => controller.abort();
    sessionSignal.addEventListener('abort', abort, { once: true });
    if (sessionSignal.aborted) controller.abort();
    return { controller, finish: () => {
      sessionSignal.removeEventListener('abort', abort);
      if (active.current === controller) { active.current = null; mutating.current = false; if (!controller.signal.aborted) setBusy(false); }
    } };
  }
  async function load() {
    if (mutating.current || sessionSignal.aborted) return;
    const { controller, finish } = begin(false);
    setState('loading'); setSecret(null); setNotice(null);
    try {
      const result = await api('/cli-connections', 'GET', undefined, isCliConnections, controller.signal);
      if (!controller.signal.aborted) { setList(result); setState('ready'); }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) unauthorized.current();
        else { setState('error'); if (error instanceof ApiError && error.status === 403) setNotice('recent'); }
      }
    } finally { finish(); }
  }
  useEffect(() => {
    void load();
    const clear = () => { active.current?.abort(); mutating.current = false; setSecret(null); setList(null); setBusy(false); };
    sessionSignal.addEventListener('abort', clear, { once: true });
    window.addEventListener('pagehide', clear);
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => { active.current?.abort(); window.clearInterval(timer); sessionSignal.removeEventListener('abort', clear); window.removeEventListener('pagehide', clear); };
  }, [sessionSignal]); // Locale changes must never issue or retry a request.
  useEffect(() => {
    setSecret(null);
    if (mutating.current) { active.current?.abort(); mutating.current = false; setBusy(false); setNotice('uncertain'); }
  }, [language]);
  useEffect(() => { if (!canIssue) setSecret(null); }, [canIssue]);
  useEffect(() => { if (secret && Date.parse(secret.expiresAt) <= now) setSecret(null); }, [now, secret]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canIssue || mutating.current || state !== 'ready' || !list?.enabled || sessionSignal.aborted) return;
    const form = event.currentTarget, data = new FormData(form), label = String(data.get('label') ?? '').trim();
    if (data.get('automatic') !== 'on') return;
    if (!validCliLabel(label)) { setNotice('label'); return; }
    const { controller, finish } = begin(true), requestedLanguage = language;
    setBusy(true); setSecret(null); setNotice(null); form.reset();
    try {
      const result = await api('/cli-connections', 'POST', { label, termsVersion, allowAutomaticUpload: true }, isCliPairing, controller.signal);
      if (!controller.signal.aborted && issuanceAllowed.current && currentLanguage.current === requestedLanguage) {
        setList(old => old && { ...old, connections: [...old.connections.filter(c => c.id !== result.connection.id), result.connection] });
        setSecret({ code: result.pairingCode, id: result.connection.id, expiresAt: result.connection.expiresAt, language: requestedLanguage });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) unauthorized.current();
        else setNotice(error instanceof ApiError && error.status === 403 ? 'recent' : 'uncertain');
      }
    } finally { finish(); }
  }
  async function disconnect(id: string) {
    if (mutating.current || state === 'loading' || sessionSignal.aborted) return;
    const { controller, finish } = begin(true);
    setBusy(true); setNotice(null); setSecret(null);
    try {
      await api(`/cli-connections/${id}`, 'DELETE', {}, empty, controller.signal);
      if (!controller.signal.aborted) { setList(old => old && { ...old, connections: old.connections.filter(c => c.id !== id) }); setRemove(null); setNotice('removed'); }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) unauthorized.current();
        else setNotice(error instanceof ApiError && error.status === 403 ? 'recent' : 'uncertain');
      }
    } finally { finish(); }
  }
  const visibleSecret = canIssue && secret?.language === language && Date.parse(secret.expiresAt) > now ? secret : null;
  return <details className="cli-connections" id="cli-connections" onToggle={event => { if (!event.currentTarget.open) setSecret(null); }}>
    <summary>{t('Claude Code connection', 'Claude Code 연결')}</summary>
    <div className="cli-content" aria-busy={busy}>
      <div className="cli-intro"><h2>{t('Sync from your own computer', '내 컴퓨터에서 동기화')}</h2><p>{t('Connect the official Claude Code statusline to upload sanitized usage automatically. This is not Claude.ai OAuth or a login for every provider. Provider identity and freshness remain unverified.', '공식 Claude Code statusline을 연결해 정제된 사용량을 자동 업로드합니다. Claude.ai OAuth나 모든 제공자 로그인이 아닙니다. 제공자 신원과 최신성은 여전히 미검증입니다.')}</p></div>
      <div className="actions"><button type="button" disabled={busy || state === 'loading'} onClick={() => void load()}>{t('Reload CLI connections', 'CLI 연결 다시 읽기')}</button><a href="#security-settings">{t('Confirm recent password/MFA', '최근 비밀번호/MFA 인증 확인')}</a></div>
      {state === 'loading' && <p role="status">{t('Reading CLI connections…', 'CLI 연결을 읽는 중…')}</p>}
      {state === 'error' && <p role="status" className="cli-notice">{t('Could not read CLI connections. This is not a confirmed empty list. Previous entries are unconfirmed; retry to check.', 'CLI 연결을 읽지 못했습니다. 연결이 없다는 뜻이 아닙니다. 이전 목록도 미확인 상태이므로 다시 읽어 주세요.')}</p>}
      {(!admissionOpen || state === 'ready' && list && !list.enabled) && <p role="status">{t('New CLI connections are currently closed. Existing entries can still be reviewed and removed after recent authentication.', '새 CLI 연결은 현재 닫혀 있습니다. 기존 목록 확인과 최근 인증 후 해제는 가능합니다.')}</p>}
      {!consentCurrent && <p role="status">{t('Current account consent is required to issue a new code. You can still review connections and remove them after recent authentication without renewing consent.', '새 코드를 발급하려면 현재 계정 동의가 필요합니다. 동의를 갱신하지 않아도 연결 확인과 최근 인증 후 해제는 가능합니다.')}</p>}
      {state === 'ready' && list?.connections.length === 0 && <p>{t('No CLI connections saved.', '저장된 CLI 연결이 없습니다.')}</p>}
      {list && <ul className="cli-list">{list.connections.map(c => {
        const expired = Date.parse(c.expiresAt) <= now;
        return <li key={c.id} aria-label={c.label}>
          <div className="cli-row-heading"><h3>{c.label}</h3><span>{expired ? t('Expired', '만료됨') : c.state === 'pending' ? t('Pending pairing', '연결 대기') : t('Connected', '연결됨')}</span></div>
          <dl><div><dt>{t('Created', '생성')}</dt><dd><time dateTime={c.createdAt}>{new Date(c.createdAt).toLocaleString(language === 'ko' ? 'ko-KR' : 'en-US')}</time></dd></div><div><dt>{t('Expires', '만료')}</dt><dd><time dateTime={c.expiresAt}>{new Date(c.expiresAt).toLocaleString(language === 'ko' ? 'ko-KR' : 'en-US')}</time></dd></div></dl>
          <p>{c.lastReceivedAt ? <>{t('Last upload received', '마지막 업로드 수신')}: <time dateTime={c.lastReceivedAt}>{new Date(c.lastReceivedAt).toLocaleString(language === 'ko' ? 'ko-KR' : 'en-US')}</time></> : t('No upload received. A connection alone is not a usage reading.', '수신된 업로드가 없습니다. 연결만으로 사용량을 알 수 없습니다.')}</p>
          {expired && <p>{t('Issue a new code with fresh consent to reconnect. The old code cannot be recovered.', '다시 연결하려면 새로 동의하고 코드를 발급하세요. 이전 코드는 복구할 수 없습니다.')}</p>}
          <button type="button" disabled={busy || state === 'loading'} onClick={() => setRemove(c.id)}>{t('Disconnect CLI', 'CLI 연결 해제')}</button>
          {remove === c.id && <div className="cli-remove"><p>{t('Stop this connection’s future uploads. Saved reports stay until you remove them separately. Recent password/MFA authentication is required.', '이 연결의 이후 업로드를 중지합니다. 저장된 보고서는 별도로 삭제할 때까지 유지됩니다. 최근 비밀번호/MFA 인증이 필요합니다.')}</p><div className="actions"><button type="button" disabled={busy || state === 'loading'} onClick={() => void disconnect(c.id)}>{t('Confirm CLI disconnection', 'CLI 연결 해제 확인')}</button><button type="button" disabled={busy} onClick={() => setRemove(null)}>{t('Cancel', '취소')}</button></div></div>}
        </li>;
      })}</ul>}
      {visibleSecret && <section className="cli-pairing" aria-labelledby="cli-pairing-title"><h3 id="cli-pairing-title">{t('Your one-time pairing code', '일회용 연결 코드')}</h3><p>{t('Shown only here, once. Enter it at the CLI stdin prompt, never as a command argument. Reloading or changing language clears it; the server cannot show it again.', '여기에서 한 번만 표시합니다. 명령 인자가 아닌 CLI stdin 프롬프트에 입력하세요. 새로고침·언어 변경 시 지워지며 서버에서 다시 볼 수 없습니다.')}</p><code className="cli-pairing-code">{visibleSecret.code}</code><button type="button" onClick={() => setSecret(null)}>{t('Hide and clear code', '코드 숨기고 지우기')}</button></section>}
      {notice && <p role="status" className="cli-notice">{notice === 'recent' ? <>{t('Request denied (403). Check current consent and confirm recent password/MFA in Security settings, then retry explicitly. Your session has not been cleared.', '요청이 거부되었습니다 (403). 현재 동의와 보안 설정의 최근 비밀번호/MFA 인증을 확인한 후 직접 다시 시도하세요. 세션은 삭제하지 않았습니다.')} <a href="#security-settings">{t('Go to Security settings', '보안 설정으로 이동')}</a></> : notice === 'uncertain' ? t('CLI request outcome not confirmed. It may have completed on the server. Reload connections before deciding whether to retry. A pairing code cannot be retrieved again.', 'CLI 요청 결과를 확인하지 못했습니다. 서버에서는 완료되었을 수도 있습니다. 재시도 전에 연결을 다시 읽으세요. 연결 코드는 다시 조회할 수 없습니다.') : notice === 'label' ? t('Use a connection name of 1–80 characters without control characters.', '제어 문자 없는 1~80자 연결 이름을 입력하세요.') : t('CLI connection removed. Saved usage reports were not removed.', 'CLI 연결을 해제했습니다. 저장된 사용량 보고서는 삭제하지 않았습니다.')}</p>}
      <form className="cli-create" onSubmit={event => void create(event)}><fieldset disabled={!canIssue || busy || state !== 'ready' || !list?.enabled || sessionSignal.aborted}><legend>{t('Issue a pairing code', '연결 코드 발급')}</legend><p>{t('Requires current account consent and password/MFA confirmation within the last five minutes. Each new connection needs separate automatic-upload consent.', '현재 계정 동의와 최근 5분 이내 비밀번호/MFA 인증이 필요합니다. 새 연결마다 별도의 자동 업로드 동의가 필요합니다.')}</p><div className="web-field"><label htmlFor="cli-label">{t('CLI connection name', 'CLI 연결 이름')}</label><input id="cli-label" name="label" required maxLength={80} autoComplete="off" placeholder={t('My MacBook', '내 MacBook')} /></div><label className="web-check"><input name="automatic" type="checkbox" required />{t('I separately allow this CLI connection to upload sanitized usage automatically.', '이 CLI 연결의 정제된 사용량 자동 업로드에 별도로 동의합니다.')}</label><button type="submit">{busy ? t('Working…', '처리 중…') : t('Issue one-time code', '일회용 코드 발급')}</button></fieldset></form>
      <section className="cli-instructions" aria-labelledby="cli-instructions-title"><h3 id="cli-instructions-title">{t('Run on your Claude Code computer', 'Claude Code 컴퓨터에서 실행')}</h3><p>{t('Node.js 22+ on macOS/Linux. Download all three files into the same directory and inspect them before running.', 'Node.js 22 이상·macOS/Linux용입니다. 아래 세 파일을 같은 디렉터리에 내려받고 실행 전 내용을 확인하세요.')}</p><p className="cli-downloads"><a download href="/tools/claude-sync.mjs">claude-sync.mjs</a><a download href="/tools/claude-statusline.mjs">claude-statusline.mjs</a><a download href="/tools/statusline-file.mjs">statusline-file.mjs</a></p><ol><li><p>{t('Sign in through the official CLI only. This command invokes only claude auth login.', '공식 CLI로만 로그인합니다. 이 명령은 claude auth login만 호출합니다.')}</p><code>node /absolute/path/claude-sync.mjs login</code></li><li><p>{t('Replace the server and private directory with your own. Enter the web-issued code via stdin when prompted; never put it in argv.', '서버와 비공개 디렉터리를 본인 경로로 바꾸세요. 웹에서 발급한 코드는 stdin에 입력하며 argv에 넣지 마세요.')}</p><code>node ./claude-sync.mjs connect --server https://{t('your-service-address', '내서비스주소')} --directory /absolute/private/allowmark-dir</code></li><li><p>{t('Install only if no statusline exists. Existing statusline settings are never overwritten; see the instructions to integrate them.', 'statusline이 없을 때만 설치합니다. 기존 statusline을 덮어쓰지 않으며, 함께 사용하는 방법은 실행 안내를 확인하세요.')}</p><code>node ./claude-sync.mjs install --directory /absolute/private/allowmark-dir</code></li><li><p>{t('Run the sync daemon, or add --once for one upload attempt. The capture hook itself never uses the network.', '동기화 daemon을 실행하거나 --once로 한 번만 업로드를 시도하세요. capture hook 자체는 네트워크를 사용하지 않습니다.')}</p><code>node ./claude-sync.mjs sync --directory /absolute/private/allowmark-dir</code></li></ol><p><a href="/tools/README.md">{t('CLI instructions: installation, removal and clearing the cache', 'CLI 실행 안내: 설치·제거·캐시 지우기')}</a></p><p>{t('No upload yet? Run Claude Code to capture a reading, check the sync command’s error, then retry sync and reload the saved reports. Existing manual files remain available under Import usage.', '아직 업로드가 없나요? Claude Code에서 사용량을 캡처하고 sync 명령의 오류를 확인한 후 sync를 재시도하고 저장값을 다시 읽으세요. 기존 수동 파일 가져오기도 계속 사용할 수 있습니다.')}</p></section>
    </div>
  </details>;
}
