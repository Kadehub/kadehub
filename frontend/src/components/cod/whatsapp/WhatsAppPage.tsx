'use client';

import { useCallback, useEffect, useState } from 'react';
import { MessageCircle, ShieldCheck, Bot, Clock } from 'lucide-react';
import { MascotState } from '../../brand/Mascot';
import { Badge, Button, PageHeader, cn } from '../ui';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { useCodCan } from '../../../lib/cod/capabilities';
import { formatDate } from '../../../lib/cod/format';
import type { WaOverview } from './types';
import { aiPackagePaused, numberName } from './types';
import Inbox from './Inbox';
import OrderRequests from './OrderRequests';
import WaSettings from './WaSettings';

type Tab = 'chats' | 'orders' | 'settings';
const POLL_MS = 8_000;

/** cod.kadehub.com/whatsapp: the seller's WhatsApp inbox, AI order requests and assistant settings. */
export default function WhatsAppPage() {
  const t = useT();
  const can = useCodCan();
  const canSettings = can('whatsapp_settings');
  const [tab, setTab] = useState<Tab>('chats');
  const [overview, setOverview] = useState<WaOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [openChatId, setOpenChatId] = useState<number | null>(null);
  /** The number open in Settings (null: the first). */
  const [settingsNumber, setSettingsNumber] = useState<number | null>(null);

  // ?tab=orders / ?chat=12 / ?tab=settings&account=3 deep links (read once; no useSearchParams so the page needs no Suspense boundary)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const wanted = q.get('tab');
    if (wanted === 'orders' || (wanted === 'settings' && canSettings)) setTab(wanted);
    const chat = Number(q.get('chat'));
    if (chat > 0) setOpenChatId(chat);
    const account = Number(q.get('account'));
    if (account > 0) setSettingsNumber(account);
  }, [canSettings]);

  const loadOverview = useCallback(async () => {
    try {
      const { data } = await api.get<WaOverview>('/cod/whatsapp/overview');
      setOverview(data);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    loadOverview();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') loadOverview(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [loadOverview]);

  if (failed && !overview) {
    return <MascotState variant="error" title={t('app.loadErrorTitle')} description={t('app.loadErrorBody')} action={<Button onClick={loadOverview}>{t('common.retry')}</Button>} />;
  }
  if (!overview) return <MascotState variant="loading" size="sm" title={t('app.loading')} />;

  const numbers = overview.numbers ?? [];
  const multi = numbers.length > 1;
  const hasShop = numbers.length === 0 || numbers.some(n => n.assistant_type === 'shop');
  const settingsId = numbers.some(n => n.id === settingsNumber) ? settingsNumber! : numbers[0]?.id ?? null;
  const label = (i: number) => numberName(numbers[i], t('wa.numbers.unnamed', { n: i + 1 }));

  const showSetup = !overview.connected && tab !== 'settings';
  const approval = overview.approval;
  const goSettings = canSettings ? <Button onClick={() => setTab('settings')}>{t('wa.goSettings')}</Button> : undefined;
  const withNote = (text: string) => (
    <>
      {approval.note && <span className="mb-1 block font-medium text-ink-800">{t('wa.approval.note', { note: approval.note })}</span>}
      {text}
    </>
  );
  // What to show instead of the inbox until KadeHub has approved the number
  const setup = approval.status === 'pending'
    ? { title: t('wa.approval.pendingTitle'), body: canSettings ? t('wa.approval.pendingBody', { date: formatDate(approval.submitted_at, t.locale) }) : t('wa.approval.pendingStaff'), action: undefined }
    : approval.status === 'rejected'
      ? { title: t('wa.approval.rejectedTitle'), body: withNote(canSettings ? t('wa.approval.rejectedBody') : t('wa.approval.rejectedStaff')), action: goSettings }
      : approval.status === 'suspended'
        ? { title: t('wa.approval.suspendedTitle'), body: withNote(t('wa.approval.suspendedBody')), action: undefined }
        : { title: t('wa.notConnectedTitle'), body: canSettings ? t('wa.notConnectedBody') : t('wa.notConnectedStaff'), action: goSettings };
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'chats', label: t('wa.tab.chats'), count: overview.counts.attention + overview.counts.pending_replies },
    // A class or enquiries number takes no orders
    ...(hasShop || overview.counts.pending_orders ? [{ id: 'orders' as Tab, label: t('wa.tab.orders'), count: overview.counts.pending_orders }] : []),
    ...(canSettings ? [{ id: 'settings' as Tab, label: t('wa.tab.settings') }] : []),
  ];
  const openChat = (id: number) => { setOpenChatId(id); setTab('chats'); };

  return (
    <div className="space-y-4">
      <PageHeader
        title={<span className="inline-flex items-center gap-2"><MessageCircle className="h-5 w-5 text-emerald-600" /> {t('nav.whatsapp')}</span>}
        subtitle={t('wa.subtitle')}
        actions={multi ? (
          <div className="flex flex-wrap items-center gap-2">
            {numbers.map((n, i) => (
              <Badge key={n.id} tone={!n.connected ? (n.approval.status === 'pending' ? 'amber' : 'gray') : aiPackagePaused(n) ? 'red' : n.ai_enabled ? 'green' : 'gray'}>
                {n.connected ? <Bot className="h-3 w-3" /> : <Clock className="h-3 w-3" />}
                {label(i)}
                {' · '}
                {n.connected
                  ? (aiPackagePaused(n) ? t(`wa.pkg.badge.${aiPackagePaused(n)}`) : n.ai_enabled ? t('wa.status.aiOn') : t('wa.status.aiOff'))
                  : n.approval.status === 'none' ? t('wa.set.notConnected')
                  : t(`wa.approval.badge.${n.approval.status === 'approved' ? 'pending' : n.approval.status}`)}
              </Badge>
            ))}
          </div>
        ) : !overview.connected && approval.status !== 'none' ? (
          <Badge tone={approval.status === 'pending' ? 'amber' : 'red'}>
            <Clock className="h-3 w-3" /> {t(`wa.approval.badge.${approval.status === 'approved' ? 'pending' : approval.status}`)}
          </Badge>
        ) : overview.connected ? (
          <div className="flex flex-wrap items-center gap-2">
            {overview.display_phone && <Badge>{overview.display_phone}</Badge>}
            <Badge tone={overview.ai_enabled ? 'green' : 'gray'}>
              <Bot className="h-3 w-3" />
              {overview.ai_enabled ? t('wa.status.aiOn') : t('wa.status.aiOff')}
            </Badge>
            {aiPackagePaused(numbers.find(n => n.connected)) && (
              <Badge tone="red">{t(`wa.pkg.badge.${aiPackagePaused(numbers.find(n => n.connected))}`)}</Badge>
            )}
            {overview.ai_enabled && (
              <Badge tone={overview.reply_mode === 'approve' ? 'amber' : 'brand'}>
                <ShieldCheck className="h-3 w-3" />
                {overview.reply_mode === 'approve' ? t('wa.status.approveMode') : t('wa.status.autoMode')}
              </Badge>
            )}
          </div>
        ) : undefined}
      />

      {overview.ai_enabled && !overview.ai_available && (
        <div role="status" className="rounded-xl bg-amber-50 px-4 py-2.5 text-sm text-amber-900">{t('wa.aiUnavailable')}</div>
      )}

      <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-ink-200">
        {tabs.map(x => (
          <button key={x.id} role="tab" aria-selected={tab === x.id} onClick={() => setTab(x.id)}
            className={cn('-mb-px inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2 text-sm font-semibold transition-colors',
              tab === x.id ? 'border-[color:var(--cod-primary)] text-ink-900' : 'border-transparent text-ink-500 hover:text-ink-800')}>
            {x.label}
            {!!x.count && <span className="rounded-full bg-red-600 px-1.5 text-2xs font-bold leading-4 text-white">{x.count}</span>}
          </button>
        ))}
      </div>

      {showSetup ? (
        <MascotState variant="empty" title={setup.title} description={setup.body} action={setup.action} />
      ) : tab === 'chats' ? (
        <Inbox numbers={numbers} openChatId={openChatId} onOpenChat={setOpenChatId} onChanged={loadOverview} onOpenOrders={() => setTab('orders')} />
      ) : tab === 'orders' ? (
        <OrderRequests onOpenChat={openChat} onChanged={loadOverview} />
      ) : (
        <WaSettings key={settingsId ?? 'first'} accountId={settingsId} numbers={numbers} maxNumbers={overview.max_numbers ?? 1}
          onSelect={setSettingsNumber} onChanged={loadOverview} />
      )}
    </div>
  );
}
