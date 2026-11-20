import { CronExpressionParser } from 'cron-parser';
import type { CronJobDto } from '../../shared/protocol.js';
import type { AppStore } from '../db/store.js';
import type { TurnCoordinator } from './coordinator.js';

export function computeNextRunAt(
  scheduleType: 'cron' | 'once',
  scheduleExpr: string,
  now = Date.now(),
): number | null {
  const expr = scheduleExpr.trim();
  if (!expr) {
    throw new Error('scheduleExpr is required');
  }

  if (scheduleType === 'cron') {
    const parsed = CronExpressionParser.parse(expr, {
      currentDate: new Date(now),
    });
    let nextMs = parsed.next().getTime();
    // Guarantee strictly > now to prevent same-tick re-trigger loops.
    while (nextMs <= now) {
      nextMs = parsed.next().getTime();
    }
    return nextMs;
  }

  // 'once': accept ISO 8601 date string or epoch ms string
  const numeric = Number(expr);
  const ts = Number.isFinite(numeric) && /^\d+$/.test(expr) ? numeric : Date.parse(expr);
  if (!Number.isFinite(ts)) {
    throw new Error(`Invalid 'once' schedule timestamp: ${expr}`);
  }
  return ts > now ? ts : null;
}

export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly store: AppStore,
    private readonly coordinator: TurnCoordinator,
    private readonly pollIntervalMs = 15_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let triggered = 0;
    try {
      const dueJobs = this.store.listDueCronJobs(now);
      for (const job of dueJobs) {
        const ok = await this.fireJob(job, now, false);
        if (ok) triggered += 1;
      }
    } finally {
      this.running = false;
    }
    return triggered;
  }

  async runNow(jobId: string): Promise<boolean> {
    const job = this.store.getCronJob(jobId);
    if (!job) return false;
    return this.fireJob(job, Date.now(), true);
  }

  private async fireJob(job: CronJobDto, now: number, manual: boolean): Promise<boolean> {
    // Sleep-storm guard: advance nextRunAt strictly > now BEFORE submitting the turn.
    if (!manual) {
      if (job.scheduleType === 'cron') {
        let nextRunAt: number | null = null;
        try {
          nextRunAt = computeNextRunAt('cron', job.scheduleExpr, now);
        } catch (err) {
          this.store.updateCronJob(job.id, {
            enabled: false,
            nextRunAt: null,
            lastRunAt: now,
            lastStatus: 'error',
            lastError: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
        this.store.updateCronJob(job.id, {
          nextRunAt,
          lastRunAt: now,
          lastStatus: 'triggered',
          lastError: null,
        });
      } else {
        this.store.updateCronJob(job.id, {
          enabled: false,
          nextRunAt: null,
          lastRunAt: now,
          lastStatus: 'triggered',
          lastError: null,
        });
      }
    } else {
      this.store.updateCronJob(job.id, {
        lastRunAt: now,
        lastStatus: 'triggered',
        lastError: null,
      });
    }

    const session = this.store.getSessionRow(job.sessionId);
    if (!session) {
      this.store.updateCronJob(job.id, {
        lastStatus: 'error',
        lastError: `Target session not found: ${job.sessionId}`,
      });
      return false;
    }

    try {
      await this.coordinator.submitMessage({
        sessionId: job.sessionId,
        content: `[Scheduled: ${job.name}]\n${job.prompt}`,
        sourceChannel: 'cron',
        senderName: `cron:${job.name}`,
        notifyBindingKey: job.notifyBindingKey,
      });
      return true;
    } catch (err) {
      this.store.updateCronJob(job.id, {
        lastStatus: 'error',
        lastError: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
}
