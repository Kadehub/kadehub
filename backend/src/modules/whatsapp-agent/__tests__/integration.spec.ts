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
import { WaPlans, addMonths } from '../wa-plans';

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
let ACCOUNT = 0; // TENANT's first number, made before 503 (one number per business) and carried over by it
let NEW_ACCOUNT = 0; // NEW_TENANT's number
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
  let plans: WaPlans;
  const gateway = new FakeGateway();
  let createdOrders = 0;

  beforeAll(async () => {
    if (!new URL(url).pathname.toLowerCase().includes('test')) throw new Error('Refusing to run: the database name must contain "test"');
    sent.length = 0; // shared across the databases this suite runs on
    ds = new DataSource({ type: type as any, url, synchronize: false } as any);
    await ds.initialize();
    const pg = type === 'postgres';
    const userT = pg ? '"user"' : '`user`';
    for (const t of ['cod_access', 'payment_transaction', 'subscription', 'package', 'cod_order', 'cod_item', 'cod_business', 'tenant', userT]) await ds.query(`DROP TABLE IF EXISTS ${t}`);
    const id = pg ? 'SERIAL PRIMARY KEY' : 'INT NOT NULL AUTO_INCREMENT PRIMARY KEY';
    await ds.query(`CREATE TABLE cod_business (id ${id}, tenant_id INT NOT NULL, name VARCHAR(100) NOT NULL DEFAULT '', business_type VARCHAR(30) NOT NULL DEFAULT 'general', city VARCHAR(100) NOT NULL DEFAULT '', tagline VARCHAR(100) NOT NULL DEFAULT '', phone VARCHAR(40) NOT NULL DEFAULT '')`);
    await ds.query(`CREATE TABLE cod_item (id ${id}, tenant_id INT NOT NULL, name VARCHAR(255) NOT NULL, sku VARCHAR(100) NOT NULL, category VARCHAR(100) NOT NULL DEFAULT 'Uncategorized', selling_price DECIMAL(14,2) NOT NULL DEFAULT 0, stock_quantity INT NOT NULL DEFAULT 0, image_url VARCHAR(500) NULL, buying_price DECIMAL(14,2) NOT NULL DEFAULT 0)`);
    await ds.query(`CREATE TABLE cod_order (id ${id}, tenant_id INT NOT NULL, invoice_number VARCHAR(40) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'pending', total_amount DECIMAL(14,2) NOT NULL DEFAULT 0, customer_phone VARCHAR(40) NOT NULL DEFAULT '', tracking_number VARCHAR(100) NULL, notes TEXT NULL, created_at ${pg ? 'TIMESTAMPTZ' : 'DATETIME(3)'} NOT NULL DEFAULT CURRENT_TIMESTAMP${pg ? '' : '(3)'})`);
    // Just the columns the approval queue reads
    await ds.query(`CREATE TABLE tenant (id ${id}, name VARCHAR(255) NOT NULL)`);
    await ds.query(`CREATE TABLE ${userT} (id ${id}, tenant_id INT NOT NULL, name VARCHAR(255) NOT NULL, email VARCHAR(255) NOT NULL, role VARCHAR(20) NOT NULL, disabled_at ${pg ? 'TIMESTAMPTZ' : 'DATETIME(3)'} NULL)`);
    // What the COD trial and lock reads (platform/cod-lock.service); the trial starts on first use
    const ts = pg ? 'TIMESTAMP' : 'DATETIME';
    await ds.query(`CREATE TABLE cod_access (id ${id}, tenant_id INT NOT NULL UNIQUE, trial_ends_at ${ts} NOT NULL, setup_waived_at ${ts} NULL, setup_waived_by INT NULL)`);
    await ds.query(`CREATE TABLE package (id ${id}, slug VARCHAR(100) NOT NULL)`);
    await ds.query(`CREATE TABLE subscription (id ${id}, tenant_id INT NOT NULL, package_id INT NULL, product VARCHAR(20) NOT NULL, status VARCHAR(20) NOT NULL, payment_status VARCHAR(20) NOT NULL, expires_at ${ts} NULL)`);
    await ds.query(`CREATE TABLE payment_transaction (id ${id}, tenant_id INT NOT NULL, package_id INT NOT NULL, status VARCHAR(20) NOT NULL)`);
    // Everything before 503, then a business with its number, a chat and AI usage in the old one-number shape
    const multi = WHATSAPP_AGENT_MIGRATIONS.findIndex(m => m.id === '503_whatsapp_multi_number');
    for (const m of WHATSAPP_AGENT_MIGRATIONS.slice(0, multi)) await m.up(ds, type);
    // Already live when packages arrived (504): it gets no free replies
    await ds.query(`INSERT INTO wa_account (tenant_id, verify_token, approval_status) VALUES (${TENANT}, 'old-verify-token', 'approved')`);
    await ds.query(`INSERT INTO wa_chat (tenant_id, wa_id) VALUES (${TENANT}, '94770000001')`);
    await ds.query(`INSERT INTO wa_ai_usage (tenant_id, month, purpose, model, cost_usd) VALUES (${TENANT}, '2026-01', 'reply', 'm', 0.5)`);
    // 503 onwards, then each again: a run that stopped halfway must be able to run again
    for (const m of WHATSAPP_AGENT_MIGRATIONS.slice(multi)) await m.up(ds, type);
    for (const m of WHATSAPP_AGENT_MIGRATIONS.slice(multi)) await m.up(ds, type);

    db = new EaDb(ds);
    store = new WaStore(db);
    jobs = new WaJobs(db);
    plans = new WaPlans(db);
    engine = new WaEngine(db, store, jobs, gateway, plans);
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
    admin = new WaAdminService(db, store, jobs, engine, plans);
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
    approvals = new WaApprovalService(db, store, plans);

    await db.insert('cod_business', { tenant_id: TENANT, name: 'Pen Shop', city: 'Panadura' });
    await db.insert('cod_item', { tenant_id: TENANT, name: 'Heat erasable pen black', sku: 'PEN-BLK', category: 'Pens', selling_price: 70, stock_quantity: 500, buying_price: 20 });
    await db.insert('cod_item', { tenant_id: OTHER_TENANT, name: 'Other shop pen', sku: 'PEN-BLK', selling_price: 1, stock_quantity: 5 });
    ACCOUNT = (await store.ensureAccount(TENANT)).id;
    await store.updateAccount(ACCOUNT, {
      phone_number_id: '111', waba_id: '222', access_token_enc: encryptWaSecret('token'), app_secret_enc: encryptWaSecret(APP_SECRET),
      ai_enabled: true, reply_mode: 'auto', delivery_charge: 350, approval_status: 'approved',
    });
    // The shop number runs on a paid AI package (a number with none doesn't answer: tested below)
    await plans.activate(TENANT, 'wa-ai-standard', ACCOUNT, 'test-standard-1');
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

  it('503 moved the old number\'s chat and AI usage onto it, and it is still the business\'s first number', async () => {
    const numbers = await store.accounts(TENANT);
    expect(numbers.map(n => n.id)).toEqual([ACCOUNT]);
    expect(numbers[0]).toMatchObject({ verify_token: 'old-verify-token', assistant_type: 'shop', label: null });
    const [chat] = await db.rows(`SELECT account_id FROM wa_chat WHERE wa_id = '94770000001'`);
    expect(Number(chat.account_id)).toBe(ACCOUNT);
    expect(await engine.monthSpend(ACCOUNT, '2026-01')).toBe(0.5);
    // 504 gave the live number nothing for free: its only package is the one bought in beforeAll
    const periods = await db.rows('SELECT payment_ref FROM wa_ai_plan WHERE account_id = ?', [ACCOUNT]);
    expect(periods.map(p => p.payment_ref)).toEqual(['test-standard-1']);
  });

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
    const usage = await db.rows('SELECT cost_usd FROM wa_ai_usage WHERE account_id = ? AND month <> ?', [ACCOUNT, '2026-01']);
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
    await store.updateAccount(ACCOUNT, { reply_mode: 'approve' });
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
    await store.updateAccount(ACCOUNT, { reply_mode: 'auto' });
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
    await store.updateAccount(ACCOUNT, { monthly_budget_usd: 0 });
    const calls = gateway.requests.length;
    await post(payload('wamid.7', 'hello?'));
    await drain();
    expect(gateway.requests.length).toBe(calls);
    const [after] = await db.rows('SELECT attention_reason FROM wa_chat WHERE id = ?', [chat.id]);
    expect(after.attention_reason).toMatch(/budget/);
    await store.updateAccount(ACCOUNT, { monthly_budget_usd: 10 });
  });

  it('every AI reply counts against the number\'s package; when the replies run out the AI stops until more are bought', async () => {
    const period = (await plans.current(ACCOUNT))!;
    expect(period).toMatchObject({ plan_slug: 'wa-ai-standard', source: 'purchase', replies: 4000 });
    expect(period.used).toBeGreaterThan(0); // the replies in the tests above
    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    await admin.setHandler(TENANT, Number(chat.id), 'ai');
    await db.exec('UPDATE wa_ai_plan SET replies_used = replies WHERE id = ?', [period.id]);
    const calls = gateway.requests.length;
    await post(payload('wamid.quota.1', 'still there?'));
    await drain();
    expect(gateway.requests.length).toBe(calls);
    const [after] = await db.rows('SELECT attention_reason FROM wa_chat WHERE id = ?', [chat.id]);
    expect(after.attention_reason).toMatch(/used all 4000 replies/);
    // A top-up adds 1,000 to the running month, once per payment
    await plans.activate(TENANT, 'wa-ai-topup-1000', ACCOUNT, 'test-topup-1');
    await plans.activate(TENANT, 'wa-ai-topup-1000', ACCOUNT, 'test-topup-1');
    expect(await plans.current(ACCOUNT)).toMatchObject({ id: period.id, extra: 1000, limit: 5000, left: 1000 });
    // The owner sees it in the number's settings and the header
    const s = await admin.settings(TENANT, ACCOUNT);
    expect(s.ai_package.current).toMatchObject({ limit: 5000, used: 4000 });
    expect(s.ai_package.offers.plans.map(p => p.replies)).toEqual([500, 1500, 4000, 10000]);
    const o = await admin.overview(TENANT);
    expect(o.numbers.find(n => n.id === ACCOUNT)!.ai_package).toMatchObject({ used: 4000, limit: 5000 });
  });

  it('a number with no AI package running does not answer', async () => {
    const [chat] = await db.rows('SELECT id FROM wa_chat WHERE wa_id = ?', ['94771234567']);
    await admin.setHandler(TENANT, Number(chat.id), 'ai');
    const saved = await db.rows('SELECT id, ends_at FROM wa_ai_plan WHERE account_id = ?', [ACCOUNT]);
    await db.exec('UPDATE wa_ai_plan SET ends_at = ? WHERE account_id = ?', [new Date(Date.now() - 1000), ACCOUNT]);
    const calls = gateway.requests.length;
    await post(payload('wamid.quota.2', 'hello again'));
    await drain();
    expect(gateway.requests.length).toBe(calls);
    const [after] = await db.rows('SELECT attention_reason FROM wa_chat WHERE id = ?', [chat.id]);
    expect(after.attention_reason).toMatch(/no AI package/);
    for (const r of saved) await db.exec('UPDATE wa_ai_plan SET ends_at = ? WHERE id = ?', [r.ends_at, r.id]);
    await db.exec('UPDATE wa_ai_plan SET replies_used = 0 WHERE account_id = ?', [ACCOUNT]);
  });

  it('renewals queue after the running package, a bigger one starts now and moves them back, and a payment applies once', async () => {
    const id = await store.createAccount(OTHER_TENANT, { label: 'Plans test', assistant_type: 'shop' });
    await store.updateAccount(id, { approval_status: 'approved' });
    const t0 = new Date(Date.now() - 60_000);
    await plans.activate(OTHER_TENANT, 'wa-ai-starter', id, 'pay-a', { now: t0 });
    const a = (await plans.current(id))!;
    expect(a).toMatchObject({ plan_slug: 'wa-ai-starter', replies: 500 });
    expect(a.ends_at.getTime()).toBe(addMonths(t0, 1).getTime());
    // Same package again: starts when this one ends. Sent twice (webhook and return page): applied once
    await plans.activate(OTHER_TENANT, 'wa-ai-starter', id, 'pay-b', { now: t0 });
    await plans.activate(OTHER_TENANT, 'wa-ai-starter', id, 'pay-b', { now: t0 });
    let next = await plans.upcoming(id);
    expect(next).toHaveLength(1);
    expect(next[0].starts_at.getTime()).toBe(a.ends_at.getTime());
    // A smaller package also waits; a bigger one starts now
    const now = new Date();
    await plans.activate(OTHER_TENANT, 'wa-ai-business', id, 'pay-c', { now });
    const c = (await plans.current(id))!;
    expect(c).toMatchObject({ plan_slug: 'wa-ai-business', replies: 10000 });
    const [old] = await db.rows('SELECT ends_at FROM wa_ai_plan WHERE payment_ref = ?', ['pay-a']);
    expect(new Date(old.ends_at).getTime()).toBe(now.getTime());
    next = await plans.upcoming(id);
    expect(next[0].starts_at.getTime()).toBe(c.ends_at.getTime());
    // Paying for another business's number is refused before payment
    await expect(plans.assertPurchasable(TENANT, 'wa-ai-lite', id)).rejects.toThrow(/not found/);
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-lite', undefined)).rejects.toThrow(/Choose the WhatsApp number/);
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-setup', undefined)).resolves.toBeUndefined();
  });

  it('extra replies and packages are only sold where they can be used', async () => {
    const id = await store.createAccount(OTHER_TENANT, { label: 'Not live', assistant_type: 'shop' });
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-lite', id)).rejects.toThrow(/approved this number/);
    await store.updateAccount(id, { approval_status: 'approved' });
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-lite', id)).resolves.toBeUndefined();
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-topup-1000', id)).rejects.toThrow(/Buy a package first/);
    // No free trial: an approved number has no replies until a package is bought, and none once it ends
    expect(await plans.current(id)).toBeNull();
    await plans.activate(OTHER_TENANT, 'wa-ai-lite', id, 'pay-first');
    expect(await plans.current(id)).toMatchObject({ plan_slug: 'wa-ai-lite', source: 'purchase' });
    await expect(plans.assertPurchasable(OTHER_TENANT, 'wa-ai-topup-1000', id)).resolves.toBeUndefined();
    await db.exec('UPDATE wa_ai_plan SET ends_at = ? WHERE account_id = ?', [new Date(Date.now() - 1000), id]);
    expect(await plans.current(id)).toBeNull();
    // The one-time KadeHub setup is not a WhatsApp AI package
    await plans.activate(OTHER_TENANT, 'kadehub-setup', id, 'pay-setup');
    expect(await plans.current(id)).toBeNull();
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
  const connectNew = async (phone = '333', token = 'new-token') => {
    const s = await admin.connect(NEW_TENANT, { phone_number_id: phone, waba_id: '444', access_token: token, app_secret: 'new-secret' }, undefined, fakeApi);
    NEW_ACCOUNT = s.number.id;
    return s;
  };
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
    await expect(admin.connect(OTHER_TENANT, { phone_number_id: '333', waba_id: '444', access_token: 't', app_secret: 's' }, undefined, fakeApi)).rejects.toThrow(/another KadeHub account/);
    expect((await approvals.pendingCount()).count).toBe(1);
    const [row] = await approvals.list('pending');
    expect(row).toMatchObject({ id: NEW_ACCOUNT, tenant_id: NEW_TENANT, business_name: 'New Shop', assistant_type: 'shop', numbers_in_business: 1, owner_email: 'owner@example.test', status: 'pending', display_phone: '+94 77 000 0009' });
  });

  it('a rejected request shows the reason to the owner, who can fix it and send it again', async () => {
    await expect(approvals.reject(SUPER_ADMIN, NEW_ACCOUNT, '  ')).rejects.toThrow(/reason/);
    await approvals.reject(SUPER_ADMIN, NEW_ACCOUNT, 'Business name does not match the Meta verified name.');
    const s1 = await admin.settings(NEW_TENANT);
    expect(s1.connection.approval).toMatchObject({ status: 'rejected', note: 'Business name does not match the Meta verified name.' });
    await expect(approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 20 })).rejects.toThrow(/rejected/);
    const s2 = await connectNew();
    expect(s2.connection.approval).toMatchObject({ status: 'pending', note: null });
  });

  it('approving re-checks with Meta, subscribes the app, sets the AI limits and makes the number live', async () => {
    meta.fail = 'Invalid OAuth access token';
    await expect(approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 25 })).rejects.toThrow(/Invalid OAuth/);
    expect((await admin.settings(NEW_TENANT)).connection.approval.status).toBe('pending');
    meta.fail = '';
    const subs = meta.subscribeCalls;
    await approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 25, effort: 'high', max_replies_per_hour: 5 });
    expect(meta.subscribeCalls).toBe(subs + 1);
    await expect(approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 25 })).rejects.toThrow(/approved/);
    const s1 = await admin.settings(NEW_TENANT);
    expect(s1.connection).toMatchObject({ connected: true, approval: { status: 'approved' } });
    expect(s1.ai.ai_enabled).toBe(false); // the owner switches the AI on
    expect(s1.usage.budget_usd).toBe(25);
    expect(s1.ai).not.toHaveProperty('effort');
    expect(await store.accountById(NEW_ACCOUNT)).toMatchObject({ monthly_budget_usd: 25, effort: 'high', max_replies_per_hour: 5 });
    // The owner can't change the AI limits: they aren't settings any more
    const s2 = await admin.saveSettings(NEW_TENANT, { monthly_budget_usd: 500, effort: 'low', ai_enabled: true } as any);
    expect(s2.ai.ai_enabled).toBe(true);
    expect(await store.accountById(NEW_ACCOUNT)).toMatchObject({ monthly_budget_usd: 25, effort: 'high' });
    // Only the super admin changes them, clamped to the platform limit
    await expect(approvals.setAiLimits(SUPER_ADMIN, NEW_ACCOUNT, {})).rejects.toThrow(/Nothing/);
    await approvals.setAiLimits(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 1e6, max_replies_per_hour: 30 });
    expect(await store.accountById(NEW_ACCOUNT)).toMatchObject({ monthly_budget_usd: 100, effort: 'high', max_replies_per_hour: 30 });
    await approvals.setAiLimits(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 25 });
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
    await approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 25 });
  });

  it('suspending stops receiving and sending, and the owner can\'t undo it by sending details again', async () => {
    await admin.saveSettings(NEW_TENANT, { ai_enabled: true });
    await approvals.suspend(SUPER_ADMIN, NEW_ACCOUNT, 'Spam complaints from customers.');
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
    await approvals.approve(SUPER_ADMIN, NEW_ACCOUNT, { monthly_budget_usd: 10 });
    expect((await admin.settings(NEW_TENANT)).connection.approval.status).toBe('approved');
    expect((await approvals.list('approved')).map(r => r.tenant_id)).toContain(NEW_TENANT);
  });
  // ───────────── a second number on the same business: a class that answers enquiries ─────────────

  let CLASS_ACCOUNT = 0;
  const postClass = (id: string, text: string) => {
    const base = payload(id, text);
    const body = { ...base, entry: [{ changes: [{ field: 'messages', value: { ...base.entry[0].changes[0].value, metadata: { phone_number_id: '666' } } }] }] };
    return post(body, 'class-secret');
  };

  it('a business adds a second number for its class, approved and budgeted on its own', async () => {
    const added = await admin.addNumber(TENANT, { label: 'Bright Classes', assistant_type: 'enquiries' });
    CLASS_ACCOUNT = added.number.id;
    expect(added.number).toMatchObject({ label: 'Bright Classes', assistant_type: 'enquiries' });
    expect(added.connection.verify_token).not.toBe('old-verify-token');
    // A number the business already has can't be added again as another one
    await expect(admin.connect(TENANT, { phone_number_id: '111', waba_id: '222', access_token: 't', app_secret: 's' }, CLASS_ACCOUNT, fakeApi))
      .rejects.toThrow(/already added to your account/);
    await admin.connect(TENANT, { phone_number_id: '666', waba_id: '222', access_token: 'class-token', app_secret: 'class-secret' }, CLASS_ACCOUNT, fakeApi);
    // Another business can't open it
    await expect(admin.settings(OTHER_TENANT, CLASS_ACCOUNT)).rejects.toThrow(/not found/);
    const waiting = await approvals.list('pending');
    expect(waiting.find(r => r.id === CLASS_ACCOUNT)).toMatchObject({ tenant_id: TENANT, label: 'Bright Classes', assistant_type: 'enquiries', numbers_in_business: 2 });
    await approvals.approve(SUPER_ADMIN, CLASS_ACCOUNT, { monthly_budget_usd: 5 });
    // Approval gives no free replies; the class number gets its own package
    expect(await plans.current(CLASS_ACCOUNT)).toBeNull();
    await approvals.grantPackage(SUPER_ADMIN, CLASS_ACCOUNT, 'wa-ai-starter');
    expect(await plans.current(CLASS_ACCOUNT)).toMatchObject({ plan_slug: 'wa-ai-starter', source: 'admin', replies: 500 });
    await admin.saveSettings(TENANT, {
      ai_enabled: true, reply_mode: 'auto', business_notes: 'Grade 10 and 11 maths, Saturdays 8-12 in Panadura. Fee Rs. 2,500 a month.',
    }, CLASS_ACCOUNT);
    // The shop number kept its own budget and settings
    expect(await store.accountById(ACCOUNT)).toMatchObject({ monthly_budget_usd: 10, assistant_type: 'shop', business_notes: '' });
    const overview = await admin.overview(TENANT);
    expect(overview.numbers.map(n => [n.id, n.assistant_type, n.connected])).toEqual([[ACCOUNT, 'shop', true], [CLASS_ACCOUNT, 'enquiries', true]]);
  });

  it('the class number answers from its own notes with only the enquiry tools, in a chat of its own', async () => {
    const before = gateway.requests.length;
    gateway.responses.push(
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'c1', name: 'save_enquiry', input: { student_name: 'Kavindu Perera', grade: 'Grade 10', class_wanted: 'Maths', contact_phone: null, notes: null } }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Details ලැබුණා 👍 Team එක confirm කරන්න call කරයි.' }] },
    );
    await postClass('wamid.class.1', 'Kavindu Perera, grade 10, maths class ekata join wenna');
    await drain();
    expect(gateway.requests.length).toBe(before + 2);
    const req = gateway.requests[before];
    expect(req.tools.map((t: any) => t.name).sort()).toEqual(['escalate_to_human', 'remember_customer', 'save_enquiry']);
    expect(req.system[0].text).toContain('Bright Classes');
    expect(req.system[0].text).toContain('Saturdays 8-12');
    expect(req.system[0].text).not.toContain('Pen Shop');
    expect(req.system[0].text).not.toContain('Cash on Delivery');
    expect(req.system[1].text).not.toContain('Cart');
    // The same customer writing to both numbers has two chats
    const chats = await db.rows('SELECT id, account_id, handler, attention_reason, memory FROM wa_chat WHERE tenant_id = ? AND wa_id = ? ORDER BY id', [TENANT, '94771234567']);
    expect(chats.map((c: any) => Number(c.account_id))).toEqual([ACCOUNT, CLASS_ACCOUNT]);
    const cls = chats[1];
    expect(cls.handler).toBe('ai');
    expect(cls.attention_reason).toMatch(/class enquiry: Kavindu Perera, Grade 10, Maths/);
    expect(JSON.parse(cls.memory)).toMatchObject({ Student: 'Kavindu Perera', 'Grade / level': 'Grade 10', 'Class wanted': 'Maths' });
    expect(sent[sent.length - 1].msg.body).toContain('Team එක');
    // Its cost counts against its own budget only
    expect(await engine.monthSpend(CLASS_ACCOUNT)).toBeGreaterThan(0);
    expect((await admin.chats(TENANT, 'all', '', CLASS_ACCOUNT)).map(c => c.id)).toEqual([Number(cls.id)]);
    expect((await admin.chat(TENANT, Number(cls.id))).assistant_type).toBe('enquiries');
  });

  it('a number that never went live can be removed; a live one or the only one can\'t', async () => {
    await expect(admin.removeNumber(TENANT, CLASS_ACCOUNT)).rejects.toThrow(/never approved/);
    const extra = await admin.addNumber(TENANT, { assistant_type: 'shop' });
    await admin.removeNumber(TENANT, extra.number.id);
    expect((await store.accounts(TENANT)).map(a => a.id)).toEqual([ACCOUNT, CLASS_ACCOUNT]);
    await expect(admin.removeNumber(NEW_TENANT, NEW_ACCOUNT)).rejects.toThrow(/only WhatsApp number/);
    await expect(admin.removeNumber(OTHER_TENANT, CLASS_ACCOUNT)).rejects.toThrow(/not found/);
  });

  it('suspending the class number leaves the shop number working', async () => {
    await approvals.suspend(SUPER_ADMIN, CLASS_ACCOUNT, 'Unpaid this month.');
    expect((await postClass('wamid.class.2', 'hi')).accepted).toBe(0);
    expect((await post(payload('wamid.shop.after', 'hi'))).accepted).toBe(1);
    expect((await store.accountById(ACCOUNT))!.approval_status).toBe('approved');
  });

  it('a locked KadeHub account gets no AI reply, and the chat asks for a person', async () => {
    await db.exec('UPDATE cod_access SET trial_ends_at = ? WHERE tenant_id = ?', [new Date(Date.now() - 1000), TENANT]);
    const body = payload('wamid.locked.1', 'pen thiyenawada?');
    body.entry[0].changes[0].value.contacts[0].wa_id = '94779999999';
    body.entry[0].changes[0].value.messages[0].from = '94779999999';
    const calls = gateway.requests.length;
    expect((await post(body)).accepted).toBe(1);
    await drain();
    expect(gateway.requests.length).toBe(calls);
    const [chat] = await db.rows('SELECT needs_attention, attention_reason FROM wa_chat WHERE account_id = ? AND wa_id = ?', [ACCOUNT, '94779999999']);
    expect(Boolean(Number(chat.needs_attention))).toBe(true);
    expect(chat.attention_reason).toMatch(/account is locked/);
  });
});
