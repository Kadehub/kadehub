import 'reflect-metadata';
import { createHmac } from 'crypto';
import { DataSource } from 'typeorm';
import { WHATSAPP_AGENT_MIGRATIONS } from '../../../database/migrations-whatsapp-agent';
import { EaDb } from '../../email-agent/ea-db';
import type { AiGateway } from '../../email-agent/ai.service';
import { WaStore, isLive } from '../wa-store';
import { WaApprovalService } from '../wa-approval.service';
import { WaJobs } from '../wa-jobs';
import { WaEngine } from '../wa-engine.service';
import { WaWorker } from '../wa-worker.service';
import { WaAdminService } from '../wa-admin.service';
import { WaOrdersService, draftMarker } from '../wa-orders.service';
import { WaWebhookController } from '../wa.controller';
import { encryptWaSecret } from '../wa-secrets';
import { CloudApi } from '../wa-cloud-api';

/**
 * Runs the wa_ SQL against a real database, because the guarantees under test are atomic SQL (dedup, job claims,
 * chat leases, exactly-once order creation). Claude, the WhatsApp Cloud API and COD order creation are fakes: nothing
 * here sends a message or spends money.
 *
 * Set WA_TEST_MYSQL_URL and/or WA_TEST_PG_URL. Refused unless the database name contains "test": the suite drops tables.
 */
const TARGETS = [
  ['mysql', process.env.WA_TEST_MYSQL_URL],
  ['postgres', process.env.WA_TEST_PG_URL],
].filter(([, url]) => url) as Array<['mysql' | 'postgres', string]>;

const TENANT = 7;
const OTHER_TENANT = 8;
const NEW_TENANT = 9; // goes through KadeHub's approval in the last tests
const SUPER_ADMIN = { sub: 900, tenant_id: 1 };
const APP_SECRET = 'seller-app-secret';
process.env.WA_SECRET_KEY = 'k'.repeat(40);

class FakeGateway implements AiGateway {
  responses: any[] = [];
  requests: any[] = [];
  isConfigured() { return true; }
  async create(req: any) {
    this.requests.push(req);
    const next = this.responses.shift();
    if (!next) throw new Error('No fake response queued');
    return { model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 100 }, ...next };
  }
}

const sent: Array<{ to: string; msg: any }> = [];

(TARGETS.length ? describe : describe.skip).each(TARGETS.length ? TARGETS : [['none', '']])('WhatsApp assistant on %s', (type, url) => {
  let ds: DataSource;
  let db: EaDb;
  let store: WaStore;
  let jobs: WaJobs;
  let engine: WaEngine;
  let worker: WaWorker;
  let admin: WaAdminService;
  let orders: WaOrdersService;
  let webhook: WaWebhookController;
  let approvals: WaApprovalService;
  const gateway = new FakeGateway();
  let createdOrders = 0;

  beforeAll(async () => {
    if (!new URL(url).pathname.toLowerCase().includes('test')) throw new Error('Refusing to run: the database name must contain "test"');
    sent.length = 0; // shared across the databases this suite runs on
    ds = new DataSource({ type: type as any, url, synchronize: false } as any);
    await ds.initialize();
    const pg = type === 'postgres';
    const userT = pg ? '"user"' : '`user`';
    for (const t of ['cod_order', 'cod_item', 'cod_business', 'tenant', userT]) await ds.query(`DROP TABLE IF EXISTS ${t}`);
    const id = pg ? 'SERIAL PRIMARY KEY' : 'INT NOT NULL AUTO_INCREMENT PRIMARY KEY';
    await ds.query(`CREATE TABLE cod_business (id ${id}, tenant_id INT NOT NULL, name VARCHAR(100) NOT NULL DEFAULT '', business_type VARCHAR(30) NOT NULL DEFAULT 'general', city VARCHAR(100) NOT NULL DEFAULT '', tagline VARCHAR(100) NOT NULL DEFAULT '', phone VARCHAR(40) NOT NULL DEFAULT '')`);
    await ds.query(`CREATE TABLE cod_item (id ${id}, tenant_id INT NOT NULL, name VARCHAR(255) NOT NULL, sku VARCHAR(100) NOT NULL, category VARCHAR(100) NOT NULL DEFAULT 'Uncategorized', selling_price DECIMAL(14,2) NOT NULL DEFAULT 0, stock_quantity INT NOT NULL DEFAULT 0, image_url VARCHAR(500) NULL, buying_price DECIMAL(14,2) NOT NULL DEFAULT 0)`);
    await ds.query(`CREATE TABLE cod_order (id ${id}, tenant_id INT NOT NULL, invoice_number VARCHAR(40) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'pending', total_amount DECIMAL(14,2) NOT NULL DEFAULT 0, customer_phone VARCHAR(40) NOT NULL DEFAULT '', tracking_number VARCHAR(100) NULL, notes TEXT NULL, created_at ${pg ? 'TIMESTAMPTZ' : 'DATETIME(3)'} NOT NULL DEFAULT CURRENT_TIMESTAMP${pg ? '' : '(3)'})`);
    // Just the columns the approval queue reads
    await ds.query(`CREATE TABLE tenant (id ${id}, name VARCHAR(255) NOT NULL)`);
    await ds.query(`CREATE TABLE ${userT} (id ${id}, tenant_id INT NOT NULL, name VARCHAR(255) NOT NULL, email VARCHAR(255) NOT NULL, role VARCHAR(20) NOT NULL, disabled_at ${pg ? 'TIMESTAMPTZ' : 'DATETIME(3)'} NULL)`);
    for (const m of WHATSAPP_AGENT_MIGRATIONS) await m.up(ds, type);

    db = new EaDb(ds);
    store = new WaStore(db);
    jobs = new WaJobs(db);
    engine = new WaEngine(db, store, jobs, gateway);
    // Every Cloud API call is faked
    engine.client = (account: any) => {
      if (!isLive(account)) return null;
      return {
        send: async (to: string, msg: any) => { sent.push({ to, msg }); return { ok: true, id: `wamid.out.${sent.length}` }; },
        markRead: async () => undefined,
        downloadMedia: async () => null,
      } as unknown as CloudApi;
    };
    worker = new WaWorker(jobs, engine);
    admin = new WaAdminService(db, store, jobs, engine);
    // createOrder stands in for CodService: it writes a cod_order the way the real one does, with the notes marker
    const fakeCod = {
      createOrder: async (actor: any, dto: any) => {
        createdOrders++;
        const total = dto.lines.reduce((s: number, l: any) => s + l.quantity * l.unit_price, 0) + dto.delivery_charge;
        const newId = await db.insert('cod_order', {
          tenant_id: actor.tenant_id, invoice_number: `INV-2026-${String(createdOrders).padStart(4, '0')}`, total_amount: total,
          customer_phone: dto.customer_phone, notes: dto.notes,
        });
        return { id: newId, invoice_number: `INV-2026-${String(createdOrders).padStart(4, '0')}`, total_amount: total };
      },
    };
    orders = new WaOrdersService(db, store, jobs, fakeCod as any);
    webhook = new WaWebhookController(store, engine);
    approvals = new WaApprovalService(db, store);

    await db.insert('cod_business', { tenant_id: TENANT, name: 'Pen Shop', city: 'Panadura' });
    await db.insert('cod_item', { tenant_id: TENANT, name: 'Heat erasable pen black', sku: 'PEN-BLK', category: 'Pens', selling_price: 70, stock_quantity: 500, buying_price: 20 });
    await db.insert('cod_item', { tenant_id: OTHER_TENANT, name: 'Other shop pen', sku: 'PEN-BLK', selling_price: 1, stock_quantity: 5 });
    await store.ensureAccount(TENANT);
    await store.updateAccount(TENANT, {
      phone_number_id: '111', waba_id: '222', access_token_enc: encryptWaSecret('token'), app_secret_enc: encryptWaSecret(APP_SECRET),
      ai_enabled: true, reply_mode: 'auto', delivery_charge: 350, approval_status: 'approved',
    });
    await db.insert('tenant', { name: 'New Shop Pvt' });
    await db.insert('cod_business', { tenant_id: NEW_TENANT, name: 'New Shop' });
    await db.insert(userT, { tenant_id: NEW_TENANT, name: 'Owner', email: 'owner@example.test', role: 'ADMIN' });
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  const payload = (id: string, text: string) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '111' },
      contacts: [{ wa_id: '94771234567', profile: { name: 'Nimal' } }],
      messages: [{ id, from: '94771234567', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
    } }] }],
  });
  const post = (body: any, secret = APP_SECRET) => {
    const raw = Buffer.from(JSON.stringify(body));
    return webhook.receive({ body, rawBody: raw } as any, `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  };
  /** Makes queued jobs due now and runs them. */
  const drain = async () => {
    await db.exec(`UPDATE wa_job SET run_after = ? WHERE status = 'queued'`, [new Date(Date.now() - 1000)]);
    process.env.WA_WORKER = 'on';
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try { return await worker.tick(); } finally { process.env.NODE_ENV = saved; }
  };

  it('rejects a webhook signed with the wrong secret and stores nothing', async () => {
    await expect(post(payload('wamid.bad', 'hi'), 'wrong')).rejects.toThrow('Bad signature');
    expect(await db.rows(`SELECT id FROM wa_message WHERE wa_message_id = 'wamid.bad'`)).toHaveLength(0);
  });

  it('stores a re-delivered message once and answers a burst with one reply', async () => {
    await post(payload('wamid.1', 'pen kiyada?'));
    await post(payload('wamid.1', 'pen kiyada?'));
    await post(payload('wamid.2', '10k ganna one'));
    const inbound = await db.rows(`SELECT id FROM wa_message WHERE direction = 'in'`);
    expect(inbound).toHaveLength(2);
    expect(await db.rows(`SELECT id FROM wa_job WHERE kind = 'respond'`)).toHaveLength(2);

    gateway.responses.push(
      { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 't1', name: 'search_products', input: { query: 'pen' } },
        { type: 'tool_use', id: 't2', name: 'cart_add', input: { item_id: 1, quantity: 10 } },
      ] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'පෑන් 10ක් **Rs. 1,050** යි 👍' }] },
    );
    await drain();
    await drain();
    // One AI turn for both messages (the earlier job saw a newer message and stood down)
    expect(gateway.requests).toHaveLength(2);
    // The other tenant's item, with the same SKU, was never visible
    expect(JSON.stringify(gateway.requests[1].messages)).not.toContain('Other shop pen');
    // Costs never reach the AI
    expect(JSON.stringify(gateway.requests[1].messages)).not.toContain('buying_price');
    expect(sent.map(s => s.msg.body)).toEqual(['පෑන් 10ක් *Rs. 1,050* යි 👍']);
    const [chat] = await db.rows('SELECT * FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    expect(JSON.parse(chat.cart)).toEqual([{ item_id: 1, quantity: 10 }]);
    const usage = await db.rows('SELECT cost_usd FROM wa_ai_usage WHERE tenant_id = ?', [TENANT]);
    expect(usage).toHaveLength(2);
  });

  it('collects delivery details, submits, and creates exactly one COD order on approval', async () => {
    gateway.responses.push(
      { stop_reason: 'tool_use', content: [
        { type: 'tool_use', id: 't3', name: 'set_delivery_details', input: { name: 'Nimal Perera', address: '12 Galle Rd, Panadura', city: 'Panadura', phone: null, notes: null } },
        { type: 'tool_use', id: 't4', name: 'submit_order', input: {} },
      ] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Total Rs. 1,050 (Cash on Delivery). Shop එක ඉක්මනින් confirm කරයි 🙏' }] },
    );
    await post(payload('wamid.3', 'Nimal Perera, 12 Galle Rd, Panadura'));
    await drain();
    const open = await orders.list(TENANT, 'open');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ status: 'awaiting_staff', total: 1050, delivery: { name: 'Nimal Perera' } });

    const actor = { sub: 5, tenant_id: TENANT, role: 'CASHIER' };
    const [a, b] = await Promise.allSettled([orders.approve(actor, open[0].id), orders.approve(actor, open[0].id)]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(createdOrders).toBe(1);
    const [order] = await db.rows('SELECT * FROM cod_order WHERE tenant_id = ?', [TENANT]);
    expect(order.notes).toContain(draftMarker(open[0].id));
    expect(order.customer_phone).toBe('0771234567');
    await drain();
    expect(sent[sent.length - 1].msg.body).toContain('INV-2026-0001');
    // Another tenant can't approve or see it
    await expect(orders.approve({ sub: 9, tenant_id: OTHER_TENANT }, open[0].id)).rejects.toThrow();
    expect(await orders.list(OTHER_TENANT, 'done')).toHaveLength(0);
  });

  it('holds replies for approval in approve mode, and a staff reply takes the chat over', async () => {
    await store.updateAccount(TENANT, { reply_mode: 'approve' });
    gateway.responses.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Order status: pending 👍' }] });
    await post(payload('wamid.4', 'order eka kohomada?'));
    const before = sent.length;
    await drain();
    expect(sent.length).toBe(before);
    const [pending] = await db.rows(`SELECT id FROM wa_message WHERE status = 'pending_approval'`);
    await admin.approveReply({ sub: 5, tenant_id: TENANT }, Number(pending.id), 'Your order is pending, it ships tomorrow 👍');
    await expect(admin.approveReply({ sub: 5, tenant_id: TENANT }, Number(pending.id))).rejects.toThrow();
    await drain();
    expect(sent[sent.length - 1].msg.body).toBe('Your order is pending, it ships tomorrow 👍');

    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    await admin.staffReply({ sub: 5, tenant_id: TENANT }, Number(chat.id), 'Hi Nimal, this is Kasun from the shop');
    await post(payload('wamid.5', 'thanks'));
    const calls = gateway.requests.length;
    await drain();
    // Human handler: the AI stays quiet
    expect(gateway.requests.length).toBe(calls);
    expect(sent[sent.length - 1].msg.body).toBe('Hi Nimal, this is Kasun from the shop');

    // Handing back doesn't make the AI answer what the person already dealt with
    await admin.setHandler(TENANT, Number(chat.id), 'ai');
    await drain();
    expect(gateway.requests.length).toBe(calls);
  });

  it('escalation hands the chat to a person and flags it', async () => {
    await store.updateAccount(TENANT, { reply_mode: 'auto' });
    gateway.responses.push(
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't9', name: 'escalate_to_human', input: { reason: 'Wants a refund' } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Team එකට කිව්වා, ඉක්මනින් reply කරයි 🙏' }] },
    );
    await post(payload('wamid.6', 'refund one'));
    await drain();
    const [chat] = await db.rows('SELECT handler, needs_attention, attention_reason FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    expect(chat.handler).toBe('human');
    expect(chat.attention_reason).toBe('Wants a refund');
    const overview = await admin.overview(TENANT);
    expect(overview.counts.attention).toBe(1);
  });

  it('stops replying once the monthly budget is used', async () => {
    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    await admin.setHandler(TENANT, Number(chat.id), 'ai');
    await store.updateAccount(TENANT, { monthly_budget_usd: 0 });
    const calls = gateway.requests.length;
    await post(payload('wamid.7', 'hello?'));
    await drain();
    expect(gateway.requests.length).toBe(calls);
    const [after] = await db.rows('SELECT attention_reason FROM wa_chat WHERE id = ?', [chat.id]);
    expect(after.attention_reason).toMatch(/budget/);
    await store.updateAccount(TENANT, { monthly_budget_usd: 10 });
  });

  it('marks a message failed when the 24-hour window has passed', async () => {
    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    await db.exec('UPDATE wa_chat SET last_inbound_at = ? WHERE id = ?', [new Date(Date.now() - 30 * 3_600_000), chat.id]);
    await expect(admin.staffReply({ sub: 5, tenant_id: TENANT }, Number(chat.id), 'late')).rejects.toThrow(/24 hours/);
    const id = await store.insertMessage({ tenant_id: TENANT, chat_id: Number(chat.id), direction: 'out', author: 'staff', body: 'late', status: 'queued' });
    await jobs.enqueue(db, TENANT, 'send', `send:${id}`, { messageId: id });
    await drain();
    const [m] = await db.rows('SELECT status, error FROM wa_message WHERE id = ?', [id]);
    expect(m.status).toBe('failed');
    expect(m.error).toMatch(/24 hours/);
  });

  // ───────────── KadeHub approval of a business's number ─────────────

  /** The business's own Meta app, faked: records what was checked and subscribed. */
  const meta = { infoCalls: 0, ownsCalls: 0, subscribeCalls: 0, fail: '' };
  const fakeApi = (_id: string, _token: string) => ({
    phoneInfo: async () => { meta.infoCalls++; return meta.fail ? { ok: false, error: meta.fail } : { ok: true, display_phone: '+94 77 000 0009', verified_name: 'New Shop' }; },
    numberInWaba: async () => { meta.ownsCalls++; return { ok: true }; },
    subscribe: async () => { meta.subscribeCalls++; return { ok: true }; },
  }) as unknown as CloudApi;
  const connectNew = (phone = '333', token = 'new-token') =>
    admin.connect(NEW_TENANT, { phone_number_id: phone, waba_id: '444', access_token: token, app_secret: 'new-secret' }, fakeApi);
  const postNew = (phone: string, id: string) => {
    const body = { ...payload(id, 'hello'), entry: [{ changes: [{ field: 'messages', value: { ...payload(id, 'hello').entry[0].changes[0].value, metadata: { phone_number_id: phone } } }] }] };
    return post(body, 'new-secret');
  };
  const newMessages = async () => (await db.rows('SELECT COUNT(*) AS n FROM wa_message WHERE tenant_id = ?', [NEW_TENANT]))[0].n;

  it('an owner\'s details are checked with Meta and wait for approval: nothing is subscribed, received or sent', async () => {
    approvals.api = fakeApi;
    const s1 = await connectNew();
    expect(s1.connection.approval.status).toBe('pending');
    expect(s1.connection.connected).toBe(false);
    expect(meta.ownsCalls).toBe(1);
    expect(meta.subscribeCalls).toBe(0);
    expect(JSON.stringify(s1)).not.toMatch(/new-token|new-secret/);
    await expect(admin.saveSettings(NEW_TENANT, { ai_enabled: true })).rejects.toThrow(/approved/);
    expect((await postNew('333', 'wamid.new.1')).accepted).toBe(0);
    expect(Number(await newMessages())).toBe(0);
    // The number is reserved while it waits: another business can't take it
    await expect(admin.connect(OTHER_TENANT, { phone_number_id: '333', waba_id: '444', access_token: 't', app_secret: 's' }, fakeApi)).rejects.toThrow(/another KadeHub account/);
    expect((await approvals.pendingCount()).count).toBe(1);
    const [row] = await approvals.list('pending');
    expect(row).toMatchObject({ tenant_id: NEW_TENANT, business_name: 'New Shop', owner_email: 'owner@example.test', status: 'pending', display_phone: '+94 77 000 0009' });
  });

  it('a rejected request shows the reason to the owner, who can fix it and send it again', async () => {
    await expect(approvals.reject(SUPER_ADMIN, NEW_TENANT, '  ')).rejects.toThrow(/reason/);
    await approvals.reject(SUPER_ADMIN, NEW_TENANT, 'Business name does not match the Meta verified name.');
    const s1 = await admin.settings(NEW_TENANT);
    expect(s1.connection.approval).toMatchObject({ status: 'rejected', note: 'Business name does not match the Meta verified name.' });
    await expect(approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 20 })).rejects.toThrow(/rejected/);
    const s2 = await connectNew();
    expect(s2.connection.approval).toMatchObject({ status: 'pending', note: null });
  });

  it('approving re-checks with Meta, subscribes the app, sets the AI limits and makes the number live', async () => {
    meta.fail = 'Invalid OAuth access token';
    await expect(approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 25 })).rejects.toThrow(/Invalid OAuth/);
    expect((await admin.settings(NEW_TENANT)).connection.approval.status).toBe('pending');
    meta.fail = '';
    const subs = meta.subscribeCalls;
    await approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 25, effort: 'high', max_replies_per_hour: 5 });
    expect(meta.subscribeCalls).toBe(subs + 1);
    await expect(approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 25 })).rejects.toThrow(/approved/);
    const s1 = await admin.settings(NEW_TENANT);
    expect(s1.connection).toMatchObject({ connected: true, approval: { status: 'approved' } });
    expect(s1.ai.ai_enabled).toBe(false); // the owner switches the AI on
    expect(s1.usage.budget_usd).toBe(25);
    expect(s1.ai).not.toHaveProperty('effort');
    expect(await store.account(NEW_TENANT)).toMatchObject({ monthly_budget_usd: 25, effort: 'high', max_replies_per_hour: 5 });
    // The owner can't change the AI limits: they aren't settings any more
    const s2 = await admin.saveSettings(NEW_TENANT, { monthly_budget_usd: 500, effort: 'low', ai_enabled: true } as any);
    expect(s2.ai.ai_enabled).toBe(true);
    expect(await store.account(NEW_TENANT)).toMatchObject({ monthly_budget_usd: 25, effort: 'high' });
    // Only the super admin changes them, clamped to the platform limit
    await expect(approvals.setAiLimits(SUPER_ADMIN, NEW_TENANT, {})).rejects.toThrow(/Nothing/);
    await approvals.setAiLimits(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 1e6, max_replies_per_hour: 30 });
    expect(await store.account(NEW_TENANT)).toMatchObject({ monthly_budget_usd: 100, effort: 'high', max_replies_per_hour: 30 });
    await approvals.setAiLimits(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 25 });
    expect((await postNew('333', 'wamid.new.2')).accepted).toBe(1);
    expect(Number(await newMessages())).toBe(1);
    expect((await approvals.pendingCount()).count).toBe(0);
  });

  it('a new token for the approved number applies at once; a different number goes back for review', async () => {
    const subs = meta.subscribeCalls;
    const same = await connectNew('333', 'rotated-token');
    expect(same.connection.approval.status).toBe('approved');
    expect(same.ai.ai_enabled).toBe(true);
    expect(meta.subscribeCalls).toBe(subs + 1);
    const moved = await connectNew('555');
    expect(moved.connection.approval.status).toBe('pending');
    expect(moved.ai.ai_enabled).toBe(false);
    expect((await postNew('555', 'wamid.new.3')).accepted).toBe(0);
    await approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 25 });
  });

  it('suspending stops receiving and sending, and the owner can\'t undo it by sending details again', async () => {
    await admin.saveSettings(NEW_TENANT, { ai_enabled: true });
    await approvals.suspend(SUPER_ADMIN, NEW_TENANT, 'Spam complaints from customers.');
    const s1 = await admin.settings(NEW_TENANT);
    expect(s1.connection).toMatchObject({ connected: false, approval: { status: 'suspended', note: 'Spam complaints from customers.' } });
    expect(s1.ai.ai_enabled).toBe(false);
    expect((await postNew('555', 'wamid.new.4')).accepted).toBe(0);
    await expect(connectNew('555')).rejects.toThrow(/paused/);
    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE tenant_id = ?', [NEW_TENANT]);
    await expect(admin.staffReply({ sub: 5, tenant_id: NEW_TENANT }, Number(chat.id), 'hi')).rejects.toThrow(/paused/);
    // A send queued before the suspension fails instead of going out
    await db.exec('UPDATE wa_chat SET last_inbound_at = ? WHERE id = ?', [new Date(), chat.id]);
    const id = await store.insertMessage({ tenant_id: NEW_TENANT, chat_id: Number(chat.id), direction: 'out', author: 'staff', body: 'queued earlier', status: 'queued' });
    await jobs.enqueue(db, NEW_TENANT, 'send', `send:${id}`, { messageId: id });
    const before = sent.length;
    await drain();
    expect(sent.length).toBe(before);
    const [m] = await db.rows('SELECT status, error FROM wa_message WHERE id = ?', [id]);
    expect(m.status).toBe('failed');
    expect(m.error).toMatch(/not approved/);
    // Approving again resumes it
    await approvals.approve(SUPER_ADMIN, NEW_TENANT, { monthly_budget_usd: 10 });
    expect((await admin.settings(NEW_TENANT)).connection.approval.status).toBe('approved');
    expect((await approvals.list('approved')).map(r => r.tenant_id)).toContain(NEW_TENANT);
  });
});
