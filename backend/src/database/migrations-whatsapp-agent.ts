import { DataSource } from 'typeorm';
import type { Migration } from './migrations';
import { WA_TRIAL } from '../modules/whatsapp-agent/wa-packages';

/**
 * Schema for the COD WhatsApp AI assistant (tables prefixed wa_). Works on Postgres (production) and MySQL/MariaDB (local).
 *
 *  wa_account      one per WhatsApp number (a tenant can have several, 503): the seller's own Cloud API number (token and
 *                  app secret encrypted), its assistant type and AI settings
 *  wa_chat         one per customer per number: who is replying (AI or a person), cart, delivery details, memory
 *  wa_message      every message in and out; inbound Meta ids are unique, so a re-delivered webhook is stored once
 *  wa_order_draft  an order the AI collected, waiting for a staff member to approve it into a real cod_order
 *  wa_job          durable queue (respond / send), claimed by compare-and-swap like ea_job
 *  wa_ai_usage     tokens and cost of every Claude call, for the per-number monthly budget (a safety cap)
 *  wa_ai_plan      a number's AI package for a month (504): replies included, added by top-ups and used
 *  wa_ai_topup     each top-up payment, so one payment adds its replies once
 */

const TABLES = ['wa_ai_topup', 'wa_ai_plan', 'wa_ai_usage', 'wa_job', 'wa_order_draft', 'wa_message', 'wa_chat', 'wa_account'];

/** Haiku: fast and cheap enough for a per-business monthly price. A super admin can pick another model per business. */
export const WA_DEFAULT_MODEL = 'claude-haiku-5-5';
/** The models a super admin can choose for a business's assistant. */
export const WA_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] as const;
/** shop: catalogue, cart and COD order requests. enquiries: a class or service business; answers questions, collects enquiries. */
export const WA_ASSISTANT_TYPES = ['shop', 'enquiries'] as const;
export type WaAssistantType = (typeof WA_ASSISTANT_TYPES)[number];

type Col = { pg: string; my: string };
const C = {
  id: { pg: 'SERIAL PRIMARY KEY', my: 'INT NOT NULL AUTO_INCREMENT PRIMARY KEY' },
  ts: { pg: 'TIMESTAMPTZ NULL', my: 'DATETIME(3) NULL' },
  tsNow: { pg: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()', my: 'DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)' },
  text: { pg: 'TEXT NULL', my: 'MEDIUMTEXT NULL' },
  bool: { pg: 'BOOLEAN NOT NULL DEFAULT FALSE', my: 'TINYINT(1) NOT NULL DEFAULT 0' },
  money: { pg: 'DECIMAL(14,2) NOT NULL DEFAULT 0', my: 'DECIMAL(14,2) NOT NULL DEFAULT 0' },
};
const same = (sql: string): Col => ({ pg: sql, my: sql });

function createTable(ds: DataSource, pg: boolean, name: string, cols: Record<string, Col>, extra: string[] = []) {
  const body = [...Object.entries(cols).map(([k, c]) => `${k} ${pg ? c.pg : c.my}`), ...extra].join(',\n  ');
  const tail = pg ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
  return ds.query(`CREATE TABLE ${name} (\n  ${body}\n)${tail}`);
}

async function index(ds: DataSource, _pg: boolean, name: string, table: string, cols: string) {
  await ds.query(`CREATE INDEX ${name} ON ${table} (${cols})`);
}

async function createSchema(ds: DataSource, pg: boolean) {
  await createTable(ds, pg, 'wa_account', {
    id: C.id,
    tenant_id: same('INT NOT NULL UNIQUE'),
    // Connection (the seller's own Meta app and number)
    phone_number_id: same('VARCHAR(40) NULL UNIQUE'),
    waba_id: same('VARCHAR(40) NULL'),
    display_phone: same('VARCHAR(40) NULL'),
    verified_name: same('VARCHAR(200) NULL'),
    access_token_enc: C.text,
    app_secret_enc: C.text,
    // Meta echoes this when the seller registers the webhook; unique per tenant
    verify_token: same('VARCHAR(64) NOT NULL UNIQUE'),
    connected_at: C.ts,
    last_error: same('VARCHAR(500) NULL'),
    // The AI starts off, and in approve-every-reply mode, until the owner turns it on
    ai_enabled: C.bool,
    reply_mode: same("VARCHAR(10) NOT NULL DEFAULT 'approve'"),
    business_notes: C.text,
    ai_instructions: C.text,
    languages: same("VARCHAR(20) NOT NULL DEFAULT 'si,en,ta'"),
    first_language: same("VARCHAR(5) NOT NULL DEFAULT 'si'"),
    delivery_charge: C.money,
    model: same(`VARCHAR(60) NOT NULL DEFAULT '${WA_DEFAULT_MODEL}'`),
    effort: same("VARCHAR(10) NOT NULL DEFAULT 'medium'"),
    monthly_budget_usd: same('DECIMAL(10,2) NOT NULL DEFAULT 10'),
    max_replies_per_hour: same('INT NOT NULL DEFAULT 20'),
    budget_alerted_month: same('VARCHAR(7) NULL'),
    created_at: C.tsNow,
    updated_at: C.tsNow,
  });

  await createTable(ds, pg, 'wa_chat', {
    id: C.id,
    tenant_id: same('INT NOT NULL'),
    wa_id: same('VARCHAR(20) NOT NULL'),
    profile_name: same('VARCHAR(200) NULL'),
    customer_name: same('VARCHAR(200) NULL'),
    // ai: the assistant replies; human: a staff member took over (or the AI escalated)
    handler: same("VARCHAR(10) NOT NULL DEFAULT 'ai'"),
    cart: C.text,
    delivery: C.text,
    memory: C.text,
    summary: C.text,
    answered_upto_id: same('INT NOT NULL DEFAULT 0'),
    summarized_upto_id: same('INT NOT NULL DEFAULT 0'),
    reply_lease_until: C.ts,
    last_inbound_at: C.ts,
    last_message_at: C.ts,
    last_message_preview: same('VARCHAR(200) NULL'),
    unread_count: same('INT NOT NULL DEFAULT 0'),
    needs_attention: C.bool,
    attention_reason: same('VARCHAR(500) NULL'),
    created_at: C.tsNow,
  }, ['CONSTRAINT wa_chat_tenant_wa UNIQUE (tenant_id, wa_id)']);
  await index(ds, pg, 'wa_chat_recent_idx', 'wa_chat', 'tenant_id, last_message_at');

  await createTable(ds, pg, 'wa_message', {
    id: C.id,
    tenant_id: same('INT NOT NULL'),
    chat_id: same('INT NOT NULL'),
    direction: same('VARCHAR(3) NOT NULL'),
    // customer | ai | staff | system
    author: same('VARCHAR(10) NOT NULL'),
    // text | image | audio | video | document | sticker | location | other
    kind: same("VARCHAR(12) NOT NULL DEFAULT 'text'"),
    body: C.text,
    media_id: same('VARCHAR(100) NULL'),
    media_url: same('VARCHAR(500) NULL'),
    mime: same('VARCHAR(100) NULL'),
    wa_message_id: same('VARCHAR(120) NULL UNIQUE'),
    // received | pending_approval | queued | sent | delivered | read | failed | discarded
    status: same("VARCHAR(20) NOT NULL DEFAULT 'received'"),
    error: same('VARCHAR(500) NULL'),
    sent_by_user_id: same('INT NULL'),
    created_at: C.tsNow,
  });
  await index(ds, pg, 'wa_message_chat_idx', 'wa_message', 'chat_id, id');
  await index(ds, pg, 'wa_message_status_idx', 'wa_message', 'tenant_id, status');

  await createTable(ds, pg, 'wa_order_draft', {
    id: C.id,
    tenant_id: same('INT NOT NULL'),
    chat_id: same('INT NOT NULL'),
    // awaiting_staff → creating → order_created | rejected | failed
    status: same("VARCHAR(20) NOT NULL DEFAULT 'awaiting_staff'"),
    order_lines: C.text,
    delivery: C.text,
    subtotal: C.money,
    delivery_charge: C.money,
    total: C.money,
    cod_order_id: same('INT NULL UNIQUE'),
    invoice_number: same('VARCHAR(40) NULL'),
    reject_reason: same('VARCHAR(500) NULL'),
    failure_reason: same('VARCHAR(500) NULL'),
    decided_by: same('INT NULL'),
    decided_at: C.ts,
    created_at: C.tsNow,
    updated_at: C.tsNow,
  });
  await index(ds, pg, 'wa_order_draft_status_idx', 'wa_order_draft', 'tenant_id, status');
  await index(ds, pg, 'wa_order_draft_chat_idx', 'wa_order_draft', 'chat_id, status');

  await createTable(ds, pg, 'wa_job', {
    id: C.id,
    tenant_id: same('INT NOT NULL'),
    kind: same('VARCHAR(20) NOT NULL'),
    idempotency_key: same('VARCHAR(190) NOT NULL UNIQUE'),
    payload: C.text,
    status: same("VARCHAR(12) NOT NULL DEFAULT 'queued'"),
    attempts: same('INT NOT NULL DEFAULT 0'),
    max_attempts: same('INT NOT NULL DEFAULT 5'),
    run_after: C.tsNow,
    lease_owner: same('VARCHAR(60) NULL'),
    lease_expires_at: C.ts,
    last_error: same('VARCHAR(1000) NULL'),
    finished_at: C.ts,
    created_at: C.tsNow,
  });
  await index(ds, pg, 'wa_job_due_idx', 'wa_job', 'status, run_after');

  await createTable(ds, pg, 'wa_ai_usage', {
    id: C.id,
    tenant_id: same('INT NOT NULL'),
    chat_id: same('INT NULL'),
    month: same('VARCHAR(7) NOT NULL'),
    purpose: same('VARCHAR(20) NOT NULL'),
    model: same('VARCHAR(60) NOT NULL'),
    input_tokens: same('INT NOT NULL DEFAULT 0'),
    output_tokens: same('INT NOT NULL DEFAULT 0'),
    cache_read_tokens: same('INT NOT NULL DEFAULT 0'),
    cache_write_tokens: same('INT NOT NULL DEFAULT 0'),
    cost_usd: same('DECIMAL(12,5) NOT NULL DEFAULT 0'),
    created_at: C.tsNow,
  });
  await index(ds, pg, 'wa_ai_usage_month_idx', 'wa_ai_usage', 'tenant_id, month');
}

async function dropEverything(ds: DataSource, pg: boolean) {
  for (const t of TABLES) await ds.query(pg ? `DROP TABLE IF EXISTS ${t} CASCADE` : `DROP TABLE IF EXISTS ${t}`);
}

export const WHATSAPP_AGENT_MIGRATIONS: Migration[] = [
  {
    id: '500_whatsapp_agent',
    up: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      // Clears a half-applied earlier attempt: the runner records a migration only once all of it succeeded
      await dropEverything(ds, pg);
      await createSchema(ds, pg);
    },
    down: async (ds, dialect) => dropEverything(ds, dialect === 'postgres'),
  },
  {
    /**
     * KadeHub approves every business's WhatsApp number before it goes live (KadeHub pays for the AI):
     *   none → pending (owner sent details, checked with Meta) → approved | rejected; approved → suspended.
     * Until approved, the webhook ignores the number, nothing is sent and the AI can't be switched on.
     */
    id: '501_whatsapp_approval',
    up: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      const col = (name: string, c: Col) => `ADD COLUMN ${name} ${pg ? c.pg : c.my}`;
      await ds.query(`ALTER TABLE wa_account ${[
        col('approval_status', same("VARCHAR(12) NOT NULL DEFAULT 'none'")),
        col('approval_note', same('VARCHAR(500) NULL')),
        col('submitted_at', C.ts),
        col('reviewed_by', same('INT NULL')),
        col('reviewed_at', C.ts),
        // The monthly AI budget limit KadeHub set for this business; NULL = the platform limit
        col('budget_cap_usd', same('DECIMAL(10,2) NULL')),
      ].join(', ')}`);
      await index(ds, pg, 'wa_account_approval_idx', 'wa_account', 'approval_status, submitted_at');
      // Numbers connected before approvals existed go to the review queue, AI off
      await ds.query(
        `UPDATE wa_account SET approval_status = 'pending', submitted_at = COALESCE(connected_at, updated_at), ai_enabled = ${pg ? 'FALSE' : '0'}
          WHERE phone_number_id IS NOT NULL AND access_token_enc IS NOT NULL`,
      );
    },
    down: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      await ds.query(pg ? 'DROP INDEX IF EXISTS wa_account_approval_idx' : 'DROP INDEX wa_account_approval_idx ON wa_account');
      await ds.query(`ALTER TABLE wa_account ${['approval_status', 'approval_note', 'submitted_at', 'reviewed_by', 'reviewed_at', 'budget_cap_usd']
        .map(c => `DROP COLUMN ${c}`).join(', ')}`);
    },
  },
  {
    /** Assistants run on Claude Haiku by default; ones still on the old default (Opus) move too. */
    id: '502_whatsapp_haiku_default',
    up: async ds => {
      await ds.query(`ALTER TABLE wa_account ALTER COLUMN model SET DEFAULT '${WA_DEFAULT_MODEL}'`);
      await ds.query(`UPDATE wa_account SET model = '${WA_DEFAULT_MODEL}' WHERE model = 'claude-opus-5-5'`);
    },
    down: async ds => {
      await ds.query(`ALTER TABLE wa_account ALTER COLUMN model SET DEFAULT 'claude-opus-5-5'`);
    },
  },
  {
    /**
     * Several WhatsApp numbers per business, each with its own assistant, settings, budget and KadeHub approval:
     *   wa_account   no longer one per tenant; label (the business name on this number) and assistant_type
     *                ('shop' takes COD orders, 'enquiries' answers questions and collects class enquiries)
     *   wa_chat      belongs to a number: the same customer writing to two numbers is two chats
     *   wa_ai_usage  belongs to a number, for its own monthly budget
     * Each step checks first, so a run that stopped halfway can simply run again.
     */
    id: '503_whatsapp_multi_number',
    up: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      if (!(await hasColumn(ds, pg, 'wa_account', 'label'))) await ds.query('ALTER TABLE wa_account ADD COLUMN label VARCHAR(100) NULL');
      if (!(await hasColumn(ds, pg, 'wa_account', 'assistant_type'))) {
        await ds.query("ALTER TABLE wa_account ADD COLUMN assistant_type VARCHAR(12) NOT NULL DEFAULT 'shop'");
      }
      for (const name of await singleColumnUniques(ds, pg, 'wa_account', 'tenant_id')) {
        await ds.query(pg ? `ALTER TABLE wa_account DROP CONSTRAINT ${name}` : `ALTER TABLE wa_account DROP INDEX \`${name}\``);
      }
      await indexOnce(ds, pg, 'wa_account_tenant_idx', 'wa_account', 'tenant_id');

      if (!(await hasColumn(ds, pg, 'wa_chat', 'account_id'))) await ds.query('ALTER TABLE wa_chat ADD COLUMN account_id INT NOT NULL DEFAULT 0');
      // Until now a tenant had one number, so every chat belongs to it
      await ds.query('UPDATE wa_chat SET account_id = COALESCE((SELECT MIN(a.id) FROM wa_account a WHERE a.tenant_id = wa_chat.tenant_id), 0) WHERE account_id = 0');
      if (await hasIndex(ds, pg, 'wa_chat', 'wa_chat_tenant_wa')) {
        await ds.query(pg ? 'ALTER TABLE wa_chat DROP CONSTRAINT wa_chat_tenant_wa' : 'ALTER TABLE wa_chat DROP INDEX wa_chat_tenant_wa');
      }
      if (!(await hasIndex(ds, pg, 'wa_chat', 'wa_chat_account_wa'))) await ds.query('ALTER TABLE wa_chat ADD CONSTRAINT wa_chat_account_wa UNIQUE (account_id, wa_id)');
      await indexOnce(ds, pg, 'wa_chat_account_recent_idx', 'wa_chat', 'account_id, last_message_at');

      if (!(await hasColumn(ds, pg, 'wa_ai_usage', 'account_id'))) await ds.query('ALTER TABLE wa_ai_usage ADD COLUMN account_id INT NULL');
      await ds.query('UPDATE wa_ai_usage SET account_id = (SELECT MIN(a.id) FROM wa_account a WHERE a.tenant_id = wa_ai_usage.tenant_id) WHERE account_id IS NULL');
      await indexOnce(ds, pg, 'wa_ai_usage_account_month_idx', 'wa_ai_usage', 'account_id, month');
    },
    // Only works while every business still has one number
    down: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      const dropIndex = (name: string, table: string) => ds.query(pg ? `DROP INDEX IF EXISTS ${name}` : `DROP INDEX ${name} ON ${table}`);
      await dropIndex('wa_ai_usage_account_month_idx', 'wa_ai_usage');
      await ds.query('ALTER TABLE wa_ai_usage DROP COLUMN account_id');
      await dropIndex('wa_chat_account_recent_idx', 'wa_chat');
      await ds.query(pg ? 'ALTER TABLE wa_chat DROP CONSTRAINT wa_chat_account_wa' : 'ALTER TABLE wa_chat DROP INDEX wa_chat_account_wa');
      await ds.query('ALTER TABLE wa_chat DROP COLUMN account_id');
      await ds.query('ALTER TABLE wa_chat ADD CONSTRAINT wa_chat_tenant_wa UNIQUE (tenant_id, wa_id)');
      await dropIndex('wa_account_tenant_idx', 'wa_account');
      await ds.query('ALTER TABLE wa_account ADD CONSTRAINT wa_account_tenant_id_key UNIQUE (tenant_id)');
      await ds.query('ALTER TABLE wa_account DROP COLUMN assistant_type');
      await ds.query('ALTER TABLE wa_account DROP COLUMN label');
    },
  },
  {
    /**
     * WhatsApp AI packages, sold per number by AI replies a month (see wa-packages.ts):
     *   wa_ai_plan   one row per number per package period. account_id NULL is a paid setup month waiting for a number
     *                to be approved. payment_ref is unique, so a payment applies once (several rows per payment add #n)
     *   wa_ai_topup  extra replies bought for the period running then
     * Numbers already live get the free trial, so their assistant keeps answering while the owner picks a package.
     */
    id: '504_whatsapp_ai_packages',
    up: async (ds, dialect) => {
      const pg = dialect === 'postgres';
      if (!(await hasTable(ds, pg, 'wa_ai_plan'))) {
        await createTable(ds, pg, 'wa_ai_plan', {
          id: C.id,
          tenant_id: same('INT NOT NULL'),
          account_id: same('INT NULL'),
          plan_slug: same('VARCHAR(40) NOT NULL'),
          // trial | purchase | setup | admin | topup
          source: same('VARCHAR(12) NOT NULL'),
          replies: same('INT NOT NULL DEFAULT 0'),
          extra_replies: same('INT NOT NULL DEFAULT 0'),
          replies_used: same('INT NOT NULL DEFAULT 0'),
          // 1 = the owner was told replies are running low, 2 = told they ran out
          alert_level: same('INT NOT NULL DEFAULT 0'),
          starts_at: C.ts,
          ends_at: C.ts,
          payment_ref: same('VARCHAR(100) NULL UNIQUE'),
          granted_by: same('INT NULL'),
          created_at: C.tsNow,
        });
      }
      await indexOnce(ds, pg, 'wa_ai_plan_account_idx', 'wa_ai_plan', 'account_id, starts_at');
      await indexOnce(ds, pg, 'wa_ai_plan_tenant_idx', 'wa_ai_plan', 'tenant_id');
      if (!(await hasTable(ds, pg, 'wa_ai_topup'))) {
        await createTable(ds, pg, 'wa_ai_topup', {
          id: C.id,
          tenant_id: same('INT NOT NULL'),
          account_id: same('INT NOT NULL'),
          period_id: same('INT NOT NULL DEFAULT 0'),
          replies: same('INT NOT NULL'),
          payment_ref: same('VARCHAR(100) NOT NULL UNIQUE'),
          granted_by: same('INT NULL'),
          created_at: C.tsNow,
        });
      }
      if (WA_TRIAL.days && WA_TRIAL.replies) {
        const now = new Date();
        const ends = new Date(now.getTime() + WA_TRIAL.days * 86_400_000);
        const p = (i: number) => (pg ? `$${i}` : '?');
        await ds.query(
          `INSERT INTO wa_ai_plan (tenant_id, account_id, plan_slug, source, replies, starts_at, ends_at, payment_ref)
           SELECT a.tenant_id, a.id, 'trial', 'trial', ${p(1)}, ${p(2)}, ${p(3)}, ${pg ? "'trial-' || a.id" : "CONCAT('trial-', a.id)"}
             FROM wa_account a
            WHERE a.approval_status = 'approved' AND NOT EXISTS (SELECT 1 FROM wa_ai_plan x WHERE x.account_id = a.id)`,
          [WA_TRIAL.replies, now, ends],
        );
      }
    },
    down: async ds => {
      for (const t of ['wa_ai_topup', 'wa_ai_plan']) await ds.query(`DROP TABLE IF EXISTS ${t}`);
    },
  },
];

// ── schema checks for re-runnable migrations (names are constants from this file, never user input) ──

const schema = (pg: boolean) => (pg ? 'current_schema()' : 'DATABASE()');

async function hasColumn(ds: DataSource, pg: boolean, table: string, column: string) {
  const rows = await ds.query(
    `SELECT 1 AS x FROM information_schema.columns WHERE table_schema = ${schema(pg)} AND table_name = '${table}' AND column_name = '${column}'`,
  );
  return rows.length > 0;
}

async function hasTable(ds: DataSource, pg: boolean, table: string) {
  const rows = await ds.query(`SELECT 1 AS x FROM information_schema.tables WHERE table_schema = ${schema(pg)} AND table_name = '${table}'`);
  return rows.length > 0;
}

/** An index or (Postgres) a constraint with this name on the table. */
async function hasIndex(ds: DataSource, pg: boolean, table: string, name: string) {
  const rows = pg
    ? await ds.query(`SELECT 1 AS x FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${table}' AND indexname = '${name}'`)
    : await ds.query(`SELECT 1 AS x FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = '${table}' AND index_name = '${name}'`);
  return rows.length > 0;
}

async function indexOnce(ds: DataSource, pg: boolean, name: string, table: string, cols: string) {
  if (!(await hasIndex(ds, pg, table, name))) await ds.query(`CREATE INDEX ${name} ON ${table} (${cols})`);
}

/** Names of the unique constraints (Postgres) or unique indexes (MySQL) that cover exactly this one column. */
async function singleColumnUniques(ds: DataSource, pg: boolean, table: string, column: string): Promise<string[]> {
  const rows: Array<{ name: string }> = pg
    ? await ds.query(
      `SELECT c.conname AS name FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema() AND t.relname = '${table}' AND c.contype = 'u' AND array_length(c.conkey, 1) = 1
          AND c.conkey[1] = (SELECT attnum FROM pg_attribute WHERE attrelid = t.oid AND attname = '${column}')`,
    )
    : await ds.query(
      `SELECT index_name AS name FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = '${table}' AND non_unique = 0 AND index_name <> 'PRIMARY'
        GROUP BY index_name HAVING COUNT(*) = 1 AND MAX(column_name) = '${column}'`,
    );
  return rows.map(r => String(r.name ?? (r as any).NAME));
}
