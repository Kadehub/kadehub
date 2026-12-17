'use client';

import { useEffect, useState } from 'react';
import { Check, Sparkles, Wrench } from 'lucide-react';
import { Badge, Button, Card, cn } from '../ui';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { formatDate, formatLKR } from '../../../lib/cod/format';
import { Checkout, CheckoutItem, PaymentOptions, isWaPackageSlug } from '../Checkout';
import type { WaAiPackageState, WaPeriod } from './types';

/** Meter colour: amber from 90% used, red when nothing is left. */
function meterTone(p: WaPeriod) {
  if (p.left <= 0) return 'bg-red-500';
  if (p.used >= p.limit * 0.9) return 'bg-amber-500';
  return 'bg-[color:var(--cod-primary)]';
}

/**
 * One WhatsApp number's AI package: replies used this month, what is paid for next, and buying a package, extra replies
 * or the done-for-you setup through the COD checkout. Prices are per number per month; one AI reply is one answer the
 * assistant writes, and customer messages and staff replies are free.
 */
export default function AiPackageCard({ accountId, state, live, onPaid }: {
  accountId: number; state: WaAiPackageState; live: boolean; onPaid: () => void;
}) {
  const t = useT();
  const [options, setOptions] = useState<PaymentOptions | null>(null);
  const [pendingSlip, setPendingSlip] = useState(false);
  const [checkout, setCheckout] = useState<CheckoutItem | null>(null);

  const loadPending = () =>
    api.get<{ status: string; package?: { slug?: string } | null }[]>('/billing/bank-transfer/mine')
      .then(r => setPendingSlip(r.data.some(x => x.status === 'pending' && isWaPackageSlug(x.package?.slug)))).catch(() => {});
  useEffect(() => {
    api.get<PaymentOptions>('/billing/payment-options').then(r => setOptions(r.data)).catch(() => {});
    loadPending();
  }, []);

  const { current, upcoming, offers } = state;
  const paid = current && current.source !== 'trial' ? current : null;
  const currentReplies = paid ? offers.plans.find(p => p.slug === paid.plan_slug)?.replies ?? 0 : 0;
  const buy = (item: Omit<CheckoutItem, 'cycle' | 'recurring'>, recurring = true) => setCheckout({ ...item, cycle: 'monthly', recurring });

  return (
    <Card className="xl:col-span-2"
      title={<span className="inline-flex items-center gap-2"><Sparkles className="h-4 w-4 text-amber-500" /> {t('wa.pkg.title')}</span>}
      action={current ? <Badge tone={current.left <= 0 ? 'red' : current.source === 'trial' ? 'amber' : 'green'}>{current.source === 'trial' ? t('wa.pkg.trial') : current.name}</Badge> : undefined}>
      <div className="space-y-4">
        {current ? (
          <div className="space-y-1.5">
            <p className="text-sm text-ink-800">{t('wa.pkg.used', { used: current.used, limit: current.limit })}</p>
            <div className="h-2 overflow-hidden rounded-full bg-ink-100" role="progressbar" aria-label={t('wa.pkg.title')}
              aria-valuemin={0} aria-valuemax={current.limit} aria-valuenow={Math.min(current.used, current.limit)}>
              <div className={cn('h-full rounded-full', meterTone(current))} style={{ width: `${Math.min(100, (current.used / Math.max(1, current.limit)) * 100)}%` }} />
            </div>
            <p className="text-xs text-ink-500">
              {t(current.source === 'trial' ? 'wa.pkg.trialEnds' : 'wa.pkg.ends', { date: formatDate(current.ends_at, t.locale) })}
              {current.extra > 0 && ` · ${t('wa.pkg.extraIncluded', { replies: current.extra })}`}
            </p>
            {current.left <= 0 && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-900">{t('wa.pkg.usedUp')}</p>}
          </div>
        ) : (
          <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <p className="font-semibold">{live ? t('wa.pkg.noneTitle') : t('wa.pkg.notLiveTitle')}</p>
            <p>{live ? t('wa.pkg.noneBody')
              : state.setup_months_waiting > 0 ? t('wa.pkg.setupWaiting')
              : !state.trial_used && offers.trial.replies > 0 ? t('wa.pkg.trialOnApproval', { replies: offers.trial.replies, days: offers.trial.days })
              : t('wa.pkg.notLiveBody')}</p>
          </div>
        )}
        {upcoming.map(u => (
          <p key={u.id} className="text-xs text-ink-500">{t('wa.pkg.next', { name: u.name, date: formatDate(u.starts_at, t.locale) })}</p>
        ))}
        {pendingSlip && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{t('pay.pendingSlip')}</p>}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {offers.plans.map(p => {
            const isCurrent = paid?.plan_slug === p.slug;
            const label = !paid ? t('wa.pkg.choose') : isCurrent ? t('wa.pkg.renew') : p.replies > currentReplies ? t('wa.pkg.upgrade') : t('wa.pkg.switch');
            return (
              <section key={p.slug} className={cn('flex flex-col rounded-xl border border-ink-200 p-4', isCurrent && 'ring-2 ring-[color:var(--cod-primary)]')}>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-bold text-ink-900">{t(`wa.pkg.plan.${p.key}`)}</h3>
                  {isCurrent && <Badge tone="brand">{t('bill.current')}</Badge>}
                </div>
                <p className="mt-2 text-xl font-bold text-ink-900">{formatLKR(p.price_lkr)}<span className="text-xs font-normal text-ink-500">{t('bill.perMonth')}</span></p>
                <p className="mt-1 flex-1 text-sm text-ink-600">{t('wa.pkg.replies', { replies: p.replies.toLocaleString() })}</p>
                <Button size="sm" className="mt-3 w-full justify-center" disabled={!live || p.package_id === null || pendingSlip}
                  onClick={() => buy({ package_id: p.package_id!, title: t('wa.pkg.buyTitle', { plan: t(`wa.pkg.plan.${p.key}`) }), amount: p.price_lkr, wa_account_id: accountId })}>
                  {label}
                </Button>
              </section>
            );
          })}
        </div>
        <p className="text-xs text-ink-500">{t('wa.pkg.howCounted')}</p>

        {paid && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ink-200 p-4">
            <div>
              <p className="font-semibold text-ink-900">{t('wa.pkg.topupTitle', { replies: offers.topup.replies.toLocaleString() })}</p>
              <p className="text-sm text-ink-500">{t('wa.pkg.topupBody', { price: formatLKR(offers.topup.price_lkr), date: formatDate(paid.ends_at, t.locale) })}</p>
            </div>
            <Button variant="outline" disabled={offers.topup.package_id === null || pendingSlip}
              onClick={() => buy({ package_id: offers.topup.package_id!, title: t('wa.pkg.topupTitle', { replies: offers.topup.replies.toLocaleString() }), amount: offers.topup.price_lkr, wa_account_id: accountId }, false)}>
              {t('wa.pkg.topupBuy')}
            </Button>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-ink-50 p-4">
          <div className="max-w-xl">
            <p className="flex items-center gap-1.5 font-semibold text-ink-900"><Wrench className="h-4 w-4" /> {t('wa.pkg.setupTitle')}</p>
            <p className="text-sm text-ink-600">{t('wa.pkg.setupBody', { numbers: offers.setup.numbers })}</p>
            <ul className="mt-1.5 space-y-1 text-sm text-ink-700">
              {(['wa.pkg.setup.connect', 'wa.pkg.setup.notes', 'wa.pkg.setup.month'] as const).map(k => (
                <li key={k} className="flex items-start gap-1.5"><Check size={14} className="mt-0.5 shrink-0 text-emerald-600" />{t(k, { numbers: offers.setup.numbers })}</li>
              ))}
            </ul>
          </div>
          <div className="text-right">
            <p className="text-xl font-bold text-ink-900">{formatLKR(offers.setup.price_lkr)}</p>
            <p className="mb-2 text-xs text-ink-500">{t('wa.pkg.setupOnce')}</p>
            <Button variant="outline" disabled={offers.setup.package_id === null || pendingSlip}
              onClick={() => buy({ package_id: offers.setup.package_id!, title: t('wa.pkg.setupTitle'), amount: offers.setup.price_lkr }, false)}>
              {t('wa.pkg.setupBuy')}
            </Button>
          </div>
        </div>
        <p className="text-xs text-ink-400">{t('wa.pkg.metaNote')}</p>
      </div>

      {checkout && (
        <Checkout item={checkout} options={options} onClose={() => setCheckout(null)}
          onSubmitted={() => { setCheckout(null); loadPending(); onPaid(); }} />
      )}
    </Card>
  );
}
