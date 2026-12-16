'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, ArrowLeft, Bot, Check, CheckCheck, Clock, Pencil, RotateCcw, Send, User, X } from 'lucide-react';
import { MascotState } from '../../brand/Mascot';
import { Badge, Button, NativeSelect, SearchInput, TextArea, cn } from '../ui';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { apiError } from '../../../lib/cod/session';
import type { WaChatDetail, WaChatSummary, WaMessage, WaNumber } from './types';
import { formatWaNumber, numberName } from './types';

const LIST_POLL_MS = 6_000;
const CHAT_POLL_MS = 4_000;
type Filter = 'all' | 'unread' | 'attention' | 'pending' | 'human';
const FILTERS: Filter[] = ['all', 'unread', 'attention', 'pending', 'human'];

const time = (iso: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
};

/** Polls while the tab is visible. */
function usePoll(fn: () => void, ms: number, deps: unknown[]) {
  useEffect(() => {
    fn();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') fn(); }, ms);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export default function Inbox({ numbers, openChatId, onOpenChat, onChanged, onOpenOrders }: {
  numbers: WaNumber[]; openChatId: number | null; onOpenChat: (id: number | null) => void; onChanged: () => void; onOpenOrders: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  /** 0: every number. */
  const [account, setAccount] = useState(0);
  const [chats, setChats] = useState<WaChatSummary[] | null>(null);
  const multi = numbers.length > 1;
  const nameOf = (accountId: number) => {
    const i = numbers.findIndex(n => n.id === accountId);
    return numberName(numbers[i], t('wa.numbers.unnamed', { n: i + 1 }));
  };

  const loadChats = useCallback(() => {
    api.get<WaChatSummary[]>('/cod/whatsapp/chats', { params: { filter, q, ...(account ? { account } : {}) } }).then(r => setChats(r.data)).catch(() => undefined);
  }, [filter, q, account]);
  usePoll(loadChats, LIST_POLL_MS, [loadChats]);

  const refreshAll = () => { loadChats(); onChanged(); };

  return (
    <div className="grid h-[calc(100dvh-15rem)] min-h-[28rem] grid-cols-1 overflow-hidden rounded-xl border border-ink-200 bg-white md:grid-cols-[20rem_1fr]">
      {/* List: hidden on phones while a chat is open */}
      <aside className={cn('flex min-h-0 flex-col border-ink-200 md:border-r', openChatId && 'hidden md:flex')}>
        <div className="space-y-2 border-b border-ink-100 p-3">
          <SearchInput value={q} onChange={setQ} placeholder={t('wa.search')} />
          {multi && (
            <NativeSelect aria-label={t('wa.numbers.filter')} value={account} onChange={e => setAccount(Number(e.target.value))} className="h-9 w-full text-sm">
              <option value={0}>{t('wa.numbers.all')}</option>
              {numbers.map(n => <option key={n.id} value={n.id}>{nameOf(n.id)}</option>)}
            </NativeSelect>
          )}
          <div className="flex gap-1 overflow-x-auto">
            {FILTERS.map(f => (
              <button key={f} onClick={() => setFilter(f)}
                className={cn('whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold',
                  filter === f ? 'bg-[color:var(--cod-primary)] text-[color:var(--cod-primary-fg)]' : 'bg-ink-100 text-ink-600 hover:bg-ink-200')}>
                {t(`wa.filter.${f}`)}
              </button>
            ))}
          </div>
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {chats === null && <li className="p-4 text-sm text-ink-400">{t('app.loading')}</li>}
          {chats?.length === 0 && (
            <li className="p-6"><MascotState variant="empty" size="sm" title={t('wa.noChats')} description={t('wa.noChatsBody')} /></li>
          )}
          {chats?.map(c => (
            <li key={c.id}>
              <button onClick={() => onOpenChat(c.id)}
                className={cn('flex w-full items-start gap-3 border-b border-ink-100 px-3 py-3 text-left hover:bg-ink-50', openChatId === c.id && 'bg-ink-50')}>
                <span className={cn('mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-bold',
                  c.handler === 'ai' ? 'bg-emerald-100 text-emerald-700' : 'bg-sky-100 text-sky-700')}>
                  {(c.name || '#').slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className={cn('truncate text-sm', c.unread ? 'font-bold text-ink-900' : 'font-semibold text-ink-800')}>{c.name || formatWaNumber(c.wa_id)}</span>
                    <span className="shrink-0 text-2xs text-ink-400">{time(c.last_message_at)}</span>
                  </span>
                  <span className="block truncate text-xs text-ink-500">{c.preview}</span>
                  <span className="mt-1 flex flex-wrap gap-1">
                    {multi && !account && <Badge tone="brand">{nameOf(c.account_id)}</Badge>}
                    {c.needs_attention && <Badge tone="red"><AlertTriangle className="h-3 w-3" />{t('wa.filter.attention')}</Badge>}
                    {c.pending_replies > 0 && <Badge tone="amber">{t('wa.filter.pending')} · {c.pending_replies}</Badge>}
                    {c.handler === 'human' && <Badge><User className="h-3 w-3" />{t('wa.handler.human')}</Badge>}
                    {c.unread > 0 && <Badge tone="green">{c.unread}</Badge>}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </aside>

      <section className={cn('min-h-0', !openChatId && 'hidden md:block')}>
        {openChatId
          ? <ChatThread key={openChatId} chatId={openChatId} numberLabel={multi ? nameOf : undefined} onBack={() => onOpenChat(null)} onChanged={refreshAll} onOpenOrders={onOpenOrders} />
          : <div className="flex h-full items-center justify-center p-6 text-sm text-ink-400">{t('wa.selectChat')}</div>}
      </section>
    </div>
  );
}

function ChatThread({ chatId, numberLabel, onBack, onChanged, onOpenOrders }: {
  chatId: number; numberLabel?: (accountId: number) => string; onBack: () => void; onChanged: () => void; onOpenOrders: () => void;
}) {
  const t = useT();
  const [chat, setChat] = useState<WaChatDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);

  const load = useCallback(() => {
    api.get<WaChatDetail>(`/cod/whatsapp/chats/${chatId}`).then(r => { setChat(r.data); setFailed(false); }).catch(() => setFailed(true));
  }, [chatId]);
  usePoll(load, CHAT_POLL_MS, [load]);

  useEffect(() => {
    const n = chat?.messages.length ?? 0;
    if (n !== lastCount.current) bottom.current?.scrollIntoView({ block: 'end' });
    lastCount.current = n;
  }, [chat?.messages.length]);

  const act = async (fn: () => Promise<unknown>, success?: string) => {
    setBusy(true);
    try {
      await fn();
      if (success) toast.success(success);
      load();
      onChanged();
      return true;
    } catch (err) {
      toast.error(apiError(err, t));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const body = draft.trim();
    if (!body) return;
    if (await act(() => api.post(`/cod/whatsapp/chats/${chatId}/reply`, { body }))) setDraft('');
  };

  if (failed && !chat) return <div className="p-6"><MascotState variant="error" size="sm" title={t('app.loadErrorTitle')} action={<Button onClick={load}>{t('common.retry')}</Button>} /></div>;
  if (!chat) return <div className="p-6 text-sm text-ink-400">{t('app.loading')}</div>;

  const title = chat.name || formatWaNumber(chat.wa_id);
  const delivery = Object.entries(chat.delivery).filter(([, v]) => v);
  const memory = Object.entries(chat.memory);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-ink-100 px-3 py-2.5">
        <Button variant="ghost" size="icon-sm" className="md:hidden" onClick={onBack} aria-label={t('common.back')}><ArrowLeft /></Button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold text-ink-900">{title}</p>
          <p className="truncate text-xs text-ink-500">
            {formatWaNumber(chat.wa_id)}{chat.profile_name && chat.profile_name !== chat.name ? ` · ${chat.profile_name}` : ''}
            {numberLabel ? ` · ${numberLabel(chat.account_id)}` : ''}
          </p>
        </div>
        {chat.handler === 'ai' ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api.post(`/cod/whatsapp/chats/${chatId}/handler`, { handler: 'human' }))}>
            <User /> {t('wa.takeOver')}
          </Button>
        ) : (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api.post(`/cod/whatsapp/chats/${chatId}/handler`, { handler: 'ai' }))}>
            <Bot /> {t('wa.handBack')}
          </Button>
        )}
      </header>

      {chat.needs_attention && (
        <div className="flex items-start gap-2 bg-red-50 px-3 py-2 text-sm text-red-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="flex-1">{chat.attention_reason}</span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => act(() => api.post(`/cod/whatsapp/chats/${chatId}/resolve`))}><Check /> {t('wa.markDone')}</Button>
        </div>
      )}
      {chat.handler === 'human' && <div className="bg-sky-50 px-3 py-2 text-xs text-sky-900">{t('wa.humanBanner')}</div>}
      {chat.open_order_request && (
        <div className="flex items-center justify-between gap-2 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span>{t('wa.openRequest', { id: chat.open_order_request.id })}</span>
          <Button size="sm" variant="outline" onClick={onOpenOrders}>{t('wa.viewRequests')}</Button>
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto bg-[#efeae2] px-3 py-4">
        {chat.messages.map(m => (
          <Bubble key={m.id} m={m} busy={busy} canSend={chat.can_reply}
            onApprove={body => act(() => api.post(`/cod/whatsapp/messages/${m.id}/approve`, body ? { body } : {}))}
            onDiscard={() => act(() => api.post(`/cod/whatsapp/messages/${m.id}/discard`))}
            onRetry={() => act(() => api.post(`/cod/whatsapp/messages/${m.id}/retry`))} />
        ))}
        <div ref={bottom} />
      </div>

      {(chat.cart.length > 0 || delivery.length > 0 || memory.length > 0) && (
        <details className="border-t border-ink-100 px-3 py-2 text-xs text-ink-600">
          <summary className="cursor-pointer font-semibold text-ink-700">
            {[chat.cart.length ? `${t('wa.cart')} (${chat.cart.length})` : '', delivery.length ? t('wa.delivery') : '', memory.length ? t('wa.memory') : ''].filter(Boolean).join(' · ')}
          </summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {delivery.length > 0 && <dl className="space-y-0.5">{delivery.map(([k, v]) => <div key={k}><dt className="inline font-semibold">{k}: </dt><dd className="inline">{v}</dd></div>)}</dl>}
            {memory.length > 0 && <dl className="space-y-0.5">{memory.map(([k, v]) => <div key={k}><dt className="inline font-semibold">{k}: </dt><dd className="inline">{v}</dd></div>)}</dl>}
          </div>
        </details>
      )}

      <footer className="border-t border-ink-100 p-3">
        {chat.can_reply ? (
          <>
            <div className="flex items-end gap-2">
              <TextArea rows={2} value={draft} placeholder={t('wa.replyPlaceholder')} className="min-h-[2.75rem] flex-1 resize-none"
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
              <Button onClick={send} disabled={busy || !draft.trim()} aria-label={t('wa.send')}><Send /></Button>
            </div>
            {chat.handler === 'ai' && <p className="mt-1 text-2xs text-ink-400">{t('wa.replyTakesOver')}</p>}
          </>
        ) : (
          <p className="flex items-center gap-2 text-xs text-ink-500"><Clock className="h-4 w-4 shrink-0" />{t('wa.windowClosed')}</p>
        )}
      </footer>
    </div>
  );
}

function Bubble({ m, busy, canSend, onApprove, onDiscard, onRetry }: {
  m: WaMessage; busy: boolean; canSend: boolean; onApprove: (body?: string) => void; onDiscard: () => void; onRetry: () => void;
}) {
  const t = useT();
  const [editingRaw, setEditing] = useState(false);
  const [text, setText] = useState(m.body ?? '');
  if (m.status === 'discarded') return null;
  const out = m.direction === 'out';
  const pending = m.status === 'pending_approval';
  const editing = editingRaw && pending; // once sent, the bubble shows the sent text again
  const body = m.body || (m.kind !== 'text' ? t('wa.msg.media', { kind: m.kind }) : '');

  return (
    <div className={cn('flex', out ? 'justify-end' : 'justify-start')}>
      <div className={cn('max-w-[85%] rounded-xl px-3 py-2 text-sm shadow-sm sm:max-w-[70%]',
        pending ? 'border-2 border-dashed border-amber-400 bg-amber-50' : out ? 'bg-[#d9fdd3]' : 'bg-white')}>
        {out && (
          <p className="mb-0.5 flex items-center gap-1 text-2xs font-semibold text-ink-500">
            {m.author === 'ai' ? <Bot className="h-3 w-3" /> : <User className="h-3 w-3" />}
            {m.author === 'ai' ? t('wa.author.ai') : t('wa.author.staff')}
            {pending && <span className="text-amber-700">· {t('wa.pendingReply')}</span>}
          </p>
        )}
        {m.kind === 'image' && m.media_url && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={m.media_url} alt="" className="mb-1 max-h-48 rounded-lg object-contain" />
        )}
        {editing ? (
          <TextArea rows={4} value={text} onChange={e => setText(e.target.value)} className="min-w-[16rem]" />
        ) : (
          <p className="whitespace-pre-wrap break-words text-ink-900">{body}</p>
        )}
        <p className="mt-1 flex items-center justify-end gap-1 text-2xs text-ink-400">
          {new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          {out && !pending && <StatusIcon status={m.status} />}
        </p>
        {m.status === 'failed' && (
          <div className="mt-1 flex items-center justify-between gap-2 text-2xs text-red-700">
            <span>{t('wa.msg.failed')}{m.error ? `: ${m.error}` : ''}</span>
            {canSend && <Button size="sm" variant="outline" disabled={busy} onClick={onRetry}><RotateCcw /> {t('wa.retry')}</Button>}
          </div>
        )}
        {pending && (
          <div className="mt-2 flex flex-wrap justify-end gap-1.5">
            {editing ? (
              <>
                <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setText(m.body ?? ''); }}><X /></Button>
                <Button size="sm" disabled={busy || !text.trim() || !canSend} onClick={() => onApprove(text)}><Send /> {t('wa.sendEdited')}</Button>
              </>
            ) : (
              <>
                <Button size="sm" variant="ghost" disabled={busy} onClick={onDiscard}><X /> {t('wa.discard')}</Button>
                {m.kind === 'text' && <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)}><Pencil /> {t('wa.edit')}</Button>}
                <Button size="sm" disabled={busy || !canSend} onClick={() => onApprove()}><Send /> {t('wa.send')}</Button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StatusIcon({ status }: { status: WaMessage['status'] }) {
  const t = useT();
  const label = t(`wa.msg.${status}` as never);
  if (status === 'queued') return <Clock className="h-3 w-3" aria-label={label} />;
  if (status === 'sent') return <Check className="h-3 w-3" aria-label={label} />;
  if (status === 'delivered') return <CheckCheck className="h-3 w-3" aria-label={label} />;
  if (status === 'read') return <CheckCheck className="h-3 w-3 text-sky-500" aria-label={label} />;
  if (status === 'failed') return <AlertTriangle className="h-3 w-3 text-red-600" aria-label={label} />;
  return null;
}
