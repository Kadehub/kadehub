import { Injectable, Logger, Optional } from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import { EmailService } from '../../common/email.service';
import { productAppUrl } from '../../common/products';

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/**
 * Emails about WhatsApp: the approval request to KadeHub's super admin, the decision and AI reply warnings to the owner.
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

  /** A number's AI package is nearly used up (90%) or used up: tell the business's admins, so they can top up. */
  async repliesLow(tenantId: number, accountId: number, p: { used: number; limit: number; ends_at: Date; out: boolean }) {
    if (!this.email) return;
    try {
      const owners = await this.db.rows(
        `SELECT email FROM ${this.db.userTable} WHERE tenant_id = ? AND role = 'ADMIN' AND email IS NOT NULL ORDER BY id LIMIT 5`, [tenantId],
      );
      if (!owners.length) return;
      const [a] = await this.db.rows('SELECT label, display_phone FROM wa_account WHERE id = ?', [accountId]);
      const name = a?.label || (await this.businessName(tenantId));
      const link = `${productAppUrl('cod')}/whatsapp?tab=settings&account=${accountId}`;
      const subject = p.out ? 'Your WhatsApp AI replies are used up' : 'Your WhatsApp AI replies are running low';
      const body = p.out
        ? `The AI assistant on ${a?.display_phone || 'your WhatsApp number'} used all ${p.limit} replies in its package and has stopped replying. Customers' messages still reach your inbox. Buy more replies, or a bigger package, to switch it back on.`
        : `The AI assistant on ${a?.display_phone || 'your WhatsApp number'} has used ${p.used} of its ${p.limit} replies. When they run out it stops replying until ${p.ends_at.toISOString().slice(0, 10)}, unless you buy more.`;
      const html = `<div style="font-family:sans-serif;max-width:520px">
          <h2 style="color:#00796B">${esc(subject)}</h2>
          <p>Hi ${esc(name)},</p>
          <p>${esc(body)}</p>
          <p style="margin-top:20px"><a href="${link}" style="background:#00796B;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">Open WhatsApp settings</a></p>
        </div>`;
      for (const o of owners) await this.email.send(String(o.email), subject, html);
    } catch (e: any) {
      this.logger.warn(`AI replies email failed: ${e?.message ?? e}`);
    }
  }
}
