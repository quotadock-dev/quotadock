import type { Language } from './locale';
import type { UsageInput } from './usage';
import './UsageBoard.css';

const quotaLevel = (value: number | null) => value === null ? 'unknown' : value <= 10 ? 'low' : value <= 30 ? 'warning' : 'normal';

export function RemainingGauge({ value, label, stale = false }: { value: number | null; label: string; stale?: boolean }) {
  return value === null ? <div className="quota-unknown" aria-hidden="true">—</div> : <meter className={`quota-gauge${stale ? ' is-stale' : ''}`} data-level={quotaLevel(value)} min={0} max={100} value={value} aria-label={label} aria-valuetext={`${value}%${stale ? ' · previous export / 이전 내보내기' : ''}`} />;
}
export function UsageCard({ report, language, stale = false }: { report: UsageInput & { delivery?: 'cli' }; language: Language; stale?: boolean }) {
  const ko = language === 'ko', name = report.provider === 'claude' ? 'Claude Code' : 'Codex';
  const amount = (value: number | null) => value === null ? ko ? '알 수 없음' : 'Unknown' : `${value > 0 && value < .01 ? '< 0.01' : new Intl.NumberFormat(ko ? 'ko-KR' : 'en-US', { maximumFractionDigits: 2 }).format(value)}%`;
  const windowName = (label: 'fiveHour' | 'sevenDay') => label === 'fiveHour' ? ko ? '5시간' : '5-hour' : ko ? '7일' : '7-day';
  const state = (value: number | null) => value === null ? ko ? '수치 없음' : 'No reading' : value === 0 ? ko ? '잔량 없음' : 'None left' : value <= 10 ? ko ? '잔량 부족' : 'Low remaining' : value <= 30 ? ko ? '잔량 주의' : 'Getting low' : ko ? '잔량 여유' : 'Plenty left';
  const missing = (['fiveHour', 'sevenDay'] as const).filter(label => !report.windows.some(w => w.label === label));
  return <article className={`usage-card${stale ? ' usage-stale' : ''}`} aria-label={name}>
    <div className="usage-provider"><img src={`/icons/${report.provider}.svg`} alt="" width="32" height="32" /><div><h3>{name}</h3>{report.plan && <p>{report.plan}</p>}</div><span className="usage-origin">{report.delivery === 'cli' ? stale ? ko ? '오래된 CLI 기록' : 'Older CLI record' : ko ? 'CLI 동기화' : 'CLI sync' : stale ? ko ? '이전 내보내기' : 'Older export' : ko ? '수동 가져오기' : 'Manual import'}</span></div>
    {stale && <p className="usage-reading-note">{report.delivery === 'cli' ? ko ? '이전 CLI 기록의 값입니다. 현재 잔량은 알 수 없습니다.' : 'Values from an older CLI record. Current remaining usage is unknown.' : ko ? '이전 내보내기 당시의 값입니다. 현재 잔량은 알 수 없습니다.' : 'Values from an older export. Current remaining usage is unknown.'}</p>}
    <div className="usage-windows">{report.windows.map(w => <div className="usage-window" key={w.label}>
      <div className="usage-window-heading"><span>{windowName(w.label)}</span></div>
      <div className="usage-reading"><strong className={w.remainingPercent === null ? 'reading-unknown' : undefined}>{amount(w.remainingPercent)}<small>{ko ? ' 남음' : ' left'}</small></strong><span className="usage-quota-state" data-level={quotaLevel(w.remainingPercent)}>{stale ? ko ? '당시: ' : 'At export: ' : ''}{state(w.remainingPercent)}</span></div>
      <RemainingGauge value={w.remainingPercent} label={`${name} ${w.label} ${ko ? '남은 사용량' : 'remaining'}`} stale={stale} />
      {w.resetText && <p className="usage-reset">{ko ? '리셋' : 'Reset'} <span>{w.resetText}</span></p>}
    </div>)}</div>
    {missing.length > 0 && <p className="usage-missing">{ko ? `이 보고서에는 ${missing.map(windowName).join('·')} 값이 없습니다. 요금제에 해당 한도가 없다는 뜻은 아닙니다.` : `${missing.map(windowName).join(' and ')} not supplied in this report. This does not mean your plan has no such limit.`}</p>}
    <p className="usage-provenance"><span>{ko ? '로컬 수신' : 'Local receipt'} <time dateTime={report.receivedAt}>{new Date(report.receivedAt).toLocaleString(ko ? 'ko-KR' : 'en-US')}</time></span><span>{ko ? '제공자 최신성·계정 귀속 미검증' : 'Provider freshness and account attribution unverified'}</span></p>
  </article>;
}
