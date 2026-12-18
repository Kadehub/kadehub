import { Inject, Injectable, Logger } from '@nestjs/common';
import { EaDb } from '../email-agent/ea-db';
import type { AiGateway } from '../email-agent/ai.service';
import { CloudApi, Outbound, ParsedChange } from './wa-cloud-api';
import { decryptWaSecret } from './wa-secrets';
import { WaAccount, WaChat, WaStore, isLive, toMessage } from './wa-store';
import { WaJob, WaJobs } from './wa-jobs';
import { runTurn, summarise, TurnMedia, UsageRecord, VISION_MIMES } from './wa-agent';
import { dynamicContext, stableSystemPrompt } from './wa-prompts';
import { ToolContext, toolsFor } from './wa-tools';
import { WaPlans } from './wa-plans';
import { codAccess } from '../platform/cod-lock.service';
import { colomboMonth, priceCart, PricedCart, Delivery, tidyReply, within24h } from './wa-pure';

export const WA_AI_GATEWAY = Symbol('WA_AI_GATEWAY');

/** Wait this long after a customer message before answering, so a burst of messages gets one reply. */
export const DEBOUNCE_MS = 6_000;
const HISTORY_WINDOW = 30;
const SUMMARISE_AFTER = 12;
const MAX_MEDIA_PER_TURN = 3;
const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3 };

/** A failure that retrying won't fix. */
export class PermanentJobError extends Error {}

@Injectable()
export class WaEngine {
  private readonly logger = new Logger(WaEngine.name);

  constructor(
    private db: EaDb,
    private store: WaStore,
    private jobs: WaJobs,
    @Inject(WA_AI_GATEWAY) private gateway: AiGateway,
    private plans: WaPlans,
  ) {}

  aiConfigured() {
    return this.gateway.isConfigured();
  }

  /** A Cloud API client for the seller's own number, or null unless KadeHub approved it and it is connected. */
  client(account: WaAccount): CloudApi | null {
    if (!isLive(account)) return null;
    const token = decryptWaSecret(account.access_token_enc);
    if (!account.phone_number_id || !token) return null;
    return new CloudApi(account.phone_number_id, token);
  }

  // ───────────── inbound ─────────────

  /** Stores the webhook's messages (once each) and queues a reply. Fast: Meta wants a 200 quickly. */
  async ingest(account: WaAccount, change: ParsedChange, now = new Date()) {
    let stored = 0;
    for (const m of change.messages) {
      const chat = await this.store.upsertChat(account, m.from, m.profileName);
      const id = await this.store.insertMessage({
        tenant_id: account.tenant_id, chat_id: chat.id, direction: 'in', author: 'customer', kind: m.kind,
        body: m.text || null, status: 'received', wa_message_id: m.id, media_id: m.mediaId, mime: m.mime,
        created_at: m.timestamp > now ? now : m.timestamp,
      });
      if (id === null) continue; // Meta re-delivered it
      stored++;
      // The 24-hour window runs from when we received it (Meta's timestamp can lag behind on re-delivery)
      await this.db.exec(
        `UPDATE wa_chat SET unread_count = unread_count + 1,
           last_inbound_at = CASE WHEN last_inbound_at IS NULL OR last_inbound_at < ? THEN ? ELSE last_inbound_at END
         WHERE id = ?`,
        [now, now, chat.id],
      );
      if (account.ai_enabled && isLive(account) && chat.handler === 'ai') {
        await this.jobs.enqueue(this.db, account.tenant_id, 'respond', `respond:${chat.id}:${id}`, { chatId: chat.id, messageId: id }, new Date(now.getTime() + DEBOUNCE_MS), 3);
      }
    }
    for (const s of change.statuses) await this.applyStatus(account.tenant_id, s.id, s.status, s.error);
    return stored;
  }

  /** sent → delivered → read only moves forward; failed always wins. */
  private async applyStatus(tenantId: number, waMessageId: string, status: string, error: string | null) {
    const [row] = await this.db.rows('SELECT id, status FROM wa_message WHERE wa_message_id = ? AND tenant_id = ?', [waMessageId, tenantId]);
    if (!row) return;
    if (status === 'failed') {
      await this.db.exec(`UPDATE wa_message SET status = 'failed', error = ? WHERE id = ?`, [(error ?? 'WhatsApp could not deliver it').slice(0, 500), row.id]);
      return;
    }
    if (status in STATUS_RANK && (STATUS_RANK[row.status] ?? -1) < STATUS_RANK[status]) {
      await this.db.exec('UPDATE wa_message SET status = ? WHERE id = ?', [status, row.id]);
    }
  }

  // ───────────── respond job ─────────────

  async respond(job: WaJob): Promise<'done' | 'deferred'> {
    const tenantId = job.tenant_id;
    const chat = await this.store.chat(tenantId, Number(job.payload.chatId));
    if (!chat || chat.handler !== 'ai') return 'done';
    // The number this chat came in on: its own settings, budget and approval
    const account = await this.store.accountById(chat.account_id);
    if (!account || account.tenant_id !== tenantId || !account.ai_enabled || !isLive(account)) return 'done';

    const pending = await this.store.unansweredInbound(chat.id, chat.answered_upto_id);
    // Nothing new, or a newer message has its own (later) job: let that one answer everything at once
    if (!pending.length || pending[pending.length - 1].id > Number(job.payload.messageId)) return 'done';

    if (!(await this.store.takeReplyLease(chat.id))) return 'deferred';
    try {
      await this.answer(account, chat, pending);
    } finally {
      await this.store.releaseReplyLease(chat.id);
    }
    return 'done';
  }

  private async answer(account: WaAccount, chat: WaChat, pending: ReturnType<typeof toMessage>[]) {
    const tenantId = account.tenant_id;
    const lastPendingId = pending[pending.length - 1].id;
    const handOver = async (reason: string) => {
      await this.store.updateChat(chat.id, { handler: 'human', needs_attention: true, attention_reason: reason.slice(0, 500), answered_upto_id: lastPendingId });
    };

    if (!this.gateway.isConfigured()) {
      await this.store.updateChat(chat.id, { needs_attention: true, attention_reason: 'The AI is not set up on the server (ANTHROPIC_API_KEY). Please reply yourself.' });
      return;
    }
    // A locked KadeHub account (trial over without the KadeHub setup and a paid plan) gets no AI replies
    if ((await codAccess(this.db, tenantId)).locked) {
      await this.store.updateChat(chat.id, { needs_attention: true, attention_reason: 'Your KadeHub account is locked because the trial ended, so the AI did not reply. Please reply yourself, and pay for the KadeHub setup and a plan on the Billing page.' });
      return;
    }
    // Runaway protection: too many AI replies in an hour means something is wrong, so a person takes over
    const recent = await this.store.aiRepliesSince(chat.id, new Date(Date.now() - 3_600_000));
    if (recent >= account.max_replies_per_hour) {
      await handOver(`The AI sent ${recent} replies in the last hour and stopped. Please read the chat and reply.`);
      return;
    }
    // The number's AI package: replies left this month (customers and staff replies are never counted)
    const period = await this.plans.current(account.id);
    if (!period) {
      await this.store.updateChat(chat.id, { needs_attention: true, attention_reason: 'This number has no AI package running, so the AI did not reply. Please reply yourself, or choose an AI package in WhatsApp settings.' });
      return;
    }
    if (period.used >= period.limit) {
      await this.store.updateChat(chat.id, { needs_attention: true, attention_reason: `The AI used all ${period.limit} replies in this number's package and did not reply. Please reply yourself, or buy more replies in WhatsApp settings.` });
      return;
    }
    // Safety cap on what KadeHub spends on Claude for the number, whatever the package
    if (!(await this.budgetLeft(account))) {
      await this.store.updateChat(chat.id, { needs_attention: true, attention_reason: 'The AI reached this month\'s budget and did not reply. Please reply yourself, or ask KadeHub to raise the budget.' });
      return;
    }

    const record = (u: UsageRecord) => this.recordUsage(account, chat.id, u);
    const history = await this.store.recentMessages(chat.id, HISTORY_WINDOW, pending[0].id);
    await this.updateSummary(account, chat, history, record);

    const client = this.client(account);
    const media: TurnMedia[] = [];
    for (const m of pending.filter(p => p.media_id && (p.kind === 'image' || p.kind === 'document')).slice(-MAX_MEDIA_PER_TURN)) {
      if (!client || (m.mime && !VISION_MIMES.has(m.mime))) continue;
      const file = await client.downloadMedia(m.media_id!);
      if (file && VISION_MIMES.has(file.mime)) media.push({ messageId: m.id, mime: file.mime, base64: file.bytes.toString('base64') });
    }

    // A class or enquiries number has no catalogue, cart or orders: only its own name and the owner's notes
    const shop = account.assistant_type === 'shop';
    const business = await this.store.business(tenantId);
    const facts = {
      assistant_type: account.assistant_type,
      ...(shop ? business : { business_type: 'general', city: '', tagline: '', phone: '' }),
      name: account.label || business.name,
      delivery_charge: account.delivery_charge, business_notes: account.business_notes, ai_instructions: account.ai_instructions,
      languages: account.languages, first_language: account.first_language,
    };
    const openDraft = shop ? await this.store.openDraft(chat.id) : null;
    let catalogueCache: Awaited<ReturnType<WaStore['catalogue']>> | null = null;
    const ctx: ToolContext = {
      tenantId, waId: chat.wa_id, deliveryCharge: account.delivery_charge,
      cart: chat.cart, delivery: chat.delivery, customerName: chat.customer_name, memory: { ...chat.memory },
      dirty: {}, outbox: [], escalation: null, submitted: null, enquiry: null,
      catalogue: async () => (shop ? (catalogueCache ??= await this.store.catalogue(tenantId)) : []),
      submitOrder: (priced, delivery) => this.saveDraft(tenantId, chat.id, priced, delivery),
      ordersForCustomer: () => this.store.ordersForWaId(tenantId, chat.wa_id),
    };
    const items = await ctx.catalogue();
    const pricedCart = shop && chat.cart.length ? priceCart(chat.cart, new Map(items.map(i => [i.id, i])), account.delivery_charge) : null;
    const firstReply = !history.some(m => m.direction === 'out');

    const result = await runTurn({
      gateway: this.gateway, model: account.model, effort: account.effort,
      tools: toolsFor(account.assistant_type),
      stableSystem: stableSystemPrompt(facts),
      dynamicSystem: dynamicContext({
        assistantType: account.assistant_type,
        now: new Date(), customerName: chat.customer_name, profileName: chat.profile_name, waNumber: chat.wa_id, memory: chat.memory,
        summary: chat.summary, cart: pricedCart, delivery: chat.delivery, openDraft, firstReply,
        firstLanguage: account.first_language, languages: account.languages,
      }),
      history, pending, media, ctx, record,
    });
    await this.plans.countReply(period);

    // Persist what the tools changed
    const patch: Record<string, unknown> = { answered_upto_id: lastPendingId };
    if (ctx.dirty.cart) patch.cart = ctx.cart;
    if (ctx.dirty.delivery) patch.delivery = ctx.delivery;
    if (ctx.dirty.memory) patch.memory = ctx.memory;
    if (ctx.dirty.customerName) patch.customer_name = ctx.customerName;
    if (ctx.escalation) Object.assign(patch, { handler: 'human', needs_attention: true, attention_reason: ctx.escalation.reason });
    else if (ctx.submitted) Object.assign(patch, { needs_attention: true, attention_reason: `New order request #${ctx.submitted.draftId} (Rs. ${ctx.submitted.total}) is waiting for approval.` });
    // The AI keeps answering questions; the flag tells the team someone wants to join
    else if (ctx.enquiry) Object.assign(patch, { needs_attention: true, attention_reason: ctx.enquiry.summary });
    await this.store.updateChat(chat.id, patch);

    // Queue the reply: held for approval, or sent straight away
    const status = account.reply_mode === 'auto' ? 'queued' : 'pending_approval';
    const outgoing: Outbound[] = [];
    const text = tidyReply(result.text);
    if (text) outgoing.push({ kind: 'text', body: text });
    outgoing.push(...ctx.outbox);
    for (const [i, o] of outgoing.entries()) {
      const id = await this.store.insertMessage({
        tenant_id: tenantId, chat_id: chat.id, direction: 'out', author: 'ai', kind: o.kind,
        body: o.kind === 'text' ? o.body : o.caption ?? null, media_url: o.kind === 'image' ? o.link : null, status,
      });
      if (id !== null && status === 'queued') {
        await this.jobs.enqueue(this.db, tenantId, 'send', `send:${id}`, { messageId: id }, new Date(Date.now() + i * 1500));
      }
    }
    if (status === 'queued' && outgoing.length && client) {
      const lastWaId = pending[pending.length - 1].wa_message_id;
      if (lastWaId) await client.markRead(lastWaId);
    }
  }

  /** Folds messages that have scrolled out of the history window into the chat's summary. */
  private async updateSummary(account: WaAccount, chat: WaChat, history: { id: number }[], record: (u: UsageRecord) => Promise<void>) {
    if (!history.length) return;
    const older = (await this.db.rows(
      'SELECT * FROM wa_message WHERE chat_id = ? AND id > ? AND id < ? ORDER BY id LIMIT 200', [chat.id, chat.summarized_upto_id ?? 0, history[0].id],
    )).map(toMessage);
    if (older.length < SUMMARISE_AFTER) return;
    try {
      const summary = await summarise({ gateway: this.gateway, model: account.model, previous: chat.summary, messages: older, record });
      if (summary) {
        chat.summary = summary;
        await this.store.updateChat(chat.id, { summary, summarized_upto_id: older[older.length - 1].id });
      }
    } catch (e: any) {
      this.logger.warn(`Summary failed for chat ${chat.id}: ${e?.message ?? e}`);
    }
  }

  /** One open request per chat: a new submit replaces the waiting one. */
  private async saveDraft(tenantId: number, chatId: number, priced: PricedCart, delivery: Delivery): Promise<number> {
    const lines = JSON.stringify(priced.lines.map(l => ({ item_id: l.item_id, name: l.name, sku: l.sku, quantity: l.quantity, unit_price: l.unit_price, line_total: l.line_total })));
    const row = { order_lines: lines, delivery: JSON.stringify(delivery), subtotal: priced.subtotal, delivery_charge: priced.delivery_charge, total: priced.total, updated_at: new Date() };
    return this.db.tx({ kind: 'service' }, async tx => {
      const [open] = await tx.rows(`SELECT id FROM wa_order_draft WHERE chat_id = ? AND tenant_id = ? AND status = 'awaiting_staff' ORDER BY id DESC LIMIT 1`, [chatId, tenantId]);
      if (open) {
        await tx.exec(
          `UPDATE wa_order_draft SET order_lines = ?, delivery = ?, subtotal = ?, delivery_charge = ?, total = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_staff'`,
          [row.order_lines, row.delivery, row.subtotal, row.delivery_charge, row.total, row.updated_at, open.id],
        );
        return Number(open.id);
      }
      return tx.insert('wa_order_draft', { tenant_id: tenantId, chat_id: chatId, status: 'awaiting_staff', ...row });
    });
  }

  // ───────────── budget ─────────────

  /** This number's AI cost this month (each number has its own budget). */
  async monthSpend(accountId: number, month = colomboMonth()): Promise<number> {
    const [r] = await this.db.rows('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM wa_ai_usage WHERE account_id = ? AND month = ?', [accountId, month]);
    return Number(r?.total ?? 0);
  }

  private async budgetLeft(account: WaAccount): Promise<boolean> {
    return (await this.monthSpend(account.id)) < account.monthly_budget_usd;
  }

  private async recordUsage(account: WaAccount, chatId: number, u: UsageRecord) {
    await this.db.insert('wa_ai_usage', {
      tenant_id: account.tenant_id, account_id: account.id, chat_id: chatId, month: colomboMonth(), purpose: u.purpose, model: u.model.slice(0, 60),
      input_tokens: u.usage?.input_tokens ?? 0, output_tokens: u.usage?.output_tokens ?? 0,
      cache_read_tokens: u.usage?.cache_read_input_tokens ?? 0, cache_write_tokens: u.usage?.cache_creation_input_tokens ?? 0,
      cost_usd: u.cost.toFixed(5),
    });
  }

  // ───────────── send job ─────────────

  /** Sends one queued message. Throws to retry; PermanentJobError when retrying can't help. */
  async send(job: WaJob): Promise<void> {
    const msg = await this.store.messageById(Number(job.payload.messageId));
    if (!msg || msg.tenant_id !== job.tenant_id || msg.status !== 'queued') return;
    const chat = await this.store.chat(msg.tenant_id, msg.chat_id);
    const account = chat && (await this.store.accountById(chat.account_id));
    const client = account && account.tenant_id === msg.tenant_id ? this.client(account) : null;
    if (!client || !chat) throw new PermanentJobError('WhatsApp is not connected or not approved for this business.');
    if (!within24h(chat.last_inbound_at)) {
      throw new PermanentJobError('More than 24 hours since the customer last wrote. WhatsApp allows only approved template messages now.');
    }
    const out: Outbound = msg.kind === 'image' && msg.media_url
      ? { kind: 'image', link: msg.media_url, caption: msg.body ?? undefined }
      : { kind: 'text', body: msg.body ?? '' };
    const r = await client.send(chat.wa_id, out);
    if (r.ok) {
      await this.db.exec(`UPDATE wa_message SET status = 'sent', wa_message_id = ?, error = NULL WHERE id = ? AND status = 'queued'`, [r.id ?? null, msg.id]);
      return;
    }
    if (r.retryable) throw new Error(r.error ?? 'Send failed');
    throw new PermanentJobError(r.error ?? 'Send failed');
  }

  /** The job behind a message gave up: show it as failed in the inbox. */
  async markSendFailed(job: WaJob, error: string) {
    await this.db.exec(`UPDATE wa_message SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'`, [error.slice(0, 500), Number(job.payload.messageId)]);
  }
}
