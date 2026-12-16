import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import { CodService } from '../cod/cod.service';
import type { CreateCodOrderDto } from '../cod/cod.dto';
import { WaStore } from './wa-store';
import { WaJobs } from './wa-jobs';
import { customerPhoneFromWaId, Delivery, parseJsonSafe, scriptLanguage, within24h } from './wa-pure';

type Actor = { sub: number; tenant_id: number; role?: string };
type DraftLine = { item_id: number; name: string; sku: string; quantity: number; unit_price: number; line_total: number };

/** Marker in the COD order's notes: lets a retried approval find the order a crashed attempt already created. */
export const draftMarker = (draftId: number) => `[WA-ORDER:${draftId}]`;

const money = (n: number) => `Rs. ${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** The customer's confirmation, in the language they wrote in. */
export function confirmationText(lang: 'si' | 'ta' | 'en', invoice: string, total: number): string {
  if (lang === 'si') return `✅ ඔයාගේ order එක confirm කළා!\nInvoice: *${invoice}*\nTotal: *${money(total)}* (Cash on Delivery)\nParcel එක ලැබුණම ගෙවන්න 🙏`;
  if (lang === 'ta') return `✅ உங்கள் order confirm ஆச்சு!\nInvoice: *${invoice}*\nTotal: *${money(total)}* (Cash on Delivery)\nParcel வந்ததும் பணம் கொடுங்க 🙏`;
  return `✅ Your order is confirmed!\nInvoice: *${invoice}*\nTotal: *${money(total)}* (Cash on Delivery)\nPlease pay when the parcel arrives 🙏`;
}

@Injectable()
export class WaOrdersService {
  constructor(private db: EaDb, private store: WaStore, private jobs: WaJobs, private cod: CodService) {}

  async list(tenantId: number, status: string) {
    const statuses = status === 'done' ? ['order_created', 'rejected'] : ['awaiting_staff', 'creating', 'failed'];
    const rows = await this.db.rows(
      `SELECT d.*, c.wa_id, c.customer_name, c.profile_name FROM wa_order_draft d JOIN wa_chat c ON c.id = d.chat_id
        WHERE d.tenant_id = ? AND d.status IN (${statuses.map(() => '?').join(', ')}) ORDER BY d.id DESC LIMIT 100`,
      [tenantId, ...statuses],
    );
    return rows.map((r: any) => this.view(r));
  }

  private view(r: any) {
    return {
      id: Number(r.id), chat_id: Number(r.chat_id), status: r.status,
      customer: { wa_id: r.wa_id, name: r.customer_name || r.profile_name || null },
      lines: parseJsonSafe<DraftLine[]>(r.order_lines, []), delivery: parseJsonSafe<Delivery>(r.delivery, {}),
      subtotal: Number(r.subtotal), delivery_charge: Number(r.delivery_charge), total: Number(r.total),
      cod_order_id: r.cod_order_id ? Number(r.cod_order_id) : null, invoice_number: r.invoice_number ?? null,
      reject_reason: r.reject_reason ?? null, failure_reason: r.failure_reason ?? null,
      created_at: r.created_at, decided_at: r.decided_at ?? null,
    };
  }

  /**
   * Turns a waiting request into a real COD order through the existing createOrder (invoice number, plan limit,
   * audit and created_by all apply, in the approver's name). Exactly once: the draft is claimed awaiting_staff →
   * creating first, so a double click or a second tab stops there; a retry after a crash reuses the order it finds.
   */
  async approve(actor: Actor, draftId: number) {
    const tenantId = actor.tenant_id;
    const won = await this.db.exec(
      `UPDATE wa_order_draft SET status = 'creating', decided_by = ?, decided_at = ?, failure_reason = NULL
        WHERE id = ? AND tenant_id = ? AND status IN ('awaiting_staff', 'failed')`,
      [actor.sub, new Date(), draftId, tenantId],
    );
    if (!won) {
      const [r] = await this.db.rows('SELECT status FROM wa_order_draft WHERE id = ? AND tenant_id = ?', [draftId, tenantId]);
      if (!r) throw new NotFoundException('Order request not found');
      throw new ConflictException(`This request is already ${String(r.status).replace('_', ' ')}.`);
    }
    const [d] = await this.db.rows(
      'SELECT d.*, c.wa_id FROM wa_order_draft d JOIN wa_chat c ON c.id = d.chat_id WHERE d.id = ? AND d.tenant_id = ?', [draftId, tenantId],
    );
    const draft = this.view(d);
    try {
      const [existing] = await this.db.rows(
        'SELECT id, invoice_number, total_amount FROM cod_order WHERE tenant_id = ? AND notes LIKE ? ORDER BY id LIMIT 1', [tenantId, `%${draftMarker(draftId)}%`],
      );
      const order = existing
        ? { id: Number(existing.id), invoice_number: existing.invoice_number, total_amount: Number(existing.total_amount) }
        : await this.createCodOrder(actor, draft, d.wa_id);
      await this.db.exec(
        `UPDATE wa_order_draft SET status = 'order_created', cod_order_id = ?, invoice_number = ?, updated_at = ? WHERE id = ?`,
        [order.id, order.invoice_number, new Date(), draftId],
      );
      await this.afterApproval(tenantId, draft.chat_id, actor.sub, order.invoice_number, order.total_amount);
      return { ok: true, order_id: order.id, invoice_number: order.invoice_number };
    } catch (e: any) {
      const reason = String(e?.response?.message ?? e?.message ?? e).slice(0, 500);
      await this.db.exec(`UPDATE wa_order_draft SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ?`, [reason, new Date(), draftId]);
      throw new BadRequestException({ statusCode: 400, code: e?.response?.code ?? 'WA_ORDER_FAILED', message: reason });
    }
  }

  private async createCodOrder(actor: Actor, draft: ReturnType<WaOrdersService['view']>, waId: string) {
    const items = await this.store.catalogue(actor.tenant_id);
    const known = new Set(items.map(i => i.id));
    const dv = draft.delivery;
    const dto: CreateCodOrderDto = {
      customer_name: (dv.name || 'WhatsApp customer').slice(0, 255),
      customer_phone: (dv.phone || customerPhoneFromWaId(waId)).slice(0, 40),
      customer_address: (dv.address ?? '').slice(0, 300),
      city: (dv.city ?? '').slice(0, 100),
      delivery_charge: draft.delivery_charge,
      discount: 0,
      payment_type: 'cod',
      notes: [`WhatsApp AI order ${draftMarker(draft.id)}`, dv.notes ? `Delivery note: ${dv.notes}` : ''].filter(Boolean).join('\n'),
      // The prices the customer was quoted; an item deleted since then becomes a custom line with its name
      lines: draft.lines.map(l => known.has(l.item_id)
        ? { item_id: l.item_id, quantity: l.quantity, unit_price: l.unit_price }
        : { item_id: null, custom_name: l.name, quantity: l.quantity, unit_price: l.unit_price }),
    } as CreateCodOrderDto;
    const order = await this.cod.createOrder(actor, dto);
    return { id: order.id, invoice_number: order.invoice_number, total_amount: Number(order.total_amount) };
  }

  /** Empties the cart and tells the customer (if WhatsApp still allows a free-form message). */
  private async afterApproval(tenantId: number, chatId: number, userId: number, invoice: string, total: number) {
    const chat = await this.store.chat(tenantId, chatId);
    if (!chat) return;
    await this.store.updateChat(chatId, { cart: [], needs_attention: false, attention_reason: null });
    if (!within24h(chat.last_inbound_at)) return;
    const recent = await this.db.rows(`SELECT body FROM wa_message WHERE chat_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 5`, [chatId]);
    const lang = scriptLanguage(recent.map((r: any) => r.body ?? '').join(' ')) ?? 'en';
    const id = await this.store.insertMessage({
      tenant_id: tenantId, chat_id: chatId, direction: 'out', author: 'staff', body: confirmationText(lang, invoice, total), status: 'queued', sent_by_user_id: userId,
    });
    if (id !== null) await this.jobs.enqueue(this.db, tenantId, 'send', `send:${id}`, { messageId: id });
  }

  async reject(actor: Actor, draftId: number, reason: string) {
    const won = await this.db.exec(
      `UPDATE wa_order_draft SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ? AND status IN ('awaiting_staff', 'failed')`,
      [reason.slice(0, 500), actor.sub, new Date(), new Date(), draftId, actor.tenant_id],
    );
    if (!won) throw new ConflictException('This request was already handled.');
    return { ok: true };
  }
}
