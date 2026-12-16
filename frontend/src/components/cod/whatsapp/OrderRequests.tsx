'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { AlertTriangle, Check, ExternalLink, MessageCircle, X } from 'lucide-react';
import { MascotState } from '../../brand/Mascot';
import { codHref } from '../bits';
import { Badge, Button, Card, Dialog, Field, TextArea, cn } from '../ui';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { useCodCan } from '../../../lib/cod/capabilities';
import { apiError } from '../../../lib/cod/session';
import { formatDate, formatLKR } from '../../../lib/cod/format';
import type { WaOrderRequest } from './types';
import { formatWaNumber } from './types';

const POLL_MS = 8_000;
const TONE: Record<WaOrderRequest['status'], 'amber' | 'gray' | 'red' | 'green'> = {
  awaiting_staff: 'amber', creating: 'gray', failed: 'red', order_created: 'green', rejected: 'gray',
};

/** Orders the AI collected on WhatsApp. Approving one creates a real pending COD order. */
export default function OrderRequests({ onOpenChat, onChanged }: { onOpenChat: (chatId: number) => void; onChanged: () => void }) {
  const t = useT();
  const can = useCodCan();
  const canApprove = can('orders_create');
  const [status, setStatus] = useState<'open' | 'done'>('open');
  const [rows, setRows] = useState<WaOrderRequest[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [rejecting, setRejecting] = useState<WaOrderRequest | null>(null);
  const [reason, setReason] = useState('');

  const load = useCallback(() => {
    api.get<WaOrderRequest[]>('/cod/whatsapp/orders', { params: { status } })
      .then(r => { setRows(r.data); setFailed(false); })
      .catch(() => setFailed(true));
  }, [status]);

  useEffect(() => {
    setRows(null);
    load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const approve = async (r: WaOrderRequest) => {
    setBusyId(r.id);
    try {
      const { data } = await api.post<{ order_id: number; invoice_number: string }>(`/cod/whatsapp/orders/${r.id}/approve`);
      toast.success(t('wa.orders.approved', { invoice: data.invoice_number }));
    } catch (err) {
      toast.error(apiError(err, t));
    } finally {
      setBusyId(null);
      load();
      onChanged();
    }
  };

  const reject = async () => {
    if (!rejecting || !reason.trim()) return;
    setBusyId(rejecting.id);
    try {
      await api.post(`/cod/whatsapp/orders/${rejecting.id}/reject`, { reason: reason.trim() });
      setRejecting(null);
      setReason('');
    } catch (err) {
      toast.error(apiError(err, t));
    } finally {
      setBusyId(null);
      load();
      onChanged();
    }
  };

  return (
    <div className="space-y-3">
      <div className="inline-flex rounded-lg bg-ink-100 p-0.5">
        {(['open', 'done'] as const).map(s => (
          <button key={s} onClick={() => setStatus(s)}
            className={cn('rounded-md px-3 py-1.5 text-sm font-semibold', status === s ? 'bg-white text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-800')}>
            {t(`wa.orders.${s}`)}
          </button>
        ))}
      </div>

      {failed && !rows && <MascotState variant="error" size="sm" title={t('app.loadErrorTitle')} action={<Button onClick={load}>{t('common.retry')}</Button>} />}
      {!failed && !rows && <MascotState variant="loading" size="sm" title={t('app.loading')} />}
      {rows?.length === 0 && <MascotState variant="empty" title={t('wa.orders.empty')} description={t('wa.orders.emptyBody')} />}

      <div className="grid gap-3 lg:grid-cols-2">
        {rows?.map(r => {
          const open = r.status === 'awaiting_staff' || r.status === 'failed';
          const d = r.delivery;
          return (
            <Card key={r.id}
              title={<span className="flex items-center gap-2">{t('wa.orders.request', { id: r.id })}<Badge tone={TONE[r.status]}>{t(`wa.orders.status.${r.status}`)}</Badge></span>}
              action={<span className="text-xs text-ink-400">{formatDate(r.created_at, t.locale)}</span>}>
              <div className="space-y-3 text-sm">
                <div>
                  <p className="font-semibold text-ink-900">{d.name || r.customer.name || formatWaNumber(r.customer.wa_id)}</p>
                  <p className="text-ink-600">{[d.address, d.city].filter(Boolean).join(', ')}</p>
                  <p className="text-ink-500">{d.phone || formatWaNumber(r.customer.wa_id)}</p>
                  {d.notes && <p className="mt-1 text-xs italic text-ink-500">{d.notes}</p>}
                </div>

                <table className="w-full text-sm">
                  <tbody>
                    {r.lines.map(l => (
                      <tr key={l.item_id} className="border-b border-ink-100 last:border-0">
                        <td className="py-1.5 pr-2">
                          <span className="text-ink-900">{l.name}</span>
                          {l.sku && <span className="ml-1 text-xs text-ink-400">{l.sku}</span>}
                        </td>
                        <td className="whitespace-nowrap py-1.5 text-right text-ink-500">{l.quantity} × {formatLKR(l.unit_price)}</td>
                        <td className="whitespace-nowrap py-1.5 pl-3 text-right font-medium text-ink-900">{formatLKR(l.line_total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <dl className="space-y-0.5 text-right">
                  <div className="text-ink-500"><dt className="inline">{t('wa.orders.subtotal')}: </dt><dd className="inline">{formatLKR(r.subtotal)}</dd></div>
                  <div className="text-ink-500"><dt className="inline">{t('wa.orders.deliveryCharge')}: </dt><dd className="inline">{formatLKR(r.delivery_charge)}</dd></div>
                  <div className="font-bold text-ink-900"><dt className="inline">{t('wa.orders.total')}: </dt><dd className="inline">{formatLKR(r.total)}</dd></div>
                </dl>

                {r.status === 'failed' && r.failure_reason && (
                  <p className="flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{t('wa.orders.failedReason', { reason: r.failure_reason })}
                  </p>
                )}
                {r.status === 'rejected' && r.reject_reason && <p className="text-xs text-ink-500">{r.reject_reason}</p>}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <Button size="sm" variant="ghost" onClick={() => onOpenChat(r.chat_id)}><MessageCircle /> {t('wa.orders.openChat')}</Button>
                  {r.cod_order_id && (
                    <Link href={codHref(`/orders/${r.cod_order_id}`)} className="inline-flex items-center gap-1 text-sm font-semibold text-[color:var(--cod-primary)] hover:underline">
                      {r.invoice_number ?? t('wa.orders.viewOrder')} <ExternalLink className="h-3.5 w-3.5" />
                    </Link>
                  )}
                  {open && canApprove && (
                    <>
                      <Button size="sm" variant="outline" disabled={busyId === r.id} onClick={() => { setRejecting(r); setReason(''); }}><X /> {t('wa.orders.reject')}</Button>
                      <Button size="sm" disabled={busyId === r.id} onClick={() => approve(r)} title={t('wa.orders.approveHint')}><Check /> {t('wa.orders.approve')}</Button>
                    </>
                  )}
                </div>
                {open && canApprove && <p className="text-right text-2xs text-ink-400">{t('wa.orders.approveHint')}</p>}
              </div>
            </Card>
          );
        })}
      </div>

      <Dialog open={!!rejecting} onClose={() => setRejecting(null)} title={t('wa.orders.rejectTitle')}>
        <div className="space-y-4">
          <Field label={t('wa.orders.rejectReason')} htmlFor="wa-reject-reason" hint={t('wa.orders.rejectHint')}>
            <TextArea id="wa-reject-reason" rows={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setRejecting(null)}>{t('common.cancel')}</Button>
            <Button variant="danger" disabled={!reason.trim() || busyId !== null} onClick={reject}>{t('wa.orders.reject')}</Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
