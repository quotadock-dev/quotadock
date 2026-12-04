import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './webApi';
import type { Language } from './locale';

export type Tier = 'free' | 'plus' | 'pro';
export type PaidTier = Exclude<Tier, 'free'>;
export type Source = 'signup_coupon' | 'admin' | 'web_payment' | 'apple' | 'none';
export type Plan = { tier: Tier; monthlyPrice: number; annualPrice: number; enabled: boolean; version: number; accounts: number; collectors: number };
export type Coupon = { id: string; tier: Tier; status: 'issued' | 'active' | 'expired' | 'revoked'; startsAt: string | null; expiresAt: string | null; source: Source };
export type BillingSnapshot = { subscription: { tier: Tier; source: Source; expiresAt: string | null }; plans: Plan[]; coupons: Coupon[]; activationAvailable: boolean };
export type Benefits = { grants: Coupon[]; plans: Plan[] };
export type Order = { id: string; tier: PaidTier; cycle: 'month' | 'year'; amount: number; currency: 'KRW'; status: 'pending' | 'paid' | 'canceled' | 'failed'; createdAt: string; paidAt: string | null; expiresAt: string | null; cancellationType?: null | 'full' | 'partial'; benefitStatus?: 'none' | 'deferred' | 'granted' | 'revoked' | 'unsupported' };
export type Checkout = { customerKey: string; clientKey: string; successUrl: string; failUrl: string; name: string };
export type CheckoutOrder = Order & Partial<Checkout>;
export type AdminOrder = Order & { userId: string };
export type Payments = { mode: 'test' | 'not_enabled'; available: boolean; clientKey: string | null; orders: Order[] };
export type Guard<T> = (value: unknown) => value is T;
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
export const safeId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
export const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const time = (v: unknown): v is string => typeof v === 'string' && v.length <= 64 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
const nullableTime = (v: unknown): v is string | null => v === null || time(v);
const tier = (v: unknown): v is Tier => v === 'free' || v === 'plus' || v === 'pro';
const source = (v: unknown): v is Source => typeof v === 'string' && ['signup_coupon', 'admin', 'web_payment', 'apple', 'none'].includes(v);
const list = <T,>(v: unknown, guard: Guard<T>): v is T[] => Array.isArray(v) && v.length <= 1000 && v.every(guard);
const isPlan: Guard<Plan> = (v): v is Plan => object(v) && tier(v.tier) && integer(v.monthlyPrice) && integer(v.annualPrice) && typeof v.enabled === 'boolean' && integer(v.version) && v.accounts === ({ free: 3, plus: 10, pro: 25 }[v.tier]) && v.collectors === ({ free: 1, plus: 3, pro: 5 }[v.tier]);
const plans = (v: unknown): v is Plan[] => list(v, isPlan) && v.length === 3 && new Set(v.map(p => p.tier)).size === 3;
export const isCoupon: Guard<Coupon> = (v): v is Coupon => object(v) && uuid(v.id) && tier(v.tier) && typeof v.status === 'string' && ['issued', 'active', 'expired', 'revoked'].includes(v.status) && nullableTime(v.startsAt) && nullableTime(v.expiresAt) && source(v.source) && (v.status !== 'issued' || (v.startsAt === null && v.expiresAt === null));
export const isBilling: Guard<BillingSnapshot> = (v): v is BillingSnapshot => object(v) && object(v.subscription) && tier(v.subscription.tier) && source(v.subscription.source) && nullableTime(v.subscription.expiresAt) && plans(v.plans) && list(v.coupons, isCoupon) && typeof v.activationAvailable === 'boolean';
export const isPlans: Guard<{ plans: Plan[] }> = (v): v is { plans: Plan[] } => object(v) && plans(v.plans);
export const isBenefits: Guard<Benefits> = (v): v is Benefits => object(v) && list(v.grants, isCoupon) && plans(v.plans);
export const isOrder: Guard<Order> = (v): v is Order => object(v) && safeId(v.id) && (v.tier === 'plus' || v.tier === 'pro') && (v.cycle === 'month' || v.cycle === 'year') && integer(v.amount) && v.currency === 'KRW' && typeof v.status === 'string' && ['pending', 'paid', 'canceled', 'failed'].includes(v.status) && time(v.createdAt) && nullableTime(v.paidAt) && nullableTime(v.expiresAt) && (v.cancellationType === undefined || v.cancellationType === null || v.cancellationType === 'full' || v.cancellationType === 'partial') && (v.benefitStatus === undefined || (typeof v.benefitStatus === 'string' && ['none', 'deferred', 'granted', 'revoked', 'unsupported'].includes(v.benefitStatus)));
export const isOrderResult: Guard<{ order: Order }> = (v): v is { order: Order } => object(v) && isOrder(v.order);
export const isPayments: Guard<Payments> = (v): v is Payments => object(v) && (v.mode === 'test' || v.mode === 'not_enabled') && typeof v.available === 'boolean' && (v.clientKey === null || isTestClientKey(v.clientKey)) && list(v.orders, isOrder);
export const isAdminOrders: Guard<{ orders: AdminOrder[] }> = (v): v is { orders: AdminOrder[] } => object(v) && list(v.orders, (o): o is AdminOrder => object(o) && uuid(o.userId) && isOrder(o));
export const isTestClientKey = (key: unknown): key is string => typeof key === 'string' && /^test_ck_[A-Za-z0-9_-]{8,200}$/.test(key);
// Payments.order_wire(checkout=True) returns FLAT checkout extras on `order`.
// Never substitute a member ID/client key/return URL for missing server fields.
export const isCheckout: Guard<Checkout> = (v): v is Checkout => object(v)
  && typeof v.customerKey === 'string' && /^[A-Za-z0-9_=-]{22,255}$/.test(v.customerKey)
  && isTestClientKey(v.clientKey)
  && v.successUrl === `${location.origin}/api-account?payment=success`
  && v.failUrl === `${location.origin}/api-account?payment=fail`
  && typeof v.name === 'string' && v.name.trim().length > 0 && v.name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(v.name);
export const isCheckoutOrderResult: Guard<{ order: CheckoutOrder }> = (v): v is { order: CheckoutOrder } => object(v) && isOrder(v.order) && (v.order.status !== 'pending' || isCheckout(v.order));
export const validReason = (reason: string) => reason.trim().length >= 3 && reason.trim().length <= 500;
export const money = (amount: number, language: Language) => new Intl.NumberFormat(language === 'ko' ? 'ko-KR' : 'en-US', { style: 'currency', currency: 'KRW', maximumFractionDigits: 0 }).format(amount);
export const stamp = (value: string | null, language: Language) => value === null ? (language === 'ko' ? '미정' : 'Not set') : `${new Intl.DateTimeFormat(language === 'ko' ? 'ko-KR' : 'en-GB', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value))} KST`;
const labels: Record<string, [string, string]> = {
  full: ['Full cancellation', '전액 취소'], partial: ['Partial cancellation · benefit revoked', '부분 취소 · 혜택 회수됨'],
  deferred: ['Not issued · eligibility pending', '미지급 · 이용 조건 확인 대기'], granted: ['Issued · check current plan and expiry', '발급됨 · 현재 요금제와 만료일 확인'], unsupported: ['Not issued · unsupported payment method', '미지급 · 지원하지 않는 결제수단'],
  free: ['Free', '무료'], plus: ['Plus', '플러스'], pro: ['Pro', '프로'], issued: ['Issued · not started', '발급됨 · 시작 전'], active: ['Active', '이용 중'], expired: ['Expired', '만료됨'], revoked: ['Revoked', '회수됨'], pending: ['Pending · not confirmed', '대기 · 결제 미확인'], paid: ['Paid', '결제 완료'], canceled: ['Canceled', '취소됨'], failed: ['Failed or approval withdrawn', '실패 또는 승인 철회'], signup_coupon: ['Welcome coupon', '가입 쿠폰'], admin: ['Administrator grant', '관리자 지급'], web_payment: ['Web payment', '웹 결제'], apple: ['Apple · managed separately', 'Apple · 별도 관리'], none: ['None', '없음'], month: ['Monthly', '월간'], year: ['Annual', '연간'],
};
export const label = (value: string, language: Language) => labels[value]?.[language === 'ko' ? 1 : 0] ?? value;
export const couponStatus = (coupon: Coupon) => coupon.status === 'active' && coupon.expiresAt && Date.parse(coupon.expiresAt) <= Date.now() ? 'expired' : coupon.status;
export type Failure = number | 'request';
export const failureText = (error: Failure, language: Language) => language === 'ko'
  ? `요청 ${typeof error === 'number' ? `실패 (${error})` : '불가 또는 잘못된 응답'}입니다. 변경 성공이 확인되지 않았습니다. 다시 읽어 현재 상태를 확인하세요.`
  : `Request ${typeof error === 'number' ? `failed (${error})` : 'unavailable or invalid response'}. No change is confirmed. Reload to verify the current state.`;

// Read lifetimes are independent. Locale and callback identity never repeat a request.
export function useBillingResource<T>(path: string | null, guard: Guard<T>, identity: string, onUnauthorized: (status?: number) => void) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Failure>();
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const auth = useRef(onUnauthorized); auth.current = onUnauthorized;
  useEffect(() => {
    const controller = new AbortController();
    setData(undefined); setError(undefined); setLoading(!!path);
    if (path) void api(path, 'GET', undefined, guard, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch((e: unknown) => {
      if (controller.signal.aborted) return;
      setError(e instanceof ApiError ? e.status : 'request'); setLoading(false);
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) { controller.abort(); auth.current(e.status); }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, identity, guard, attempt]);
  return { data, loading, error, reload: () => setAttempt(n => n + 1), replace: setData };
}

// Every mutation shares one synchronous lock per mounted identity; aborted results
// cannot update a different member, role, or session. An uncertain write is not success.
export function useBillingMutation(identity: string, onUnauthorized: (status?: number) => void) {
  const scope = useRef(new AbortController());
  const lock = useRef(false);
  const auth = useRef(onUnauthorized); auth.current = onUnauthorized;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure>();
  useEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    lock.current = false; setBusy(false); setError(undefined);
    return () => controller.abort();
  }, [identity]);
  const run = async <T,>(action: (signal: AbortSignal) => Promise<T>, success: (result: T) => void) => {
    if (lock.current || scope.current.signal.aborted) return;
    const controller = scope.current; lock.current = true; setBusy(true); setError(undefined);
    try { const result = await action(controller.signal); if (!controller.signal.aborted) success(result); }
    catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof ApiError ? e.status : 'request');
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          // A strong-auth 403 need not invalidate the session. Let the parent
          // recheck it without permanently locking a still-mounted intent.
          if (e.status === 401) { setBusy(false); controller.abort(); }
          auth.current(e.status);
        }
      }
    } finally { if (!controller.signal.aborted) { lock.current = false; setBusy(false); } }
  };
  return { busy, error, run };
}

type TossPayment = { requestPayment: (options: { method: 'CARD'; amount: { currency: 'KRW'; value: number }; orderId: string; orderName: string; successUrl: string; failUrl: string }) => Promise<void> };
type Toss = (clientKey: string) => { payment: (options: { customerKey: string }) => TossPayment };
declare global { interface Window { TossPayments?: Toss } }
let sdk: Promise<Toss> | undefined;
// Official v2 standard SDK, requested only by an explicit test checkout action.
export function loadToss(): Promise<Toss> {
  if (window.TossPayments) return Promise.resolve(window.TossPayments);
  if (!sdk) sdk = new Promise<Toss>((resolve, reject) => {
    const script = document.createElement('script'); script.src = 'https://js.tosspayments.com/v2/standard'; script.async = true;
    const timer = window.setTimeout(() => { script.remove(); sdk = undefined; reject(new Error('SDK unavailable')); }, 12000);
    script.onload = () => { clearTimeout(timer); if (window.TossPayments) resolve(window.TossPayments); else { sdk = undefined; reject(new Error('SDK invalid')); } };
    script.onerror = () => { clearTimeout(timer); script.remove(); sdk = undefined; reject(new Error('SDK unavailable')); };
    document.head.append(script);
  });
  return sdk;
}
