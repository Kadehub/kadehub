'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Circle, Crown, Lock, Wrench } from 'lucide-react';
import { MascotState } from '../../../components/brand/Mascot';
import { useCod } from '../../../components/cod/CodContext';
import { Badge, Button, Card, cn } from '../../../components/cod/ui';
import { Checkout, CheckoutItem, Cycle, ONEPAY_REF_KEY, PaymentOptions, isWaPackageSlug } from '../../../components/cod/Checkout';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { formatDate, formatLKR } from '../../../lib/cod/format';
import { daysRemaining, orderAllowance, planLabel } from '../../../lib/cod/plans';
import { type CodPlanOffer } from '../../../lib/cod/session';


// cod.kadehub.com/billing — current plan, usage, Premium features and upgrades through the shared KadeHub checkout
/** Same slug as KADEHUB_SETUP on the server. */
const KADEHUB_SETUP_SLUG = 'kadehub-setup';

export default function CodBillingPage() {
  const t = useT();
  const { me, refresh } = useCod();
  const [plans, setPlans] = useState<CodPlanOffer[] | null>(null);
  const [options, setOptions] = useState<PaymentOptions | null>(null);
  const [pendingSlip, setPendingSlip] = useState(false);
  const [pendingSetup, setPendingSetup] = useState(false);
  const [cycle, setCycle] = useState<Cycle>('monthly');
  const [checkout, setCheckout] = useState<CheckoutItem | null>(null);

  const loadPending = () =>
    api.get<{ status: string; package?: { slug?: string } | null }[]>('/billing/bank-transfer/mine')
      .then(r => {
        // AI packages and the setup are checked out on their own, so their slips don't hold up a plan
        const pending = r.data.filter(x => x.status === 'pending');
        setPendingSlip(pending.some(x => !isWaPackageSlug(x.package?.slug) && x.package?.slug !== KADEHUB_SETUP_SLUG));
        setPendingSetup(pending.some(x => x.package?.slug === KADEHUB_SETUP_SLUG));
      }).catch(() => {});

  useEffect(() => {
    api.get<CodPlanOffer[]>('/cod/plans').then(r => setPlans(r.data)).catch(() => setPlans([]));
    api.get<PaymentOptions>('/billing/payment-options').then(r => setOptions(r.data)).catch(() => {});
    loadPending();
    // Coming back from OnePay: confirm the payment, then reload the plan
    const ref = new URLSearchParams(window.location.search).get('ref') || safeGet(ONEPAY_REF_KEY);
    if (ref) {
      api.get<{ status: string }>(`/billing/onepay/verify/${encodeURIComponent(ref)}`)
        .then(r => {
          if (r.data.status === 'completed') { toast.success(t('pay.verified')); refresh(); }
          else toast(t('pay.verifyFailed'));
        })
        .catch(() => toast(t('pay.verifyFailed')))
        .finally(() => safeRemove(ONEPAY_REF_KEY));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const plan = me.plan!;
  const sub = me.subscription!;
  const active = !!me.active;
  const trialLeft = sub.status === 'trialing' ? daysRemaining(sub.trial_ends_at) : null;
  const usage = me.usage ?? { orders_this_month: 0, orders_limit: plan.max_orders_per_month, topup_orders: 0, orders_grace: 0 };
  const ordersLimit = usage.orders_limit;
  const allowance = orderAllowance(usage);
  // Sellers only hear about top-ups once they're close to running out
  const topup = me.topup && ordersLimit !== null && usage.orders_this_month >= ordersLimit * 0.9 ? me.topup : null;
  const legacy = plan.key === 'pro' || plan.key === 'business';
  const access = me.access ?? null;
  const buySetup = () => me.setup && setCheckout({
    package_id: me.setup.package_id, title: t('bill.setup.title'), amount: me.setup.price_lkr, cycle: 'monthly', recurring: false,
  });
  const buyPlan = (p: CodPlanOffer) => setCheckout({
    package_id: p.package_id!, title: t('pay.title', { plan: planLabel(t, { id: p.key, name: p.name }) }),
    amount: cycle === 'yearly' ? p.yearly_price_lkr : p.monthly_price_lkr, cycle, recurring: true,
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight text-ink-900">{t('nav.billing')}</h1>
        <p className="text-sm text-ink-500">{t('bill.subtitle')}</p>
      </div>

      {access ? (
        // After the trial KadeHub needs both the one-time setup and a paid plan (CodLockService on the server)
        (access.locked || !(access.setup_done && access.plan_paid)) && (
          <section role={access.locked ? 'alert' : 'status'}
            className={cn('rounded-2xl border p-5', access.locked ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50')}>
            <h2 className={cn('flex items-center gap-2 font-bold', access.locked ? 'text-red-900' : 'text-amber-900')}>
              {access.locked && <Lock size={16} />}
              {access.locked ? t('bill.lock.lockedTitle') : t('bill.lock.trialTitle', { date: formatDate(access.trial_ends_at, t.locale) })}
            </h2>
            <p className={cn('text-sm', access.locked ? 'text-red-900' : 'text-amber-900')}>
              {access.locked ? t('bill.lock.lockedBody') : t('bill.lock.trialBody')}
            </p>
            <ul className="mt-3 space-y-2 text-sm text-ink-800">
              <li className="flex flex-wrap items-center gap-2">
                {access.setup_done ? <Check size={16} className="text-emerald-600" aria-label={t('bill.lock.done')} /> : <Circle size={16} className="text-ink-400" />}
                <span className={cn(access.setup_done && 'text-ink-500 line-through')}>
                  {access.setup_waived ? t('bill.lock.setupWaived') : t('bill.lock.setup', { price: me.setup ? formatLKR(me.setup.price_lkr) : '' })}
                </span>
                {!access.setup_done && (pendingSetup
                  ? <span className="text-xs text-amber-800">{t('bill.setup.pending')}</span>
                  : me.setup && <Button size="sm" variant="outline" onClick={buySetup}>{t('bill.lock.paySetup')}</Button>)}
              </li>
              <li className="flex flex-wrap items-center gap-2">
                {access.plan_paid ? <Check size={16} className="text-emerald-600" aria-label={t('bill.lock.done')} /> : <Circle size={16} className="text-ink-400" />}
                <span className={cn(access.plan_paid && 'text-ink-500 line-through')}>{t('bill.lock.plan')}</span>
                {!access.plan_paid && (pendingSlip
                  ? <span className="text-xs text-amber-800">{t('pay.pendingSlip')}</span>
                  : <a href="#plans" className="text-xs font-semibold text-[color:var(--cod-primary)] underline underline-offset-4">{t('bill.lock.choosePlan')}</a>)}
              </li>
            </ul>
          </section>
        )
      ) : !active && (
        <div className="kh-card py-2">
          <MascotState variant="error" size="sm" title={t('bill.lapsedTitle')} description={t('bill.lapsed')} />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title={t('bill.currentPlan')}>
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-lg font-bold text-ink-900">{planLabel(t, { id: plan.key, name: plan.name })}</span>
              <Badge tone={active ? 'gray' : 'red'}>{t(`subStatus.${sub.status}`)}</Badge>
            </div>
            {trialLeft !== null && <p className="text-sm text-ink-500">{trialLeft > 0 ? t.n('bill.trialLeft', trialLeft) : t('bill.trialEnded')}</p>}
            {sub.current_period_end && (
              <p className="text-sm text-ink-500">{t(active ? 'bill.renews' : 'bill.expired', { date: formatDate(sub.current_period_end, t.locale) })}</p>
            )}
            <div className="pt-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-ink-400">{t('bill.usage')}</p>
              <p className="mt-1 text-sm text-ink-700">
                {ordersLimit === null
                  ? t('bill.usageUnlimitedOrders', { used: usage.orders_this_month })
                  : t('bill.usageOrders', { used: usage.orders_this_month, limit: ordersLimit })}
              </p>
              {ordersLimit !== null && (
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-ink-100" role="progressbar" aria-label={t('bill.usage')}
                  aria-valuemin={0} aria-valuemax={ordersLimit} aria-valuenow={Math.min(usage.orders_this_month, ordersLimit)}>
                  <div className={cn('h-full rounded-full', allowance.state === 'grace' || allowance.state === 'blocked' ? 'bg-red-500' : allowance.state === 'warn' ? 'bg-amber-500' : 'bg-[color:var(--cod-primary)]')}
                    style={{ width: `${Math.min(100, (usage.orders_this_month / Math.max(1, ordersLimit)) * 100)}%` }} />
                </div>
              )}
              {usage.topup_orders > 0 && <p className="mt-1 text-xs text-ink-500">{t('bill.topupIncluded', { orders: usage.topup_orders })}</p>}
            </div>
            {legacy && sub.current_period_end && (
              <p className="rounded-lg bg-ink-50 px-3 py-2 text-sm text-ink-700">{t('bill.legacyNote', { date: formatDate(sub.current_period_end, t.locale) })}</p>
            )}
            {pendingSlip && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{t('pay.pendingSlip')}</p>}
          </div>
        </Card>

        <Card title={<span className="flex items-center gap-2"><Crown size={16} className="text-amber-500" /> {t('bill.premiumTitle')}
          {me.premium && <Badge tone="amber">{t('premium.badge')}</Badge>}</span>}>
          <div className="space-y-1.5 text-sm">
            {me.premium && <p className="text-ink-500">{t('bill.premiumActive')}</p>}
            {(['bill.premium.units', 'bill.premium.bulk', 'bill.premium.chart'] as const).map(k => (
              <p key={k} className="flex items-start gap-1.5"><Check size={14} className="mt-0.5 shrink-0 text-emerald-600" />{t(k)}</p>
            ))}
          </div>
        </Card>
      </div>

      {topup && (
        <section className="kh-card flex flex-wrap items-center justify-between gap-3 p-5">
          <div>
            <h2 className="font-bold text-ink-900">{t('bill.topupTitle')}</h2>
            <p className="text-sm text-ink-500">{t('bill.topupBody', { orders: topup.orders, price: formatLKR(topup.price_lkr) })}</p>
          </div>
          <Button disabled={pendingSlip} onClick={() => setCheckout({
            package_id: topup.package_id, title: t('bill.topupTitle'), amount: topup.price_lkr, cycle: 'monthly', recurring: false,
          })}>
            {t('bill.topupBuy', { orders: topup.orders })}
          </Button>
        </section>
      )}

      <div id="plans" className="scroll-mt-20">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-bold text-ink-900">{t('bill.plans')}</h2>
          <div role="radiogroup" className="inline-flex rounded-xl border border-ink-200 bg-white p-0.5">
            {(['monthly', 'yearly'] as const).map(c => (
              <button key={c} type="button" role="radio" aria-checked={cycle === c} onClick={() => setCycle(c)}
                className={cn('rounded-lg px-3 py-1.5 text-xs font-semibold',
                  cycle === c ? 'bg-[color:var(--cod-primary)] text-[color:var(--cod-primary-fg)]' : 'text-ink-600')}>
                {t(c === 'monthly' ? 'bill.monthly' : 'bill.yearly')}
              </button>
            ))}
          </div>
        </div>
        {plans === null ? (
          <MascotState variant="loading" size="sm" title={t('app.loading')} />
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            {plans.map(p => {
              const isCurrent = p.key === plan.key;
              const price = cycle === 'yearly' ? p.yearly_price_lkr : p.monthly_price_lkr;
              const paid = p.monthly_price_lkr > 0;
              // Free is the trial plan; a paid plan can be bought, or renewed once it has lapsed
              const canBuy = paid && p.package_id !== null && (!isCurrent || !active || sub.status === 'trialing');
              return (
                <section key={p.slug} className={cn('kh-card flex flex-col p-5', isCurrent && 'ring-2 ring-[color:var(--cod-primary)]')}>
                  <div className="flex items-center justify-between">
                    <h3 className="font-bold text-ink-900">{planLabel(t, { id: p.key, name: p.name })}</h3>
                    {isCurrent && <Badge tone="brand">{t('bill.current')}</Badge>}
                  </div>
                  <p className="mt-3 text-2xl font-bold text-ink-900">
                    {paid ? formatLKR(price) : t('common.free')}
                    {paid && <span className="text-sm font-normal text-ink-500">{t(cycle === 'yearly' ? 'bill.perYear' : 'bill.perMonth')}</span>}
                  </p>
                  <ul className="mt-3 flex-1 space-y-1.5 text-sm">
                    {p.features.map(f => (
                      <li key={f} className="flex items-start gap-1.5"><Check size={14} className="mt-0.5 shrink-0 text-emerald-600" />{t.lookup('feat', f)}</li>
                    ))}
                  </ul>
                  <Button className="mt-4 w-full justify-center" disabled={!canBuy || pendingSlip} onClick={() => buyPlan(p)}>
                    {isCurrent && active && sub.status !== 'trialing' ? t('bill.currentPlan') : isCurrent && paid ? t('bill.renew') : t('bill.upgrade')}
                  </Button>
                </section>
              );
            })}
          </div>
        )}
        <p className="mt-3 text-xs text-ink-400">{t('bill.note')}</p>
      </div>

      {me.setup && (
        <section className="kh-card flex flex-wrap items-center justify-between gap-4 p-5">
          <div className="max-w-xl">
            <h2 className="flex items-center gap-2 font-bold text-ink-900"><Wrench size={16} /> {t('bill.setup.title')}</h2>
            <p className="text-sm text-ink-600">{t('bill.setup.body')}</p>
            <ul className="mt-2 space-y-1 text-sm text-ink-700">
              {(['bill.setup.business', 'bill.setup.products', 'bill.setup.couriers', 'bill.setup.whatsapp'] as const).map(k => (
                <li key={k} className="flex items-start gap-1.5"><Check size={14} className="mt-0.5 shrink-0 text-emerald-600" />{t(k)}</li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-ink-500">{t('bill.setup.separate')}</p>
          </div>
          <div className="text-right">
            <p className="text-xl font-bold text-ink-900">{formatLKR(me.setup.price_lkr)}</p>
            <p className="mb-2 text-xs text-ink-500">{t('bill.setup.once')}</p>
            {me.setup.paid_at ? (
              <Badge tone="green"><Check size={12} /> {t('bill.setup.paid', { date: formatDate(me.setup.paid_at, t.locale) })}</Badge>
            ) : access?.setup_waived ? (
              <Badge tone="green"><Check size={12} /> {t('bill.setup.waived')}</Badge>
            ) : pendingSetup ? (
              <p className="text-xs text-amber-800">{t('bill.setup.pending')}</p>
            ) : (
              <Button variant="outline" onClick={buySetup}>{t('bill.setup.buy')}</Button>
            )}
          </div>
        </section>
      )}

      {checkout && (
        <Checkout item={checkout} options={options} onClose={() => setCheckout(null)}
          onSubmitted={() => { setCheckout(null); loadPending(); }} />
      )}
    </div>
  );
}

function safeGet(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function safeRemove(key: string) { try { localStorage.removeItem(key); } catch {} }
