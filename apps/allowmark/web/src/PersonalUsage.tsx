import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Language } from './locale';
import { api, ApiError, empty } from './webApi';
import { isReport, isReports, readUsageExport, type UsageInput, type UsageReport } from './usage';
import { UsageCard } from './UsageBoard';

export function reportRemovalError(error: unknown, language: Language): string {
  if (error instanceof ApiError && error.status === 403) return language === 'ko'
    ? '삭제 요청이 거부되었습니다 (403). 보안 설정에서 최근 비밀번호/MFA 인증 후 다시 시도하세요.'
    : 'Could not remove (403). Confirm recent password/MFA authentication in Security settings, then retry.';
  return language === 'ko'
    ? '삭제 결과를 확인하지 못했습니다. 서버에서 이미 삭제됐을 수도 있습니다. 같은 제공자로 안전하게 다시 시도할 수 있으며, 이미 삭제된 보고서는 다시 생기지 않습니다.'
    : 'Removal outcome not confirmed; the server may already have removed the report. Safely retry for the same provider. Retrying does not restore an already deleted report.';
}

export function PersonalUsage({ language, sessionSignal, onUnauthorized, autoRefresh = false, cliManagementSupported = false }: { language: Language; sessionSignal: AbortSignal; onUnauthorized: () => void; autoRefresh?: boolean; cliManagementSupported?: boolean }) {
  const ko = language === 'ko';
  const [reports, setReports] = useState<UsageReport[]>([]), [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [notice, setNotice] = useState<{ en: string; ko: string; success?: boolean; input?: boolean } | null>(null), [busy, setBusy] = useState(false), [pending, setPending] = useState<UsageInput | null>(null), [remove, setRemove] = useState<string | null>(null);
  const [provider, setProvider] = useState<'codex' | 'claude'>('codex'), [importOpen, setImportOpen] = useState(true);
  const [now, setNow] = useState(Date.now), [retry, setRetry] = useState(0);
  const request = useRef<AbortController | null>(null), fileRead = useRef(0), previewTitle = useRef<HTMLHeadingElement>(null);
  const usageTitle = useRef<HTMLHeadingElement>(null), inputTitle = useRef<HTMLHeadingElement>(null), hadPreview = useRef(false);
  const background = useRef<AbortController | null>(null), interacting = useRef(false);
  const [editing, setEditing] = useState(false), [refreshFailed, setRefreshFailed] = useState(false);
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;
  const stopBackground = () => { background.current?.abort(); };
  const edit = (value: boolean) => { stopBackground(); interacting.current = value; setEditing(value); };
  const openCli = () => { const panel = document.getElementById('cli-connections'); if (panel instanceof HTMLDetailsElement) panel.open = true; };
  useEffect(() => {
    if (pending && importOpen) previewTitle.current?.focus();
    else if (!pending && hadPreview.current) (importOpen ? inputTitle.current : usageTitle.current)?.focus();
    hadPreview.current = Boolean(pending);
  }, [pending, importOpen]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(timer); }, []);
  useEffect(() => () => { fileRead.current++; request.current?.abort(); stopBackground(); }, []);
  useEffect(() => {
    if (!autoRefresh || busy || pending || remove || editing || state !== 'ready' || sessionSignal.aborted) return;
    let disposed = false;
    const poll = async () => {
      if (disposed || document.visibilityState !== 'visible' || interacting.current || background.current || request.current && !request.current.signal.aborted) return;
      const controller = new AbortController(); background.current = controller;
      const abort = () => controller.abort(); sessionSignal.addEventListener('abort', abort, { once: true });
      if (sessionSignal.aborted) controller.abort();
      try {
        const result = await api('/usage', 'GET', undefined, isReports, controller.signal);
        if (!disposed && !controller.signal.aborted && !interacting.current) { setReports(result.reports); setRefreshFailed(false); }
      } catch (error) {
        if (!disposed && !controller.signal.aborted) { if (error instanceof ApiError && error.status === 401) unauthorized.current(); else setRefreshFailed(true); }
      } finally { sessionSignal.removeEventListener('abort', abort); if (background.current === controller) background.current = null; }
    };
    const visibility = () => { if (document.visibilityState !== 'visible') stopBackground(); };
    const timer = window.setInterval(() => void poll(), 30000);
    document.addEventListener('visibilitychange', visibility);
    return () => { disposed = true; window.clearInterval(timer); stopBackground(); document.removeEventListener('visibilitychange', visibility); };
  }, [autoRefresh, busy, pending, remove, editing, state, sessionSignal]);
  useEffect(() => {
    stopBackground();
    const controller = new AbortController(); request.current = controller;
    const abort = () => controller.abort(); sessionSignal.addEventListener('abort', abort, { once: true });
    if (sessionSignal.aborted) controller.abort();
    setState('loading');
    api('/usage', 'GET', undefined, isReports, controller.signal).then(result => { if (!controller.signal.aborted) { setReports(result.reports); setRefreshFailed(false); setState('ready'); setImportOpen(result.reports.length === 0); } }).catch(error => {
      if (!controller.signal.aborted) { if (error instanceof ApiError && error.status === 401) onUnauthorized(); else setState('error'); }
    }).finally(() => { if (request.current === controller) request.current = null; });
    return () => { controller.abort(); sessionSignal.removeEventListener('abort', abort); };
  }, [retry, sessionSignal]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!pending || busy || state !== 'ready') return;
    const value = pending, form = event.currentTarget;
    stopBackground();
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const abort = () => controller.abort(); sessionSignal.addEventListener('abort', abort, { once: true });
    if (sessionSignal.aborted) controller.abort();
    setBusy(true); setNotice(null);
    try {
      const report = await api(`/usage/${value.provider}`, 'PUT', value, isReport, controller.signal);
      if (!controller.signal.aborted) { setReports(old => [...old.filter(r => r.provider !== report.provider), report].sort((a, b) => a.provider.localeCompare(b.provider))); setPending(null); setImportOpen(false); form.reset(); setNotice({ ko: '내 계정에 저장했습니다. 자동 갱신이나 제공자 인증을 의미하지 않습니다.', en: 'Saved to your account. This is not automatic refresh or provider authentication.', success: true }); }
    } catch (error) {
      if (!controller.signal.aborted) { if (error instanceof ApiError && error.status === 401) onUnauthorized(); else setNotice({ ko: '저장하지 못했습니다. 서버 연결과 현재 동의를 확인하고 다시 시도하세요.', en: 'Could not save. Check the server connection and current consent, then retry.' }); }
    } finally { sessionSignal.removeEventListener('abort', abort); if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  async function erase(provider: string) {
    if (busy) return;
    stopBackground();
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    const abort = () => controller.abort(); sessionSignal.addEventListener('abort', abort, { once: true });
    if (sessionSignal.aborted) controller.abort();
    setBusy(true); setNotice(null);
    try { await api(`/usage/${provider}`, 'DELETE', {}, empty, controller.signal); if (!controller.signal.aborted) { setReports(old => old.filter(r => r.provider !== provider)); setRemove(null); } }
    catch (error) { if (!controller.signal.aborted) { if (error instanceof ApiError && error.status === 401) onUnauthorized(); else setNotice({ en: reportRemovalError(error, 'en'), ko: reportRemovalError(error, 'ko') }); } }
    finally { sessionSignal.removeEventListener('abort', abort); if (request.current === controller) request.current = null; if (!controller.signal.aborted) setBusy(false); }
  }
  async function pasteCodex(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || state !== 'ready' || sessionSignal.aborted) return;
    edit(true);
    const input = event.currentTarget.elements.namedItem('statusCopy') as HTMLTextAreaElement;
    const bytes = new TextEncoder().encode(input.value), receivedAt = Date.now(), generation = ++fileRead.current;
    input.value = ''; setPending(null); setNotice(null);
    try {
      if (bytes.byteLength > 65536) throw new Error('input_limit');
      // Load the same public, network-free parser that the downloaded CLI uses.
      // The pasted text never enters a URL, request body, storage or React state.
      const parserPath = '/tools/codex-status-parser.mjs';
      const { parseCodexStatusCopy } = await import(/* @vite-ignore */ parserPath);
      const parsed = readUsageExport(JSON.stringify(parseCodexStatusCopy(bytes, receivedAt)));
      if (generation === fileRead.current && !sessionSignal.aborted) setPending(parsed);
    } catch (error) {
      if (generation === fileRead.current && !sessionSignal.aborted) setNotice(
        error && typeof error === 'object' && 'code' in error && error.code === 'unsupported_version'
          ? { input: true, ko: '이 Codex 버전은 지원하지 않습니다. 지원 버전은 0.169.0·0.172.0입니다. 아무것도 전송하지 않았습니다.', en: 'Unsupported Codex version. Supported: 0.169.0 and 0.172.0. Nothing was uploaded.' }
          : { input: true, ko: 'Whole status를 읽지 못했습니다. /status → /copy에서 전체를 다시 복사하세요. 오래된 경고·부분 복사본은 받지 않습니다. 연결 상태도 확인하세요. 아무것도 전송하지 않았습니다.', en: 'Could not read Whole status. Copy the full text again with /status → /copy. Stale warnings and partial copies are rejected. Also check your connection. Nothing was uploaded.' });
    } finally { bytes.fill(0); if (generation === fileRead.current) edit(false); }
  }
  return <section className="personal-usage" aria-labelledby="personal-usage-title">
    <div className="personal-usage-header"><div><h2 id="personal-usage-title" ref={usageTitle} tabIndex={-1}>{ko ? '남은 사용량' : 'Remaining usage'}</h2><p>{autoRefresh ? ko ? '화면을 보고 있을 때 30초마다 저장된 보고서를 확인합니다. 제공자의 현재 값이나 계정 귀속을 검증하지 않습니다.' : 'Saved reports are reread every 30 seconds while this page is visible. This does not verify current provider values or account identity.' : ko ? '가져온 시점의 기록입니다. 최신 값은 다시 가져오세요.' : 'A snapshot from your import. Import again for a newer reading.'}</p></div><div className="usage-board-actions">{autoRefresh && <a href="#cli-connections" onClick={openCli}>{ko ? 'Claude Code 연결' : 'Connect Claude Code'}</a>}<a href="#usage-import" onClick={() => setImportOpen(true)}>{ko ? '사용량 가져오기' : 'Import usage'}</a><button type="button" disabled={busy || state === 'loading'} onClick={() => { stopBackground(); setRetry(n => n + 1); }}>{ko ? '저장값 다시 읽기' : 'Reload saved reports'}</button></div></div>
    {state === 'loading' && <p role="status">{ko ? '내 보고서를 읽는 중…' : 'Reading your reports…'}</p>}
    {state === 'error' && <p className="usage-error" role="status">{ko ? '보고서를 읽지 못했습니다. 빈 계정이라는 뜻이 아닙니다. 저장값을 다시 읽어 주세요.' : 'Could not read reports. This does not mean the account is empty. Reload saved reports.'}</p>}
    {autoRefresh && refreshFailed && <p className="usage-error" role="status">{ko ? '백그라운드 읽기에 실패했습니다. 이전 보고서와 원래 시각을 유지하며 현재 값은 미확인입니다. 다시 읽거나 다음 확인을 기다리세요.' : 'Background read failed. Previous reports and their original times are retained; current values are unconfirmed. Reload or wait for the next check.'}</p>}
    {state === 'ready' && reports.length === 0 && <div className="usage-empty"><h3>{ko ? '첫 사용량을 가져오세요.' : 'Bring in your first reading.'}</h3><p>{ko ? '아래에서 제공자를 선택하세요. AI 로그인 정보나 API 키 없이 사용량만 가져옵니다.' : 'Choose a provider below. Import usage without sharing your AI login or API key.'}</p></div>}
    <div className="usage-cards">{reports.map(report => <div key={report.provider}><UsageCard report={report} language={language} stale={state !== 'ready' || refreshFailed || now - Date.parse(report.receivedAt) > 900000} /><button className="usage-remove" type="button" disabled={busy} onClick={() => { stopBackground(); setRemove(report.provider); }}>{ko ? '이 보고서 삭제' : 'Remove this report'}</button>{remove === report.provider && <div className="usage-delete-confirm"><p>{cliManagementSupported && report.provider === 'claude' ? ko ? '이 Claude 보고서를 삭제하고 모든 Claude 업로더 권한도 회수합니다. 이후 자동 업로드로 보고서가 다시 생기지 않습니다. 다시 동기화하려면 새로 동의하고 연결하세요. 제공자 계정과 로컬 파일은 바뀌지 않습니다.' : 'Remove this Claude report and revoke all Claude uploader grants, preventing automatic uploads from recreating it. To sync again, give fresh consent and reconnect. Your provider account and local files are not changed.' : ko ? '이 보고서만 삭제합니다. 제공자 계정은 바뀌지 않습니다.' : 'Remove only this report. Your provider account is not changed.'}</p><a href="#security-settings">{ko ? '최근 인증 확인' : 'Confirm recent authentication'}</a><div className="actions"><button type="button" disabled={busy} onClick={() => void erase(report.provider)}>{ko ? '보고서 삭제 확인' : 'Confirm report removal'}</button><button type="button" disabled={busy} onClick={() => setRemove(null)}>{ko ? '취소' : 'Cancel'}</button></div></div>}</div>)}</div>
    <details className="personal-import" id="usage-import" open={importOpen} onToggle={event => setImportOpen(event.currentTarget.open)}><summary>{ko ? '사용량 가져오기' : 'Import usage'}</summary><div className="personal-import-content">
      <ol className="import-steps" aria-label={ko ? '가져오기 단계' : 'Import steps'}><li aria-current={!pending ? 'step' : undefined}>{ko ? '1. 가져오기' : '1. Import'}</li><li aria-current={pending ? 'step' : undefined}>{ko ? '2. 확인·저장' : '2. Review & save'}</li></ol>
      {autoRefresh && <p className="import-local-note">{ko ? 'Claude Code는 공식 statusline 연결로 자동 업로드할 수 있습니다. 수동 파일도 계속 사용할 수 있습니다.' : 'For Claude Code, connect the official statusline for automatic uploads. Manual files remain available.'} <a href="#cli-connections" onClick={openCli}>{ko ? 'Claude Code 연결 열기' : 'Open Claude Code connection'}</a></p>}
      <div className="import-providers" role="group" aria-label={ko ? '가져올 제공자' : 'Provider to import'}>{(['codex', 'claude'] as const).map(value => <button key={value} type="button" aria-pressed={provider === value} disabled={busy} onClick={() => { fileRead.current++; edit(false); setProvider(value); setPending(null); setNotice(null); }}><img src={`/icons/${value}.svg`} width="24" height="24" alt="" /><span>{value === 'codex' ? 'Codex' : 'Claude Code'}<small>{value === 'codex' ? ko ? '붙여넣기' : 'Paste' : ko ? 'JSON 파일' : 'JSON file'}</small></span><span className="import-selected-mark" aria-hidden="true">{provider === value ? '✓' : ''}</span></button>)}</div>
      <div key={provider} hidden={Boolean(pending)} className="import-input">
        {provider === 'codex' && <>
          <h3 ref={inputTitle} tabIndex={-1}>{ko ? 'Codex 상태를 붙여넣으세요' : 'Paste your Codex status'}</h3>
          <div id="codex-paste-help"><p>{ko ? 'Codex를 쓰는 컴퓨터에서:' : 'On your Codex computer:'}</p><ol className="import-instructions"><li>{!ko && 'Run '}<code>/status</code>{ko && ' 실행'}</li><li>{!ko && 'Run '}<code>/copy</code>{ko && ' 실행'}</li><li>{!ko && 'Select and copy '}<strong>Whole status</strong>{ko && ' 선택 후 복사'}</li></ol><p className="import-version">{ko ? '지원 버전: Codex 0.169.0 · 0.172.0' : 'Supported: Codex 0.169.0 · 0.172.0'}</p><p className="import-safety">{ko ? '비밀번호·API 키·쿠키는 붙여넣지 마세요.' : 'Never paste passwords, API keys or cookies.'}</p></div>
          <form onSubmit={event => void pasteCodex(event)} onReset={() => edit(false)}><label htmlFor="codex-status-copy">{ko ? 'Codex Whole status 복사본' : 'Codex Whole status copy'}</label><textarea id="codex-status-copy" name="statusCopy" rows={5} required maxLength={65536} autoComplete="off" spellCheck={false} aria-describedby="codex-paste-help usage-input-status" disabled={busy || state !== 'ready'} onInput={event => edit(event.currentTarget.value.length > 0)} placeholder={ko ? 'Whole status 전체를 여기에 붙여넣기' : 'Paste the complete Whole status here'} /><div className="actions"><button type="submit" disabled={busy || state !== 'ready'}>{ko ? '미리보기' : 'Preview usage'}</button><button type="reset" disabled={busy}>{ko ? '지우기' : 'Clear'}</button></div></form>
          <p className="import-local-note">{ko ? '원문은 이 브라우저에서 정제 후 지웁니다. 저장을 눌러야 사용량만 전송됩니다.' : 'Raw text is sanitized and cleared here. Only usage is uploaded when you save.'}</p>
        </>}
        {provider === 'claude' && <><h3 ref={inputTitle} tabIndex={-1}>{ko ? 'Claude Code 정제 파일을 선택하세요' : 'Choose your Claude Code export'}</h3><p>{ko ? '컴퓨터에서 만든 정제 JSON을 선택하세요. 파일이 없으면 아래 내보내기 준비를 여세요.' : 'Choose the sanitized JSON from your computer. No file? Open Prepare an export below.'}</p><p className="import-safety">{ko ? '원본 로그·로그인 정보 파일은 올리지 마세요.' : 'Do not upload raw logs or credentials.'}</p></>}
        <p id="usage-input-status" role="status" aria-atomic="true" className={notice?.input ? 'usage-error' : ''}>{notice?.input ? notice[language] : ''}</p>
        <details className="import-file-option" open={provider === 'claude'}><summary>{provider === 'claude' ? ko ? '정제 파일 선택' : 'Select sanitized file' : ko ? '정제 JSON 파일로 가져오기' : 'Use a sanitized JSON file instead'}</summary><label htmlFor="usage-file">{ko ? '정제된 사용량 JSON' : 'Sanitized usage JSON'}</label><input id="usage-file" type="file" accept=".json,application/json" aria-describedby="usage-input-status" disabled={busy || state !== 'ready'} onChange={async event => {
          const input = event.currentTarget, file = input.files?.[0], generation = ++fileRead.current; edit(true); setPending(null); setNotice(null); input.value = '';
          if (!file) { edit(false); return; }
          try { if (file.size > 65536) throw new Error('size'); const parsed = readUsageExport(await file.text()); if (parsed.provider !== provider) throw new Error('provider'); if (generation === fileRead.current && !sessionSignal.aborted) setPending(parsed); }
          catch (error) { if (generation === fileRead.current && !sessionSignal.aborted) setNotice(error instanceof Error && error.message === 'provider' ? { input: true, ko: '선택한 제공자와 파일이 다릅니다. 위에서 파일에 맞는 제공자를 선택하세요. 아무것도 전송하지 않았습니다.', en: 'This file is for a different provider. Select its provider above. Nothing was uploaded.' } : { input: true, ko: '지원하는 정제 JSON이 아닙니다. 파일은 전송되지 않았습니다. 원본 상태나 자격 증명을 올리지 마세요.', en: 'Not a supported sanitized JSON. Nothing was uploaded. Do not upload raw status or credentials.' }); }
          finally { if (generation === fileRead.current) edit(false); }
        }} /></details>
        <details className="import-setup"><summary>{ko ? '내보내기 준비' : 'Prepare an export'}</summary>
          <p>{ko ? '파일 내보내기는 Node.js 22 이상·macOS/Linux용입니다. 필요한 도구를 같은 폴더에 내려받고 내용을 확인하세요. 로그인이나 CLI 설정을 자동 변경하지 않습니다.' : 'File exports require Node.js 22+ on macOS/Linux. Save the required tools in one folder and inspect them. These do not log in or change CLI settings.'}</p>
          <p>{provider === 'claude' ? <a download href="/tools/claude-statusline.mjs">Claude exporter</a> : <><a download href="/tools/codex-status-copy.mjs">Codex exporter</a> · <a download href="/tools/codex-status-parser.mjs">Codex parser</a></>} · <a download href="/tools/statusline-file.mjs">{ko ? '공용 파일 도구' : 'Shared file helper'}</a> · <a download href="/tools/README.md">{ko ? '실행 안내·지원 버전·라이선스' : 'Instructions, versions and license'}</a></p>
          {provider === 'claude' && <><p>{ko ? 'Claude 설정 예시와 파일 저장 절차는 실행 안내에 있습니다. 기존 statusline을 덮어쓰지 말고, 절대 경로를 내 컴퓨터 경로로 바꾸세요.' : 'Instructions include a Claude statusline setting example and file-saving steps. Preserve your existing statusline and replace absolute paths with your own.'} <a href="https://github.com/quotadock-dev/quotadock/blob/main/bridge/claude-statusline.md">{ko ? '공개 Claude 파서 계약' : 'Public Claude parser contract'}</a></p><p><code>node /absolute/path/to/claude-statusline.mjs --output-file /absolute/private/directory/claude.json</code></p></>}
        </details>
      </div>
      <details className="import-boundaries"><summary>{ko ? '지원 범위와 데이터 안내' : 'Supported formats & data handling'}</summary><p>{ko ? 'Codex 형식 지원: 0.169.0·0.172.0만 소스 대조했습니다. 실계정 CLI 연결 검증은 아닙니다. 복사본이 최신이라는 보장은 없으며 ChatGPT 전체 사용량도 아닙니다. Claude Code는 소유자가 허용한 공식 statusline 입력의 정제 파일만 받습니다.' : 'Codex formats: source-reviewed for 0.169.0 and 0.172.0 only, not verified with an authenticated CLI account. A copy is not guaranteed fresh or total ChatGPT usage. Claude Code accepts a sanitized file from owner-approved official statusline input only.'}</p><p>{autoRefresh ? ko ? '수신 시각은 제공자 관측 시각이 아닙니다. 오래된 기록의 원래 시각을 유지하며 리셋 시간이 지나도 게이지를 채우지 않습니다. 같은 제공자의 수동·CLI 보고서는 하나만 저장하므로 새 업로드가 이전 보고서를 교체합니다. 연결만으로 수동 기록의 출처가 바뀌지는 않습니다.' : 'Receipt is not a provider observation. Original times are retained and a passed reset never refills a gauge. One report per provider: a new manual or CLI upload replaces the previous report. Connecting alone does not change a manual report’s origin.' : ko ? '수신 시각은 제공자 관측 시각이 아닙니다. 오래된 보고서도 원래 시각을 유지하며 리셋 시간이 지나도 게이지를 채우지 않습니다. 같은 제공자의 보고서는 하나만 저장합니다. 다른 CLI와 자동 동기화는 아직 연결되지 않았습니다.' : 'Receipt is not a provider observation. Older reports retain their original timestamp; a passed reset never refills the gauge. One saved report per provider. Other CLIs and automatic synchronization are not connected.'}</p></details>
      {pending && <div className="import-preview"><h3 ref={previewTitle} tabIndex={-1}>{ko ? '정제 미리보기 · 아직 저장하지 않음' : 'Sanitized preview · not saved yet'}</h3><UsageCard report={pending} language={language} stale={now - Date.parse(pending.receivedAt) > 900000} /><form key={`${pending.provider}-${pending.receivedAt}`} onSubmit={event => void save(event)}><label className="web-check"><input type="checkbox" required disabled={busy} />{ko ? '이 정제 보고서를 내 계정에 저장합니다. 같은 제공자의 이전 보고서는 교체됩니다.' : 'Save this sanitized report to my account, replacing my previous report for this provider.'}</label><div className="actions"><button type="submit" disabled={busy}>{busy ? ko ? '저장 중…' : 'Saving…' : ko ? '내 계정에 저장' : 'Save to my account'}</button><button type="button" disabled={busy} onClick={() => { fileRead.current++; setPending(null); setNotice(null); }}>{ko ? '다른 보고서 선택' : 'Choose a different report'}</button></div></form></div>}
    </div></details>
    <p role="status" aria-atomic="true" className={notice && !notice.input ? notice.success ? 'usage-success' : 'usage-error' : ''}>{notice && !notice.input ? notice[language] : ''}</p>
  </section>;
}
