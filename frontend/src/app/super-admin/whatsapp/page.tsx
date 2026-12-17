'use client';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Gift, MessageCircle, PauseCircle, SlidersHorizontal, X } from 'lucide-react';
import api from '../../../lib/api';
import Modal from '../../../components/ui/Modal';
import { errMsg, inputCls } from '../../../components/super-admin/bits';

type Status = 'pending' | 'approved' | 'rejected' | 'suspended';
type Filter = Status | 'all';

/** One WhatsApp number. A business can have several (e.g. its shop and its classes); each is approved and billed on its own. */
interface WaRequest {
  /** The number's id: every action below uses it. */
  id: number;
  tenant_id: number;
  business_name: string;
  /** The business name on this number, when it differs from business_name. */
  label: string | null;
  assistant_type: 'shop' | 'enquiries';
  numbers_in_business: number;
  tenant_name: string | null;
  owner_email: string | null;
  phone_number_id: string | null;
  waba_id: string | null;
  display_phone: string | null;
  verified_name: string | null;
  status: Status;
  note: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  reviewer_name: string | null;
  connected_at: string | null;
  last_error: string | null;
  ai_enabled: boolean;
  reply_mode: 'approve' | 'auto';
  monthly_budget_usd: number;
  effort: Effort;
  max_replies_per_hour: number;
  model: string;
  month_cost_usd: number;
  /** The AI package running now (replies a month); null means the AI does not reply. */
  ai_package: { slug: string; name: string; source: string; used: number; limit: number; starts_at: string; ends_at: string } | null;
}

/** Same as WA_AI_PLANS and WA_AI_TOPUP on the server (prices in LKR per number per month). */
const PACKAGES: { slug: string; label: string; plan: boolean }[] = [
  { slug: 'wa-ai-starter', label: 'AI Starter: 500 replies a month (LKR 2,500)', plan: true },
  { slug: 'wa-ai-lite', label: 'AI Lite: 1,500 replies a month (LKR 5,000)', plan: true },
  { slug: 'wa-ai-standard', label: 'AI Standard: 4,000 replies a month (LKR 10,000)', plan: true },
  { slug: 'wa-ai-business', label: 'AI Business: 10,000 replies a month (LKR 20,000)', plan: true },
  { slug: 'wa-ai-topup-1000', label: '+1,000 replies on the running package (LKR 2,500)', plan: false },
];
const SOURCE_LABEL: Record<string, string> = { trial: 'free trial', purchase: 'paid', setup: 'setup month', admin: 'given by KadeHub', topup: 'replies bought' };

type Effort = 'low' | 'medium' | 'high';
const EFFORT_LABEL: Record<Effort, string> = { low: 'Fast', medium: 'Balanced (recommended)', high: 'Most careful' };
/** Same list as WA_MODELS on the server. Prices are USD per million input / output tokens. */
const MODELS: { id: string; label: string }[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (recommended, $0.10 / $0.50)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 ($2 / $10)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 ($4 / $20)' },
];
const modelName = (id: string) => MODELS.find(m => m.id === id)?.label.replace(/ \(.*$/, '') ?? id;

/** What the modal is doing: approve (with the AI limits), change the AI limits, give an AI package, or reject / suspend (with a reason). */
type Action = { kind: 'approve' | 'ai-limits' | 'ai-package' | 'reject' | 'suspend'; row: WaRequest } | null;

const PILL: Record<Status, { bg: string; fg: string; label: string }> = {
  pending: { bg: '#FFF8E1', fg: '#B45309', label: 'waiting for review' },
  approved: { bg: '#E0F2F1', fg: '#00796B', label: 'live' },
  rejected: { bg: '#FFF0F0', fg: '#C92A2A', label: 'rejected' },
  suspended: { bg: '#F1F5F9', fg: '#475569', label: 'suspended' },
};
const TYPE_LABEL: Record<WaRequest['assistant_type'], string> = { shop: 'Shop (COD orders)', enquiries: 'Class / enquiries' };
const when = (d: string | null) => (d ? new Date(d).toLocaleString('en-LK', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

/** KadeHub reviews every COD business's WhatsApp number here before the AI assistant can use it. */
export default function WhatsAppApprovalsPage() {
  const [filter, setFilter] = useState<Filter>('pending');
  const [rows, setRows] = useState<WaRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<Action>(null);
  const [budget, setBudget] = useState('10');
  const [effort, setEffort] = useState<Effort>('medium');
  const [maxReplies, setMaxReplies] = useState('20');
  const [model, setModel] = useState(MODELS[0].id);
  const [note, setNote] = useState('');
  const [pkgSlug, setPkgSlug] = useState(PACKAGES[1].slug);
  const [months, setMonths] = useState('1');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get<WaRequest[]>('/super-admin/whatsapp/requests', { params: { status: filter } });
      setRows(Array.isArray(data) ? data : []);
    } catch (err) {
      toast.error(errMsg(err, 'Could not load WhatsApp requests'));
    } finally {
      setLoading(false);
    }
  }, [filter]);
  useEffect(() => { load(); }, [load]);

  const open = (kind: NonNullable<Action>['kind'], row: WaRequest) => {
    setAction({ kind, row });
    setBudget(String(row.monthly_budget_usd));
    setEffort(row.effort);
    setMaxReplies(String(row.max_replies_per_hour));
    setModel(row.model);
    setNote('');
    setPkgSlug(row.ai_package && row.ai_package.source !== 'trial' && PACKAGES.some(p => p.slug === row.ai_package!.slug) ? row.ai_package.slug : PACKAGES[1].slug);
    setMonths('1');
  };

  async function submit() {
    if (!action) return;
    const { kind, row } = action;
    if ((kind === 'reject' || kind === 'suspend') && !note.trim()) return;
    setBusy(true);
    try {
      const path = `/super-admin/whatsapp/${row.id}/${kind}`;
      if (kind === 'approve' || kind === 'ai-limits') {
        await api.post(path, { monthly_budget_usd: Number(budget) || 0, effort, model, max_replies_per_hour: Math.max(1, Math.trunc(Number(maxReplies) || 1)) });
      }
      else if (kind === 'ai-package') await api.post(path, { slug: pkgSlug, months: Math.min(12, Math.max(1, Math.trunc(Number(months) || 1))) });
      else await api.post(path, { note: note.trim() });
      toast.success({
        approve: `${row.label || row.business_name} is live on WhatsApp`,
        'ai-limits': 'AI settings saved',
        'ai-package': 'AI package given',
        reject: 'Request rejected. The owner sees your reason.',
        suspend: `${row.label || row.business_name} is suspended`,
      }[kind]);
      setAction(null);
      await load();
    } catch (err) {
      toast.error(errMsg(err, 'That did not work'));
    } finally {
      setBusy(false);
    }
  }

  const modalTitle = action && {
    approve: action.row.status === 'suspended' ? 'Resume WhatsApp' : 'Approve WhatsApp number',
    'ai-limits': 'AI settings',
    'ai-package': 'Give an AI package',
    reject: 'Reject request',
    suspend: 'Suspend WhatsApp',
  }[action.kind];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-xl font-bold text-ink-900">WhatsApp Approvals</h2>
          <p className="text-sm text-ink-400 mt-0.5">COD businesses connect their own WhatsApp numbers, one card per number. Nothing goes live until you approve it.</p>
        </div>
        <div className="flex gap-1 p-1 rounded-xl bg-white border border-ink-200 overflow-x-auto">
          {([['pending', 'Waiting'], ['approved', 'Live'], ['rejected', 'Rejected'], ['suspended', 'Suspended'], ['all', 'All']] as [Filter, string][]).map(([key, label]) => (
            <button key={key} onClick={() => setFilter(key)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap"
              style={{ background: filter === key ? '#00796B' : 'transparent', color: filter === key ? 'white' : '#64748B' }}>
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="space-y-3">{[...Array(3)].map((_, i) => <div key={i} className="kh-card h-32 animate-pulse bg-ink-100" />)}</div>
      ) : rows.length === 0 ? (
        <div className="kh-card p-10 text-center">
          <MessageCircle size={28} className="mx-auto mb-2 text-ink-400" />
          <p className="text-sm text-ink-400">{filter === 'pending' ? 'No WhatsApp numbers waiting for review' : 'Nothing here'}</p>
        </div>
      ) : (
        <div className="space-y-3">
          {rows.map(r => {
            const pill = PILL[r.status];
            return (
              <div key={r.id} className="kh-card p-5 flex flex-col md:flex-row gap-4">
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-ink-900 truncate">
                        {r.label && r.label !== r.business_name ? `${r.label} · ${r.business_name}` : r.business_name}
                      </p>
                      <p className="text-xs text-ink-400 truncate">
                        Tenant #{r.tenant_id}{r.tenant_name && r.tenant_name !== r.business_name ? ` · ${r.tenant_name}` : ''}{r.owner_email ? ` · ${r.owner_email}` : ''}
                        {r.numbers_in_business > 1 ? ` · ${r.numbers_in_business} WhatsApp numbers` : ''}
                      </p>
                    </div>
                    <span className="px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap" style={{ background: pill.bg, color: pill.fg }}>{pill.label}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-600">
                    <p>Number: <span className="font-semibold">{r.display_phone || '—'}</span></p>
                    <p>Assistant: <span className="font-semibold">{TYPE_LABEL[r.assistant_type]}</span></p>
                    <p>Meta verified name: <span className="font-semibold">{r.verified_name || '—'}</span></p>
                    <p>Phone number ID: <span className="font-mono">{r.phone_number_id || '—'}</span></p>
                    <p>WhatsApp Business Account ID: <span className="font-mono">{r.waba_id || '—'}</span></p>
                    <p>Sent for review: <span className="font-semibold">{when(r.submitted_at)}</span></p>
                    {r.reviewed_at && <p>Reviewed: <span className="font-semibold">{when(r.reviewed_at)}</span>{r.reviewer_name ? ` by ${r.reviewer_name}` : ''}</p>}
                    {r.status === 'approved' && (
                      <>
                        <p>AI: <span className="font-semibold">{r.ai_enabled ? (r.reply_mode === 'auto' ? 'on, replies automatically' : 'on, owner approves replies') : 'off'}</span></p>
                        <p>AI cost this month: <span className="font-semibold">${r.month_cost_usd.toFixed(2)}</span> of ${r.monthly_budget_usd.toFixed(2)}</p>
                        <p>Model: <span className="font-semibold">{modelName(r.model)}</span> · {EFFORT_LABEL[r.effort]}</p>
                        <p>Most AI replies per chat in an hour: <span className="font-semibold">{r.max_replies_per_hour}</span></p>
                        <p className="sm:col-span-2">AI package: {r.ai_package
                          ? <><span className="font-semibold">{r.ai_package.name}</span> ({SOURCE_LABEL[r.ai_package.source] ?? r.ai_package.source}), {r.ai_package.used} of {r.ai_package.limit} replies used, until {when(r.ai_package.ends_at)}</>
                          : <span className="font-semibold text-red-600">none: the AI does not reply</span>}</p>
                      </>
                    )}
                    {r.note && <p className="sm:col-span-2" style={{ color: r.status === 'rejected' ? '#C92A2A' : '#475569' }}>Reason given: {r.note}</p>}
                    {r.last_error && <p className="sm:col-span-2 text-red-600">Last Meta error: {r.last_error}</p>}
                  </div>
                  {r.status === 'pending' && (
                    <p className="mt-3 text-xs text-ink-400">
                      Check that the Meta verified name matches this business (or the name on this number) and the number looks right. The details were already checked with Meta when the owner sent them.
                    </p>
                  )}
                </div>
                <div className="flex md:flex-col gap-2 justify-end md:w-40 flex-shrink-0">
                  {(r.status === 'pending' || r.status === 'suspended') && (
                    <button disabled={busy} onClick={() => open('approve', r)}
                      className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold text-white disabled:opacity-50" style={{ background: '#00796B' }}>
                      <Check size={14} /> {r.status === 'suspended' ? 'Resume' : 'Approve'}
                    </button>
                  )}
                  {r.status === 'pending' && (
                    <button disabled={busy} onClick={() => open('reject', r)}
                      className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-ink-200 text-ink-600 hover:bg-red-50 hover:text-red-600">
                      <X size={14} /> Reject
                    </button>
                  )}
                  {r.status === 'approved' && (
                    <>
                      <button disabled={busy} onClick={() => open('ai-limits', r)}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-ink-200 text-ink-600 hover:bg-ink-50">
                        <SlidersHorizontal size={14} /> AI settings
                      </button>
                      <button disabled={busy} onClick={() => open('ai-package', r)}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-ink-200 text-ink-600 hover:bg-ink-50">
                        <Gift size={14} /> AI package
                      </button>
                      <button disabled={busy} onClick={() => open('suspend', r)}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-ink-200 text-ink-600 hover:bg-red-50 hover:text-red-600">
                        <PauseCircle size={14} /> Suspend
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Modal open={!!action} onClose={() => setAction(null)} title={modalTitle || ''}>
        {action && (action.kind === 'approve' || action.kind === 'ai-limits') && (
          <div className="space-y-3">
            {action.kind === 'approve' && (
              <p className="text-sm text-ink-500">
                KadeHub checks <strong>{action.row.display_phone || action.row.phone_number_id}</strong> with Meta again and subscribes the business&apos;s app to it.
                Customer messages start arriving straight away. The owner switches the AI on when they are ready.
                A new number gets its free trial (or a paid setup month waiting for this business) when you approve it.
              </p>
            )}
            <div>
              <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-budget">Monthly AI budget (USD, paid by KadeHub)</label>
              <input id="wa-budget" type="number" min={0} step="1" value={budget} onChange={e => setBudget(e.target.value)} className={inputCls} />
              <p className="text-xs text-ink-400 mt-1">The AI stops replying when this month&apos;s cost reaches it. The server&apos;s platform limit (WA_MAX_MONTHLY_BUDGET_USD) still applies.</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-model">AI model</label>
              <select id="wa-model" value={model} onChange={e => setModel(e.target.value)} className={inputCls}>
                {MODELS.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
              </select>
              <p className="text-xs text-ink-400 mt-1">USD per million input / output tokens. Haiku costs a small fraction of the others.</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-effort">Answer quality</label>
              <select id="wa-effort" value={effort} onChange={e => setEffort(e.target.value as Effort)} className={inputCls}>
                {(Object.keys(EFFORT_LABEL) as Effort[]).map(x => <option key={x} value={x}>{EFFORT_LABEL[x]}</option>)}
              </select>
              <p className="text-xs text-ink-400 mt-1">More careful answers cost more per reply.</p>
            </div>
            <div>
              <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-max-replies">Most AI replies per chat in an hour</label>
              <input id="wa-max-replies" type="number" min={1} max={200} step="1" value={maxReplies} onChange={e => setMaxReplies(e.target.value)} className={inputCls} />
            </div>
            <p className="text-xs text-ink-400">The business owner can&apos;t change these.</p>
          </div>
        )}
        {action && action.kind === 'ai-package' && (
          <div className="space-y-3">
            <p className="text-sm text-ink-500">
              For a payment taken outside the checkout (cash, a bank transfer without a slip) or a goodwill month. Owners normally buy packages themselves in WhatsApp settings.
              The same rules apply: the same or a smaller package starts when the running one ends, a bigger one starts now.
            </p>
            <div>
              <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-pkg">Package</label>
              <select id="wa-pkg" value={pkgSlug} onChange={e => setPkgSlug(e.target.value)} className={inputCls}>
                {PACKAGES.filter(p => p.plan || (action.row.ai_package && action.row.ai_package.source !== 'trial')).map(p => <option key={p.slug} value={p.slug}>{p.label}</option>)}
              </select>
            </div>
            {PACKAGES.find(p => p.slug === pkgSlug)?.plan && (
              <div>
                <label className="block text-sm font-medium text-ink-700 mb-1" htmlFor="wa-months">Months</label>
                <input id="wa-months" type="number" min={1} max={12} step="1" value={months} onChange={e => setMonths(e.target.value)} className={inputCls} />
              </div>
            )}
          </div>
        )}
        {action && (action.kind === 'reject' || action.kind === 'suspend') && (
          <div className="space-y-3">
            <p className="text-sm text-ink-500">
              {action.kind === 'reject'
                ? 'The owner sees this reason in their WhatsApp settings and by email, and can fix the details and send them again.'
                : 'Messages stop arriving and nothing is sent. The AI is switched off. You can resume it later.'}
            </p>
            <textarea value={note} onChange={e => setNote(e.target.value)} maxLength={500}
              placeholder="Reason (the owner sees this)" className="w-full border border-ink-200 rounded-lg text-sm px-3 py-2.5 min-h-[88px]" />
          </div>
        )}
        <div className="flex justify-end gap-2 mt-4">
          <button onClick={() => setAction(null)} className="px-4 py-2 text-sm font-semibold text-ink-500">Cancel</button>
          <button onClick={submit} disabled={busy || (!!action && (action.kind === 'reject' || action.kind === 'suspend') && !note.trim())}
            className="px-4 py-2 rounded-xl text-sm font-bold text-white disabled:opacity-50"
            style={{ background: action && (action.kind === 'reject' || action.kind === 'suspend') ? '#C92A2A' : '#00796B' }}>
            {busy ? 'Working…' : action ? { approve: action.row.status === 'suspended' ? 'Resume' : 'Approve', 'ai-limits': 'Save', 'ai-package': 'Give package', reject: 'Reject', suspend: 'Suspend' }[action.kind] : ''}
          </button>
        </div>
      </Modal>
    </div>
  );
}
