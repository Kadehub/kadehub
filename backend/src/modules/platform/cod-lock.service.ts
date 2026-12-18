import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { EaDb, Sql } from '../email-agent/ea-db';
import { COD_PLANS, COD_TRIAL_DAYS, KADEHUB_SETUP } from '../cod/cod-plans';

const DAY_MS = 86_400_000;

/** Plans that unlock COD after the trial: every plan with a price (Growth, Scale and the legacy Pro / Business). */
export const COD_PAID_PLAN_SLUGS = COD_PLANS.filter(p => p.monthly_price_lkr > 0).map(p => p.slug);

/**
 * Whether a COD account may be used. During the trial it always may; after it, only with BOTH the one-time KadeHub
 * setup (paid, or waived by KadeHub) AND a paid plan that hasn't run out. A locked account keeps its data and can
 * still reach Billing to pay.
 */
export interface CodAccess {
  locked: boolean;
  /** Still inside the trial (whatever else is paid). */
  in_trial: boolean;
  trial_ends_at: Date;
  /** The KadeHub setup is paid for, or KadeHub waived it. */
  setup_done: boolean;
  setup_waived: boolean;
  /** A paid plan is running now. */
  plan_paid: boolean;
}

/** The rule on its own, so it can be tested without a database. */
export function decideCodAccess(f: { trialEndsAt: Date; setupPaid: boolean; setupWaived: boolean; planPaid: boolean }, now = new Date()): CodAccess {
  const inTrial = f.trialEndsAt.getTime() > now.getTime();
  const setupDone = f.setupPaid || f.setupWaived;
  return {
    locked: !inTrial && !(setupDone && f.planPaid),
    in_trial: inTrial,
    trial_ends_at: f.trialEndsAt,
    setup_done: setupDone,
    setup_waived: f.setupWaived,
    plan_paid: f.planPaid,
  };
}

const toDate = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));

/** Starts the account's trial unless it already has one; a second call changes nothing. */
export async function startCodTrial(sql: Sql, tenantId: number, now = new Date()) {
  await sql.insertIgnore('cod_access', { tenant_id: tenantId, trial_ends_at: new Date(now.getTime() + COD_TRIAL_DAYS * DAY_MS) }, 'tenant_id');
}

/** Reads what decides the lock. An account with no trial yet gets one from now (accounts made before the lock get one from the migration). */
export async function codAccess(sql: Sql, tenantId: number, now = new Date()): Promise<CodAccess> {
  let [row] = await sql.rows<{ trial_ends_at: unknown; setup_waived_at: unknown }>(
    'SELECT trial_ends_at, setup_waived_at FROM cod_access WHERE tenant_id = ?', [tenantId]);
  if (!row) {
    await startCodTrial(sql, tenantId, now);
    [row] = await sql.rows('SELECT trial_ends_at, setup_waived_at FROM cod_access WHERE tenant_id = ?', [tenantId]);
  }
  const [setup] = await sql.rows(
    `SELECT t.id FROM payment_transaction t JOIN package p ON p.id = t.package_id
     WHERE t.tenant_id = ? AND p.slug = ? AND t.status = 'completed' LIMIT 1`, [tenantId, KADEHUB_SETUP.slug]);
  const plans = await sql.rows<{ expires_at: unknown }>(
    `SELECT s.expires_at FROM subscription s JOIN package p ON p.id = s.package_id
     WHERE s.tenant_id = ? AND s.product = 'cod' AND s.status = 'active' AND s.payment_status = 'paid'
       AND p.slug IN (${COD_PAID_PLAN_SLUGS.map(() => '?').join(', ')})`, [tenantId, ...COD_PAID_PLAN_SLUGS]);
  const planPaid = plans.some(p => p.expires_at == null || toDate(p.expires_at).getTime() > now.getTime());
  return decideCodAccess({
    trialEndsAt: toDate(row.trial_ends_at), setupPaid: !!setup, setupWaived: row.setup_waived_at != null, planPaid,
  }, now);
}

/** COD's trial and lock, for the product guard, /cod/me and the super admin. */
@Injectable()
export class CodLockService {
  private sql: Sql;

  constructor(ds: DataSource) {
    this.sql = new EaDb(ds);
  }

  state(tenantId: number, now = new Date()) {
    return codAccess(this.sql, tenantId, now);
  }

  startTrial(tenantId: number, now = new Date()) {
    return startCodTrial(this.sql, tenantId, now);
  }

  /** Super admin: the trial ends `days` days from now (or from its current end, if that is later). */
  async extendTrial(tenantId: number, days: number, now = new Date()) {
    const current = await this.state(tenantId, now);
    const from = Math.max(now.getTime(), current.trial_ends_at.getTime());
    const endsAt = new Date(from + days * DAY_MS);
    await this.sql.exec('UPDATE cod_access SET trial_ends_at = ? WHERE tenant_id = ?', [endsAt, tenantId]);
    return this.state(tenantId, now);
  }

  /** Super admin: count the KadeHub setup as done without a payment (or undo that). */
  async setSetupWaived(tenantId: number, waived: boolean, adminId: number, now = new Date()) {
    await this.state(tenantId, now); // makes sure the row exists
    await this.sql.exec('UPDATE cod_access SET setup_waived_at = ?, setup_waived_by = ? WHERE tenant_id = ?',
      [waived ? now : null, waived ? adminId : null, tenantId]);
    return this.state(tenantId, now);
  }
}
