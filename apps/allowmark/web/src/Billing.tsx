import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@astryxdesign/core/Button';
import type { Language } from './locale';
import { api } from './webApi';
import { couponStatus, failureText, isBilling, isCheckout, isCheckoutOrderResult, isOrderResult, isPayments, isTestClientKey, label, loadToss, money, safeId, stamp, useBillingMutation, useBillingResource, uuid, type CheckoutOrder, type Coupon, type Order, type PaidTier } from './billingApi';
import './Billing.css';

type PaymentReturn = { kind: string; paymentKey: string; orderId: string; amount: string };
let initialReturn: PaymentReturn | undefined;
function scrubPaymentReturn() {
  if (!['/api-account', '/account', '/app'].includes(location.pathname)) return;
  const url = new URL(location.href);
  const kind = url.searchParams.get('payment');
  const sensitive = ['paymentKey', 'orderId', 'amount', 'code', 'message'];
  if (kind || sensitive.some(key => url.searchParams.has(key))) {
    initialReturn = { kind: kind ?? 'invalid', paymentKey: url.searchParams.get('paymentKey') ?? '', orderId: url.searchParams.get('orderId') ?? '', amount: url.searchParams.get('amount') ?? '' };
    sensitive.forEach(key => url.searchParams.delete(key)); url.searchParams.delete('payment');
    // Old checkout links still land in the API workspace, without another
    // network navigation that would retransmit the sensitive return fields.
    if (kind) url.pathname = '/api-account';
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
}
// Scrub at module initialization, before Account's asynchronous session check.
// The return is held only in memory until the authenticated component consumes it.
scrubPaymentReturn();
function takePaymentReturn(): PaymentReturn | undefined {
  scrubPaymentReturn();
  // Preserve through React's synchronous StrictMode initializer check only.
  queueMicrotask(() => { initialReturn = undefined; });
  return initialReturn;
}

export function Billing({ language, userId, onUnauthorized }: { language: Language; userId: string; onUnauthorized: (status?: number) => void }) {
  return <MemberBilling key={userId} language={language} userId={userId} onUnauthorized={onUnauthorized} />;
}
function MemberBilling({ language, userId, onUnauthorized }: { language: Language; userId: string; onUnauthorized: (status?: number) => void }) {
  const t = (en: string, ko: string) => language === 'ko' ? ko : en;
  const [returned] = useState(takePaymentReturn);
  const [open, setOpen] = useState(!!returned || location.hash === '#billing');
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const reveal = () => {
      setOpen(true);
      requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'start' }));
    };
    const openAnchor = () => { if (location.hash === '#billing') reveal(); };
    // Clicking the current fragment again does not emit hashchange. Keep the
    // authenticated header entry useful after the member collapses this panel.
    const followBillingLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('a[href="#billing"]')) reveal();
    };
    openAnchor();
    window.addEventListener('hashchange', openAnchor);
    document.addEventListener('click', followBillingLink);
    return () => { window.removeEventListener('hashchange', openAnchor); document.removeEventListener('click', followBillingLink); };
  }, []);
  const billing = useBillingResource(open ? '/billing' : null, isBilling, userId, onUnauthorized);
  const payments = useBillingResource(open ? '/billing/payments' : null, isPayments, userId, onUnauthorized);
  const mutation = useBillingMutation(userId, onUnauthorized);
  const [redeem, setRedeem] = useState<Coupon>();
  const [tier, setTier] = useState<PaidTier>('plus');
  const [cycle, setCycle] = useState<'month' | 'year'>('month');
  const intent = useRef<{ tier: PaidTier; cycle: 'month' | 'year'; key: string } | undefined>(undefined);
  const [checkoutReview, setCheckoutReview] = useState(false);
  const [quotedOrder, setQuotedOrder] = useState<CheckoutOrder>();
  const [confirmed, setConfirmed] = useState<Order>();
  const [returnState, setReturnState] = useState<'none' | 'pending' | 'unconfirmed' | 'confirmed'>(returned ? 'pending' : 'none');
  const startedReturn = useRef(false);
  const confirmReturn = () => {
    if (!returned || mutation.busy) return;
    setReturnState('pending');
    void mutation.run(async signal => {
      if (returned.kind !== 'success' || !safeId(returned.orderId) || !/^[A-Za-z0-9_=-]{1,200}$/.test(returned.paymentKey) || !/^\d{1,12}$/.test(returned.amount) || !Number.isSafeInteger(Number(returned.amount)) || Number(returned.amount) <= 0) throw new Error('Untrusted payment return');
      const result = await api('/billing/confirm', 'POST', { paymentKey: returned.paymentKey, orderId: returned.orderId, amount: Number(returned.amount) }, isOrderResult, signal);
      if (result.order.id !== returned.orderId || result.order.amount !== Number(returned.amount) || result.order.status !== 'paid') throw new Error('Payment not confirmed');
      return result.order;
    }, order => { setConfirmed(order); setReturnState('confirmed'); billing.reload(); payments.reload(); });
  };
  useEffect(() => {
    let canceled = false;
    // No initial mutation in a StrictMode setup that has already been cleaned up.
    queueMicrotask(() => {
      if (!canceled && returned && !startedReturn.current) {
        startedReturn.current = true;
        if (returned.kind === 'success') confirmReturn(); else setReturnState('unconfirmed');
      }
    });
    return () => { canceled = true; };
  }, []); // Locale changes never repeat a payment or coupon mutation.
  useEffect(() => { if (mutation.error && returned) setReturnState('unconfirmed'); }, [mutation.error, returned]);
  const data = billing.data;
  const paymentData = payments.data;
  const selectedPlan = data?.plans.find(plan => plan.tier === tier);
  const currentPlan = data?.plans.find(plan => plan.tier === data.subscription.tier);
  const listedAmount = selectedPlan && (cycle === 'month' ? selectedPlan.monthlyPrice : selectedPlan.annualPrice);
  useEffect(() => { setCheckoutReview(false); }, [listedAmount]);
  const reviewAmount = quotedOrder?.amount ?? listedAmount;
  const checkoutAvailable = !!(paymentData?.mode === 'test' && paymentData.available && isTestClientKey(paymentData.clientKey) && uuid(userId) && selectedPlan?.enabled);
  const choosePlan = (value: PaidTier) => { setTier(value); intent.current = undefined; setQuotedOrder(undefined); setCheckoutReview(false); };
  const chooseCycle = (value: 'month' | 'year') => { setCycle(value); intent.current = undefined; setQuotedOrder(undefined); setCheckoutReview(false); };
  const checkout = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!checkoutAvailable || !paymentData || !isTestClientKey(paymentData.clientKey) || !checkoutReview || returnState === 'pending') return;
    if (!intent.current || intent.current.tier !== tier || intent.current.cycle !== cycle) intent.current = { tier, cycle, key: crypto.randomUUID() };
    const key = intent.current.key;
    void mutation.run(async signal => {
      const order = (await api('/billing/orders', 'POST', { tier, cycle, idempotencyKey: key }, isCheckoutOrderResult, signal)).order;
      if (order.tier !== tier || order.cycle !== cycle || order.amount <= 0 || !/^[A-Za-z0-9_-]{6,64}$/.test(order.id)) throw new Error('Order mismatch');
      // An idempotent retry may return an already settled order. Never reopen its PG.
      if (order.status !== 'pending') {
        if (order.status === 'paid') return order;
        throw new Error('Order is not payable');
      }
      if (!isCheckout(order)) throw new Error('Checkout metadata unavailable');
      // Never silently open a checkout for an amount different from the review.
      // Recheck the same intent with the server after explicit price consent,
      // including whether it has settled elsewhere since the previous attempt.
      if (order.amount !== reviewAmount) return order;
      const toss = await loadToss();
      if (signal.aborted) throw new Error('Checkout canceled');
      await toss(order.clientKey).payment({ customerKey: order.customerKey }).requestPayment({ method: 'CARD', amount: { currency: 'KRW', value: order.amount }, orderId: order.id, orderName: order.name, successUrl: order.successUrl, failUrl: order.failUrl });
      // Redirect-mode SDK resolution is not proof of payment.
      throw new Error('Payment not confirmed');
    }, order => {
      if (order.status === 'pending') { setQuotedOrder(order); setCheckoutReview(false); }
      else { setQuotedOrder(undefined); setConfirmed(order); setReturnState('confirmed'); billing.reload(); payments.reload(); }
    });
  };
  const startCoupon = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!redeem || !data?.activationAvailable || !data.coupons.some(coupon => coupon.id === redeem.id && couponStatus(coupon) === 'issued' && coupon.source !== 'apple')) return;
    void mutation.run(signal => api(`/billing/coupons/${redeem.id}/redeem`, 'POST', {}, isBilling, signal), snapshot => { billing.replace(snapshot); setRedeem(undefined); });
  };
  return <details id="billing" ref={panel} className="billing-panel" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('Plan & coupons', '요금제·쿠폰')}</summary>
    {open && <div className="billing-content">
      {returnState !== 'none' && <div className="billing-notice" role="status">
        {returnState === 'pending' ? t('Checking the payment with the server…', '서버에서 결제를 확인하고 있습니다…') : returnState === 'confirmed' && confirmed ? `${t('Server-confirmed test payment', '서버에서 확인한 테스트 결제')}: ${label(confirmed.tier, language)} · ${money(confirmed.amount, language)}` : t('Payment is not confirmed. No benefit is granted from return URL parameters. Reload orders before trying another checkout.', '결제가 확인되지 않았습니다. 반환 URL만으로 혜택을 지급하지 않습니다. 새 결제 전에 주문을 다시 읽어 확인하세요.')}
        {returnState === 'confirmed' && confirmed?.benefitStatus && <p>{t('Benefit record', '혜택 지급 기록')}: {label(confirmed.benefitStatus, language)}</p>}
        {returnState === 'confirmed' && <p>{t('Payment approval is separate from benefit issuance. Check the current plan and benefit record below.', '결제 승인과 혜택 지급은 별도입니다. 아래 현재 요금제와 혜택 지급 기록을 확인하세요.')}</p>}
        {returnState === 'unconfirmed' && returned?.kind === 'success' && <button type="button" disabled={mutation.busy} onClick={confirmReturn}>{t('Retry server confirmation', '서버 승인 다시 확인')}</button>}
      </div>}
      {mutation.error && <p className="billing-notice billing-error" role="alert">{failureText(mutation.error, language)}</p>}
      {mutation.busy && <p role="status">{t('Request in progress. Do not start another checkout.', '요청 처리 중입니다. 다른 결제를 시작하지 마세요.')}</p>}
      <section className="billing-current" aria-label={t('Current plan overview', '현재 요금제 요약')}>
        <div className="billing-heading"><h2>{t('Current plan', '현재 요금제')}</h2><button type="button" disabled={billing.loading || mutation.busy} onClick={billing.reload}>{t('Reload plan', '요금제 다시 읽기')}</button></div>
        {billing.loading && <p role="status">{t('Loading plan…', '요금제 불러오는 중…')}</p>}
        {billing.error && <p className="billing-notice billing-error" role="alert">{failureText(billing.error, language)}</p>}
        {data && <dl className="billing-meta">
          <div><dt>{t('Plan', '요금제')}</dt><dd>{label(data.subscription.tier, language)}</dd></div>
          <div><dt>{t('Source', '지급 경로')}</dt><dd>{label(data.subscription.source, language)}</dd></div>
          <div><dt>{t('Expires', '만료')}</dt><dd>{stamp(data.subscription.expiresAt, language)}{data.subscription.expiresAt && Date.parse(data.subscription.expiresAt) <= Date.now() && ` · ${label('expired', language)}`}</dd></div>
          {currentPlan && <div><dt>{t('API connection limit', 'API 연결 한도')}</dt><dd>{currentPlan.accounts}</dd></div>}
        </dl>}
        <p className="billing-note">{t('Manual reports stay free. A payment approval does not by itself activate a plan.', '수동 보고서는 무료입니다. 결제 승인만으로 요금제가 활성화되는 것은 아닙니다.')}</p>
      </section>
      <section className="billing-section" aria-label={t('Test payments', '테스트 결제')}>
        <div className="billing-heading"><h2>{t('Choose your plan', '요금제 선택')}</h2><span className="billing-status">{t('Test payments only', '테스트 결제 전용')}</span></div>
        <p className="billing-note">{t('Live payments are not enabled. A test checkout does not demonstrate production payment readiness.', '실결제는 열려 있지 않습니다. 테스트 결제로 운영 결제 준비가 검증되는 것은 아닙니다.')}</p>
        {payments.loading && <p role="status">{t('Loading payment availability…', '결제 가능 여부 불러오는 중…')}</p>}
        {payments.error && <p className="billing-notice billing-error" role="alert">{failureText(payments.error, language)}</p>}
        <form className="billing-form billing-workspace" aria-label={t('Test checkout selection', '테스트 결제 선택')} onSubmit={checkout}>
          <div className="billing-selection">
            <fieldset className="billing-period" disabled={mutation.busy}><legend>{t('Period', '이용 기간')}</legend>
              <div className="billing-period-options">{(['month', 'year'] as const).map(value => <label key={value} data-selected={cycle === value}>
                <input type="radio" name={`billing-cycle-${userId}`} value={value} checked={cycle === value} onChange={() => chooseCycle(value)} />
                <span>{value === 'month' ? t('One calendar month', '달력 한 달') : t('One year', '1년')}</span>
              </label>)}</div>
            </fieldset>
            <fieldset className="billing-choices" disabled={mutation.busy || !data}><legend>{t('Paid plan', '유료 요금제')}</legend>
              <div className="billing-plan-options">{(['plus', 'pro'] as const).map(value => {
                const plan = data?.plans.find(item => item.tier === value);
                return <label className="billing-choice" key={value} data-selected={tier === value}>
                  <span className="billing-choice-title"><strong>{label(value, language)}</strong><input type="radio" aria-label={label(value, language)} name={`billing-tier-${userId}`} value={value} checked={tier === value} onChange={() => choosePlan(value)} /></span>
                  <span className="billing-choice-description">{value === 'plus' ? t('For a few more API connections.', 'API 연결이 더 필요할 때.') : t('For a larger API setup.', '더 많은 API 연결을 관리할 때.')}</span>
                  <span className="billing-choice-price">{plan ? money(cycle === 'month' ? plan.monthlyPrice : plan.annualPrice, language) : '—'}<small>{cycle === 'month' ? t('/ calendar month', '/ 달력 한 달') : t('/ year · full payment', '/ 년 · 전액 결제')}</small></span>
                  {plan && <><span>{t(`${plan.accounts} API connections`, `API 연결 ${plan.accounts}개`)}</span><small>{t(`Collector capacity: ${plan.collectors} · not available yet`, `수집기 용량: ${plan.collectors}대 · 준비 중`)}</small><span className="billing-choice-state">{!plan.enabled ? t('Unavailable for new orders', '신규 주문 불가') : tier === value ? t('Selected', '선택됨') : t('Select plan', '요금제 선택')}</span></>}
                </label>;
              })}</div>
            </fieldset>
            <p className="billing-note">{t('API connection limits are not consumer AI subscription counts. Collector capacity is reserved for a future release; collectors are not available in this web app.', 'API 연결 한도는 개인용 AI 구독 수가 아닙니다. 수집기 한도는 향후 제공을 위한 용량이며 현재 웹 앱에서 수집기를 사용할 수 있다는 뜻이 아닙니다.')}</p>
          </div>
          <section className="billing-review" aria-label={t('Order review', '주문 요약')}>
            <h3>{t('Order review', '주문 요약')}</h3>
            <dl className="billing-review-lines"><div><dt>{t('Plan', '요금제')}</dt><dd>{label(tier, language)}</dd></div><div><dt>{t('Period', '이용 기간')}</dt><dd>{cycle === 'month' ? t('One calendar month', '달력 한 달') : t('One year', '1년')}</dd></div><div><dt>{t('Payment', '결제 방식')}</dt><dd>{t('One-time test card', '일회성 테스트 카드')}</dd></div></dl>
            <div className="billing-total" aria-live="polite" aria-atomic="true"><span>{t('Total test payment', '테스트 결제 총액')}</span><strong>{reviewAmount === undefined ? '—' : money(reviewAmount, language)}</strong><small>{cycle === 'year' ? t('Full annual payment, not a monthly charge.', '1년 전액이며 매월 내는 금액이 아닙니다.') : t('One calendar month. No automatic renewal.', '달력 한 달. 자동 갱신하지 않습니다.')}</small></div>
            {quotedOrder ? <p className="billing-notice" role="status">{t('The server order amount differs from the catalog. Review the updated total and confirm again before opening checkout.', '서버 주문 금액이 카탈로그와 다릅니다. 변경된 총액을 확인하고 다시 동의해야 결제창을 엽니다.')}</p> : <p className="billing-note">{t('The server order amount is used at checkout. If it differs, we ask you to review again.', '결제창에는 서버 주문 금액을 사용합니다. 금액이 다르면 다시 확인받습니다.')}</p>}
            {!checkoutAvailable && <p className="billing-notice">{t('Test checkout is unavailable without a safe test client key, enabled plan and server availability.', '안전한 테스트 클라이언트 키, 판매 중인 요금제, 서버 준비가 모두 확인되어야 테스트 결제를 열 수 있습니다.')}</p>}
            <p className="billing-notice">{t('Approval is not benefit issuance. Deferred benefit periods run from approval without pausing or restarting. Unsupported methods receive no benefit; cancel them in the Toss dashboard.', '승인과 혜택 지급은 별도입니다. 지급 보류 중에도 이용 기간은 승인부터 흐르며 정지·재시작하지 않습니다. 미지원 결제수단에는 혜택이 없으며 Toss 대시보드에서 취소해야 합니다.')}</p>
            <label className="billing-check"><input type="checkbox" checked={checkoutReview} disabled={!checkoutAvailable || mutation.busy || returnState === 'pending'} onChange={event => setCheckoutReview(event.target.checked)} required />{t('I want to open a test card checkout for this plan and period.', '이 요금제와 기간으로 테스트 카드 결제를 진행합니다.')}</label>
            <Button type="submit" className="allowmark-action billing-checkout" isDisabled={!checkoutAvailable || !checkoutReview || mutation.busy || returnState === 'pending'} label={t('Open test checkout', '테스트 결제 열기')} />
          </section>
        </form>
        <p className="billing-note billing-auth-note">{t('Before creating or confirming an order, confirm your password and MFA (if enabled) within the last five minutes in ', '주문 생성·승인 전에 ')}<a href="#security-settings">{t('Security settings', '보안 설정')}</a>{t('. Signing in alone is not enough. If a 403 occurs, sign in again if requested, then complete recent authentication before retrying.', '에서 최근 5분 이내 비밀번호·MFA(사용 시) 확인을 완료하세요. 로그인만으로는 충분하지 않습니다. 403 오류가 나면 필요 시 다시 로그인하고 최근 인증을 완료한 뒤 재시도하세요.')}</p>
      </section>
      {data && <section className="billing-section billing-coupons" aria-label={t('Coupons', '쿠폰')}>
        <h2>{t('Coupons', '쿠폰')}</h2>
        <p className="billing-note">{t('Welcome: Plus for one calendar month, once per account. An issued coupon has not started. Confirm activation to start its KST calendar month (not 30 days). No automatic charge after expiry.', '가입 혜택: 계정당 한 번, 플러스 한 달입니다. 발급된 쿠폰은 아직 시작되지 않았습니다. 활성화 확인 후 KST 기준 달력 한 달이 시작되며 30일권이 아닙니다. 만료 후 자동 결제하지 않습니다.')}</p>
        {!data.activationAvailable && <p className="billing-notice">{t('Activation is closed while the actual API key custody benefit is unavailable. Issued coupons remain unstarted.', '실제 API 키 보관 혜택을 제공할 수 없어 활성화가 닫혀 있습니다. 발급 쿠폰의 기간은 시작되지 않습니다.')}</p>}
        {!data.coupons.length && <p>{t('No coupons issued.', '발급된 쿠폰이 없습니다.')}</p>}
        <ul className="billing-records billing-coupon-records">{data.coupons.map(coupon => <li key={coupon.id}>
          <div><strong>{label(coupon.tier, language)}</strong><small>{label(coupon.source, language)}</small></div>
          <span className="billing-status">{label(couponStatus(coupon), language)}</span>
          <small>{t('Starts', '시작')}: {stamp(coupon.startsAt, language)}<br />{t('Expires', '만료')}: {stamp(coupon.expiresAt, language)}</small>
          {coupon.status === 'issued' && coupon.source !== 'apple' && <button type="button" disabled={!data.activationAvailable || mutation.busy} onClick={() => setRedeem(coupon)}>{t('Review activation', '활성화 검토')}</button>}
        </li>)}</ul>
        {redeem && <form className="billing-confirm" aria-label={t('Confirm coupon activation', '쿠폰 활성화 확인')} onSubmit={startCoupon}>
          <h3>{t('Start this coupon now?', '지금 쿠폰을 시작할까요?')}</h3><p>{label(redeem.tier, language)} · {label(redeem.source, language)}</p>
          <p>{t('The coupon period begins immediately. The server determines the KST expiry. There is no automatic renewal or charge.', '쿠폰 기간이 즉시 시작됩니다. 정확한 KST 만료일은 서버에서 정합니다. 자동 갱신·자동 결제하지 않습니다.')}</p>
          <label className="billing-check"><input type="checkbox" required disabled={mutation.busy} />{t('I understand and want to start the coupon.', '안내를 확인했으며 쿠폰을 시작합니다.')}</label>
          <div className="billing-actions"><Button type="submit" className="allowmark-action" isDisabled={mutation.busy || !data.activationAvailable} label={t('Activate coupon', '쿠폰 활성화')} /><button type="button" disabled={mutation.busy} onClick={() => setRedeem(undefined)}>{t('Keep unstarted', '시작하지 않기')}</button></div>
        </form>}
      </section>}
      <section className="billing-section billing-history" aria-label={t('Previous orders', '이전 주문')}>
        <div className="billing-heading"><h2>{t('Previous orders', '이전 주문')}</h2><button type="button" disabled={payments.loading || mutation.busy} onClick={payments.reload}>{t('Reload orders', '주문 다시 읽기')}</button></div>
        {paymentData && (!paymentData.orders.length ? <p>{t('No orders.', '주문이 없습니다.')}</p> : <ul className="billing-records billing-order-records">{paymentData.orders.map(order => <li key={order.id}>
          <div className="billing-order-summary"><strong>{label(order.tier, language)} · {label(order.cycle, language)}</strong><span className="billing-status">{label(order.status, language)}</span><strong>{money(order.amount, language)}</strong></div>
          <div className="billing-order-benefit">{order.benefitStatus && <p>{t('Benefit record', '혜택 지급 기록')}: {label(order.benefitStatus, language)}</p>}{order.cancellationType && <p>{label(order.cancellationType, language)}</p>}</div>
          <details className="billing-order-detail"><summary>{t('Order details', '주문 상세')}</summary><small>{order.id}<br />{t('Created', '생성')}: {stamp(order.createdAt, language)}<br />{t('Paid', '결제')}: {stamp(order.paidAt, language)}<br />{t('Expires', '만료')}: {stamp(order.expiresAt, language)}</small></details>
          <button type="button" disabled={mutation.busy} onClick={() => { void mutation.run(async signal => {
            const result = await api(`/billing/orders/${order.id}`, 'GET', undefined, isOrderResult, signal);
            if (result.order.id !== order.id) throw new Error('Order mismatch');
            return result;
          }, result => payments.replace(previous => previous ? { ...previous, orders: previous.orders.map(item => item.id === result.order.id ? result.order : item) } : previous)); }}>{t('Check order', '주문 확인')}</button>
        </li>)}</ul>)}
      </section>
      <details className="billing-boundaries"><summary>{t('What plans do not include', '요금제에 포함되지 않는 기능')}</summary><p className="billing-note">{t('Plans do not verify provider identity or live quota. Native apps, Watch and automatic sync are not available. API provider subscriptions are separate.', '요금제는 제공자 신원이나 실시간 한도를 검증하지 않습니다. 네이티브 앱·Watch·자동 동기화는 제공하지 않습니다. AI 제공자 구독료는 별도입니다.')}</p></details>
    </div>}
  </details>;
}
