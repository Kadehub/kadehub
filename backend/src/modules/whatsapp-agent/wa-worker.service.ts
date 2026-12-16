import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { randomBytes } from 'crypto';
import { BudgetExceededError } from '../email-agent/ai.service';
import { WaJob, WaJobs } from './wa-jobs';
import { PermanentJobError, WaEngine } from './wa-engine.service';

const TICK_MS = 3_000;
const TICK_BUDGET_MS = 25_000;
const BATCH = 4;

/**
 * Runs queued jobs inside the API process every few seconds (a customer is waiting, so a minute-long cron is too
 * slow). Several API instances are safe: jobs are claimed by compare-and-swap and chats are leased.
 * WA_WORKER=off stops it on an instance, e.g. a read-only replica.
 */
@Injectable()
export class WaWorker {
  private readonly logger = new Logger(WaWorker.name);
  private readonly owner = `wa-${process.pid}-${randomBytes(4).toString('hex')}`;
  private running = false;

  constructor(private jobs: WaJobs, private engine: WaEngine) {}

  private get enabled() {
    return process.env.WA_WORKER !== 'off' && process.env.NODE_ENV !== 'test';
  }

  @Interval(TICK_MS)
  async tick(): Promise<number> {
    if (!this.enabled || this.running) return 0;
    this.running = true;
    const started = Date.now();
    let ran = 0;
    try {
      while (Date.now() - started < TICK_BUDGET_MS) {
        const claimed = await this.jobs.claim(BATCH, this.owner);
        if (!claimed.length) break;
        // Different chats in parallel; the chat lease keeps one chat to one worker
        await Promise.all(claimed.map(job => this.run(job)));
        ran += claimed.length;
      }
    } catch (e: any) {
      // The tables don't exist until the migration ran; don't flood the log
      if (!/wa_job/.test(String(e?.message))) this.logger.error(`Tick failed: ${e?.message ?? e}`);
    } finally {
      this.running = false;
    }
    return ran;
  }

  async run(job: WaJob) {
    try {
      if (job.kind === 'respond') {
        const outcome = await this.engine.respond(job);
        if (outcome === 'deferred') return void (await this.jobs.defer(job, new Date(Date.now() + 10_000)));
      } else if (job.kind === 'send') {
        await this.engine.send(job);
      }
      await this.jobs.complete(job);
    } catch (e: any) {
      if (e instanceof BudgetExceededError) return void (await this.jobs.defer(job, new Date(Date.now() + 3_600_000)));
      const message = String(e?.message ?? e);
      this.logger.warn(`Job ${job.id} (${job.kind}) failed, attempt ${job.attempts}: ${message}`);
      const dead = await this.jobs.fail(job, message, e instanceof PermanentJobError);
      if (dead && job.kind === 'send') await this.engine.markSendFailed(job, message);
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async prune() {
    if (this.enabled) await this.jobs.prune().catch(() => undefined);
  }
}
