import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import { CloudApi } from './wa-cloud-api';
import { decryptWaSecret, encryptWaSecret, WaSecretMissing } from './wa-secrets';
import { MAX_NUMBERS_PER_TENANT, WaAccount, WaApprovalStatus, WaStore, bool, isLive } from './wa-store';
import { WaJobs } from './wa-jobs';
import { WaEngine } from './wa-engine.service';
import { colomboMonth, within24h } from './wa-pure';
import { MAX_MONTHLY_BUDGET_USD } from './wa-limits';
import { WaNotifier } from './wa-notifier';
import { WaPeriod, WaPlans } from './wa-plans';
import { WaAssistantType } from '../../database/migrations-whatsapp-agent';

export { MAX_MONTHLY_BUDGET_USD };

type Actor = { sub: number; tenant_id: number; role?: string };

export interface WaSettingsInput {
  label?: string;
  assistant_type?: WaAssistantType;
  ai_enabled?: boolean;
  reply_mode?: 'approve' | 'auto';
  business_notes?: string;
  ai_instructions?: string;
  languages?: string[];
  first_language?: string;
  delivery_charge?: number;
}

export interface WaConnectInput { phone_number_id: string; waba_id: string; access_token: string; app_secret: string }

/** Public URL Meta calls; shown in Settings so the seller can paste it into their Meta app. */
export function webhookUrl() {
  const base = (process.env.PUBLIC_API_URL || process.env.API_PUBLIC_URL || 'https://api.kadehub.com').replace(/\/+$/, '');
  return `${base}${base.endsWith('/api') ? '' : '/api'}/whatsapp/webhook`;
}


@Injectable()
export class WaAdminService {
  constructor(
    private db: EaDb, private store: WaStore, private jobs: WaJobs, private engine: WaEngine, private plans: WaPlans,
    @Optional() private notifier?: WaNotifier,
  ) {}

  /** One of the tenant's numbers; with no id, the first one (created on first use). */
  private async resolve(tenantId: number, accountId?: number): Promise<WaAccount> {
    if (!accountId) return this.store.ensureAccount(tenantId);
    const a = await this.store.accountFor(tenantId, accountId);
    if (!a) throw new NotFoundException('WhatsApp number not found');
    return a;
  }

  /** The number a chat came in on. */
  private async accountOfChat(tenantId: number, accountId: number) {
    const a = await this.store.accountById(accountId);
    return a && a.tenant_id === tenantId ? a : null;
  }

  /** Messages can only go out once KadeHub approved the number (and while it isn't suspended). */
  private requireLive(a: WaAccount | null) {
    if (!isLive(a)) {
      throw new BadRequestException(a?.approval_status === 'suspended'
        ? 'KadeHub has paused WhatsApp for this business, so nothing can be sent.'
        : 'Your WhatsApp number isn\'t approved by KadeHub yet, so nothing can be sent.');
    }
    return a!;
  }

  private approvalView(a: WaAccount) {
    return { status: a.approval_status, note: a.approval_note, submitted_at: a.submitted_at, reviewed_at: a.reviewed_at };
  }

  private numberView(a: WaAccount, period: WaPeriod | null) {
    return {
      id: a.id, label: a.label, assistant_type: a.assistant_type, display_phone: a.display_phone, verified_name: a.verified_name,
      connected: isLive(a), approval: this.approvalView(a), ai_enabled: a.ai_enabled, reply_mode: a.reply_mode, last_error: a.last_error,
      ai_package: period && { name: period.name, source: period.source, used: period.used, limit: period.limit, ends_at: period.ends_at },
    };
  }

  // ───────────── overview and settings ─────────────

  /** Counts cover all the business's numbers; the top-level number fields are the most advanced one (live first). */
  async overview(tenantId: number) {
    await this.store.ensureAccount(tenantId);
    const numbers = await this.store.accounts(tenantId);
    const rank: Record<WaApprovalStatus, number> = { approved: 0, pending: 1, rejected: 2, suspended: 3, none: 4 };
    const a = [...numbers].sort((x, y) => rank[x.approval_status] - rank[y.approval_status] || x.id - y.id)[0];
    const [counts] = await this.db.rows(
      `SELECT
         (SELECT COUNT(*) FROM wa_chat WHERE tenant_id = ? AND needs_attention = ${this.db.pg ? 'TRUE' : '1'}) AS attention,
         (SELECT COUNT(*) FROM wa_message WHERE tenant_id = ? AND status = 'pending_approval') AS pending_replies,
         (SELECT COUNT(*) FROM wa_order_draft WHERE tenant_id = ? AND status IN ('awaiting_staff', 'failed')) AS pending_orders,
         (SELECT COUNT(*) FROM wa_chat WHERE tenant_id = ? AND unread_count > 0) AS unread`,
      [tenantId, tenantId, tenantId, tenantId],
    );
    return {
      connected: numbers.some(isLive),
      approval: this.approvalView(a),
      display_phone: a.display_phone, verified_name: a.verified_name, last_error: a.last_error,
      ai_enabled: a.ai_enabled, reply_mode: a.reply_mode,
      ai_available: this.engine.aiConfigured(),
      numbers: await Promise.all(numbers.map(async n => this.numberView(n, await this.plans.current(n.id)))),
      max_numbers: MAX_NUMBERS_PER_TENANT,
      counts: {
        attention: Number(counts.attention), pending_replies: Number(counts.pending_replies),
        pending_orders: Number(counts.pending_orders), unread: Number(counts.unread),
      },
    };
  }

  /** One number's connection, assistant and usage. */
  async settings(tenantId: number, accountId?: number) {
    const a = await this.resolve(tenantId, accountId);
    const spend = await this.engine.monthSpend(a.id);
    const [replies] = await this.db.rows(
      `SELECT COUNT(*) AS n FROM wa_message m JOIN wa_chat c ON c.id = m.chat_id
        WHERE c.account_id = ? AND m.author = 'ai' AND m.status IN ('sent', 'delivered', 'read') AND m.created_at >= ?`,
      [a.id, new Date(`${colomboMonth()}-01T00:00:00+05:30`)],
    );
    const business = await this.store.business(tenantId);
    return {
      number: { id: a.id, label: a.label, assistant_type: a.assistant_type, default_label: business.name },
      connection: {
        connected: isLive(a),
        approval: this.approvalView(a),
        phone_number_id: a.phone_number_id, waba_id: a.waba_id, display_phone: a.display_phone, verified_name: a.verified_name,
        has_token: !!a.access_token_enc, has_app_secret: !!a.app_secret_enc, connected_at: a.connected_at, last_error: a.last_error,
        webhook_url: webhookUrl(), verify_token: a.verify_token,
      },
      ai: {
        ai_enabled: a.ai_enabled, reply_mode: a.reply_mode, business_notes: a.business_notes, ai_instructions: a.ai_instructions,
        languages: a.languages, first_language: a.first_language, delivery_charge: a.delivery_charge,
      },
      // Budget, answer quality and reply limits are KadeHub's (super admin); the owner only sees the budget
      usage: { month: colomboMonth(), cost_usd: Number(spend.toFixed(2)), budget_usd: a.monthly_budget_usd, ai_replies_sent: Number(replies?.n ?? 0) },
      ai_available: this.engine.aiConfigured(),
      // The number's AI package (replies a month), and what can be bought for it
      ai_package: { ...(await this.plans.view(tenantId, a.id)), offers: await this.plans.catalogue() },
    };
  }

  async saveSettings(tenantId: number, input: WaSettingsInput, accountId?: number) {
    const a = await this.resolve(tenantId, accountId);
    const patch: Record<string, unknown> = {};
    if (input.label !== undefined) patch.label = input.label.trim().slice(0, 100) || null;
    if (input.assistant_type === 'shop' || input.assistant_type === 'enquiries') patch.assistant_type = input.assistant_type;
    if (input.ai_enabled !== undefined) {
      if (input.ai_enabled && !isLive(a)) {
        throw new BadRequestException(a.phone_number_id ? 'KadeHub hasn\'t approved your WhatsApp number yet.' : 'Connect your WhatsApp number first.');
      }
      patch.ai_enabled = input.ai_enabled;
    }
    if (input.reply_mode) patch.reply_mode = input.reply_mode;
    if (input.business_notes !== undefined) patch.business_notes = input.business_notes.trim().slice(0, 6000);
    if (input.ai_instructions !== undefined) patch.ai_instructions = input.ai_instructions.trim().slice(0, 4000);
    if (input.languages) {
      const langs = [...new Set(input.languages.filter(l => ['si', 'en', 'ta'].includes(l)))];
      if (!langs.length) throw new BadRequestException('Choose at least one language.');
      patch.languages = langs.join(',');
    }
    if (input.first_language && ['si', 'en', 'ta'].includes(input.first_language)) patch.first_language = input.first_language;
    if (input.delivery_charge !== undefined) patch.delivery_charge = Math.max(0, Math.round(input.delivery_charge * 100) / 100);
    await this.store.updateAccount(a.id, patch);
    return this.settings(tenantId, a.id);
  }

  // ───────────── numbers ─────────────

  /** Adds another WhatsApp number (its own assistant, settings and KadeHub approval). */
  async addNumber(tenantId: number, input: { label?: string; assistant_type?: WaAssistantType }) {
    const existing = await this.store.accounts(tenantId);
    if (existing.length >= MAX_NUMBERS_PER_TENANT) {
      throw new BadRequestException(`A business can have up to ${MAX_NUMBERS_PER_TENANT} WhatsApp numbers. Contact KadeHub support for more.`);
    }
    // The first visit creates number one; adding before that would make the new one "first"
    if (!existing.length) await this.store.ensureAccount(tenantId);
    const id = await this.store.createAccount(tenantId, { label: input.label, assistant_type: input.assistant_type === 'enquiries' ? 'enquiries' : 'shop' });
    return this.settings(tenantId, id);
  }

  /** Removes a number that never went live and has no chats. Live, waiting and suspended numbers stay (history, approval). */
  async removeNumber(tenantId: number, accountId: number) {
    const a = await this.resolve(tenantId, accountId);
    const all = await this.store.accounts(tenantId);
    if (all.length < 2) throw new BadRequestException('This is your only WhatsApp number. Disconnect it instead.');
    if (a.approval_status !== 'none' && a.approval_status !== 'rejected') {
      throw new ConflictException('Only a number that was never approved can be removed. Disconnect it, or ask KadeHub support.');
    }
    const [chats] = await this.db.rows('SELECT COUNT(*) AS n FROM wa_chat WHERE account_id = ?', [a.id]);
    if (Number(chats?.n ?? 0) > 0) throw new ConflictException('This number has chats, so it can\'t be removed. Disconnect it instead.');
    await this.db.exec(`DELETE FROM wa_account WHERE id = ? AND tenant_id = ? AND approval_status IN ('none', 'rejected')`, [a.id, tenantId]);
    return { ok: true };
  }

  /**
   * The owner sends their own Meta app details. They are checked with Meta (the token sees the number, the number is in
   * the WABA) and stored encrypted, then wait for KadeHub's approval: nothing is subscribed, received or sent before
   * that. A new token or app secret for an already approved number is checked and applied at once, without a new review.
   */
  async connect(tenantId: number, input: WaConnectInput, accountId?: number, api: (id: string, token: string) => CloudApi = (id, t) => new CloudApi(id, t)) {
    const a = await this.resolve(tenantId, accountId);
    if (a.approval_status === 'suspended') throw new ForbiddenException('KadeHub has paused WhatsApp for this business. Contact KadeHub support.');
    const phoneId = input.phone_number_id.trim();
    const wabaId = input.waba_id.trim();
    if (phoneId === wabaId) throw new BadRequestException('The Phone number ID and the WhatsApp Business Account ID are two different numbers. Check both.');
    const other = await this.store.accountByPhoneNumberId(phoneId);
    if (other && other.id !== a.id) {
      throw new ConflictException(other.tenant_id === tenantId
        ? 'This WhatsApp number is already added to your account. Open it from the number list instead.'
        : 'This WhatsApp number is already connected to another KadeHub account.');
    }
    const token = input.access_token.replace(/\s+/g, '') || decryptWaSecret(a.access_token_enc) || '';
    const secret = input.app_secret.trim() || decryptWaSecret(a.app_secret_enc) || '';
    if (!token || !secret) throw new BadRequestException('The access token and the app secret are both needed.');

    const client = api(phoneId, token);
    const info = await client.phoneInfo();
    if (!info.ok) throw new BadRequestException(`Meta did not accept these details: ${info.error}`);
    // Same approved number with new credentials: re-subscribe now. Anything else: check only, and wait for review.
    const sameApproved = isLive(a) && a.phone_number_id === phoneId && a.waba_id === wabaId;
    const check = sameApproved ? await client.subscribe(wabaId) : await client.numberInWaba(wabaId);
    if (!check.ok) throw new BadRequestException(`Meta did not accept these details: ${check.error}`);

    let tokenEnc: string;
    let secretEnc: string;
    try {
      tokenEnc = encryptWaSecret(token);
      secretEnc = encryptWaSecret(secret);
    } catch (e) {
      if (e instanceof WaSecretMissing) throw new BadRequestException('WhatsApp can\'t be connected yet: the server has no encryption key. Ask KadeHub support.');
      throw e;
    }
    const now = new Date();
    const patch: Record<string, unknown> = {
      phone_number_id: phoneId, waba_id: wabaId, access_token_enc: tokenEnc, app_secret_enc: secretEnc,
      display_phone: info.display_phone ?? null, verified_name: info.verified_name ?? null, last_error: null,
    };
    if (sameApproved) {
      patch.connected_at = now;
    } else {
      Object.assign(patch, {
        approval_status: 'pending', approval_note: null, submitted_at: now, reviewed_by: null, reviewed_at: null,
        connected_at: null, ai_enabled: false,
      });
    }
    await this.store.updateAccount(a.id, patch);
    if (!sameApproved && a.approval_status !== 'pending') void this.notifier?.submitted(tenantId, info.display_phone ?? null, info.verified_name ?? null);
    return this.settings(tenantId, a.id);
  }

  async disconnect(tenantId: number, accountId?: number) {
    const a = await this.resolve(tenantId, accountId);
    await this.store.updateAccount(a.id, {
      phone_number_id: null, waba_id: null, access_token_enc: null, app_secret_enc: null, display_phone: null, verified_name: null,
      connected_at: null, ai_enabled: false, last_error: null,
      approval_status: 'none', approval_note: null, submitted_at: null, reviewed_by: null, reviewed_at: null,
    });
    return this.settings(tenantId, a.id);
  }

  // ───────────── inbox ─────────────

  async chats(tenantId: number, filter: string, q: string, accountId?: number) {
    const where = ['c.tenant_id = ?'];
    const params: unknown[] = [tenantId];
    if (accountId) { where.push('c.account_id = ?'); params.push(accountId); }
    const t = this.db.pg ? 'TRUE' : '1';
    if (filter === 'attention') where.push(`c.needs_attention = ${t}`);
    if (filter === 'human') where.push(`c.handler = 'human'`);
    if (filter === 'unread') where.push('c.unread_count > 0');
    if (filter === 'pending') where.push(`EXISTS (SELECT 1 FROM wa_message m WHERE m.chat_id = c.id AND m.status = 'pending_approval')`);
    const needle = q.trim().toLowerCase();
    if (needle) {
      where.push('(LOWER(COALESCE(c.customer_name, \'\')) LIKE ? OR LOWER(COALESCE(c.profile_name, \'\')) LIKE ? OR c.wa_id LIKE ?)');
      params.push(`%${needle}%`, `%${needle}%`, `%${needle.replace(/\D/g, '') || needle}%`);
    }
    const rows = await this.db.rows(
      `SELECT c.id, c.account_id, c.wa_id, c.customer_name, c.profile_name, c.handler, c.last_message_at, c.last_message_preview, c.last_inbound_at,
              c.unread_count, c.needs_attention, c.attention_reason,
              (SELECT COUNT(*) FROM wa_message m WHERE m.chat_id = c.id AND m.status = 'pending_approval') AS pending_replies
         FROM wa_chat c WHERE ${where.join(' AND ')}
        ORDER BY c.last_message_at DESC LIMIT 200`,
      params,
    );
    const live = new Set((await this.store.accounts(tenantId)).filter(isLive).map(a => a.id));
    return rows.map((r: any) => ({
      id: Number(r.id), account_id: Number(r.account_id), wa_id: r.wa_id, name: r.customer_name || r.profile_name || null, handler: r.handler,
      last_message_at: r.last_message_at, preview: r.last_message_preview, unread: Number(r.unread_count),
      needs_attention: bool(r.needs_attention), attention_reason: r.attention_reason, pending_replies: Number(r.pending_replies),
      can_reply: live.has(Number(r.account_id)) && within24h(r.last_inbound_at),
    }));
  }

  async chat(tenantId: number, chatId: number) {
    const chat = await this.store.chat(tenantId, chatId);
    if (!chat) throw new NotFoundException('Chat not found');
    const messages = await this.store.recentMessages(chat.id, 150);
    if (chat.unread_count) await this.store.updateChat(chat.id, { unread_count: 0 });
    const draft = await this.store.openDraft(chat.id);
    const account = await this.accountOfChat(tenantId, chat.account_id);
    const live = isLive(account);
    return {
      id: chat.id, account_id: chat.account_id, assistant_type: account?.assistant_type ?? 'shop', wa_id: chat.wa_id, name: chat.customer_name || chat.profile_name || null, profile_name: chat.profile_name,
      handler: chat.handler, needs_attention: chat.needs_attention, attention_reason: chat.attention_reason,
      cart: chat.cart, delivery: chat.delivery, memory: chat.memory, can_reply: live && within24h(chat.last_inbound_at),
      open_order_request: draft,
      messages: messages.map(m => ({
        id: m.id, direction: m.direction, author: m.author, kind: m.kind, body: m.body, media_url: m.media_url,
        status: m.status, error: m.error, created_at: m.created_at,
      })),
    };
  }

  /** A staff reply takes the chat over from the AI; the switch hands it back. */
  async staffReply(actor: Actor, chatId: number, body: string) {
    const chat = await this.store.chat(actor.tenant_id, chatId);
    if (!chat) throw new NotFoundException('Chat not found');
    this.requireLive(await this.accountOfChat(actor.tenant_id, chat.account_id));
    if (!within24h(chat.last_inbound_at)) throw new BadRequestException('The customer last wrote more than 24 hours ago, so WhatsApp won\'t deliver a normal message. Wait for them to write again.');
    const id = await this.store.insertMessage({
      tenant_id: actor.tenant_id, chat_id: chatId, direction: 'out', author: 'staff', body: body.trim().slice(0, 4096), status: 'queued', sent_by_user_id: actor.sub,
    });
    await this.jobs.enqueue(this.db, actor.tenant_id, 'send', `send:${id}`, { messageId: id });
    await this.store.updateChat(chatId, { handler: 'human', needs_attention: false, attention_reason: null });
    // The AI's unsent drafts in this chat are now out of date
    await this.db.exec(`UPDATE wa_message SET status = 'discarded' WHERE chat_id = ? AND status = 'pending_approval'`, [chatId]);
    return { ok: true, id };
  }

  async setHandler(tenantId: number, chatId: number, handler: 'ai' | 'human') {
    const chat = await this.store.chat(tenantId, chatId);
    if (!chat) throw new NotFoundException('Chat not found');
    const patch: Record<string, unknown> = { handler };
    if (handler === 'ai') {
      // Messages a person already dealt with aren't answered again by the AI
      const [last] = await this.db.rows(`SELECT MAX(id) AS id FROM wa_message WHERE chat_id = ? AND direction = 'in'`, [chatId]);
      Object.assign(patch, { needs_attention: false, attention_reason: null, answered_upto_id: Number(last?.id ?? chat.answered_upto_id) });
    }
    await this.store.updateChat(chatId, patch);
    return { ok: true };
  }

  async resolveAttention(tenantId: number, chatId: number) {
    const chat = await this.store.chat(tenantId, chatId);
    if (!chat) throw new NotFoundException('Chat not found');
    await this.store.updateChat(chatId, { needs_attention: false, attention_reason: null });
    return { ok: true };
  }

  /** Sends an AI reply that was held for approval, as written or edited. */
  async approveReply(actor: Actor, messageId: number, body?: string) {
    const msg = await this.store.message(actor.tenant_id, messageId);
    if (!msg) throw new NotFoundException('Message not found');
    const chat = await this.store.chat(actor.tenant_id, msg.chat_id);
    this.requireLive(chat && (await this.accountOfChat(actor.tenant_id, chat.account_id)));
    if (!chat || !within24h(chat.last_inbound_at)) throw new BadRequestException('More than 24 hours since the customer wrote; WhatsApp won\'t deliver this now.');
    const text = body?.trim();
    const won = await this.db.exec(
      `UPDATE wa_message SET status = 'queued', sent_by_user_id = ?${text && msg.kind === 'text' ? ', body = ?' : ''} WHERE id = ? AND status = 'pending_approval'`,
      text && msg.kind === 'text' ? [actor.sub, text.slice(0, 4096), messageId] : [actor.sub, messageId],
    );
    if (!won) throw new ConflictException('This reply was already sent or discarded.');
    await this.db.exec('UPDATE wa_chat SET last_message_at = ?, last_message_preview = ? WHERE id = ?', [new Date(), (text || msg.body || '[photo]').slice(0, 200), msg.chat_id]);
    await this.jobs.enqueue(this.db, actor.tenant_id, 'send', `send:${messageId}`, { messageId });
    return { ok: true };
  }

  async discardReply(tenantId: number, messageId: number) {
    const won = await this.db.exec(`UPDATE wa_message SET status = 'discarded' WHERE id = ? AND tenant_id = ? AND status = 'pending_approval'`, [messageId, tenantId]);
    if (!won) throw new ConflictException('This reply was already sent or discarded.');
    return { ok: true };
  }

  /** A failed send, tried again. */
  async retrySend(tenantId: number, messageId: number) {
    const msg = await this.store.message(tenantId, messageId);
    if (!msg || msg.status !== 'failed' || msg.direction !== 'out') throw new ConflictException('Only a failed message can be sent again.');
    const chat = await this.store.chat(tenantId, msg.chat_id);
    this.requireLive(chat && (await this.accountOfChat(tenantId, chat.account_id)));
    await this.db.exec(`UPDATE wa_message SET status = 'queued', error = NULL WHERE id = ? AND status = 'failed'`, [messageId]);
    await this.jobs.enqueue(this.db, tenantId, 'send', `send:${messageId}:retry:${Date.now()}`, { messageId });
    return { ok: true };
  }
}
