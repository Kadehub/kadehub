import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EaDb, SERVICE } from '../email-agent/ea-db';
import { WA_AI_PLANS, WA_AI_SETUP, WA_AI_TOPUP, WA_PACKAGE_SEEDS, WA_TRIAL, WaAiPlanDef, waPackageKind, waPlanBySlug } from './wa-packages';
import { WaNotifier } from './wa-notifier';

/** Where a period came from. trial: free try-out on approval; topup: replies bought with no package running. */
export type WaPeriodSource = 'trial' | 'purchase' | 'setup' | 'admin' | 'topup';

/** One number's AI package for one stretch of time (normally a month), and the replies used in it. */
export interface WaPeriod {
  id: number; tenant_id: number; account_id: number;
  plan_slug: string; name: string; source: WaPeriodSource;
  /** Replies in the package, replies added by top-ups, replies used. */
  replies: number; extra: number; used: number;
  limit: number; left: number;
  starts_at: Date; ends_at: Date;
}

const PERIOD_COLS = 'id, tenant_id, account_id, plan_slug, source, replies, extra_replies, replies_used, alert_level, starts_at, ends_at';

/** The same day next month (or the month's last day, so 31 January runs to 28/29 February). */
export function addMonths(d: Date, months: number): Date {
  const out = new Date(d.getTime());
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

function periodName(slug: string, source: WaPeriodSource) {
  if (source === 'trial') return 'Free trial';
  if (slug === WA_AI_TOPUP.slug) return WA_AI_TOPUP.name;
  return waPlanBySlug(slug)?.name ?? slug;
}

function toPeriod(r: any): WaPeriod {
  const replies = Number(r.replies ?? 0);
  const extra = Number(r.extra_replies ?? 0);
  const used = Number(r.replies_used ?? 0);
  const source = String(r.source) as WaPeriodSource;
  return {
    id: Number(r.id), tenant_id: Number(r.tenant_id), account_id: Number(r.account_id),
    plan_slug: String(r.plan_slug), name: periodName(String(r.plan_slug), source), source,
    replies, extra, used, limit: replies + extra, left: Math.max(0, replies + extra - used),
    starts_at: new Date(r.starts_at), ends_at: new Date(r.ends_at),
  };
}

/**
 * WhatsApp AI packages per number: which package is running, how many AI replies are left, and what a payment adds.
 * Payments arrive through the shared billing checkout (BillingService.activateSubscription calls activate()).
 * Every activation is keyed by the payment reference, so a webhook and a return-page check for the same payment
 * add it once.
 */
@Injectable()
export class WaPlans {
  constructor(private db: EaDb, @Optional() private notifier?: WaNotifier) {}

  // ───────────── reading ─────────────

  /** The period running now for this number, or null (no package: the AI does not reply). */
  async current(accountId: number, now = new Date(), sql: EaDb = this.db): Promise<WaPeriod | null> {
    const [r] = await sql.rows(
      `SELECT ${PERIOD_COLS} FROM wa_ai_plan WHERE account_id = ? AND starts_at <= ? AND ends_at > ? ORDER BY starts_at DESC, id DESC LIMIT 1`,
      [accountId, now, now],
    );
    return r ? toPeriod(r) : null;
  }

  /** Periods already paid for that start later (renewals bought early). */
  async upcoming(accountId: number, now = new Date(), sql: EaDb = this.db): Promise<WaPeriod[]> {
    const rows = await sql.rows(`SELECT ${PERIOD_COLS} FROM wa_ai_plan WHERE account_id = ? AND starts_at > ? ORDER BY starts_at, id`, [accountId, now]);
    return rows.map(toPeriod);
  }

  /** Setup months paid for that wait for a number to go live. */
  async waitingSetupMonths(tenantId: number): Promise<number> {
    const [r] = await this.db.rows('SELECT COUNT(*) AS n FROM wa_ai_plan WHERE tenant_id = ? AND account_id IS NULL', [tenantId]);
    return Number(r?.n ?? 0);
  }

  private async trialUsed(accountId: number, sql: EaDb = this.db) {
    const [r] = await sql.rows(`SELECT COUNT(*) AS n FROM wa_ai_plan WHERE account_id = ? AND source = 'trial'`, [accountId]);
    return Number(r?.n ?? 0) > 0;
  }

  /** The packages for sale, with the package ids the checkout needs. Empty if the package table isn't there. */
  async catalogue() {
    const slugs = WA_PACKAGE_SEEDS.map(s => s.slug);
    const rows: any[] = await this.db.rows(
      `SELECT id, slug, price_monthly FROM package WHERE is_active = ${this.db.pg ? 'TRUE' : '1'} AND slug IN (${slugs.map(() => '?').join(', ')})`, slugs,
    ).catch(() => []);
    const pkg = new Map(rows.map(r => [String(r.slug), { id: Number(r.id), price: Number(r.price_monthly) }]));
    const offer = (slug: string, fallback: number) => (pkg.has(slug) ? { package_id: pkg.get(slug)!.id, price_lkr: pkg.get(slug)!.price } : { package_id: null, price_lkr: fallback });
    return {
      plans: WA_AI_PLANS.map(p => ({ slug: p.slug, key: p.key, name: p.name, replies: p.replies, ...offer(p.slug, p.price_lkr) })),
      topup: { slug: WA_AI_TOPUP.slug, replies: WA_AI_TOPUP.replies, ...offer(WA_AI_TOPUP.slug, WA_AI_TOPUP.price_lkr) },
      setup: { slug: WA_AI_SETUP.slug, numbers: WA_AI_SETUP.numbers, plan_slug: WA_AI_SETUP.plan_slug, ...offer(WA_AI_SETUP.slug, WA_AI_SETUP.price_lkr) },
      trial: { days: WA_TRIAL.days, replies: WA_TRIAL.replies },
    };
  }

  /** A number's package for its settings page. */
  async view(tenantId: number, accountId: number) {
    const [current, upcoming, trialUsed, waitingSetup] = await Promise.all([
      this.current(accountId), this.upcoming(accountId), this.trialUsed(accountId), this.waitingSetupMonths(tenantId),
    ]);
    return { current, upcoming, trial_used: trialUsed, setup_months_waiting: waitingSetup };
  }

  // ───────────── using replies ─────────────

  /** Counts one AI reply against the period, and tells the owner once when replies run low and once when they run out. */
  async countReply(period: WaPeriod) {
    await this.db.exec('UPDATE wa_ai_plan SET replies_used = replies_used + 1 WHERE id = ?', [period.id]);
    // Other chats on the number may have replied meanwhile, and a top-up may have landed: read the row again
    const [r] = await this.db.rows('SELECT replies_used, replies + extra_replies AS lim FROM wa_ai_plan WHERE id = ?', [period.id]);
    const used = Number(r?.replies_used ?? period.used + 1);
    const limit = Number(r?.lim ?? period.limit);
    const level = used >= limit ? 2 : used >= Math.ceil(limit * 0.9) ? 1 : 0;
    if (!level) return;
    const won = await this.db.exec('UPDATE wa_ai_plan SET alert_level = ? WHERE id = ? AND alert_level < ?', [level, period.id, level]);
    if (won) void this.notifier?.repliesLow(period.tenant_id, period.account_id, { used, limit, ends_at: period.ends_at, out: level === 2 });
  }

  // ───────────── buying ─────────────

  /** Refuses a purchase that can't be applied (called before the customer pays). */
  async assertPurchasable(tenantId: number, slug: string, accountId: number | null | undefined) {
    const kind = waPackageKind(slug);
    if (!kind || kind === 'setup') return;
    if (!accountId) throw new BadRequestException('Choose the WhatsApp number this package is for.');
    const [a] = await this.db.rows('SELECT id, approval_status FROM wa_account WHERE id = ? AND tenant_id = ?', [accountId, tenantId]);
    if (!a) throw new NotFoundException('WhatsApp number not found');
    if (kind === 'plan' && a.approval_status !== 'approved') {
      throw new BadRequestException('AI packages can be bought once KadeHub has approved this number.');
    }
    if (kind === 'topup') {
      const cur = await this.current(accountId);
      if (!cur || cur.source === 'trial') throw new BadRequestException('Extra replies are added to a running AI package. Buy a package first.');
    }
  }

  /**
   * Applies a paid (or super admin granted) package. Idempotent on `ref`.
   *   plan   starts now; while a paid package runs, the same or a smaller one starts when it ends (a renewal) and a
   *          bigger one starts now (an upgrade, later renewals move back)
   *   topup  adds replies to the period running now
   *   setup  the first month of AI Lite for up to two numbers: numbers already live start now, the rest when approved
   */
  async activate(tenantId: number, slug: string, accountId: number | null | undefined, ref: string,
    opts: { source?: 'purchase' | 'admin'; grantedBy?: number | null; months?: number; now?: Date } = {}) {
    const kind = waPackageKind(slug);
    if (!kind) return;
    const now = opts.now ?? new Date();
    const source = opts.source ?? 'purchase';
    const months = Math.min(12, Math.max(1, Math.trunc(opts.months ?? 1)));
    const grantedBy = opts.grantedBy ?? null;
    await this.db.tx(SERVICE, async sql => {
      if (kind === 'setup') return this.setup(sql, tenantId, ref, now);
      const account = await this.ownedAccount(sql, tenantId, accountId);
      if (!account) return;
      if (kind === 'topup') return this.topup(sql, tenantId, account, ref, source, grantedBy, now);
      return this.startPlan(sql, tenantId, account, waPlanBySlug(slug)!, ref, source, months, grantedBy, now);
    });
  }

  /** A number of this business: the one asked for, or its first if that one is gone (the payment still counts). */
  private async ownedAccount(sql: EaDb, tenantId: number, accountId: number | null | undefined): Promise<number | null> {
    if (accountId) {
      const [a] = await sql.rows('SELECT id FROM wa_account WHERE id = ? AND tenant_id = ?', [accountId, tenantId]);
      if (a) return Number(a.id);
    }
    const [first] = await sql.rows('SELECT id FROM wa_account WHERE tenant_id = ? ORDER BY id LIMIT 1', [tenantId]);
    return first ? Number(first.id) : null;
  }

  private async startPlan(sql: EaDb, tenantId: number, accountId: number, def: WaAiPlanDef, ref: string,
    source: WaPeriodSource, months: number, grantedBy: number | null, now: Date) {
    const cur = await this.current(accountId, now, sql);
    const paid = cur && cur.source !== 'trial' ? cur : null;
    const upcoming = await this.upcoming(accountId, now, sql);
    const upgrade = !!paid && def.replies > (waPlanBySlug(paid.plan_slug)?.replies ?? paid.replies);
    // A renewal or a smaller package queues after everything already paid for
    const startsNow = !paid || upgrade;
    const startsAt = startsNow ? now : [paid, ...upcoming].reduce((end, p) => (p.ends_at > end ? p.ends_at : end), paid.ends_at);
    const endsAt = addMonths(startsAt, months);
    const id = await sql.insertIgnore('wa_ai_plan', {
      tenant_id: tenantId, account_id: accountId, plan_slug: def.slug, source, replies: def.replies * months,
      starts_at: startsAt, ends_at: endsAt, payment_ref: ref.slice(0, 100), granted_by: grantedBy,
    }, 'payment_ref');
    if (id === null) return; // this payment was applied already
    if (!startsNow) return;
    // Starts now: a running trial or package ends here, and paid-for later months move back behind the new one
    if (cur) await sql.exec('UPDATE wa_ai_plan SET ends_at = ? WHERE id = ?', [now, cur.id]);
    let next = endsAt;
    for (const p of upcoming) {
      const length = p.ends_at.getTime() - p.starts_at.getTime();
      await sql.exec('UPDATE wa_ai_plan SET starts_at = ?, ends_at = ? WHERE id = ?', [next, new Date(next.getTime() + length), p.id]);
      next = new Date(next.getTime() + length);
    }
  }

  private async topup(sql: EaDb, tenantId: number, accountId: number, ref: string, source: WaPeriodSource, grantedBy: number | null, now: Date) {
    const topupId = await sql.insertIgnore('wa_ai_topup', {
      tenant_id: tenantId, account_id: accountId, period_id: 0, replies: WA_AI_TOPUP.replies, payment_ref: ref.slice(0, 100), granted_by: grantedBy,
    }, 'payment_ref');
    if (topupId === null) return;
    let target = await this.current(accountId, now, sql);
    if (target) {
      await sql.exec('UPDATE wa_ai_plan SET extra_replies = extra_replies + ?, alert_level = 0 WHERE id = ?', [WA_AI_TOPUP.replies, target.id]);
    } else {
      // Nothing running (the package ended between paying and approval): the replies get a month of their own
      const id = await sql.insert('wa_ai_plan', {
        tenant_id: tenantId, account_id: accountId, plan_slug: WA_AI_TOPUP.slug, source: source === 'admin' ? 'admin' : 'topup',
        replies: WA_AI_TOPUP.replies, starts_at: now, ends_at: addMonths(now, 1), payment_ref: null, granted_by: grantedBy,
      });
      target = { id } as WaPeriod;
    }
    await sql.exec('UPDATE wa_ai_topup SET period_id = ? WHERE id = ?', [target.id, topupId]);
  }

  private async setup(sql: EaDb, tenantId: number, ref: string, now: Date) {
    const live = await sql.rows(
      `SELECT id FROM wa_account WHERE tenant_id = ? AND approval_status = 'approved' ORDER BY id LIMIT ${WA_AI_SETUP.numbers}`, [tenantId],
    );
    const def = waPlanBySlug(WA_AI_SETUP.plan_slug)!;
    for (let i = 0; i < WA_AI_SETUP.numbers; i++) {
      const monthRef = `${ref.slice(0, 96)}#${i + 1}`;
      if (live[i]) {
        await this.startPlan(sql, tenantId, Number(live[i].id), def, monthRef, 'setup', 1, null, now);
      } else {
        // Waits for the next number KadeHub approves (claimed in onApproved)
        await sql.insertIgnore('wa_ai_plan', {
          tenant_id: tenantId, account_id: null, plan_slug: def.slug, source: 'setup', replies: def.replies,
          starts_at: null, ends_at: null, payment_ref: monthRef, granted_by: null,
        }, 'payment_ref');
      }
    }
  }

  /** KadeHub approved the number: start a setup month waiting for it, or else its free trial (once per number). */
  async onApproved(account: { id: number; tenant_id: number }, now = new Date()) {
    if ((await this.current(account.id, now)) || (await this.upcoming(account.id, now)).length) return;
    const [waiting] = await this.db.rows('SELECT id, replies FROM wa_ai_plan WHERE tenant_id = ? AND account_id IS NULL ORDER BY id LIMIT 1', [account.tenant_id]);
    if (waiting) {
      const won = await this.db.exec('UPDATE wa_ai_plan SET account_id = ?, starts_at = ?, ends_at = ? WHERE id = ? AND account_id IS NULL',
        [account.id, now, addMonths(now, 1), waiting.id]);
      if (won) return;
    }
    if (!WA_TRIAL.days || !WA_TRIAL.replies) return;
    await this.db.insertIgnore('wa_ai_plan', {
      tenant_id: account.tenant_id, account_id: account.id, plan_slug: 'trial', source: 'trial', replies: WA_TRIAL.replies,
      starts_at: now, ends_at: new Date(now.getTime() + WA_TRIAL.days * 86_400_000), payment_ref: `trial-${account.id}`, granted_by: null,
    }, 'payment_ref');
  }
}
