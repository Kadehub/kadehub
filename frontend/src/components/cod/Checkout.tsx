'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Button, Dialog, Field, TextInput, cn } from './ui';
import api from '../../lib/api';
import { useT } from '../../lib/cod/i18n/client';
import { formatLKR } from '../../lib/cod/format';
import { apiError } from '../../lib/cod/session';

export interface PaymentOptions {
  bank: { bank_name: string; account_name: string; account_number: string; branch: string; instructions: string };
  onepay_enabled: boolean;
}
export type Cycle = 'monthly' | 'yearly';
/** What the checkout sells: a plan, a one-off top-up, or a WhatsApp AI package for one number (wa_account_id). */
export interface CheckoutItem { package_id: number; title: string; amount: number; cycle: Cycle; recurring: boolean; wa_account_id?: number }
/** OnePay returns to the COD billing page, so the reference is kept here and verified on the next visit. */
export const ONEPAY_REF_KEY = 'cod_onepay_ref';

/** WhatsApp AI packages are checked out on their own: a slip for one doesn't hold up a COD plan, or the other way round. */
export const isWaPackageSlug = (slug: string | null | undefined) => !!slug && slug.startsWith('wa-ai-');

/** Pay for a COD package (plan, top-up or WhatsApp AI package) with the platform's bank-transfer slip flow or OnePay. */
export function Checkout({ item, options, onClose, onSubmitted }: {
  item: CheckoutItem; options: PaymentOptions | null; onClose: () => void; onSubmitted: () => void;
}) {
  const t = useT();
  const [method, setMethod] = useState<'bank' | 'onepay'>('bank');
  const [depositor, setDepositor] = useState('');
  const [reference, setReference] = useState('');
  const [slip, setSlip] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { amount, cycle } = item;
  const bank = options?.bank;

  async function submitSlip(e: React.FormEvent) {
    e.preventDefault();
    if (depositor.trim().length < 2) { setError(t('pay.depositorRequired')); return; }
    if (!slip) { setError(t('pay.slipRequired')); return; }
    setBusy(true);
    setError(undefined);
    try {
      const fd = new FormData();
      fd.append('type', 'subscription');
      fd.append('package_id', String(item.package_id));
      fd.append('billing_cycle', cycle);
      fd.append('depositor_name', depositor.trim());
      if (reference.trim()) fd.append('slip_reference', reference.trim());
      fd.append('notes', item.wa_account_id ? 'KadeHub COD WhatsApp AI' : 'KadeHub COD');
      if (item.wa_account_id) fd.append('wa_account_id', String(item.wa_account_id));
      fd.append('slip', slip);
      await api.post('/billing/subscribe/bank-transfer', fd, { timeout: 60000 });
      toast.success(t('pay.slipSubmitted'));
      onSubmitted();
    } catch (err) {
      setError(apiError(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function payOnline() {
    setBusy(true);
    setError(undefined);
    try {
      const { data } = await api.post<{ payment_url: string; reference: string }>('/billing/onepay/initiate', {
        package_id: item.package_id, billing_cycle: cycle, ...(item.wa_account_id ? { wa_account_id: item.wa_account_id } : {}),
      });
      try { localStorage.setItem(ONEPAY_REF_KEY, data.reference); } catch {}
      window.location.assign(data.payment_url);
    } catch (err) {
      setError(apiError(err, t));
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={() => !busy && onClose()} title={item.title}>
      <div className="space-y-4">
        <div className="flex items-center justify-between rounded-xl border border-ink-200 bg-ink-50 px-4 py-3">
          <span className="text-sm text-ink-500">{t('pay.amount')}</span>
          <span className="text-lg font-bold text-ink-900">{formatLKR(amount)}{item.recurring && <span className="text-xs font-normal text-ink-500">{t(cycle === 'yearly' ? 'bill.perYear' : 'bill.perMonth')}</span>}</span>
        </div>

        {options?.onepay_enabled && (
          <div>
            <p className="mb-1.5 text-sm font-medium text-ink-700">{t('pay.method')}</p>
            <div className="grid grid-cols-2 gap-2">
              {(['bank', 'onepay'] as const).map(m => (
                <button key={m} type="button" onClick={() => setMethod(m)} aria-pressed={method === m}
                  className={cn('rounded-xl border px-3 py-2 text-sm font-semibold', method === m ? 'border-[color:var(--cod-primary)] ring-1 ring-[color:var(--cod-primary)]' : 'border-ink-200')}>
                  {t(m === 'bank' ? 'pay.bank' : 'pay.onepay')}
                </button>
              ))}
            </div>
          </div>
        )}

        {method === 'onepay' ? (
          <div className="space-y-3">
            <p className="text-sm text-ink-500">{t('pay.onepayHelp')}</p>
            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            <div className="flex justify-end"><Button onClick={payOnline} disabled={busy}>{busy ? t('pay.redirecting') : t('pay.goToOnepay')}</Button></div>
          </div>
        ) : (
          <form onSubmit={submitSlip} className="space-y-3">
            <p className="text-sm text-ink-500">{t('pay.bankHelp')}</p>
            {bank && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border border-ink-200 p-3 text-sm">
                <dt className="col-span-2 mb-1 text-xs font-semibold uppercase tracking-wide text-ink-400">{t('pay.bankDetails')}</dt>
                <dt className="text-ink-500">{t('pay.bankName')}</dt><dd className="font-medium">{bank.bank_name}</dd>
                <dt className="text-ink-500">{t('pay.accountName')}</dt><dd className="font-medium">{bank.account_name}</dd>
                <dt className="text-ink-500">{t('pay.accountNumber')}</dt><dd className="font-mono font-medium">{bank.account_number}</dd>
                <dt className="text-ink-500">{t('pay.branch')}</dt><dd className="font-medium">{bank.branch}</dd>
              </dl>
            )}
            <Field label={t('pay.depositor')} htmlFor="depositor"><TextInput id="depositor" value={depositor} onChange={e => setDepositor(e.target.value)} required /></Field>
            <Field label={t('pay.reference')} htmlFor="slip-ref"><TextInput id="slip-ref" value={reference} onChange={e => setReference(e.target.value)} /></Field>
            <Field label={t('pay.slip')} htmlFor="slip">
              <TextInput id="slip" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={e => setSlip(e.target.files?.[0] ?? null)} />
            </Field>
            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            <div className="flex justify-end"><Button type="submit" disabled={busy}>{busy ? t('pay.submitting') : t('pay.submitSlip')}</Button></div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
