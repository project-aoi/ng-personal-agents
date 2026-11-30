import crypto from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import type { CronJobDto } from '../../shared/protocol.js';
import type { AppStore, CronRunRow } from '../db/store.js';
import type { TurnCoordinator } from './coordinator.js';

export const DEFAULT_CRON_POLL_INTERVAL_MS = 3_000;

const cronActivityTime = new Intl.DateTimeFormat('sv-SE', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const activityText = (text: string) => text.replace(/\s+/g, ' ').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function formatCronActivity(runs: CronRunRow[]): string {
  if (!runs.length) return '';
  const earlier = runs.length - 8;
  return [
    '<cron-activity-since-last-turn>',
    '以下是上次正式对话以来未写入对话历史的定时唤醒记录：',
    ...(earlier > 0 ? [`（更早还有 ${earlier} 次定时唤醒已省略）`] : []),
    ...runs.slice(-8).map((run) =>
      `- ${cronActivityTime.format(run.triggered_at)} [${activityText(run.job_name).slice(0, 100)}] ${run.outcome === 'noop' ? 'no-op' : run.outcome}` +
      (run.tool_count ? `（调用 ${run.tool_count} 次工具）` : '') +
      (run.summary ? `：${activityText(run.summary)}` : ''),
    ),
    '</cron-activity-since-last-turn>',
  ].join('\n');
}

const silentInstructions = [
  '- On a scheduled wake-up that allows silence, run `ngpa silent --note "what you checked"` when there is nothing to tell the user.',
  '- If `ngpa` is not on PATH, use `node "$NGPA_CLI_PATH" silent --note "..."`; success ends the turn without a reply. One-shot reminders are delivered by default; use `cron add --no-silent` for must-deliver recurring reminders.',
];

/**
 * Parse a relative duration string into positive milliseconds.
 * Accepts bare numbers as seconds (`"1965"` -> 1965000ms) or compound unit strings
 * (`"30s"`, `"15m"`, `"1h30m"`, `"2d"`, `"500ms"`, `"1.5h"`).
 */
export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Duration is required');
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs <= 0) {
      throw new Error(`Duration must be > 0: ${raw}`);
    }
    return Math.round(secs * 1000);
  }

  const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)/gi;
  let totalMs = 0;
  let consumed = '';
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    consumed += match[0];
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`Invalid duration: ${raw}`);
    }
    if (unit === 'ms') totalMs += amount;
    else if (unit.startsWith('s')) totalMs += amount * 1_000;
    else if (unit.startsWith('m')) totalMs += amount * 60_000;
    else if (unit.startsWith('h')) totalMs += amount * 3_600_000;
    else if (unit.startsWith('d')) totalMs += amount * 86_400_000;
  }

  const normalizedInput = trimmed.replace(/\s+/g, '');
  const normalizedConsumed = consumed.replace(/\s+/g, '');
  if (!normalizedConsumed || normalizedConsumed.length !== normalizedInput.length || totalMs <= 0) {
    throw new Error(
      `Invalid duration "${raw}" (examples: 30s, 15m, 1h30m, 1965, 2d)`,
    );
  }
  return Math.round(totalMs);
}

/**
 * Derive a concise job label from a prompt when no explicit name is given.
 */
export function formatDefaultCronJobName(prompt: string): string {
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  if (!singleLine) return 'Scheduled reminder';
  return singleLine.length <= 36 ? singleLine : `${singleLine.slice(0, 35)}…`;
}

/**
 * 100% static prompt block teaching all runners to use the persistent host-daemon
 * scheduler (`ngpa cron`) instead of ephemeral runner-internal timers (`schedule`).
 */
export function buildStaticSchedulingPromptHint(cliPath: string): {
  text: string;
  hash: string;
} {
  const text = [
    '## Persistent Scheduled Reminders (Host Daemon Scheduler)',
    'This session runs inside the always-on `ngpa` host daemon. Individual runner turns are ephemeral: in-process background timers (such as `agy` built-in `schedule`) do NOT survive across turns and can stall headless reply delivery.',
    '- **NEVER use runner built-in `schedule` / in-process timer tools** for reminders, countdowns, or recurring tasks.',
    '- Instead, manage persistent reminders via shell using the host daemon CLI (automatically inherits `$NGPA_SESSION_ID`, `$NGPA_DATA_DIR`, and the active IM notification target `$NGPA_NOTIFY_BINDING_KEY`):',
    `  - One-shot relative timer: \`node "${cliPath}" cron add --in 30m --name "Reminder" --prompt "What to do/tell the user when due"\``,
    `  - One-shot absolute time: \`node "${cliPath}" cron add --at "2026-11-23T21:30:00+08:00" --name "Reminder" --prompt "..."\``,
    `  - Recurring cron: \`node "${cliPath}" cron add --cron "0 9 * * *" --name "Daily check" --prompt "..."\``,
    `  - List / cancel: \`node "${cliPath}" cron list\` / \`node "${cliPath}" cron delete <id>\``,
    ...silentInstructions,
    '- Jobs persist in SQLite across turns and daemon restarts. When due, the daemon wakes this session and delivers your reply to the linked IM channel (Telegram / Feishu / QQ / WeChat) and WebUI.',
  ].join('\n');

  const hash = crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
  return { text, hash };
}

/**
 * Concise one-time mid-session notice injected ONLY when an already-resumed session
 * predates the host-daemon scheduling instructions (or the CLI path changed).
 */
export function buildMidSessionSchedulingNotice(cliPath: string): string {
  return [
    '[System notice: Persistent host-daemon scheduling is available in this session.',
    'Do NOT use runner built-in `schedule` / in-process timers (they do not survive between turns and stall headless delivery).',
    'Instead, run shell commands using the host daemon CLI (auto-inherits `$NGPA_SESSION_ID`, `$NGPA_DATA_DIR`, and `$NGPA_NOTIFY_BINDING_KEY`):',
    `- One-shot delay: node "${cliPath}" cron add --in 30m --name "Reminder" --prompt "..."`,
    `- One-shot time:  node "${cliPath}" cron add --at "YYYY-MM-DDTHH:MM:SS+08:00" --name "Reminder" --prompt "..."`,
    `- Recurring cron: node "${cliPath}" cron add --cron "0 9 * * *" --name "Daily" --prompt "..."`,
    `- List / delete:  node "${cliPath}" cron list  |  node "${cliPath}" cron delete <id>`,
    ...silentInstructions,
    'Jobs survive turns & restarts and automatically push replies to the linked IM channel (Telegram/Feishu/QQ/WeChat) and WebUI.]',
  ].join('\n');
}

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

  // 'once': accept ISO 8601 date string, local `YYYY-MM-DD HH:MM[:SS]`, or epoch ms string
  const numeric = Number(expr);
  const normalizedExpr = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(expr)
    ? expr.replace(/\s+/, 'T')
    : expr;
  const ts = Number.isFinite(numeric) && /^\d+$/.test(expr) ? numeric : Date.parse(normalizedExpr);
  if (!Number.isFinite(ts)) {
    throw new Error(`Invalid 'once' schedule timestamp: ${expr}`);
  }
  return ts > now ? ts : null;
}

export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly store: AppStore,
    private readonly coordinator: TurnCoordinator,
    private readonly pollIntervalMs = DEFAULT_CRON_POLL_INTERVAL_MS,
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
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Re-evaluate the earliest upcoming job and arm a precise one-shot wakeup
   * when it falls sooner than `pollIntervalMs`.
   */
  nudge(): void {
    if (!this.timer) return;
    this.scheduleNextWake();
  }

  private scheduleNextWake(): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (!this.timer) return;

    let nextDueMs: number | null = null;
    try {
      nextDueMs = this.store.getNextCronRunAt();
    } catch {
      return;
    }
    if (nextDueMs === null) return;

    const delayMs = Math.max(0, nextDueMs - Date.now());
    if (delayMs < this.pollIntervalMs) {
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = null;
        void this.tick();
      }, delayMs);
      this.wakeTimer.unref?.();
    }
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
      if (this.timer) {
        this.scheduleNextWake();
      }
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
        cron: { jobId: job.id, jobName: job.name, triggeredAt: now, allowSilent: job.allowSilent ?? (job.scheduleType === 'cron'),
          recurring: job.scheduleType === 'cron' },
        notifyBindingKey: job.notifyBindingKey,
      });
      return true;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.store.withTransaction(() => {
        this.store.insertCronRun({
          job_id: job.id, job_name: job.name, session_id: job.sessionId, triggered_at: now, finished_at: Date.now(),
          outcome: 'error', signal_source: null, summary: error.slice(0, 200), tool_count: 0, duration_ms: 0, injected_at: null,
        });
        this.store.updateCronJobRunResult(job.id, now, 'error', error);
      });
      return false;
    }
  }
}

export interface CronCliResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

function formatCronHelpText(): string {
  return [
    'ngpa cron (alias: schedule) — Persistent host-daemon scheduled reminders',
    '',
    'Usage:',
    '  ngpa cron add (--in <dur> | --at <iso-time> | --cron <5-field>) --prompt <text> [--name <label>] [--session <id>] [--notify <key|auto|none>] [--no-notify] [--allow-silent|--no-silent] [--disabled] [--json]',
    '  ngpa cron list [--session <id>] [--all] [--json]',
    '  ngpa cron delete <id> [--json]     (aliases: cancel, rm)',
    '  ngpa cron enable <id> [--json]',
    '  ngpa cron disable <id> [--json]',
    '',
    'Recurring jobs allow silence by default; one-shot reminders do not.',
    '',
    'Examples:',
    '  ngpa cron add --in 30m --name "Leave work" --prompt "Remind user it is 21:30!"',
    '  ngpa cron add --at "2026-11-23T21:30:00+08:00" --prompt "Time to leave"',
    '  ngpa cron add --cron "0 9 * * *" --name "Morning brief" --prompt "Summarize today"',
  ].join('\n');
}

function readFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const raw = args[index]!;
  const eqIdx = raw.indexOf('=');
  if (eqIdx >= 0) {
    return { value: raw.slice(eqIdx + 1), nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * Pure CLI command executor for `ngpa cron` / `ngpa schedule`, operating directly
 * against SQLite WAL (`AppStore`) so it works regardless of HTTP auth/port settings.
 */
export function executeCronCli(
  store: AppStore,
  subArgs: string[],
  opts?: { env?: NodeJS.ProcessEnv; now?: () => number },
): CronCliResult {
  const env = opts?.env ?? process.env;
  const now = opts?.now ?? (() => Date.now());
  const action = (subArgs[0] ?? 'help').toLowerCase();
  const rest = subArgs.slice(1);

  if (
    action === 'help' ||
    action === '--help' ||
    action === '-h' ||
    rest.includes('--help') ||
    rest.includes('-h')
  ) {
    return { exitCode: 0, stdout: formatCronHelpText() };
  }

  const jsonOutput = rest.includes('--json');

  const fail = (message: string): CronCliResult => ({
    exitCode: 1,
    stdout: jsonOutput ? JSON.stringify({ ok: false, error: message }) : '',
    stderr: jsonOutput ? undefined : `Error: ${message}`,
  });

  try {
    if (action === 'add' || action === 'create' || action === 'set') {
      let name: string | undefined;
      let inExpr: string | undefined;
      let atExpr: string | undefined;
      let cronExpr: string | undefined;
      let prompt: string | undefined;
      let sessionId = env.NGPA_SESSION_ID?.trim() || undefined;
      let notifySpec: string | undefined;
      let noNotify = false;
      let allowSilent: boolean | undefined;
      let enabled = true;

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === '--json') continue;
        if (tok === '--no-notify') {
          noNotify = true;
          continue;
        }
        if (tok === '--no-silent' || tok === '--allow-silent') {
          allowSilent = tok === '--allow-silent';
          continue;
        }
        if (tok === '--disabled') {
          enabled = false;
          continue;
        }
        if (tok === '--name' || tok === '-n' || tok.startsWith('--name=')) {
          const r = readFlagValue(rest, i, '--name');
          name = r.value.trim();
          i = r.nextIndex;
        } else if (
          tok === '--in' ||
          tok === '--delay' ||
          tok === '--duration' ||
          tok.startsWith('--in=') ||
          tok.startsWith('--delay=') ||
          tok.startsWith('--duration=')
        ) {
          const r = readFlagValue(rest, i, '--in');
          inExpr = r.value.trim();
          i = r.nextIndex;
        } else if (tok === '--at' || tok.startsWith('--at=')) {
          const r = readFlagValue(rest, i, '--at');
          atExpr = r.value.trim();
          i = r.nextIndex;
        } else if (tok === '--cron' || tok.startsWith('--cron=')) {
          const r = readFlagValue(rest, i, '--cron');
          cronExpr = r.value.trim();
          i = r.nextIndex;
        } else if (tok === '--prompt' || tok === '-p' || tok.startsWith('--prompt=')) {
          const r = readFlagValue(rest, i, '--prompt');
          prompt = r.value.trim();
          i = r.nextIndex;
        } else if (tok === '--session' || tok === '-s' || tok.startsWith('--session=')) {
          const r = readFlagValue(rest, i, '--session');
          sessionId = r.value.trim();
          i = r.nextIndex;
        } else if (tok === '--notify' || tok.startsWith('--notify=')) {
          const r = readFlagValue(rest, i, '--notify');
          notifySpec = r.value.trim();
          i = r.nextIndex;
        } else {
          return fail(`Unknown option for cron add: ${tok}`);
        }
      }

      const modeCount = [inExpr, atExpr, cronExpr].filter(Boolean).length;
      if (modeCount !== 1) {
        return fail('Specify exactly one of --in <duration>, --at <timestamp>, or --cron <expr>');
      }
      if (!prompt) {
        return fail('--prompt <text> is required');
      }
      if (!sessionId) {
        return fail('--session <id> is required (or set NGPA_SESSION_ID)');
      }
      if (!store.getSessionRow(sessionId)) {
        return fail(`Target session not found: ${sessionId}`);
      }

      const nowMs = now();
      let scheduleType: 'cron' | 'once';
      let scheduleExpr: string;
      let nextRunAt: number | null;

      if (inExpr) {
        const delayMs = parseDurationMs(inExpr);
        const targetMs = nowMs + delayMs;
        scheduleType = 'once';
        scheduleExpr = new Date(targetMs).toISOString();
        nextRunAt = enabled ? targetMs : null;
      } else if (atExpr) {
        scheduleType = 'once';
        scheduleExpr = atExpr;
        nextRunAt = enabled ? computeNextRunAt('once', atExpr, nowMs) : null;
        if (enabled && nextRunAt === null) {
          return fail("'once' schedule timestamp must be in the future");
        }
      } else {
        scheduleType = 'cron';
        scheduleExpr = cronExpr!;
        nextRunAt = enabled ? computeNextRunAt('cron', scheduleExpr, nowMs) : null;
      }

      let notifyBindingKey: string | undefined;
      if (noNotify || notifySpec?.toLowerCase() === 'none' || notifySpec?.toLowerCase() === 'off') {
        notifyBindingKey = undefined;
      } else if (notifySpec && notifySpec.toLowerCase() !== 'auto') {
        notifyBindingKey = notifySpec;
      } else {
        notifyBindingKey =
          env.NGPA_NOTIFY_BINDING_KEY?.trim() ||
          store.listBindingsForSession(sessionId).find((b) => b.enabled)?.bindingKey ||
          undefined;
      }

      const job = store.createCronJob({
        name: name || formatDefaultCronJobName(prompt),
        sessionId,
        scheduleType,
        scheduleExpr,
        prompt,
        notifyBindingKey,
        enabled,
        allowSilent,
        nextRunAt,
      });

      if (jsonOutput) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, job }) };
      }

      const nextStr = job.nextRunAt
        ? `${new Date(job.nextRunAt).toLocaleString()} (${new Date(job.nextRunAt).toISOString()})`
        : 'disabled';
      return {
        exitCode: 0,
        stdout: [
          `Scheduled persistent job ${job.id}`,
          `  Name:    ${job.name}`,
          `  Type:    ${job.scheduleType} (${job.scheduleExpr})`,
          `  Next:    ${nextStr}`,
          `  Session: ${job.sessionId}`,
          `  Notify:  ${job.notifyBindingKey ?? '(WebUI only)'}`,
        ].join('\n'),
      };
    }

    if (action === 'list' || action === 'ls') {
      let filterSessionId: string | undefined = env.NGPA_SESSION_ID?.trim() || undefined;
      let listAll = false;

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i]!;
        if (tok === '--json') continue;
        if (tok === '--all' || tok === '-a') {
          listAll = true;
        } else if (tok === '--session' || tok === '-s' || tok.startsWith('--session=')) {
          const r = readFlagValue(rest, i, '--session');
          filterSessionId = r.value.trim();
          i = r.nextIndex;
        } else {
          return fail(`Unknown option for cron list: ${tok}`);
        }
      }

      let jobs = store.listCronJobs();
      if (!listAll && filterSessionId) {
        jobs = jobs.filter((j) => j.sessionId === filterSessionId);
      }

      if (jsonOutput) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, jobs }) };
      }
      if (jobs.length === 0) {
        return { exitCode: 0, stdout: 'No scheduled jobs.' };
      }
      const lines = jobs.map((j) => {
        const state = j.enabled ? 'enabled' : 'disabled';
        const next = j.nextRunAt ? new Date(j.nextRunAt).toISOString() : '-';
        const notify = j.notifyBindingKey ? ` notify=${j.notifyBindingKey}` : '';
        return `${j.id} [${state}] (${j.scheduleType}: ${j.scheduleExpr}) next=${next}${notify} — ${j.name}`;
      });
      return { exitCode: 0, stdout: lines.join('\n') };
    }

    if (action === 'delete' || action === 'cancel' || action === 'rm' || action === 'remove') {
      const id = rest.find((t) => !t.startsWith('-'));
      if (!id) return fail(`Usage: ngpa cron ${action} <id>`);
      const removed = store.deleteCronJob(id);
      if (!removed) return fail(`Cron job not found: ${id}`);
      return {
        exitCode: 0,
        stdout: jsonOutput ? JSON.stringify({ ok: true, id }) : `Deleted scheduled job ${id}.`,
      };
    }

    if (action === 'enable' || action === 'disable') {
      const id = rest.find((t) => !t.startsWith('-'));
      if (!id) return fail(`Usage: ngpa cron ${action} <id>`);
      const existing = store.getCronJob(id);
      if (!existing) return fail(`Cron job not found: ${id}`);

      const enable = action === 'enable';
      let nextRunAt: number | null = null;
      if (enable) {
        nextRunAt = computeNextRunAt(existing.scheduleType, existing.scheduleExpr, now());
        if (existing.scheduleType === 'once' && nextRunAt === null) {
          return fail("'once' schedule timestamp is in the past; create a new job instead");
        }
      }
      const job = store.updateCronJob(id, { enabled: enable, nextRunAt });
      return {
        exitCode: 0,
        stdout: jsonOutput
          ? JSON.stringify({ ok: true, job })
          : `${enable ? 'Enabled' : 'Disabled'} scheduled job ${id}.`,
      };
    }

    return fail(`Unknown cron action "${action}". Run "ngpa cron --help" for usage.`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
