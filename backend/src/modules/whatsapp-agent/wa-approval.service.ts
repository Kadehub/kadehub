import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import { EmailService } from '../../common/email.service';
import { productAppUrl } from '../../common/products';
import { CloudApi } from './wa-cloud-api';
import { decryptWaSecret } from './wa-secrets';
import { WaApprovalStatus, WaStore, bool } from './wa-store';
import { colomboMonth } from './wa-pure';
import { MAX_MONTHLY_BUDGET_USD } from './wa-limits';
import { WA_DEFAULT_MODEL, WA_MODELS } from '../../database/migrations-whatsapp-agent';

type Admin = { sub: number; tenant_id: number };
export type ApprovalFilter = 'pending' | 'approved' | 'rejected' | 'suspended' | 'all';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const clampCap = (v: number) => Math.min(MAX_MONTHLY_BUDGET_USD, Math.max(0, Math.round((Number(v) || 0) * 100) / 100));

/** A business's AI limits. Only KadeHub's super admin sets them, because KadeHub pays for Claude. */
export interface WaAiLimits { monthly_budget_usd?: number; effort?: string; max_replies_per_hour?: number; model?: string }

/** SET clauses for the limits given (clamped); budget_cap_usd follows the budget so older readers agree. */
function limitsSql(l: WaAiLimits) {
  const sets: string[] = [];
  const params: unknown[] = [];
  const applied: Record<string, unknown> = {};
  if (l.monthly_budget_usd !== undefined) {
    const b = clampCap(l.monthly_budget_usd);
    sets.push('monthly_budget_usd = ?', 'budget_cap_usd = ?');
    params.push(b, b);
    applied.monthly_budget_usd = b;
  }
  if (l.effort && ['low', 'medium', 'high'].includes(l.effort)) {
    sets.push('effort = ?');
    params.push(l.effort);
    applied.effort = l.effort;
  }
  if (l.max_replies_per_hour !== undefined) {
    const n = Math.min(200, Math.max(1, Math.trunc(Number(l.max_replies_per_hour) || 1)));
    sets.push('max_replies_per_hour = ?');
    params.push(n);
    applied.max_replies_per_hour = n;
  }
  if (l.model && (WA_MODELS as readonly string[]).includes(l.model)) {
    sets.push('model = ?');
    params.push(l.model);
    applied.model = l.model;
  }
  return { sets, params, applied };
}

/**
 * Emails about WhatsApp approvals: the request to KadeHub's super admin, the decision to the business owner.
 * Best effort: a missing SMTP setup or a mail error never blocks the action (the request is in the admin queue).
 */
@Injectable()
export class WaNotifier {
  private readonly logger = new Logger(WaNotifier.name);

  constructor(private db: EaDb, @Optional() private email?: EmailService) {}

  private async businessName(tenantId: number) {
    const [r] = await this.db.rows(
      `SELECT (SELECT name FROM cod_business WHERE tenant_id = ? ORDER BY id LIMIT 1) AS business,
              (SELECT name FROM tenant WHERE id = ?) AS tenant`,
      [tenantId, tenantId],
    ).catch(() => [] as any[]);
    return String(r?.business || r?.tenant || `Business #${tenantId}`);
  }

  /** The owner has sent their WhatsApp details: tell KadeHub's super admin. */
  async submitted(tenantId: number, phone: string | null, verifiedName: string | null) {
    const to = process.env.SUPER_ADMIN_EMAIL || process.env.SMTP_USER;
    if (!this.email || !to) return;
    try {
      const name = await this.businessName(tenantId);
      const link = `${(process.env.NEXT_PUBLIC_APP_URL || 'https://kadehub.com').replace(/\/$/, '')}/super-admin/whatsapp`;
      await this.email.send(to, `WhatsApp approval request: ${name}`,
        `<div style="font-family:sans-serif;max-width:520px">
          <h2 style="color:#00796B">WhatsApp number waiting for approval</h2>
          <p><strong>${esc(name)}</strong> connected ${esc(phone || 'a WhatsApp number')}${verifiedName ? ` (${esc(verifiedName)})` : ''} to the COD AI assistant.</p>
          <p>The details were checked with Meta. Nothing is live until you approve it.</p>
          <p style="margin-top:20px"><a href="${link}" style="background:#00796B;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">Review request</a></p>
        </div>`);
    } catch (e: any) {
      this.logger.warn(`Approval request email failed: ${e?.message ?? e}`);
    }
  }

  /** KadeHub approved, rejected or suspended the number: tell the business's admins. */
  async decided(tenantId: number, status: 'approved' | 'rejected' | 'suspended', note: string | null, phone: string | null = null) {
    if (!this.email) return;
    try {
      const owners = await this.db.rows(
        `SELECT email FROM ${this.db.userTable} WHERE tenant_id = ? AND role = 'ADMIN' AND email IS NOT NULL ORDER BY id LIMIT 5`, [tenantId],
      );
      if (!owners.length) return;
      const name = await this.businessName(tenantId);
      const link = `${productAppUrl('cod')}/whatsapp?tab=settings`;
      const copy = {
        approved: ['Your WhatsApp number is approved', 'KadeHub approved your WhatsApp number. Messages now reach your inbox. Switch the AI assistant on in WhatsApp → Settings when you are ready.'],
        rejected: ['Your WhatsApp request needs changes', 'KadeHub could not approve your WhatsApp number yet. Fix the details below and send them again from WhatsApp → Settings.'],
        suspended: ['Your WhatsApp assistant is paused', 'KadeHub paused WhatsApp for your business. Messages are not received or sent until it is turned back on. Contact KadeHub support for help.'],
      }[status];
      const html = `<div style="font-family:sans-serif;max-width:520px">
          <h2 style="color:#00796B">${esc(copy[0])}</h2>
          <p>Hi ${esc(name)},</p>
          <p>${esc(copy[1])}</p>
          ${phone ? `<p>Number: <strong>${esc(phone)}</strong></p>` : ''}
          ${note ? `<p style="background:#f8fafc;border-left:3px solid #00796B;padding:8px 12px"><strong>Note from KadeHub:</strong> ${esc(note)}</p>` : ''}
          <p style="margin-top:20px"><a href="${link}" style="background:#00796B;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">Open WhatsApp settings</a></p>
        </div>`;
      for (const o of owners) await this.email.send(String(o.email), copy[0], html);
    } catch (e: any) {
      this.logger.warn(`Approval decision email failed: ${e?.message ?? e}`);
    }
  }
}

/**
 * Super admin side of WhatsApp approvals. Approving re-checks the saved details with Meta and subscribes the business's
 * app to its number, so messages start arriving only from that moment. Every decision is compare-and-swap on the status
 * (and the number), so two admins, or an owner changing details mid-review, can't produce a decision on stale data.
 */
@Injectable()
export class WaApprovalService {
  /** Replaced in tests: the Cloud API client for the business's own number. */
  api: (phoneNumberId: string, token: string) => CloudApi = (id, token) => new CloudApi(id, token);

  constructor(private db: EaDb, private store: WaStore, @Optional() private notifier?: WaNotifier) {}

  async pendingCount() {
    const [r] = await this.db.rows(`SELECT COUNT(*) AS n FROM wa_account WHERE approval_status = 'pending'`);
    return { count: Number(r?.n ?? 0) };
  }

  async list(filter: ApprovalFilter) {
    const statuses: WaApprovalStatus[] = filter === 'all' ? ['pending', 'approved', 'rejected', 'suspended'] : [filter];
    const u = this.db.userTable;
    const rows = await this.db.rows(
      `SELECT a.id, a.tenant_id, a.label, a.assistant_type, a.phone_number_id, a.waba_id, a.display_phone, a.verified_name, a.approval_status, a.approval_note,
              a.submitted_at, a.reviewed_at, a.connected_at, a.last_error, a.ai_enabled, a.reply_mode, a.monthly_budget_usd, a.effort, a.max_replies_per_hour, a.model,
              (SELECT name FROM tenant WHERE id = a.tenant_id) AS tenant_name,
              (SELECT name FROM cod_business WHERE tenant_id = a.tenant_id ORDER BY id LIMIT 1) AS business_name,
              (SELECT email FROM ${u} WHERE tenant_id = a.tenant_id AND role = 'ADMIN' ORDER BY id LIMIT 1) AS owner_email,
              (SELECT name FROM ${u} WHERE id = a.reviewed_by) AS reviewer_name,
              (SELECT COUNT(*) FROM wa_account o WHERE o.tenant_id = a.tenant_id) AS numbers_in_business,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM wa_ai_usage WHERE account_id = a.id AND month = ?) AS month_cost_usd
         FROM wa_account a
        WHERE a.approval_status IN (${statuses.map(() => '?').join(', ')})
        ORDER BY CASE WHEN a.approval_status = 'pending' THEN 0 ELSE 1 END, a.submitted_at DESC, a.id DESC
        LIMIT 200`,
      [colomboMonth(), ...statuses],
    );
    return rows.map(r => ({
      id: Number(r.id),
      tenant_id: Number(r.tenant_id),
      business_name: r.business_name || r.tenant_name || `Business #${r.tenant_id}`,
      /** The name on this number when the business has several (e.g. its class); null uses business_name. */
      label: r.label ?? null,
      assistant_type: (r.assistant_type === 'enquiries' ? 'enquiries' : 'shop') as 'shop' | 'enquiries',
      numbers_in_business: Number(r.numbers_in_business ?? 1),
      tenant_name: r.tenant_name ?? null,
      owner_email: r.owner_email ?? null,
      phone_number_id: r.phone_number_id, waba_id: r.waba_id, display_phone: r.display_phone, verified_name: r.verified_name,
      status: r.approval_status as WaApprovalStatus, note: r.approval_note ?? null,
      submitted_at: r.submitted_at ?? null, reviewed_at: r.reviewed_at ?? null, reviewer_name: r.reviewer_name ?? null,
      connected_at: r.connected_at ?? null, last_error: r.last_error ?? null,
      ai_enabled: bool(r.ai_enabled), reply_mode: r.reply_mode === 'auto' ? 'auto' : 'approve',
      monthly_budget_usd: Number(r.monthly_budget_usd ?? 0),
      effort: (['low', 'medium', 'high'].includes(r.effort) ? r.effort : 'medium') as 'low' | 'medium' | 'high',
      max_replies_per_hour: Number(r.max_replies_per_hour ?? 20),
      model: String(r.model || WA_DEFAULT_MODEL),
      month_cost_usd: Number(Number(r.month_cost_usd ?? 0).toFixed(2)),
    }));
  }

  private async load(accountId: number) {
    const a = await this.store.accountById(accountId);
    if (!a || a.approval_status === 'none') throw new NotFoundException('No WhatsApp request for this number.');
    return a;
  }

  /**
   * Re-checks the saved details with Meta, subscribes the app to the number and makes it live, with the AI limits given
   * (any left out keep their current value). The AI stays as the owner left it (off).
   */
  async approve(admin: Admin, accountId: number, limits: WaAiLimits = {}) {
    const a = await this.load(accountId);
    if (a.approval_status !== 'pending' && a.approval_status !== 'suspended') {
      throw new ConflictException(`This number is ${a.approval_status}, not waiting for approval.`);
    }
    const token = decryptWaSecret(a.access_token_enc);
    if (!a.phone_number_id || !a.waba_id || !token || !a.app_secret_enc) {
      throw new BadRequestException('The business has no complete WhatsApp details saved. Reject it and ask them to send the details again.');
    }
    const client = this.api(a.phone_number_id, token);
    const info = await client.phoneInfo();
    const sub = info.ok ? await client.subscribe(a.waba_id) : { ok: false, error: info.error };
    if (!sub.ok) {
      const error = `Meta did not accept the saved details: ${sub.error}`;
      await this.store.updateAccount(a.id, { last_error: error.slice(0, 500) });
      throw new BadRequestException(error);
    }
    const l = limitsSql(limits);
    const now = new Date();
    const won = await this.db.exec(
      `UPDATE wa_account SET approval_status = 'approved', approval_note = NULL, reviewed_by = ?, reviewed_at = ?, connected_at = ?, last_error = NULL,
              display_phone = COALESCE(?, display_phone), verified_name = COALESCE(?, verified_name),
              ${l.sets.map(x => `${x}, `).join('')}updated_at = ?
        WHERE id = ? AND approval_status = ? AND phone_number_id = ?`,
      [admin.sub, now, now, info.display_phone ?? null, info.verified_name ?? null, ...l.params, now, a.id, a.approval_status, a.phone_number_id],
    );
    if (!won) throw new ConflictException('This request changed while you were reviewing it. Reload and check it again.');
    await this.audit(admin, 'whatsapp.approve', a, { phone: info.display_phone ?? a.display_phone, ...l.applied, from: a.approval_status });
    void this.notifier?.decided(a.tenant_id, 'approved', null, info.display_phone ?? a.display_phone);
    return { ok: true };
  }

  async reject(admin: Admin, accountId: number, note: string) {
    const a = await this.load(accountId);
    if (a.approval_status !== 'pending') throw new ConflictException(`This number is ${a.approval_status}; only a waiting request can be rejected.`);
    const reason = note.trim().slice(0, 500);
    if (!reason) throw new BadRequestException('Give a reason. The business owner sees it.');
    const won = await this.db.exec(
      `UPDATE wa_account SET approval_status = 'rejected', approval_note = ?, reviewed_by = ?, reviewed_at = ?, ai_enabled = ${this.db.pg ? 'FALSE' : '0'}, updated_at = ?
        WHERE id = ? AND approval_status = 'pending' AND phone_number_id = ?`,
      [reason, admin.sub, new Date(), new Date(), a.id, a.phone_number_id],
    );
    if (!won) throw new ConflictException('This request changed while you were reviewing it. Reload and check it again.');
    await this.audit(admin, 'whatsapp.reject', a, { phone: a.display_phone, reason });
    void this.notifier?.decided(a.tenant_id, 'rejected', reason, a.display_phone);
    return { ok: true };
  }

  /** Stops a live number: the webhook ignores it, nothing is sent and the AI is switched off. Approve again to resume. */
  async suspend(admin: Admin, accountId: number, note: string) {
    const a = await this.load(accountId);
    if (a.approval_status !== 'approved') throw new ConflictException(`This number is ${a.approval_status}; only an approved number can be suspended.`);
    const reason = note.trim().slice(0, 500);
    if (!reason) throw new BadRequestException('Give a reason. The business owner sees it.');
    const won = await this.db.exec(
      `UPDATE wa_account SET approval_status = 'suspended', approval_note = ?, reviewed_by = ?, reviewed_at = ?, ai_enabled = ${this.db.pg ? 'FALSE' : '0'}, updated_at = ?
        WHERE id = ? AND approval_status = 'approved'`,
      [reason, admin.sub, new Date(), new Date(), a.id],
    );
    if (!won) throw new ConflictException('This number changed while you were reviewing it. Reload and check it again.');
    await this.audit(admin, 'whatsapp.suspend', a, { phone: a.display_phone, reason });
    void this.notifier?.decided(a.tenant_id, 'suspended', reason, a.display_phone);
    return { ok: true };
  }

  /** Changes one number's AI limits: model, monthly budget, answer quality and replies per chat per hour. */
  async setAiLimits(admin: Admin, accountId: number, limits: WaAiLimits) {
    const a = await this.load(accountId);
    const l = limitsSql(limits);
    if (!l.sets.length) throw new BadRequestException('Nothing to change.');
    await this.db.exec(`UPDATE wa_account SET ${l.sets.join(', ')}, updated_at = ? WHERE id = ?`, [...l.params, new Date(), a.id]);
    await this.audit(admin, 'whatsapp.ai_limits', a, l.applied);
    return { ok: true, ...l.applied };
  }

  /** Same table and shape as the super admin activity log (SuperAdminOpsService.audit). entity_id is the number (wa_account) id. */
  private async audit(admin: Admin, action: string, a: { id: number; tenant_id: number }, details: Record<string, unknown>) {
    await this.db.insert('audit_log', {
      tenant_id: admin.tenant_id, user_id: admin.sub, action, entity: 'whatsapp', entity_id: a.id,
      details: JSON.stringify({ business_tenant_id: a.tenant_id, ...details }),
    }).catch(() => undefined);
  }
}
