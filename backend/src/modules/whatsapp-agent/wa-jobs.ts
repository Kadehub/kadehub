import { Injectable } from '@nestjs/common';
import { EaDb, Sql, parseJson } from '../email-agent/ea-db';

export type WaJobKind = 'respond' | 'send';
export interface WaJob { id: number; tenant_id: number; kind: WaJobKind; payload: any; attempts: number; max_attempts: number }

const LEASE_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;

/** Chat jobs retry fast: a customer is waiting. 15 s, 30 s, 60 s … capped at 30 minutes. */
export function waBackoffMs(attempts: number) {
  return Math.min(MAX_BACKOFF_MS, 15_000 * 2 ** Math.max(0, attempts - 1));
}

/**
 * Durable queue in wa_job: idempotency keys stop duplicates (a re-delivered webhook can't enqueue twice),
 * leases recover from a crashed worker, and claiming is compare-and-swap so several API instances can share it.
 */
@Injectable()
export class WaJobs {
  constructor(private db: EaDb) {}

  enqueue(sql: Sql, tenantId: number, kind: WaJobKind, key: string, payload: Record<string, unknown>, runAfter = new Date(), maxAttempts = 5) {
    return sql.insertIgnore('wa_job', {
      tenant_id: tenantId, kind, idempotency_key: key.slice(0, 190), payload: JSON.stringify(payload), run_after: runAfter, max_attempts: maxAttempts,
    }, 'idempotency_key');
  }

  async claim(limit: number, owner: string, now = new Date()): Promise<WaJob[]> {
    const candidates = await this.db.rows(
      `SELECT id, tenant_id, kind, payload, status, attempts, max_attempts FROM wa_job
        WHERE (status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_expires_at < ?)
        ORDER BY run_after, id LIMIT ?`,
      [now, now, limit * 3],
    );
    const claimed: WaJob[] = [];
    for (const row of candidates) {
      if (claimed.length >= limit) break;
      const attempts = Number(row.attempts);
      const maxAttempts = Number(row.max_attempts);
      if (row.status === 'running' && attempts >= maxAttempts) {
        await this.db.exec(
          `UPDATE wa_job SET status = 'dead', finished_at = ?, last_error = ? WHERE id = ? AND status = 'running' AND lease_expires_at < ?`,
          [now, 'Worker stopped before finishing, too many times', row.id, now],
        );
        continue;
      }
      const won = await this.db.exec(
        `UPDATE wa_job SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = ?
          WHERE id = ? AND attempts = ? AND ((status = 'queued' AND run_after <= ?) OR (status = 'running' AND lease_expires_at < ?))`,
        [owner, new Date(now.getTime() + LEASE_MS), row.id, attempts, now, now],
      );
      if (won === 1) {
        claimed.push({
          id: Number(row.id), tenant_id: Number(row.tenant_id), kind: row.kind, payload: parseJson(row.payload, {}),
          attempts: attempts + 1, max_attempts: maxAttempts,
        });
      }
    }
    return claimed;
  }

  complete(job: WaJob) {
    return this.db.exec(`UPDATE wa_job SET status = 'done', finished_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`, [new Date(), job.id]);
  }

  /** Not a failure (chat busy, waiting for more messages): try later without using up an attempt. */
  defer(job: WaJob, runAfter: Date) {
    return this.db.exec(
      `UPDATE wa_job SET status = 'queued', attempts = attempts - 1, run_after = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
      [runAfter, job.id],
    );
  }

  /** Backs off and retries, or dead-letters. Returns true when dead-lettered. */
  async fail(job: WaJob, error: string, permanent = false, now = new Date()): Promise<boolean> {
    const message = (error || 'Unknown error').slice(0, 1000);
    if (permanent || job.attempts >= job.max_attempts) {
      await this.db.exec(`UPDATE wa_job SET status = 'dead', finished_at = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`, [now, message, job.id]);
      return true;
    }
    await this.db.exec(
      `UPDATE wa_job SET status = 'queued', run_after = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
      [new Date(now.getTime() + waBackoffMs(job.attempts)), message, job.id],
    );
    return false;
  }

  /** Removes finished jobs older than a week so the table stays small. */
  prune(now = new Date()) {
    return this.db.exec(`DELETE FROM wa_job WHERE status = 'done' AND finished_at < ?`, [new Date(now.getTime() - 7 * 86_400_000)]);
  }
}
