'use client';

import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle2, Clock, Copy, Download, Link2Off, PauseCircle, PlugZap, Plus, Trash2, XCircle } from 'lucide-react';
import { MascotState } from '../../brand/Mascot';
import { Button, Card, Dialog, btnClass, Field, NativeSelect, TextArea, TextInput, Toggle } from '../ui';
import api from '../../../lib/api';
import { useT } from '../../../lib/cod/i18n/client';
import { apiError } from '../../../lib/cod/session';
import { formatDate } from '../../../lib/cod/format';
import type { WaAssistantType, WaNumber, WaSettingsView } from './types';
import { numberName } from './types';
import AiPackageCard from './AiPackageCard';

type Ai = WaSettingsView['ai'];
const LANGS = ['si', 'en', 'ta'] as const;
const TYPES: WaAssistantType[] = ['shop', 'enquiries'];
/** Step-by-step guide to getting the Meta values below (served from public/guides). */
const SETUP_GUIDE_PDF = '/guides/whatsapp-setup-guide.pdf';

function TypeChoice({ name, value, onChange }: { name: string; value: WaAssistantType; onChange: (v: WaAssistantType) => void }) {
  const t = useT();
  return (
    <fieldset className="space-y-1.5">
      <legend className="mb-1 text-sm font-medium text-ink-700">{t('wa.numbers.type')}</legend>
      {TYPES.map(x => (
        <label key={x} className="flex items-center gap-2 text-sm text-ink-800">
          <input type="radio" name={name} checked={value === x} onChange={() => onChange(x)} />
          {t(`wa.numbers.type.${x}`)}
        </label>
      ))}
    </fieldset>
  );
}

function CopyField({ id, label, value }: { id: string; label: string; value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked: the text is still selectable */ }
  };
  return (
    <Field label={label} htmlFor={id}>
      <div className="flex gap-2">
        <TextInput id={id} readOnly value={value} onFocus={e => e.currentTarget.select()} className="font-mono text-xs" />
        <Button type="button" variant="outline" onClick={copy} aria-label={t('wa.set.copy')}>
          {copied ? <CheckCircle2 /> : <Copy />} <span className="hidden sm:inline">{copied ? t('wa.set.copied') : t('wa.set.copy')}</span>
        </Button>
      </div>
    </Field>
  );
}

/**
 * Owner-only: the business's WhatsApp numbers (each its own assistant and KadeHub approval), and for the selected one,
 * connecting the seller's own WhatsApp Business number and tuning its assistant.
 */
export default function WaSettings({ accountId, numbers, maxNumbers, onSelect, onChanged }: {
  /** The number shown; null before the first one exists (the server creates it). */
  accountId: number | null; numbers: WaNumber[]; maxNumbers: number; onSelect: (id: number) => void; onChanged: () => void;
}) {
  const t = useT();
  const [view, setView] = useState<WaSettingsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [ai, setAi] = useState<Ai | null>(null);
  const [num, setNum] = useState<{ label: string; assistant_type: WaAssistantType }>({ label: '', assistant_type: 'shop' });
  const [adding, setAdding] = useState<{ label: string; assistant_type: WaAssistantType } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const params = accountId ? { params: { account: accountId } } : {};
  const [conn, setConn] = useState({ phone_number_id: '', waba_id: '', access_token: '', app_secret: '' });
  const [connecting, setConnecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const apply = (v: WaSettingsView) => {
    setView(v);
    setAi(v.ai);
    setNum({ label: v.number?.label ?? '', assistant_type: v.number?.assistant_type ?? 'shop' });
    setConn({ phone_number_id: v.connection.phone_number_id ?? '', waba_id: v.connection.waba_id ?? '', access_token: '', app_secret: '' });
  };

  const load = useCallback(() => {
    api.get<WaSettingsView>('/cod/whatsapp/settings', accountId ? { params: { account: accountId } } : {})
      .then(r => { apply(r.data); setFailed(false); }).catch(() => setFailed(true));
  }, [accountId]);
  useEffect(load, [load]);

  if (failed && !view) return <MascotState variant="error" size="sm" title={t('app.loadErrorTitle')} action={<Button onClick={load}>{t('common.retry')}</Button>} />;
  if (!view || !ai) return <MascotState variant="loading" size="sm" title={t('app.loading')} />;

  const c = view.connection;
  const ap = c.approval;
  const locked = ap.status === 'suspended';
  const set = <K extends keyof Ai>(k: K, v: Ai[K]) => setAi({ ...ai, [k]: v });

  const connect = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnecting(true);
    try {
      const { data } = await api.post<WaSettingsView>('/cod/whatsapp/connect', conn, params);
      apply(data);
      toast.success(data.connection.approval.status === 'pending' ? t('wa.set.sentForApproval') : t('wa.set.connectedOk'));
      onChanged();
    } catch (err) {
      toast.error(apiError(err, t));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    setConfirmDisconnect(false);
    try {
      await api.post('/cod/whatsapp/disconnect', undefined, params);
      load();
      onChanged();
    } catch (err) {
      toast.error(apiError(err, t));
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await api.put<WaSettingsView>('/cod/whatsapp/settings', {
        label: num.label, assistant_type: num.assistant_type,
        ai_enabled: ai.ai_enabled, reply_mode: ai.reply_mode, business_notes: ai.business_notes, ai_instructions: ai.ai_instructions,
        languages: ai.languages, first_language: ai.first_language, delivery_charge: Number(ai.delivery_charge) || 0,
      }, params);
      apply(data);
      toast.success(t('wa.set.saved'));
      onChanged();
    } catch (err) {
      toast.error(apiError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const addNumber = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adding) return;
    setSaving(true);
    try {
      const { data } = await api.post<WaSettingsView>('/cod/whatsapp/numbers', { label: adding.label.trim(), assistant_type: adding.assistant_type });
      setAdding(null);
      onChanged();
      onSelect(data.number.id);
    } catch (err) {
      toast.error(apiError(err, t));
    } finally {
      setSaving(false);
    }
  };

  const removeNumber = async () => {
    setConfirmRemove(false);
    try {
      await api.delete(`/cod/whatsapp/numbers/${view.number.id}`);
      toast.success(t('wa.numbers.removed'));
      const next = numbers.find(n => n.id !== view.number.id);
      onChanged();
      if (next) onSelect(next.id);
    } catch (err) {
      toast.error(apiError(err, t));
    }
  };

  const toggleLang = (l: string) => {
    const next = ai.languages.includes(l) ? ai.languages.filter(x => x !== l) : [...ai.languages, l];
    if (!next.length) return;
    setAi({ ...ai, languages: next, first_language: next.includes(ai.first_language) ? ai.first_language : next[0] });
  };

  const enquiries = num.assistant_type === 'enquiries';
  const canRemove = numbers.length > 1 && (ap.status === 'none' || ap.status === 'rejected');

  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card title={t('wa.numbers.title')} className="xl:col-span-2"
        action={numbers.length < maxNumbers
          ? <Button size="sm" variant="outline" onClick={() => setAdding({ label: '', assistant_type: 'enquiries' })}><Plus /> {t('wa.numbers.add')}</Button>
          : <span className="text-xs text-ink-500">{t('wa.numbers.max', { count: maxNumbers })}</span>}>
        <div className="space-y-3">
          <p className="text-sm text-ink-600">{t('wa.numbers.hint')}</p>
          <div role="tablist" aria-label={t('wa.numbers.title')} className="flex flex-wrap gap-2">
            {numbers.map((n, i) => (
              <button key={n.id} role="tab" aria-selected={n.id === view.number.id} onClick={() => onSelect(n.id)}
                className={`rounded-full px-3 py-1.5 text-sm font-semibold ${n.id === view.number.id
                  ? 'bg-[color:var(--cod-primary)] text-[color:var(--cod-primary-fg)]' : 'bg-ink-100 text-ink-700 hover:bg-ink-200'}`}>
                {numberName(n, t('wa.numbers.unnamed', { n: i + 1 }))}
                <span className="ml-1.5 text-xs font-normal opacity-80">{t(`wa.numbers.typeShort.${n.assistant_type}`)}</span>
              </button>
            ))}
          </div>
          {canRemove && (
            <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(true)}><Trash2 /> {t('wa.numbers.remove')}</Button>
          )}
        </div>
      </Card>

      {view.ai_package && (
        <AiPackageCard accountId={view.number.id} state={view.ai_package} live={c.connected} onPaid={() => { load(); onChanged(); }} />
      )}

      <Card title={t('wa.set.connection')}
        action={c.connected
          ? <span className="inline-flex items-center gap-1 text-sm font-semibold text-emerald-700"><CheckCircle2 className="h-4 w-4" />{t('wa.set.connectedAs', { phone: c.display_phone || c.phone_number_id || '' })}</span>
          : ap.status === 'pending' ? <span className="inline-flex items-center gap-1 text-sm font-semibold text-amber-700"><Clock className="h-4 w-4" />{t('wa.approval.badge.pending')}</span>
          : ap.status === 'rejected' ? <span className="inline-flex items-center gap-1 text-sm font-semibold text-red-700"><XCircle className="h-4 w-4" />{t('wa.approval.badge.rejected')}</span>
          : ap.status === 'suspended' ? <span className="inline-flex items-center gap-1 text-sm font-semibold text-ink-700"><PauseCircle className="h-4 w-4" />{t('wa.approval.badge.suspended')}</span>
          : <span className="text-sm text-ink-500">{t('wa.set.notConnected')}</span>}>
        <form onSubmit={connect} className="space-y-4">
          {ap.status === 'pending' && (
            <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <p className="font-semibold">{t('wa.approval.pendingTitle')}</p>
              <p>{t('wa.approval.pendingBody', { date: formatDate(ap.submitted_at, t.locale) })}</p>
            </div>
          )}
          {(ap.status === 'rejected' || ap.status === 'suspended') && (
            <div role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-900">
              <p className="font-semibold">{ap.status === 'rejected' ? t('wa.approval.rejectedTitle') : t('wa.approval.suspendedTitle')}</p>
              {ap.note && <p>{t('wa.approval.note', { note: ap.note })}</p>}
              <p>{ap.status === 'rejected' ? t('wa.approval.rejectedBody') : t('wa.approval.suspendedBody')}</p>
            </div>
          )}
          {c.last_error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{c.last_error}</p>}
          <p className="text-sm text-ink-600">{t('wa.set.howTo')}</p>
          <a href={SETUP_GUIDE_PDF} download className={btnClass('outline', 'sm')}>
            <Download /> {t('wa.set.guide')}
          </a>
          {!c.connected && <p className="text-sm text-ink-600">{t('wa.set.approvalHint')}</p>}
          <CopyField id="wa-callback" label={t('wa.set.callbackUrl')} value={c.webhook_url} />
          <CopyField id="wa-verify" label={t('wa.set.verifyToken')} value={c.verify_token} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('wa.set.phoneNumberId')} htmlFor="wa-phone-id">
              <TextInput id="wa-phone-id" inputMode="numeric" required pattern="\d{5,30}" value={conn.phone_number_id}
                onChange={e => setConn({ ...conn, phone_number_id: e.target.value.trim() })} />
            </Field>
            <Field label={t('wa.set.wabaId')} htmlFor="wa-waba-id">
              <TextInput id="wa-waba-id" inputMode="numeric" required pattern="\d{5,30}" value={conn.waba_id}
                onChange={e => setConn({ ...conn, waba_id: e.target.value.trim() })} />
            </Field>
          </div>
          <Field label={t('wa.set.accessToken')} htmlFor="wa-token" hint={c.has_token ? t('wa.set.keepSaved') : undefined}>
            <TextInput id="wa-token" type="password" autoComplete="off" required={!c.has_token} value={conn.access_token}
              onChange={e => setConn({ ...conn, access_token: e.target.value })} />
          </Field>
          <Field label={t('wa.set.appSecret')} htmlFor="wa-secret" hint={c.has_app_secret ? t('wa.set.keepSaved') : undefined}>
            <TextInput id="wa-secret" type="password" autoComplete="off" required={!c.has_app_secret} value={conn.app_secret}
              onChange={e => setConn({ ...conn, app_secret: e.target.value })} />
          </Field>
          <div className="flex flex-wrap justify-between gap-2">
            {c.phone_number_id
              ? <Button type="button" variant="ghost" onClick={() => setConfirmDisconnect(true)}><Link2Off /> {t('wa.set.disconnect')}</Button>
              : <span />}
            <Button type="submit" disabled={connecting || locked}>
              <PlugZap /> {connecting ? t('wa.set.connecting')
                : c.connected ? t('wa.set.reconnect')
                : ap.status === 'pending' || ap.status === 'rejected' ? t('wa.set.resend')
                : t('wa.set.sendForApproval')}
            </Button>
          </div>
        </form>
      </Card>

      <Card title={t('wa.set.ai')}>
        <form onSubmit={save} className="space-y-4">
          {!view.ai_available && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{t('wa.aiUnavailable')}</p>}
          <Field label={t('wa.numbers.label')} htmlFor="wa-label" hint={t('wa.numbers.labelHint', { name: view.number.default_label || '—' })}>
            <TextInput id="wa-label" maxLength={100} value={num.label} placeholder={view.number.default_label}
              onChange={e => setNum({ ...num, label: e.target.value })} />
          </Field>
          <TypeChoice name="wa-type" value={num.assistant_type} onChange={v => setNum({ ...num, assistant_type: v })} />
          <div className="flex items-start justify-between gap-4">
            <div>
              <label htmlFor="wa-ai-on" className="text-sm font-semibold text-ink-900">{t('wa.set.aiEnabled')}</label>
              <p className="text-xs text-ink-500">{c.connected ? t('wa.set.aiEnabledHint') : t('wa.set.aiLocked')}</p>
            </div>
            <div className={c.connected ? '' : 'pointer-events-none opacity-50'} aria-disabled={!c.connected}>
              <Toggle id="wa-ai-on" label={t('wa.set.aiEnabled')} checked={ai.ai_enabled && c.connected} onChange={v => { if (c.connected) set('ai_enabled', v); }} />
            </div>
          </div>

          <fieldset className="space-y-1.5">
            <legend className="mb-1 text-sm font-medium text-ink-700">{t('wa.set.replyMode')}</legend>
            {(['approve', 'auto'] as const).map(m => (
              <label key={m} className="flex items-center gap-2 text-sm text-ink-800">
                <input type="radio" name="wa-mode" checked={ai.reply_mode === m} onChange={() => set('reply_mode', m)} />
                {t(`wa.set.mode.${m}`)}
              </label>
            ))}
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-2">
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium text-ink-700">{t('wa.set.languages')}</legend>
              <div className="flex flex-wrap gap-3">
                {LANGS.map(l => (
                  <label key={l} className="flex items-center gap-1.5 text-sm text-ink-800">
                    <input type="checkbox" checked={ai.languages.includes(l)} onChange={() => toggleLang(l)} />
                    {t(`wa.lang.${l}`)}
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label={t('wa.set.firstLanguage')} htmlFor="wa-first-lang">
              <NativeSelect id="wa-first-lang" value={ai.first_language} onChange={e => set('first_language', e.target.value)}>
                {LANGS.filter(l => ai.languages.includes(l)).map(l => <option key={l} value={l}>{t(`wa.lang.${l}`)}</option>)}
              </NativeSelect>
            </Field>
          </div>

          {!enquiries && (
            <Field label={t('wa.set.deliveryCharge')} htmlFor="wa-delivery">
              <TextInput id="wa-delivery" type="number" min={0} step="1" value={ai.delivery_charge}
                onChange={e => set('delivery_charge', e.target.value as unknown as number)} />
            </Field>
          )}
          <Field label={t('wa.set.businessNotes')} htmlFor="wa-notes" hint={enquiries ? t('wa.set.businessNotesHintEnquiries') : t('wa.set.businessNotesHint')}>
            <TextArea id="wa-notes" rows={5} maxLength={6000} value={ai.business_notes} onChange={e => set('business_notes', e.target.value)} />
          </Field>
          <Field label={t('wa.set.instructions')} htmlFor="wa-instructions" hint={t('wa.set.instructionsHint')}>
            <TextArea id="wa-instructions" rows={3} maxLength={4000} value={ai.ai_instructions} onChange={e => set('ai_instructions', e.target.value)} />
          </Field>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink-100 pt-3">
            <p className="text-xs text-ink-500">{t('wa.set.usage', { cost: `$${view.usage.cost_usd.toFixed(2)}`, budget: `$${view.usage.budget_usd.toFixed(2)}`, replies: view.usage.ai_replies_sent })}</p>
            <Button type="submit" disabled={saving}>{saving ? t('common.saving') : t('wa.set.save')}</Button>
          </div>
        </form>
      </Card>

      <Dialog open={!!adding} onClose={() => setAdding(null)} title={t('wa.numbers.addTitle')}>
        {adding && (
          <form onSubmit={addNumber} className="space-y-4">
            <p className="text-sm text-ink-700">{t('wa.numbers.addBody')}</p>
            <Field label={t('wa.numbers.label')} htmlFor="wa-new-label">
              <TextInput id="wa-new-label" maxLength={100} value={adding.label} onChange={e => setAdding({ ...adding, label: e.target.value })} />
            </Field>
            <TypeChoice name="wa-new-type" value={adding.assistant_type} onChange={v => setAdding({ ...adding, assistant_type: v })} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setAdding(null)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={saving}><Plus /> {t('wa.numbers.create')}</Button>
            </div>
          </form>
        )}
      </Dialog>

      <Dialog open={confirmRemove} onClose={() => setConfirmRemove(false)} title={t('wa.numbers.remove')}>
        <div className="space-y-4">
          <p className="text-sm text-ink-700">{t('wa.numbers.removeConfirm')}</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmRemove(false)}>{t('common.cancel')}</Button>
            <Button variant="danger" onClick={removeNumber}><Trash2 /> {t('wa.numbers.remove')}</Button>
          </div>
        </div>
      </Dialog>

      <Dialog open={confirmDisconnect} onClose={() => setConfirmDisconnect(false)} title={t('wa.set.disconnect')}>
        <div className="space-y-4">
          <p className="text-sm text-ink-700">{t('wa.set.disconnectConfirm')}</p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmDisconnect(false)}>{t('common.cancel')}</Button>
            <Button variant="danger" onClick={disconnect}>{t('wa.set.disconnect')}</Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
