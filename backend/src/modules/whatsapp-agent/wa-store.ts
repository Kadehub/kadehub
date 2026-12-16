import { Injectable } from '@nestjs/common';
import { EaDb, Sql } from '../email-agent/ea-db';
import { CartLine, CatalogueItem, Delivery, StoredMessage, parseJsonSafe } from './wa-pure';
import { phoneKey } from '../cod/cod-orders-calc';
import { newVerifyToken } from './wa-secrets';
import { WA_ASSISTANT_TYPES, WaAssistantType } from '../../database/migrations-whatsapp-agent';

/** How many WhatsApp numbers one business can add (each is approved and billed by KadeHub separately). */
export const MAX_NUMBERS_PER_TENANT = Number(process.env.WA_MAX_NUMBERS || 5);

/** Pg returns booleans, MySQL 0/1. */
export const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 't';

export interface WaAccount {
  id: number; tenant_id: number;
  /** The business name on this number; null uses the COD business name. */
  label: string | null; assistant_type: WaAssistantType;
  phone_number_id: string | null; waba_id: string | null; display_phone: string | null; verified_name: string | null;
  access_token_enc: string | null; app_secret_enc: string | null; verify_token: string;
  connected_at: Date | null; last_error: string | null;
  ai_enabled: boolean; reply_mode: 'approve' | 'auto';
  business_notes: string; ai_instructions: string; languages: string[]; first_language: string;
  delivery_charge: number; model: string; effort: string; monthly_budget_usd: number; max_replies_per_hour: number;
  budget_alerted_month: string | null;
  approval_status: WaApprovalStatus; approval_note: string | null; submitted_at: Date | null;
  reviewed_by: number | null; reviewed_at: Date | null; budget_cap_usd: number | null;
}

/** none → pending (details sent) → approved | rejected; approved → suspended. Only approved is live. */
export type WaApprovalStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'suspended';
const APPROVAL: WaApprovalStatus[] = ['none', 'pending', 'approved', 'rejected', 'suspended'];

/** KadeHub approved the number and its token is saved: webhooks are accepted and messages can be sent. */
export const isLive = (a: Pick<WaAccount, 'approval_status' | 'phone_number_id' | 'access_token_enc'> | null | undefined) =>
  !!a && a.approval_status === 'approved' && !!a.phone_number_id && !!a.access_token_enc;

export interface WaChat {
  id: number; tenant_id: number; account_id: number; wa_id: string; profile_name: string | null; customer_name: string | null;
  handler: 'ai' | 'human'; cart: CartLine[]; delivery: Delivery; memory: Record<string, string>; summary: string | null;
  answered_upto_id: number; summarized_upto_id: number; last_inbound_at: Date | null; last_message_at: Date | null; last_message_preview: string | null;
  unread_count: number; needs_attention: boolean; attention_reason: string | null;
}

export interface WaMessageRow extends StoredMessage {
  tenant_id: number; chat_id: number; media_id: string | null; media_url: string | null; mime: string | null;
  wa_message_id: string | null; error: string | null; sent_by_user_id: number | null; created_at: Date;
}

const ACCOUNT_COLS = `id, tenant_id, label, assistant_type, phone_number_id, waba_id, display_phone, verified_name, access_token_enc, app_secret_enc, verify_token,
  connected_at, last_error, ai_enabled, reply_mode, business_notes, ai_instructions, languages, first_language, delivery_charge,
  model, effort, monthly_budget_usd, max_replies_per_hour, budget_alerted_month,
  approval_status, approval_note, submitted_at, reviewed_by, reviewed_at, budget_cap_usd`;

function toAccount(r: any): WaAccount {
  return {
    ...r,
    id: Number(r.id), tenant_id: Number(r.tenant_id),
    label: r.label ? String(r.label) : null,
    assistant_type: (WA_ASSISTANT_TYPES as readonly string[]).includes(r.assistant_type) ? r.assistant_type : 'shop',
    ai_enabled: bool(r.ai_enabled),
    reply_mode: r.reply_mode === 'auto' ? 'auto' : 'approve',
    business_notes: r.business_notes ?? '', ai_instructions: r.ai_instructions ?? '',
    languages: String(r.languages || 'si,en,ta').split(',').map((s: string) => s.trim()).filter(Boolean),
    delivery_charge: Number(r.delivery_charge ?? 0),
    monthly_budget_usd: Number(r.monthly_budget_usd ?? 0),
    max_replies_per_hour: Number(r.max_replies_per_hour ?? 20),
    approval_status: APPROVAL.includes(r.approval_status) ? r.approval_status : 'none',
    reviewed_by: r.reviewed_by == null ? null : Number(r.reviewed_by),
    budget_cap_usd: r.budget_cap_usd == null ? null : Number(r.budget_cap_usd),
  };
}

function toChat(r: any): WaChat {
  return {
    ...r,
    id: Number(r.id), tenant_id: Number(r.tenant_id), account_id: Number(r.account_id ?? 0),
    handler: r.handler === 'human' ? 'human' : 'ai',
    cart: parseJsonSafe<CartLine[]>(r.cart, []),
    delivery: parseJsonSafe<Delivery>(r.delivery, {}),
    memory: parseJsonSafe<Record<string, string>>(r.memory, {}),
    answered_upto_id: Number(r.answered_upto_id ?? 0),
    summarized_upto_id: Number(r.summarized_upto_id ?? 0),
    unread_count: Number(r.unread_count ?? 0),
    needs_attention: bool(r.needs_attention),
  };
}

export const toMessage = (r: any): WaMessageRow => ({ ...r, id: Number(r.id), chat_id: Number(r.chat_id), tenant_id: Number(r.tenant_id) });

const CATALOGUE_LIMIT = 5000;

/** Every query the WhatsApp assistant runs. Lookups that start from a request carry the tenant id. */
@Injectable()
export class WaStore {
  constructor(readonly db: EaDb) {}

  // ── accounts (one per WhatsApp number) ──

  /** A number by its id, for work that already knows the account (jobs, webhooks). */
  async accountById(accountId: number, sql: Sql = this.db): Promise<WaAccount | null> {
    const [r] = await sql.rows(`SELECT ${ACCOUNT_COLS} FROM wa_account WHERE id = ?`, [accountId]);
    return r ? toAccount(r) : null;
  }

  /** One of this tenant's numbers, or null if the id belongs to someone else. */
  async accountFor(tenantId: number, accountId: number): Promise<WaAccount | null> {
    const [r] = await this.db.rows(`SELECT ${ACCOUNT_COLS} FROM wa_account WHERE id = ? AND tenant_id = ?`, [accountId, tenantId]);
    return r ? toAccount(r) : null;
  }

  /** The tenant's numbers, oldest first (the first is the one older screens show). */
  async accounts(tenantId: number): Promise<WaAccount[]> {
    const rows = await this.db.rows(`SELECT ${ACCOUNT_COLS} FROM wa_account WHERE tenant_id = ? ORDER BY id`, [tenantId]);
    return rows.map(toAccount);
  }

  /** The tenant's first number, created on first use (AI off, approve mode, shop assistant). */
  async ensureAccount(tenantId: number): Promise<WaAccount> {
    const [first] = await this.accounts(tenantId);
    if (first) return first;
    // Two first visits at once could both insert; keep the older row and remove the other
    await this.createAccount(tenantId, {});
    const all = await this.accounts(tenantId);
    for (const extra of all.slice(1)) {
      if (!extra.phone_number_id) await this.db.exec('DELETE FROM wa_account WHERE id = ? AND phone_number_id IS NULL', [extra.id]);
    }
    return all[0];
  }

  async createAccount(tenantId: number, o: { label?: string | null; assistant_type?: WaAssistantType }): Promise<number> {
    return this.db.insert('wa_account', {
      tenant_id: tenantId, verify_token: newVerifyToken(), delivery_charge: 350,
      label: o.label?.trim().slice(0, 100) || null, assistant_type: o.assistant_type ?? 'shop',
    });
  }

  async accountByPhoneNumberId(phoneNumberId: string): Promise<WaAccount | null> {
    const [r] = await this.db.rows(`SELECT ${ACCOUNT_COLS} FROM wa_account WHERE phone_number_id = ?`, [phoneNumberId]);
    return r ? toAccount(r) : null;
  }

  async verifyTokenKnown(token: string): Promise<boolean> {
    if (!token) return false;
    const rows = await this.db.rows('SELECT id FROM wa_account WHERE verify_token = ?', [token]);
    return rows.length > 0;
  }

  async updateAccount(accountId: number, patch: Record<string, unknown>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    await this.db.exec(
      `UPDATE wa_account SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
      [...keys.map(k => patch[k]), new Date(), accountId],
    );
  }

  async business(tenantId: number) {
    const [r] = await this.db.rows('SELECT name, business_type, city, tagline, phone FROM cod_business WHERE tenant_id = ?', [tenantId]);
    return { name: r?.name ?? '', business_type: r?.business_type ?? 'general', city: r?.city ?? '', tagline: r?.tagline ?? '', phone: r?.phone ?? '' };
  }

  // ── chats ──
  async chat(tenantId: number, chatId: number, sql: Sql = this.db): Promise<WaChat | null> {
    const [r] = await sql.rows('SELECT * FROM wa_chat WHERE id = ? AND tenant_id = ?', [chatId, tenantId]);
    return r ? toChat(r) : null;
  }

  /** The customer's chat with this number (writing to two of the business's numbers makes two chats). */
  async upsertChat(account: Pick<WaAccount, 'id' | 'tenant_id'>, waId: string, profileName: string | null): Promise<WaChat> {
    await this.db.insertIgnore('wa_chat', {
      tenant_id: account.tenant_id, account_id: account.id, wa_id: waId, profile_name: profileName?.slice(0, 200) ?? null,
    }, 'account_id, wa_id');
    const [r] = await this.db.rows('SELECT * FROM wa_chat WHERE account_id = ? AND wa_id = ?', [account.id, waId]);
    if (profileName && r.profile_name !== profileName) {
      await this.db.exec('UPDATE wa_chat SET profile_name = ? WHERE id = ?', [profileName.slice(0, 200), r.id]);
    }
    return toChat({ ...r, profile_name: profileName ?? r.profile_name });
  }

  async updateChat(chatId: number, patch: Partial<Record<string, unknown>>, sql: Sql = this.db) {
    const row: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) row[k] = ['cart', 'delivery', 'memory'].includes(k) ? JSON.stringify(v) : v;
    const keys = Object.keys(row);
    if (!keys.length) return;
    await sql.exec(`UPDATE wa_chat SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => row[k]), chatId]);
  }

  /** Only one worker answers a chat at a time. */
  async takeReplyLease(chatId: number, now = new Date()): Promise<boolean> {
    const until = new Date(now.getTime() + 3 * 60_000);
    return (await this.db.exec(
      'UPDATE wa_chat SET reply_lease_until = ? WHERE id = ? AND (reply_lease_until IS NULL OR reply_lease_until < ?)', [until, chatId, now],
    )) === 1;
  }

  releaseReplyLease(chatId: number) {
    return this.db.exec('UPDATE wa_chat SET reply_lease_until = NULL WHERE id = ?', [chatId]);
  }

  // ── messages ──
  async insertMessage(m: {
    tenant_id: number; chat_id: number; direction: 'in' | 'out'; author: string; kind?: string; body: string | null;
    status: string; wa_message_id?: string | null; media_id?: string | null; media_url?: string | null; mime?: string | null;
    sent_by_user_id?: number | null; created_at?: Date;
  }, sql: Sql = this.db): Promise<number | null> {
    const row = { kind: 'text', ...m, created_at: m.created_at ?? new Date() };
    const preview = (m.body ?? `[${row.kind}]`).replace(/\s+/g, ' ').slice(0, 200);
    const id = m.wa_message_id ? await sql.insertIgnore('wa_message', row, 'wa_message_id') : await sql.insert('wa_message', row);
    if (id !== null && m.status !== 'pending_approval' && m.status !== 'discarded') {
      await sql.exec('UPDATE wa_chat SET last_message_at = ?, last_message_preview = ? WHERE id = ?', [row.created_at, preview, m.chat_id]);
    }
    return id;
  }

  async message(tenantId: number, id: number): Promise<WaMessageRow | null> {
    const [r] = await this.db.rows('SELECT * FROM wa_message WHERE id = ? AND tenant_id = ?', [id, tenantId]);
    return r ? toMessage(r) : null;
  }

  async messageById(id: number): Promise<WaMessageRow | null> {
    const [r] = await this.db.rows('SELECT * FROM wa_message WHERE id = ?', [id]);
    return r ? toMessage(r) : null;
  }

  /** The newest `limit` messages, oldest first. */
  async recentMessages(chatId: number, limit: number, beforeId?: number): Promise<WaMessageRow[]> {
    const rows = await this.db.rows(
      `SELECT * FROM wa_message WHERE chat_id = ?${beforeId ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
      beforeId ? [chatId, beforeId, limit] : [chatId, limit],
    );
    return rows.map(toMessage).reverse();
  }

  async unansweredInbound(chatId: number, afterId: number): Promise<WaMessageRow[]> {
    const rows = await this.db.rows(
      `SELECT * FROM wa_message WHERE chat_id = ? AND direction = 'in' AND id > ? ORDER BY id LIMIT 20`, [chatId, afterId],
    );
    return rows.map(toMessage);
  }

  async aiRepliesSince(chatId: number, since: Date): Promise<number> {
    const [r] = await this.db.rows(
      `SELECT COUNT(*) AS n FROM wa_message WHERE chat_id = ? AND author = 'ai' AND status <> 'discarded' AND created_at >= ?`, [chatId, since],
    );
    return Number(r?.n ?? 0);
  }

  // ── catalogue and orders (read only; costs are never selected) ──
  async catalogue(tenantId: number): Promise<CatalogueItem[]> {
    const rows = await this.db.rows(
      `SELECT id, name, sku, category, selling_price, stock_quantity, image_url FROM cod_item WHERE tenant_id = ? ORDER BY name LIMIT ${CATALOGUE_LIMIT}`,
      [tenantId],
    );
    return rows.map((r: any) => ({
      id: Number(r.id), name: r.name, sku: r.sku, category: r.category ?? '', selling_price: Number(r.selling_price ?? 0),
      stock_quantity: Number(r.stock_quantity ?? 0), image_url: r.image_url ?? null,
    }));
  }

  /** This customer's own orders only: matched on the last nine digits of the phone, like the credit page does. */
  async ordersForWaId(tenantId: number, waId: string) {
    const key = phoneKey(waId);
    if (!key) return [];
    const rows = await this.db.rows(
      `SELECT id, invoice_number, status, total_amount, customer_phone, tracking_number, created_at FROM cod_order
        WHERE tenant_id = ? AND customer_phone LIKE ? ORDER BY id DESC LIMIT 20`,
      [tenantId, `%${key.slice(-7)}`],
    );
    return rows.filter((r: any) => phoneKey(r.customer_phone) === key).slice(0, 5);
  }

  // ── order drafts ──
  async openDraft(chatId: number): Promise<{ id: number; total: number } | null> {
    const [r] = await this.db.rows(`SELECT id, total FROM wa_order_draft WHERE chat_id = ? AND status = 'awaiting_staff' ORDER BY id DESC LIMIT 1`, [chatId]);
    return r ? { id: Number(r.id), total: Number(r.total) } : null;
  }
}
