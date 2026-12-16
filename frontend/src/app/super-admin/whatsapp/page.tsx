'use client';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, MessageCircle, PauseCircle, Wallet, X } from 'lucide-react';
import api from '../../../lib/api';
import Modal from '../../../components/ui/Modal';
import { errMsg, inputCls } from '../../../components/super-admin/bits';

type Status = 'pending' | 'approved' | 'rejected' | 'suspended';
type Filter = Status | 'all';

interface WaRequest {
  tenant_id: number;
  business_name: string;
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
  budget_cap_usd: number | null;
  monthly_budget_usd: number;
  month_cost_usd: number;
}

/** What the modal is doing: approve (with a budget limit), change the limit, or reject / suspend (with a reason). */
type Action = { kind: 'approve' | 'budget' | 'reject' | 'suspend'; row: WaRequest } | null;

const PILL: Record<Status, { bg: string; fg: string; label: string }> = {
  pending: { bg: '#FFF8E1', fg: '#B45309', label: 'waiting for review' },
  approved: { bg: '#E0F2F1', fg: '#00796B', label: 'live' },
  rejected: { bg: '#FFF0F0', fg: '#C92A2A', label: 'rejected' },
  suspended: { bg: '#F1F5F9', fg: '#475569', label: 'suspended' },
};
const when = (d: string | null) => (d ? new Date(d).toLocaleString('en-LK', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const DEFAULT_CAP = 10;

/** KadeHub reviews every COD business's WhatsApp number here before the AI assistant can use it. */
export default function WhatsAppApprovalsPage() {
  const [filter, setFilter] = useState<Filter>('pending');
  const [rows, setRows] = useState<WaRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [action, setAction] = useState<Action>(null);
  const [cap, setCap] = useState(String(DEFAULT_CAP));
  const [note, setNote] = useState('');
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
    setCap(String(row.budget_cap_usd ?? DEFAULT_CAP));
    setNote('');
  };

  async function submit() {
    if (!action) return;
    const { kind, row } = action;
    if ((kind === 'reject' || kind === 'suspend') && !note.trim()) return;
    setBusy(true);
    try {
      const path = `/super-admin/whatsapp/${row.tenant_id}/${kind}`;
      if (kind === 'approve' || kind === 'budget') await api.post(path, { budget_cap_usd: Number(cap) || 0 });
      else await api.post(path, { note: note.trim() });
      toast.success({
        approve: `${row.business_name} is live on WhatsApp`,
        budget: 'Budget limit saved',
        reject: 'Request rejected. The owner sees your reason.',
        suspend: `${row.business_name} is suspended`,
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
    budget: 'Monthly AI budget limit',
    reject: 'Reject request',
    suspend: 'Suspend WhatsApp',
  }[action.kind];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-xl font-bold text-ink-900">WhatsApp Approvals</h2>
          <p className="text-sm text-ink-400 mt-0.5">COD businesses connect their own WhatsApp number. Nothing goes live until you approve it.</p>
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
              <div key={r.tenant_id} className="kh-card p-5 flex flex-col md:flex-row gap-4">
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-ink-900 truncate">{r.business_name}</p>
                      <p className="text-xs text-ink-400 truncate">
                        Tenant #{r.tenant_id}{r.tenant_name && r.tenant_name !== r.business_name ? ` · ${r.tenant_name}` : ''}{r.owner_email ? ` · ${r.owner_email}` : ''}
                      </p>
                    </div>
                    <span className="px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap" style={{ background: pill.bg, color: pill.fg }}>{pill.label}</span>
                  </div>
                  <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-600">
                    <p>Number: <span className="font-semibold">{r.display_phone || '—'}</span></p>
                    <p>Meta verified name: <span className="font-semibold">{r.verified_name || '—'}</span></p>
                    <p>Phone number ID: <span className="font-mono">{r.phone_number_id || '—'}</span></p>
                    <p>WhatsApp Business Account ID: <span className="font-mono">{r.waba_id || '—'}</span></p>
                    <p>Sent for review: <span className="font-semibold">{when(r.submitted_at)}</span></p>
                    {r.reviewed_at && <p>Reviewed: <span className="font-semibold">{when(r.reviewed_at)}</span>{r.reviewer_name ? ` by ${r.reviewer_name}` : ''}</p>}
                    {r.status === 'approved' && (
                      <>
                        <p>AI: <span className="font-semibold">{r.ai_enabled ? (r.reply_mode === 'auto' ? 'on, replies automatically' : 'on, owner approves replies') : 'off'}</span></p>
                        <p>AI cost this month: <span className="font-semibold">${r.month_cost_usd.toFixed(2)}</span> of ${r.monthly_budget_usd.toFixed(2)} (limit {r.budget_cap_usd == null ? 'platform default' : `$${r.budget_cap_usd.toFixed(2)}`})</p>
                      </>
                    )}
                    {r.note && <p className="sm:col-span-2" style={{ color: r.status === 'rejected' ? '#C92A2A' : '#475569' }}>Reason given: {r.note}</p>}
                    {r.last_error && <p className="sm:col-span-2 text-red-600">Last Meta error: {r.last_error}</p>}
                  </div>
                  {r.status === 'pending' && (
                    <p className="mt-3 text-xs text-ink-400">
                      Check that the Meta verified name matches this business and the number looks right. The details were already checked with Meta when the owner sent them.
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
                      <button disabled={busy} onClick={() => open('budget', r)}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border border-ink-200 text-ink-600 hover:bg-ink-50">
                        <Wallet size={14} /> Budget limit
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
        {action && (action.kind === 'approve' || action.kind === 'budget') && (
          <div className="space-y-3">
            {action.kind === 'approve' && (
              <p className="text-sm text-ink-500">
                KadeHub checks <strong>{action.row.display_phone || action.row.phone_number_id}</strong> with Meta again and subscribes the business&apos;s app to it.
                Customer messages start arriving straight away. The owner switches the AI on when they are ready.
              </p>
            )}
            <label className="block text-sm font-medium text-ink-700" htmlFor="wa-cap">Monthly AI budget limit (USD, paid by KadeHub)</label>
            <input id="wa-cap" type="number" min={0} step="1" value={cap} onChange={e => setCap(e.target.value)} className={inputCls} />
            <p className="text-xs text-ink-400">The owner can set their budget up to this. The server&apos;s platform limit (WA_MAX_MONTHLY_BUDGET_USD) still applies.</p>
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
            {busy ? 'Working…' : action ? { approve: action.row.status === 'suspended' ? 'Resume' : 'Approve', budget: 'Save limit', reject: 'Reject', suspend: 'Suspend' }[action.kind] : ''}
          </button>
        </div>
      </Modal>
    </div>
  );
}
