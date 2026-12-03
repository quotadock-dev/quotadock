import { useId, useRef, useState, type FormEvent } from 'react';
import type { Language } from './locale';
import type { Role } from './adminApi';
import { api, ApiError } from './webApi';
import { couponStatus, failureText, isAdminOrders, isBenefits, isOrderResult, isPlans, label, money, stamp, useBillingMutation, useBillingResource, uuid, validReason, type AdminOrder, type Coupon, type PaidTier, type Plan } from './billingApi';
import './Billing.css';

type Props = { language: Language; role: Role; onUnauthorized: () => void };
type Intent = { signature: string; key: string };
const intentKey = (intent: { current: Intent | undefined }, signature: string) => {
  if (!intent.current || intent.current.signature !== signature) intent.current = { signature, key: crypto.randomUUID() };
  return intent.current.key;
};

export function AdminPlans(props: Props) { return <PlansView key={props.role} {...props} />; }
function PlansView({ language, role, onUnauthorized }: Props) {
  const t = (en: string, ko: string) => language === 'ko' ? ko : en;
  const allowed = role === 'admin' || role === 'manager';
  const plans = useBillingResource(allowed ? '/admin/plans' : null, isPlans, role, onUnauthorized);
  const orders = useBillingResource(allowed ? '/admin/payments/orders' : null, isAdminOrders, role, onUnauthorized);
  const planMutation = useBillingMutation(role, onUnauthorized);
  const refundMutation = useBillingMutation(role, onUnauthorized);
  const refundReasonId = useId();
  const [cancel, setCancel] = useState<AdminOrder>();
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const refundIntent = useRef<Intent | undefined>(undefined);
  const [planSaved, setPlanSaved] = useState(false);
  const [refundSaved, setRefundSaved] = useState(false);
  if (!allowed) return <p className="billing-notice">{t('Manager or administrator access required.', '매니저 또는 관리자 권한이 필요합니다.')}</p>;
  const savePlan = (plan: Plan, monthlyPrice: number, annualPrice: number, enabled: boolean, changeReason: string) => {
    if (role !== 'admin' || plan.tier === 'free' || !validReason(changeReason) || !Number.isSafeInteger(monthlyPrice) || monthlyPrice < 0 || !Number.isSafeInteger(annualPrice) || annualPrice < 0) return;
    setPlanSaved(false);
    void planMutation.run(async signal => {
      await api(`/admin/plans/${plan.tier}`, 'PUT', { monthlyPrice, annualPrice, enabled, expectedVersion: plan.version, reason: changeReason.trim() }, isPlans, signal);
      return api('/admin/plans', 'GET', undefined, isPlans, signal);
    }, result => { plans.replace(result); setPlanSaved(true); });
  };
  const cancelOrder = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (role !== 'admin' || !cancel || (cancel.status === 'canceled' && cancel.cancellationType !== 'partial') || !validReason(reason) || reason.trim().length > 200 || !ack) return;
    const selected = cancel;
    const idempotencyKey = intentKey(refundIntent, JSON.stringify([selected.id, reason.trim()]));
    setRefundSaved(false);
    void refundMutation.run(async signal => {
      try { await api(`/admin/payments/orders/${selected.id}/cancel`, 'POST', { reason: reason.trim(), idempotencyKey }, isOrderResult, signal); }
      catch (error) {
        // Conflicts require another explicit review. Ambiguous network/503
        // failures retain the same key and remain reconciliation-only retries.
        if (!signal.aborted && error instanceof ApiError && error.status === 409) { refundIntent.current = undefined; setAck(false); }
        throw error;
      }
      const result = await api('/admin/payments/orders', 'GET', undefined, isAdminOrders, signal);
      if (!result.orders.some(order => order.id === selected.id && order.status === 'canceled' && order.cancellationType === 'full')) throw new Error('Full refund not confirmed');
      return result;
    }, result => { orders.replace(result); setCancel(undefined); setReason(''); setAck(false); refundIntent.current = undefined; setRefundSaved(true); });
  };
  return <div className="billing-admin">
    <p className="billing-notice">{t('Test billing only. Live payments are not enabled here. Plan availability does not enable a payment provider, Native apps, Watch or automatic sync.', '테스트 결제 전용입니다. 여기서 실결제를 열 수 없습니다. 요금제 판매 설정으로 결제 제공자·네이티브 앱·Watch·자동 동기화가 활성화되지 않습니다.')}</p>
    {role !== 'admin' && <p className="billing-notice">{t('Read-only access. Only administrators can change plans or request refunds; the server checks every action.', '조회 전용입니다. 요금제 변경·환불 요청은 관리자만 가능하며 서버가 요청마다 권한을 확인합니다.')}</p>}
    <section aria-label={t('Plan management', '요금제 관리')}>
      <div className="billing-heading"><h2>{t('Plan management', '요금제 관리')}</h2><button type="button" disabled={plans.loading || planMutation.busy} onClick={() => { setPlanSaved(false); plans.reload(); }}>{t('Reload plans', '요금제 다시 읽기')}</button></div>
      <p className="billing-note">{t('Fixed API connection limits: Free 3, Plus 10, Pro 25. These are not consumer AI subscription counts. Collector capacities are 1 / 3 / 5 for a future release, not working web collectors. Only paid-tier prices and new-order availability can change. Prices are integer KRW; a reason of 3–500 characters is required.', '고정 API 연결 한도: 무료 3개, 플러스 10개, 프로 25개입니다. 개인용 AI 구독 수가 아닙니다. 수집기 용량 1 / 3 / 5대는 향후 제공을 위한 한도이며 현재 웹에서 작동하는 수집기가 아닙니다. 유료 요금제의 가격과 신규 주문 허용 여부만 변경할 수 있습니다. 가격은 원화 정수이며 사유는 3~500자입니다.')}</p>
      {plans.loading && <p role="status">{t('Loading plans…', '요금제 불러오는 중…')}</p>}
      {plans.error && <p className="billing-notice billing-error" role="alert">{failureText(plans.error, language)}</p>}
      {planMutation.error && <p className="billing-notice billing-error" role="alert">{failureText(planMutation.error, language)}</p>}
      {planMutation.busy && <p role="status">{t('Saving and reloading server plans…', '저장 후 서버 요금제를 다시 읽고 있습니다…')}</p>}
      {planSaved && !planMutation.error && <p role="status">{t('Server plans reloaded after saving.', '저장 후 서버 요금제를 다시 읽었습니다.')}</p>}
      {plans.data?.plans.map(plan => <PlanEditor key={`${plan.tier}:${plan.version}:${plan.monthlyPrice}:${plan.annualPrice}:${plan.enabled}`} language={language} plan={plan} readOnly={role !== 'admin' || plan.tier === 'free'} busy={planMutation.busy} onSave={savePlan} />)}
    </section>
    <section className="billing-section" aria-label={t('Test payment orders', '테스트 결제 주문')}>
      <div className="billing-heading"><h2>{t('Test payment orders', '테스트 결제 주문')}</h2><button type="button" disabled={orders.loading || refundMutation.busy} onClick={() => { setRefundSaved(false); orders.reload(); }}>{t('Reload orders', '주문 다시 읽기')}</button></div>
      <p className="billing-note">{t('Full refunds only. Apple purchases are managed separately, not revoked here. A failed request or failed reload is not a confirmed refund.', '전액 환불만 지원합니다. Apple 구매는 별도로 관리하며 여기서 회수하지 않습니다. 요청 또는 다시 읽기가 실패하면 환불 성공으로 표시하지 않습니다.')}</p>
      <p className="billing-note">{t('Benefit periods run from approval even while deferred. Recovery checks the provider, not just local status. Card/easy-payment refunds cancel the full remaining balance; pending or failed orders are not necessarily refundable. Ambiguous requests are reconciled without repeating a submitted cancellation. Unsupported approvals require the Toss dashboard.', '혜택 지급 보류 중에도 승인 시각부터 기간이 흐릅니다. 복구는 로컬 표시가 아닌 제공자 상태를 확인합니다. 카드·간편결제는 남은 잔액 전부를 취소하며 대기·실패 주문이 모두 환불 가능한 것은 아닙니다. 결과가 불확실한 요청은 제출된 취소를 반복하지 않고 조회로 확인합니다. 미지원 수단의 승인 건은 Toss 대시보드에서 처리하세요.')}</p>
      {orders.loading && <p role="status">{t('Loading orders…', '주문 불러오는 중…')}</p>}
      {orders.error && <p className="billing-notice billing-error" role="alert">{failureText(orders.error, language)}</p>}
      {refundMutation.error && <p className="billing-notice billing-error" role="alert">{failureText(refundMutation.error, language)}</p>}
      {refundMutation.busy && <p role="status">{t('Requesting full refund and reloading…', '전액 환불 요청 후 다시 읽는 중…')}</p>}
      {refundSaved && !refundMutation.error && <p role="status">{t('Canceled status confirmed by server reload.', '서버에서 다시 읽은 취소 상태를 확인했습니다.')}</p>}
      {orders.data && !orders.data.orders.length && <p>{t('No payment orders.', '결제 주문이 없습니다.')}</p>}
      <ul className="billing-records">{orders.data?.orders.map(order => <li key={order.id}>
        <div className="billing-heading"><strong>{label(order.tier, language)} · {label(order.cycle, language)} · {money(order.amount, language)}</strong><span className="billing-status">{label(order.status, language)}</span></div>
        <p className="billing-identity">{t('Member', '회원')}: {order.userId}<br />{t('Order', '주문')}: {order.id}</p>
        {order.benefitStatus && <p>{t('Benefit record', '혜택 지급 기록')}: {label(order.benefitStatus, language)}</p>}
        {order.cancellationType && <p>{label(order.cancellationType, language)}</p>}
        <small>{t('Created', '생성')}: {stamp(order.createdAt, language)}<br />{t('Paid', '결제')}: {stamp(order.paidAt, language)}<br />{t('Expires', '만료')}: {stamp(order.expiresAt, language)}</small>
        {role === 'admin' && (order.status !== 'canceled' || order.cancellationType === 'partial') && <button type="button" disabled={refundMutation.busy} onClick={() => { setCancel(order); setReason(''); setAck(false); refundIntent.current = undefined; setRefundSaved(false); }}>{order.cancellationType === 'partial' ? t('Review remaining refund', '잔액 환불 검토') : order.status === 'paid' ? t('Review full refund', '전액 환불 검토') : t('Review payment recovery', '결제 복구 검토')}</button>}
      </li>)}</ul>
      {cancel && role === 'admin' && <form className="billing-confirm" aria-label={t('Confirm full refund', '전액 환불 확인')} onSubmit={cancelOrder}>
        <h3>{t('Confirm full test-payment refund', '테스트 결제 전액 환불 확인')}</h3><p className="billing-identity">{t('Member', '회원')}: {cancel.userId}<br />{t('Order', '주문')}: {cancel.id}<br />{t('Original order amount', '원래 주문 금액')}: {money(cancel.amount, language)}</p>
        <p className="billing-note">{t('The server checks eligibility and cancels the provider’s full remaining balance, which may differ from the original amount after a partial refund. No amount is supplied by this form. After a 409 conflict, review and confirm again to create a new request; a timeout keeps the existing request.', '서버가 취소 가능 여부를 확인하고 제공자의 남은 잔액 전부를 취소합니다. 부분 환불 후 잔액은 원래 금액과 다를 수 있으며 이 폼은 금액을 지정하지 않습니다. 409 충돌 후에는 다시 검토·확인해 새 요청을 만들고, 시간 초과 시에는 기존 요청을 유지합니다.')}</p>
        <div className="billing-field"><label htmlFor={refundReasonId}>{t('Refund reason (3–200 characters)', '환불 사유 (3~200자)')}</label><textarea id={refundReasonId} value={reason} onChange={event => setReason(event.target.value)} required minLength={3} maxLength={200} disabled={refundMutation.busy} rows={3} /></div>
        <label className="billing-check"><input type="checkbox" required checked={ack} onChange={event => setAck(event.target.checked)} disabled={refundMutation.busy} />{t('I checked this member and order and request cancellation of the full remaining balance if eligible.', '대상 회원·주문을 확인했으며 취소 가능한 잔액 전부의 취소를 요청합니다.')}</label>
        <div className="billing-actions"><button type="submit" disabled={refundMutation.busy || !validReason(reason) || reason.trim().length > 200 || !ack}>{t('Confirm full refund', '전액 환불 확인')}</button><button type="button" disabled={refundMutation.busy} onClick={() => { setCancel(undefined); refundIntent.current = undefined; }}>{t('Back without refund', '환불하지 않고 닫기')}</button></div>
      </form>}
    </section>
  </div>;
}

function PlanEditor({ language, plan, readOnly, busy, onSave }: { language: Language; plan: Plan; readOnly: boolean; busy: boolean; onSave: (plan: Plan, monthly: number, annual: number, enabled: boolean, reason: string) => void }) {
  const t = (en: string, ko: string) => language === 'ko' ? ko : en;
  const [monthly, setMonthly] = useState(String(plan.monthlyPrice));
  const [annual, setAnnual] = useState(String(plan.annualPrice));
  const [enabled, setEnabled] = useState(plan.enabled);
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const validPrice = (value: string) => /^\d{1,10}$/.test(value) && Number(value) <= 2147483647;
  return <section className="billing-plan" aria-label={`${label(plan.tier, language)} ${t('plan', '요금제')}`}>
    <div className="billing-heading"><h3>{label(plan.tier, language)}</h3><span>{t('Version', '버전')} {plan.version}</span></div>
    <p>{t(`${plan.accounts} API connections`, `API 연결 ${plan.accounts}개`)} · {plan.enabled ? t('New orders enabled', '신규 주문 허용') : t('New orders disabled', '신규 주문 중지')}</p>
    <p className="billing-note">{t(`Collector capacity: ${plan.collectors} · not available yet`, `수집기 용량: ${plan.collectors}대 · 준비 중`)}</p>
    <p>{money(plan.monthlyPrice, language)} / {t('month', '월')} · {money(plan.annualPrice, language)} / {t('year', '년')}</p>
    {!readOnly && <details><summary>{t('Edit prices and availability', '가격·판매 설정 변경')}</summary><form className="billing-form" onSubmit={event => { event.preventDefault(); if (ack && validPrice(monthly) && validPrice(annual) && validReason(reason)) onSave(plan, Number(monthly), Number(annual), enabled, reason); }}>
      <div className="billing-fields"><label>{t('Monthly price (KRW)', '월 가격 (원)')}<input type="text" inputMode="numeric" pattern="[0-9]{1,10}" required value={monthly} disabled={busy} onChange={event => setMonthly(event.target.value)} /></label><label>{t('Annual price (KRW)', '연 가격 (원)')}<input type="text" inputMode="numeric" pattern="[0-9]{1,10}" required value={annual} disabled={busy} onChange={event => setAnnual(event.target.value)} /></label></div>
      <label className="billing-check"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />{t('Allow new orders for this plan', '이 요금제 신규 주문 허용')}</label>
      <label>{t('Change reason', '변경 사유')}<textarea value={reason} required minLength={3} maxLength={500} disabled={busy} onChange={event => setReason(event.target.value)} rows={3} /></label>
      <p>{t('Review', '변경 검토')}: {label(plan.tier, language)} · {validPrice(monthly) ? money(Number(monthly), language) : '—'} / {t('month', '월')} · {validPrice(annual) ? money(Number(annual), language) : '—'} / {t('year', '년')} · {enabled ? t('new orders allowed', '신규 주문 허용') : t('new orders stopped', '신규 주문 중지')}</p>
      <label className="billing-check"><input type="checkbox" required checked={ack} disabled={busy} onChange={event => setAck(event.target.checked)} />{t('I confirm these prices and availability for this tier.', '이 요금제의 변경 가격과 판매 설정을 확인했습니다.')}</label>
      <button type="submit" disabled={busy || !ack || !validPrice(monthly) || !validPrice(annual) || !validReason(reason)}>{t('Save plan', '요금제 저장')}</button>
    </form></details>}
  </section>;
}

type MemberProps = Props & { userId: string; actorId: string; onChanged?: () => void };
export function AdminMemberBenefits(props: MemberProps) { return <MemberBenefits key={`${props.userId}:${props.actorId}:${props.role}`} {...props} />; }
function MemberBenefits({ language, role, userId, actorId, onUnauthorized, onChanged }: MemberProps) {
  const t = (en: string, ko: string) => language === 'ko' ? ko : en;
  const allowed = (role === 'admin' || role === 'manager') && uuid(userId);
  const path = `/admin/users/${userId}/benefits`;
  const benefits = useBillingResource(allowed ? path : null, isBenefits, `${userId}:${role}`, onUnauthorized);
  const mutation = useBillingMutation(`${userId}:${actorId}:${role}`, onUnauthorized);
  const reasonId = useId();
  const [form, setForm] = useState<'grant' | Coupon>();
  const [tier, setTier] = useState<PaidTier>('plus');
  const [months, setMonths] = useState('1');
  const [reason, setReason] = useState('');
  const [ack, setAck] = useState(false);
  const [saved, setSaved] = useState(false);
  const intent = useRef<Intent | undefined>(undefined);
  const canGrant = role === 'admin' && uuid(actorId) && userId.toLowerCase() !== actorId.toLowerCase();
  if (!allowed) return <p className="billing-notice">{t('Benefits require manager or administrator access and a valid member.', '혜택 조회에는 매니저 또는 관리자 권한과 유효한 회원이 필요합니다.')}</p>;
  const start = (next: 'grant' | Coupon) => { setForm(next); setReason(''); setAck(false); setSaved(false); intent.current = undefined; };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (role !== 'admin' || !form || !ack || !validReason(reason)) return;
    const granting = form === 'grant';
    if (granting && (!canGrant || !/^([1-9]|1[0-2])$/.test(months))) return;
    if (!granting && (form.source !== 'admin' && form.source !== 'signup_coupon')) return;
    const signature = JSON.stringify([userId, granting ? 'grant' : form.id, granting ? tier : null, granting ? months : null, reason.trim()]);
    const idempotencyKey = intentKey(intent, signature);
    setSaved(false);
    void mutation.run(async signal => {
      await api(granting ? path : `${path}/${form.id}/revoke`, 'POST', granting ? { tier, months: Number(months), reason: reason.trim(), idempotencyKey } : { reason: reason.trim(), idempotencyKey }, isBenefits, signal);
      const result = await api(path, 'GET', undefined, isBenefits, signal);
      if (!granting && !result.grants.some(grant => grant.id === form.id && grant.status === 'revoked')) throw new Error('Revocation not confirmed');
      return result;
    }, result => { onChanged?.(); benefits.replace(result); setForm(undefined); setReason(''); setAck(false); setSaved(true); intent.current = undefined; });
  };
  return <section className="billing-admin billing-section" aria-label={t('Member plan benefits', '회원 요금제 혜택')}>
    <div className="billing-heading"><h3>{t('Plan benefits', '요금제 혜택')}</h3><button type="button" disabled={benefits.loading || mutation.busy} onClick={() => { setSaved(false); benefits.reload(); }}>{t('Reload benefits', '혜택 다시 읽기')}</button></div>
    <p className="billing-identity">{t('Target member', '대상 회원')}: {userId}</p>
    <p className="billing-note">{t('Grant or revoke a time-limited benefit, not a payment refund. Periods follow KST calendar months. Apple purchases and web-payment refunds are managed separately.', '기간제 혜택 지급·회수이며 결제 환불이 아닙니다. 기간은 KST 달력 월 기준입니다. Apple 구매와 웹 결제 환불은 별도로 관리합니다.')}</p>
    {role !== 'admin' && <p className="billing-notice">{t('Read-only. Administrators manage grants; the server checks permissions.', '조회 전용입니다. 관리자만 혜택을 변경할 수 있으며 서버가 권한을 확인합니다.')}</p>}
    {role === 'admin' && !canGrant && <p className="billing-notice">{t('You cannot grant benefits to yourself.', '본인에게 혜택을 지급할 수 없습니다.')}</p>}
    {benefits.loading && <p role="status">{t('Loading benefits…', '혜택 불러오는 중…')}</p>}
    {benefits.error && <p className="billing-notice billing-error" role="alert">{failureText(benefits.error, language)}</p>}
    {mutation.error && <p className="billing-notice billing-error" role="alert">{failureText(mutation.error, language)}</p>}
    {mutation.busy && <p role="status">{t('Updating and reloading benefits…', '변경 후 혜택을 다시 읽고 있습니다…')}</p>}
    {saved && !mutation.error && <p role="status">{t('Server benefits reloaded after the change.', '변경 후 서버 혜택을 다시 읽었습니다.')}</p>}
    {benefits.data && <>
      {!benefits.data.grants.length && <p>{t('No benefit grants.', '지급된 혜택이 없습니다.')}</p>}
      <ul className="billing-records">{benefits.data.grants.map(grant => <li key={grant.id}><div className="billing-heading"><strong>{label(grant.tier, language)}</strong><span className="billing-status">{label(couponStatus(grant), language)}</span></div><p>{label(grant.source, language)}</p><small>{grant.id}<br />{t('Starts', '시작')}: {stamp(grant.startsAt, language)}<br />{t('Expires', '만료')}: {stamp(grant.expiresAt, language)}</small>
        {role === 'admin' && ['issued', 'active'].includes(couponStatus(grant)) && (grant.source === 'admin' || grant.source === 'signup_coupon') && <button type="button" disabled={mutation.busy} onClick={() => start(grant)}>{t('Review revocation', '회수 검토')}</button>}
      </li>)}</ul>
      {canGrant && !form && <button type="button" disabled={mutation.busy} onClick={() => start('grant')}>{t('Review benefit grant', '혜택 지급 검토')}</button>}
    </>}
    {form && role === 'admin' && <form className="billing-confirm" aria-label={t('Confirm benefit change', '혜택 변경 확인')} onSubmit={submit}>
      <h3>{form === 'grant' ? t('Grant a plan benefit', '요금제 혜택 지급') : t('Revoke this benefit', '이 혜택 회수')}</h3><p className="billing-identity">{t('Target member', '대상 회원')}: {userId}{form !== 'grant' && <><br />{t('Benefit', '혜택')}: {form.id} · {label(form.tier, language)}</>}</p>
      {form === 'grant' && <div className="billing-fields"><label>{t('Benefit plan', '지급 요금제')}<select aria-label={t('Benefit plan', '지급 요금제')} value={tier} disabled={mutation.busy} onChange={event => setTier(event.target.value as PaidTier)}><option value="plus">{label('plus', language)}</option><option value="pro">{label('pro', language)}</option></select></label><label>{t('Calendar months (1–12)', '달력 월 수 (1~12)')}<input type="number" min={1} max={12} step={1} value={months} required disabled={mutation.busy} onChange={event => setMonths(event.target.value)} /></label></div>}
      <div className="billing-field"><label htmlFor={reasonId}>{t('Benefit change reason', '혜택 변경 사유')}</label><textarea id={reasonId} value={reason} required minLength={3} maxLength={500} rows={3} disabled={mutation.busy} onChange={event => setReason(event.target.value)} /></div>
      <p>{form === 'grant' ? t(`Grant ${label(tier, language)} for ${months} calendar month(s). No automatic charge.`, `${label(tier, language)} ${months}개월 지급. 자동 결제하지 않습니다.`) : t('Revocation removes this grant only. It does not cancel an Apple purchase or refund a payment.', '이 지급 건만 회수합니다. Apple 구매 취소나 결제 환불이 아닙니다.')}</p>
      <label className="billing-check"><input type="checkbox" required checked={ack} disabled={mutation.busy} onChange={event => setAck(event.target.checked)} />{t('I checked the target member and this benefit change.', '대상 회원과 혜택 변경 내용을 확인했습니다.')}</label>
      <div className="billing-actions"><button type="submit" disabled={mutation.busy || !ack || !validReason(reason) || (form === 'grant' && (!canGrant || !/^([1-9]|1[0-2])$/.test(months)))}>{form === 'grant' ? t('Confirm grant', '지급 확인') : t('Confirm revocation', '회수 확인')}</button><button type="button" disabled={mutation.busy} onClick={() => { setForm(undefined); intent.current = undefined; }}>{t('Back without change', '변경하지 않고 닫기')}</button></div>
    </form>}
  </section>;
}
