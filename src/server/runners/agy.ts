import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type {
  AttachmentMeta,
  RunnerCapabilities,
  RunnerHealthDto,
  RunnerModelDto,
  StreamEvent,
  TurnUsage,
} from '../../shared/protocol.js';
import type {
  AgentRunner,
  BridgedScheduleRequest,
  PendingRollback,
  RunnerHandle,
  RunnerHandleFingerprint,
  RunnerRuntimeOptions,
  TurnInput,
  TurnResult,
} from './types.js';
import {
  AsyncQueue,
  attachProcessExitGuard,
  createCachedCatalog,
  createNdjsonSplitter,
  dedupeDirectories,
  detectCliVersion,
  execCommand,
  formatAttachmentsForPrompt,
  probeKeychainEntry,
  spawnDetached,
  summarizeToolInput,
  terminateProcessTree,
  truncateText,
  type CachedCatalog,
} from './process.js';

const AGY_CAPABILITIES: RunnerCapabilities = {
  midTurnSteer: true,
  toolStreaming: 'fine',
  thinkingStreaming: true,
  usage: 'exact',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsBackendVariant: false,
};

const AGY_FALLBACK_MODELS: RunnerModelDto[] = [
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
];

const DEFAULT_PRINT_TIMEOUT = '30m';
const DEFAULT_STALL_TIMEOUT_MS = 180_000;
const DEFAULT_SCHEDULE_DETACH_GRACE_MS = 250;
/** Above this byte threshold, pass prompt via `--input-format stream-json` stdin to avoid ARG_MAX. */
const ARGV_PROMPT_MAX_BYTES = 64 * 1024;
/** `agy --print` stderr line emitted once the root agent finished its turn and is blocked waiting on background tasks. */
const AGY_IDLE_WAITING_RE = /root agent idle;\s*waiting\b.*?\bfor\s+(\d+)\s+background task/i;
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

type ErrorCode = NonNullable<TurnResult['error']>['code'];

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * `agy` models frequently bake reasoning effort into the model ID/label
 * (e.g. `gemini-4-neon-high`, `Gemini 4 Neon (High)`). Omit `--effort`
 * whenever the selected model already carries an explicit effort suffix so
 * a stale session effort never silently rewrites the chosen model variant.
 */
export function modelHasEffortSuffix(model: string | undefined): boolean {
  if (!model) return false;
  const trimmed = model.trim();
  return (
    /-(?:low|medium|high|xhigh|max)$/i.test(trimmed) ||
    /\((?:Low|Medium|High|XHigh|Max)\)\s*$/i.test(trimmed)
  );
}

function classifyAgyError(
  message: string,
  finishedReason?: string,
): { code: ErrorCode; recoverable: boolean } {
  if (finishedReason === 'print_timeout' || /print timeout/i.test(message)) {
    return { code: 'timeout', recoverable: false };
  }
  if (
    /conversation\s+\S+\s+not found|failed to (?:get|load|resume) conversation|unknown (?:base )?trajectory/i.test(
      message,
    )
  ) {
    return { code: 'session_resume_failed', recoverable: true };
  }
  if (
    /prompt is too long|maximum context length|context.*too large|exceeds.*token limit|context window.*exceeded/i.test(
      message,
    )
  ) {
    return { code: 'context_overflow', recoverable: true };
  }
  if (
    /authentication failed|not logged in(?:to)? antigravity|authentication required|invalid api key/i.test(
      message,
    )
  ) {
    return { code: 'auth_failed', recoverable: false };
  }
  return { code: 'process_error', recoverable: false };
}

/**
 * Parses `agy --output-format json models` stdout (preferred structured JSON),
 * falling back to tab/line text parsing for older `agy models` output.
 */
export function parseAgyModelsOutput(output: string): RunnerModelDto[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  // 1. Try JSON object (strip any leading spinner/CR prefix before `{`).
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
      if (isObject(parsed)) {
        const command = isObject(parsed.command) ? parsed.command : undefined;
        const data = isObject(command?.data) ? command.data : undefined;
        const rawModels = Array.isArray(data?.models)
          ? data.models
          : Array.isArray(parsed.models)
            ? parsed.models
            : null;
        if (rawModels) {
          const models: RunnerModelDto[] = [];
          const seen = new Set<string>();
          for (const item of rawModels) {
            if (!isObject(item)) continue;
            const id = asString(item.id)?.trim();
            const label = asString(item.label)?.trim() || id;
            if (!id || !label || seen.has(id)) continue;
            seen.add(id);
            models.push({ id, label });
          }
          if (models.length > 0) return models;
        }
      }
    } catch {
      // Fall back to line-based parser.
    }
  }

  // 2. Fallback: `slug\tDisplay Name` or plain `Display Name` lines.
  const models: RunnerModelDto[] = [];
  const seen = new Set<string>();
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^.*\r/, '').trim();
    if (!cleaned || /fetching available models/i.test(cleaned)) continue;
    const cols = cleaned.split('\t').map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const id = cols[0]!;
      const label = cols[cols.length - 1]!;
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, label });
      }
    } else if (/^(?:Gemini|Claude|GPT-OSS|Orchestrator)\s.+\(.+\)$/.test(cleaned)) {
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        models.push({ id: cleaned, label: cleaned });
      }
    }
  }
  return models;
}

function parseAgyUsage(resultObj: Record<string, unknown>): TurnUsage | undefined {
  const usage = isObject(resultObj.usage) ? resultObj.usage : undefined;
  if (!usage) return undefined;
  const inputTokens = asNumber(usage.input_tokens);
  const outputTokens = asNumber(usage.output_tokens);
  const cacheReadTokens = asNumber(usage.cache_read_tokens);
  const thinkingTokens = asNumber(usage.thinking_tokens);
  const durationSec =
    typeof resultObj.duration_seconds === 'number' && Number.isFinite(resultObj.duration_seconds)
      ? resultObj.duration_seconds
      : undefined;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && thinkingTokens === 0) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens: 0,
    ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(durationSec !== undefined ? { durationMs: Math.round(durationSec * 1000) } : {}),
  };
}

function mergeAgyUsage(
  prev: TurnUsage | undefined,
  next: TurnUsage | undefined,
): TurnUsage | undefined {
  if (!next) return prev;
  if (!prev) return { ...next };
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    cacheReadTokens: prev.cacheReadTokens + next.cacheReadTokens,
    cacheCreationTokens: prev.cacheCreationTokens + next.cacheCreationTokens,
    ...(prev.thinkingTokens !== undefined || next.thinkingTokens !== undefined
      ? { thinkingTokens: (prev.thinkingTokens ?? 0) + (next.thinkingTokens ?? 0) }
      : {}),
    ...(prev.costUsd !== undefined || next.costUsd !== undefined
      ? { costUsd: (prev.costUsd ?? 0) + (next.costUsd ?? 0) }
      : {}),
    ...(prev.durationMs !== undefined || next.durationMs !== undefined
      ? { durationMs: (prev.durationMs ?? 0) + (next.durationMs ?? 0) }
      : {}),
  };
}

interface PendingAgySteer {
  prompt: string;
  attachments?: AttachmentMeta[];
}

interface OpenScheduleTool {
  stepIndex: number;
  params: Record<string, unknown>;
  startedAt: number;
}

/**
 * Extracts a normalized persistent schedule request from an `agy` built-in `schedule` tool call.
 */
export function extractBridgedSchedule(
  params: Record<string, unknown>,
  calledAtMs: number,
): BridgedScheduleRequest | null {
  const prompt = (asString(params.Prompt) ?? asString(params.prompt))?.trim();
  if (!prompt) return null;

  const rawDur = params.DurationSeconds ?? params.durationSeconds ?? params.duration_seconds;
  let durationSeconds: number | undefined;
  if (typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0) {
    durationSeconds = rawDur;
  } else if (typeof rawDur === 'string' && rawDur.trim()) {
    const parsed = Number(rawDur.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      durationSeconds = parsed;
    }
  }

  const cronExpression = (
    asString(params.CronExpression) ??
    asString(params.cronExpression) ??
    asString(params.cron_expression)
  )?.trim();

  if (!durationSeconds && !cronExpression) return null;
  return {
    ...(durationSeconds ? { durationSeconds } : {}),
    ...(cronExpression ? { cronExpression } : {}),
    prompt,
    calledAtMs,
  };
}

/**
 * When `agy --print` blocks on an in-process `schedule` background task, its sequential
 * `stream-json` emitter holds back the already-completed `PLANNER_RESPONSE` step(s) that
 * follow the active `schedule` step. After detaching, recover those completed reply step(s)
 * from `<brainDir>/<conversationId>/.system_generated/logs/transcript_full.jsonl` (or `transcript.jsonl`).
 */
export function readAgyHeldBackReply(
  conversationId: string | undefined,
  afterStepIndex: number,
  brainBaseDir?: string,
): string {
  if (!conversationId || !SAFE_CONVERSATION_ID_RE.test(conversationId)) {
    return '';
  }
  const baseDir =
    brainBaseDir?.trim() ||
    process.env.AGY_BRAIN_DIR?.trim() ||
    path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  const logsDir = path.join(baseDir, conversationId, '.system_generated', 'logs');
  const candidates = [
    path.join(logsDir, 'transcript_full.jsonl'),
    path.join(logsDir, 'transcript.jsonl'),
  ];

  let raw = '';
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        raw = fs.readFileSync(filePath, 'utf8');
        if (raw.trim()) break;
      }
    } catch {
      // Try next candidate
    }
  }
  if (!raw.trim()) return '';

  const byStepIndex = new Map<number, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isObject(parsed)) continue;
      if (parsed.type !== 'PLANNER_RESPONSE') continue;
      const stepIdx = typeof parsed.step_index === 'number' ? parsed.step_index : -1;
      if (stepIdx <= afterStepIndex) continue;
      const content = typeof parsed.content === 'string' ? parsed.content.trim() : '';
      if (!content) continue;
      byStepIndex.set(stepIdx, content);
    } catch {
      // Skip malformed line
    }
  }

  return [...byStepIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, text]) => text)
    .join('\n\n');
}

interface SingleAttemptOutcome {
  finalText: string;
  conversationId?: string;
  usage?: TurnUsage;
  gotActivity: boolean;
  /** True once agy has saved this attempt's prompt into the conversation. */
  promptPersisted: boolean;
  stalled: boolean;
  aborted: boolean;
  steeredAbort: boolean;
  /** True when detached cleanly because `agy --print` was blocked solely on ephemeral `schedule` background task(s). */
  detachedOnSchedule: boolean;
  bridgedSchedules: BridgedScheduleRequest[];
  exitCode: number | null;
  resultStatus?: string;
  finishedReason?: string;
  errorText?: string;
}

function agyConversationPaths(id: string) {
  if (!SAFE_CONVERSATION_ID_RE.test(id)) throw new Error('Invalid Antigravity conversation ID');
  const home = path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli');
  return { database: path.join(home, 'conversations', id + '.db'), brain: path.join(home, 'brain', id) };
}

type AgySnapshot = Extract<PendingRollback, { runner: 'agy' }>;

class AgySessionHandle implements RunnerHandle {
  private snapshot?: AgySnapshot;
  private hintBeforeIsolation = false;
  private _fingerprint: RunnerHandleFingerprint;
  private readonly command: string;
  private readonly snapshotRoot: string;
  private readonly printTimeout: string;
  private readonly stallTimeoutMs: number;
  private readonly scheduleDetachGraceMs: number;
  private readonly brainDir?: string;
  private readonly onDispose: (handle: RunnerHandle) => void;

  private activeProcess: ChildProcessWithoutNullStreams | null = null;
  private aborted = false;
  private abortPromise: Promise<void> | null = null;
  private activeTurnRunning = false;
  private steeredAbort = false;
  private pendingSteers: PendingAgySteer[] = [];
  private steerTerminatePromise: Promise<void> | null = null;
  /** Re-inject static Turn-1 hint if a previous turn experienced a silent conversation reset. */
  private needsHintOnNextTurn = false;

  constructor(
    opts: {
      command: string;
      snapshotRoot: string;
      printTimeout: string;
      stallTimeoutMs: number;
      scheduleDetachGraceMs: number;
      brainDir?: string;
    },
    onDispose: (handle: RunnerHandle) => void,
  ) {
    this.command = opts.command;
    this.snapshotRoot = opts.snapshotRoot;
    this.printTimeout = opts.printTimeout;
    this.stallTimeoutMs = opts.stallTimeoutMs;
    this.scheduleDetachGraceMs = opts.scheduleDetachGraceMs;
    this.brainDir = opts.brainDir;
    this.onDispose = onDispose;
    this._fingerprint = { runner: 'agy', cwd: '' };
  }

  get fingerprint(): RunnerHandleFingerprint {
    return { ...this._fingerprint };
  }

  isAlive(): boolean {
    return (
      this.activeProcess !== null &&
      this.activeProcess.exitCode === null &&
      !this.activeProcess.killed
    );
  }

  async steer(
    prompt: string,
    attachments?: AttachmentMeta[],
  ): Promise<{ accepted: boolean; reason?: string }> {
    const proc = this.activeProcess;
    if (!this.activeTurnRunning || !proc || proc.exitCode !== null || proc.killed || this.aborted) {
      return {
        accepted: false,
        reason: 'Antigravity CLI has no active turn to steer',
      };
    }

    this.pendingSteers.push({ prompt, attachments });
    this.steeredAbort = true;

    if (!this.steerTerminatePromise) {
      const term = terminateProcessTree(proc, {
        firstSignal: 'SIGINT',
        sigtermAfterMs: 1_500,
        sigkillAfterMs: 1_500,
      }).finally(() => {
        if (this.steerTerminatePromise === term) {
          this.steerTerminatePromise = null;
        }
      });
      this.steerTerminatePromise = term;
    }

    await this.steerTerminatePromise;
    return { accepted: true };
  }

  abort(): Promise<void> {
    this.aborted = true;
    this.pendingSteers.length = 0;
    const proc = this.activeProcess;
    if (!proc) return Promise.resolve();
    if (!this.abortPromise) {
      const p = terminateProcessTree(proc, {
        firstSignal: 'SIGINT',
        sigtermAfterMs: 1_500,
        sigkillAfterMs: 1_500,
      }).finally(() => {
        if (this.abortPromise === p) {
          this.abortPromise = null;
        }
      });
      this.abortPromise = p;
    }
    return this.abortPromise;
  }

  async dispose(): Promise<void> {
    try {
      await this.abort();
    } finally {
      this.onDispose(this);
    }
  }

  private snapshotConversation(input: TurnInput): AgySnapshot | undefined {
    if (!input.isolated || !input.setPendingRollback || !input.providerSessionId ||
        !SAFE_CONVERSATION_ID_RE.test(input.providerSessionId)) return;
    const { database, brain } = agyConversationPaths(input.providerSessionId);
    const source = fs.lstatSync(database, { throwIfNoEntry: false });
    if (!source?.isFile()) return;
    fs.mkdirSync(this.snapshotRoot, { recursive: true, mode: 0o700 });
    const snapshotDir = fs.mkdtempSync(path.join(this.snapshotRoot, 'turn-'));
    const snapshot: AgySnapshot = { runner: 'agy', conversationId: input.providerSessionId, snapshotDir };
    try {
      const backup = path.join(snapshotDir, 'conversation.db');
      const db = new DatabaseSync(database, { readOnly: true, timeout: 5_000 });
      try { db.prepare('VACUUM INTO ?').run(backup); }
      finally { db.close(); }
      fs.chmodSync(backup, source.mode & 0o777);
      if (fs.lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) {
        fs.cpSync(brain, path.join(snapshotDir, 'brain'), { recursive: true });
      }
      input.setPendingRollback(snapshot);
      return snapshot;
    } catch (error) {
      this.cleanupRollback(snapshot);
      throw error;
    }
  }

  private snapshotPath(pending: PendingRollback): string {
    if (pending.runner !== 'agy' || path.dirname(pending.snapshotDir) !== this.snapshotRoot ||
        !path.basename(pending.snapshotDir).startsWith('turn-')) throw new Error('Invalid Antigravity recovery record');
    return pending.snapshotDir;
  }

  async rollbackIsolatedTurn(pending: PendingRollback): Promise<void> {
    const snapshotDir = this.snapshotPath(pending);
    if (pending.runner !== 'agy') throw new Error('Invalid Antigravity recovery record');
    if (pending.writerPid) {
      try {
        process.kill(pending.writerPid, 0);
        throw new Error('Antigravity writer is still running; snapshot recovery deferred');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    const { database, brain } = agyConversationPaths(pending.conversationId);
    // Stage each replacement on the destination filesystem; retain the original
    // snapshot until SQLite has durably cleared the pending rollback record.
    const replace = (source: string, target: string, directory = false) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const stage = fs.mkdtempSync(path.join(path.dirname(target), '.ngpa-restore-'));
      const replacement = path.join(stage, 'replacement');
      try {
        const exists = !directory || fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory();
        if (exists) fs.cpSync(source, replacement, { recursive: directory });
        if (directory) {
          if (fs.lstatSync(target, { throwIfNoEntry: false })) fs.renameSync(target, path.join(stage, 'previous'));
        } else {
          fs.rmSync(target + '-wal', { force: true });
          fs.rmSync(target + '-shm', { force: true });
        }
        if (exists) fs.renameSync(replacement, target);
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    };
    replace(path.join(snapshotDir, 'conversation.db'), database);
    replace(path.join(snapshotDir, 'brain'), brain, true);
  }

  cleanupRollback(pending: PendingRollback): void {
    try { fs.rmSync(this.snapshotPath(pending), { recursive: true, force: true }); }
    catch (error) { console.warn('[ngpa] Could not delete Antigravity snapshot:', error); }
  }

  discardIsolatedTurn(): void {
    this.needsHintOnNextTurn = this.hintBeforeIsolation;
  }

  private async *runSingleAttempt(
    effectivePrompt: string,
    input: TurnInput,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent, SingleAttemptOutcome, void> {
    const useStdinStreamJson =
      Buffer.byteLength(effectivePrompt, 'utf8') > ARGV_PROMPT_MAX_BYTES;

    const args: string[] = [];
    if (useStdinStreamJson) {
      args.push('--input-format', 'stream-json', '--output-format', 'stream-json');
    } else {
      // `--print=<prompt>` safely handles prompts starting with `-` (e.g. `- list items`).
      args.push(`--print=${effectivePrompt}`, '--output-format', 'stream-json');
    }

    args.push(
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--print-timeout',
      this.printTimeout,
    );

    if (input.model) {
      args.push('--model', input.model);
    }
    if (input.effort && !modelHasEffortSuffix(input.model)) {
      args.push('--effort', input.effort);
    }
    if (input.providerSessionId) {
      args.push('--conversation', input.providerSessionId);
    }
    for (const dir of dedupeDirectories(input.addDirs)) {
      args.push('--add-dir', dir);
    }

    const proc = spawnDetached(this.command, args, {
      cwd: input.cwd,
      env: input.env,
    });
    this.activeProcess = proc;

    const queue = new AsyncQueue<StreamEvent>();
    let conversationId: string | undefined;
    let emittedInit = false;
    let accumulatedText = '';
    let resultResponseText = '';
    let turnUsage: TurnUsage | undefined;
    let resultStatus: string | undefined;
    let finishedReason: string | undefined;
    let explicitErrorText: string | undefined;
    let stderrTail = '';
    let stderrLineBuf = '';
    let spawnErrorMessage: string | undefined;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let gotActivity = false;
    let promptPersisted = false;
    let stalled = false;
    let detachedOnSchedule = false;
    let lastActivityAt = Date.now();
    let sawToolAfterText = false;
    let maxScheduleStepIndex = -1;
    let scheduleDetachTimer: ReturnType<typeof setTimeout> | null = null;

    const startedTools = new Set<string>();
    const endedTools = new Set<string>();
    const openScheduleTools = new Map<string, OpenScheduleTool>();
    const openOtherTools = new Set<string>();

    const clearScheduleDetachTimer = (): void => {
      if (scheduleDetachTimer) {
        clearTimeout(scheduleDetachTimer);
        scheduleDetachTimer = null;
      }
    };

    const maybeArmScheduleDetach = (waitingTaskCount: number): void => {
      if (
        this.aborted ||
        signal.aborted ||
        this.steeredAbort ||
        detachedOnSchedule ||
        scheduleDetachTimer
      ) {
        return;
      }
      if (
        openScheduleTools.size === 0 ||
        openOtherTools.size > 0 ||
        waitingTaskCount > openScheduleTools.size
      ) {
        return;
      }
      scheduleDetachTimer = setTimeout(() => {
        scheduleDetachTimer = null;
        if (
          this.aborted ||
          signal.aborted ||
          this.steeredAbort ||
          detachedOnSchedule ||
          openScheduleTools.size === 0 ||
          openOtherTools.size > 0
        ) {
          return;
        }
        detachedOnSchedule = true;
        void terminateProcessTree(proc, {
          firstSignal: 'SIGINT',
          sigtermAfterMs: 1_500,
          sigkillAfterMs: 1_500,
        });
      }, this.scheduleDetachGraceMs);
      scheduleDetachTimer.unref();
    };

    const flushOpenTools = (): void => {
      for (const toolUseId of startedTools) {
        if (!endedTools.has(toolUseId)) {
          endedTools.add(toolUseId);
          queue.push({ type: 'tool_end', toolUseId });
        }
      }
    };

    const recordConversationId = (cid: string | undefined, model?: string): void => {
      if (!cid) return;
      if (!emittedInit || cid !== conversationId) {
        conversationId = cid;
        emittedInit = true;
        queue.push({
          type: 'init',
          providerSessionId: cid,
          ...(model ? { model } : {}),
        });
      }
    };

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let raw: Record<string, unknown> | null = null;
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isObject(parsed)) raw = parsed;
        } catch {
          raw = null;
        }
      }

      if (!raw) {
        // Handle plain-text fallback or `AGY_ERROR:` lines emitted on timeout/crash.
        if (trimmed.startsWith('AGY_ERROR')) {
          explicitErrorText = trimmed;
          return;
        }
        const prefix = accumulatedText ? '\n' : '';
        accumulatedText += `${prefix}${line}`;
        queue.push({ type: 'text_delta', text: `${prefix}${line}` });
        return;
      }

      const eventName = asString(raw.event);

      if (eventName === 'init') {
        const initObj = isObject(raw.init) ? raw.init : raw;
        recordConversationId(
          asString(initObj.conversation_id) ?? asString(raw.conversation_id),
          asString(initObj.model) ?? asString(raw.model),
        );
        return;
      }

      if (eventName === 'step_update') {
        // agy saves the prompt right before its first step (`user_input`). `init` alone is not
        // enough: a run killed between the two leaves no trace of the prompt.
        promptPersisted = true;
        const update = isObject(raw.step_update) ? raw.step_update : raw;
        recordConversationId(asString(update.conversation_id));

        const stepType = asString(update.step_type);
        const state = asString(update.state);
        const stepIndex =
          typeof update.step_index === 'number' ? update.step_index : undefined;

        const textDelta =
          typeof update.text_delta === 'string'
            ? update.text_delta
            : isObject(update.delta) && typeof update.delta.text === 'string'
              ? update.delta.text
              : undefined;
        const thinkingDelta =
          typeof update.thinking_delta === 'string'
            ? update.thinking_delta
            : isObject(update.delta) && typeof update.delta.thinking === 'string'
              ? update.delta.thinking
              : undefined;

        if (thinkingDelta) {
          queue.push({ type: 'thinking_delta', text: thinkingDelta });
        }

        if (textDelta) {
          const prefix =
            sawToolAfterText &&
            accumulatedText.length > 0 &&
            !accumulatedText.endsWith('\n\n') &&
            !textDelta.startsWith('\n')
              ? '\n\n'
              : '';
          sawToolAfterText = false;
          const chunk = `${prefix}${textDelta}`;
          accumulatedText += chunk;
          queue.push({ type: 'text_delta', text: chunk });
        }

        if (stepType === 'tool' || isObject(update.tool_info)) {
          const toolInfo = isObject(update.tool_info) ? update.tool_info : {};
          const toolUseId =
            asString(toolInfo.id) ??
            asString(update.tool_use_id) ??
            `agy-step-${stepIndex ?? startedTools.size}`;
          const toolName =
            asString(toolInfo.name) ?? asString(update.tool_name) ?? 'Tool';

          const params = isObject(toolInfo.parameters) ? toolInfo.parameters : undefined;
          if (!startedTools.has(toolUseId)) {
            startedTools.add(toolUseId);
            if (accumulatedText.length > 0) sawToolAfterText = true;
            if (toolName === 'schedule') {
              const sIdx = stepIndex ?? -1;
              openScheduleTools.set(toolUseId, {
                stepIndex: sIdx,
                params: params ?? {},
                startedAt: Date.now(),
              });
              if (sIdx > maxScheduleStepIndex) {
                maxScheduleStepIndex = sIdx;
              }
            } else {
              openOtherTools.add(toolUseId);
              clearScheduleDetachTimer();
            }
            queue.push({
              type: 'tool_start',
              toolUseId,
              toolName,
              ...(params ? { input: params } : {}),
              ...(summarizeToolInput(params ?? toolInfo.parameters)
                ? { inputSummary: summarizeToolInput(params ?? toolInfo.parameters) }
                : {}),
            });
          } else if (toolName === 'schedule' && params && openScheduleTools.has(toolUseId)) {
            const existingSched = openScheduleTools.get(toolUseId)!;
            existingSched.params = { ...existingSched.params, ...params };
          }

          const hasOutput = toolInfo.output !== undefined && toolInfo.output !== null;
          const hasError = toolInfo.error !== undefined && toolInfo.error !== null;
          if (state === 'DONE' || state === 'ERROR' || hasOutput || hasError) {
            if (!endedTools.has(toolUseId)) {
              endedTools.add(toolUseId);
              openScheduleTools.delete(toolUseId);
              openOtherTools.delete(toolUseId);
              if (openScheduleTools.size === 0) {
                clearScheduleDetachTimer();
              }
              const isError = state === 'ERROR' || hasError;
              const rawOut = hasError
                ? isObject(toolInfo.error)
                  ? asString(toolInfo.error.message) ?? JSON.stringify(toolInfo.error)
                  : String(toolInfo.error)
                : hasOutput
                  ? typeof toolInfo.output === 'string'
                    ? toolInfo.output
                    : JSON.stringify(toolInfo.output)
                  : undefined;
              queue.push({
                type: 'tool_end',
                toolUseId,
                ...(rawOut?.trim() ? { outputSummary: truncateText(rawOut.trim(), 300) } : {}),
                ...(isError ? { isError: true } : {}),
              });
            }
          }
        }
        return;
      }

      if (eventName === 'error') {
        const errObj = isObject(raw.error) ? raw.error : raw;
        const msg = asString(errObj.message) ?? asString(raw.message);
        if (msg) explicitErrorText = msg;
        return;
      }

      if (eventName === 'result') {
        clearScheduleDetachTimer();
        const res = isObject(raw.result) ? raw.result : raw;
        recordConversationId(asString(res.conversation_id));
        resultStatus = asString(res.status);
        if (resultStatus === 'SUCCESS') promptPersisted = true;
        finishedReason = asString(res.finished_reason);

        flushOpenTools();

        const usage = parseAgyUsage(res);
        if (usage) {
          turnUsage = usage;
          queue.push({ type: 'usage', ...usage });
        }

        if (typeof res.response === 'string') {
          resultResponseText = res.response;
        }
        const resErr = asString(res.error);
        if (resErr) {
          explicitErrorText = resErr;
        }

        // Only emit `result.response` when no `step_update` deltas streamed text
        // (avoids 2x duplication while still supporting non-delta responses).
        if (!accumulatedText.trim() && resultResponseText.trim() && resultStatus !== 'ERROR') {
          accumulatedText = resultResponseText;
          queue.push({ type: 'text_delta', text: resultResponseText });
        }
      }
    };

    const splitter = createNdjsonSplitter(handleLine);
    proc.stdout.on('data', (chunk: Buffer) => {
      gotActivity = true;
      lastActivityAt = Date.now();
      splitter.push(chunk);
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      lastActivityAt = Date.now();
      const text = chunk.toString('utf8');
      stderrTail = `${stderrTail}${text}`.slice(-16 * 1024);
      stderrLineBuf += text;
      const lines = stderrLineBuf.split(/\r?\n/);
      stderrLineBuf = lines.pop() ?? '';
      for (const line of lines) {
        const m = AGY_IDLE_WAITING_RE.exec(line);
        if (m) {
          maybeArmScheduleDetach(Number.parseInt(m[1]!, 10));
        }
      }
      if (stderrLineBuf) {
        const m = AGY_IDLE_WAITING_RE.exec(stderrLineBuf);
        if (m) {
          maybeArmScheduleDetach(Number.parseInt(m[1]!, 10));
        }
      }
    });

    const disposeExitGuard = attachProcessExitGuard(proc, {
      graceMs: 400,
      onFinalize: (code, sig) => {
        splitter.flush();
        flushOpenTools();
        exitCode = code;
        exitSignal = sig;
        queue.close();
      },
    });

    proc.once('error', (err) => {
      disposeExitGuard();
      spawnErrorMessage = err.message;
      flushOpenTools();
      queue.close();
    });

    if (this.snapshot && proc.pid) {
      this.snapshot = { ...this.snapshot, writerPid: proc.pid };
      try { input.setPendingRollback!(this.snapshot); }
      catch (error) {
        await terminateProcessTree(proc);
        throw error;
      }
    }

    if (useStdinStreamJson) {
      const payload = `${JSON.stringify({
        event: 'user',
        message: { content: effectivePrompt },
      })}\n`;
      proc.stdin.write(payload);
      proc.stdin.end();
    } else {
      proc.stdin.end();
    }

    const onSignalAbort = (): void => {
      void this.abort();
    };
    signal.addEventListener('abort', onSignalAbort, { once: true });

    const checkIntervalMs = Math.min(5_000, Math.max(25, Math.floor(this.stallTimeoutMs / 4)));
    let stallWatchdog: ReturnType<typeof setInterval> | null = null;
    if (this.stallTimeoutMs > 0) {
      stallWatchdog = setInterval(() => {
        if (Date.now() - lastActivityAt >= this.stallTimeoutMs) {
          stalled = true;
          if (stallWatchdog) {
            clearInterval(stallWatchdog);
            stallWatchdog = null;
          }
          void terminateProcessTree(proc, {
            firstSignal: 'SIGINT',
            sigtermAfterMs: 1_500,
            sigkillAfterMs: 1_500,
          });
        }
      }, checkIntervalMs);
      stallWatchdog.unref();
    }

    try {
      while (true) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }
    } finally {
      disposeExitGuard();
      clearScheduleDetachTimer();
      if (stallWatchdog) clearInterval(stallWatchdog);
      signal.removeEventListener('abort', onSignalAbort);
      if (this.activeProcess === proc) {
        if (proc.exitCode === null && !proc.killed) {
          await terminateProcessTree(proc, {
            firstSignal: 'SIGINT',
            sigtermAfterMs: 1_500,
            sigkillAfterMs: 1_500,
          });
        }
        this.activeProcess = null;
      }
    }

    const wasUserAborted = this.aborted || signal.aborted;
    const wasSteeredAbort = !wasUserAborted && this.steeredAbort;
    const wasScheduleDetached = !wasUserAborted && !wasSteeredAbort && detachedOnSchedule;

    const bridgedSchedules: BridgedScheduleRequest[] = [];
    if (wasScheduleDetached) {
      for (const open of openScheduleTools.values()) {
        const extracted = extractBridgedSchedule(open.params, open.startedAt);
        if (extracted) {
          bridgedSchedules.push(extracted);
        }
      }
      // Recover any already-completed assistant reply step(s) that `agy --print`
      // held back in its sequential stream-json emitter behind the active `schedule` tool.
      const recovered =
        maxScheduleStepIndex >= 0
          ? readAgyHeldBackReply(conversationId, maxScheduleStepIndex, this.brainDir)
          : '';
      if (recovered && !accumulatedText.includes(recovered)) {
        const sep =
          accumulatedText.length > 0 &&
          !accumulatedText.endsWith('\n\n') &&
          !recovered.startsWith('\n')
            ? '\n\n'
            : '';
        const chunk = `${sep}${recovered}`;
        accumulatedText += chunk;
        yield { type: 'text_delta', text: chunk };
      }
    }

    const wasAborted =
      wasUserAborted ||
      (!wasSteeredAbort &&
        !stalled &&
        !wasScheduleDetached &&
        (finishedReason === 'interrupted' ||
          exitSignal === 'SIGINT' ||
          exitSignal === 'SIGTERM'));

    const finalText = (accumulatedText || resultResponseText).trim();
    const errorParts = [spawnErrorMessage, explicitErrorText, stderrTail.trim()].filter(
      (part): part is string => !!part && part.length > 0,
    );

    return {
      finalText,
      conversationId,
      usage: turnUsage,
      gotActivity,
      promptPersisted,
      stalled,
      aborted: wasAborted,
      steeredAbort: wasSteeredAbort,
      detachedOnSchedule: wasScheduleDetached,
      bridgedSchedules,
      exitCode: spawnErrorMessage ? (exitCode ?? 1) : exitCode,
      resultStatus,
      finishedReason,
      errorText: errorParts.join('\n') || undefined,
    };
  }

  async *runTurn(
    input: TurnInput,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent, TurnResult, void> {
    this._fingerprint = { runner: 'agy', cwd: input.cwd };
    this.aborted = signal.aborted;
    this.abortPromise = null;
    this.pendingSteers = [];
    this.steeredAbort = false;
    this.steerTerminatePromise = null;

    if (signal.aborted) {
      return {
        finalText: '',
        providerSessionId: input.providerSessionId,
        aborted: true,
      };
    }

    const promptWithAttachments = formatAttachmentsForPrompt(
      input.prompt,
      input.attachments,
    );

    const shouldInjectHint =
      Boolean(input.systemPrompt?.trim()) &&
      (!input.providerSessionId || this.needsHintOnNextTurn);

    let currentEffectivePrompt = shouldInjectHint
      ? `<system-context>\n${input.systemPrompt!.trim()}\n</system-context>\n\n${promptWithAttachments}`
      : promptWithAttachments;

    let currentProviderSessionId = input.providerSessionId;
    let cumulativeFinalText = '';
    let cumulativeUsage: TurnUsage | undefined;
    let latestOutcome: SingleAttemptOutcome | undefined;

    this.hintBeforeIsolation = this.needsHintOnNextTurn;
    this.activeTurnRunning = true;

    try {
      this.snapshot = this.snapshotConversation(input);
      const maxSteerRounds = 16;

      for (let steerRound = 0; steerRound <= maxSteerRounds; steerRound++) {
        this.steeredAbort = false;
        const roundInput: TurnInput =
          currentProviderSessionId === input.providerSessionId
            ? input
            : { ...input, providerSessionId: currentProviderSessionId };

        let outcome: SingleAttemptOutcome | undefined;
        const maxStartupAttempts = 2;

        for (let attempt = 1; attempt <= maxStartupAttempts; attempt++) {
          let needsSepForThisAttempt = cumulativeFinalText.length > 0;
          const gen = this.runSingleAttempt(currentEffectivePrompt, roundInput, signal);

          while (true) {
            const step = await gen.next();
            if (step.done) {
              outcome = step.value;
              break;
            }
            const ev = step.value;
            if (ev.type === 'text_delta' && ev.text) {
              let chunk = ev.text;
              if (
                needsSepForThisAttempt &&
                !cumulativeFinalText.endsWith('\n\n') &&
                !chunk.startsWith('\n')
              ) {
                chunk = `\n\n${chunk}`;
              }
              needsSepForThisAttempt = false;
              cumulativeFinalText += chunk;
              yield { ...ev, text: chunk };
            } else if (ev.type === 'usage') {
              const { type: _t, ...usageObj } = ev;
              cumulativeUsage = mergeAgyUsage(cumulativeUsage, usageObj);
              if (cumulativeUsage) {
                yield { type: 'usage', ...cumulativeUsage };
              }
            } else {
              yield ev;
            }
          }

          if (outcome.conversationId) {
            currentProviderSessionId = outcome.conversationId;
          }

          // If `runSingleAttempt` exited via Soft-Steer or pending steers arrived, exit retry loop immediately.
          if (outcome.steeredAbort || this.pendingSteers.length > 0) {
            break;
          }

          const canRetryStartupStall =
            outcome.stalled &&
            !outcome.gotActivity &&
            !outcome.conversationId &&
            !outcome.aborted &&
            attempt < maxStartupAttempts;

          if (canRetryStartupStall) {
            yield {
              type: 'status',
              phase: 'retrying',
              message: 'Antigravity CLI stalled during startup, retrying...',
              willRetry: true,
            };
            continue;
          }
          break;
        }

        latestOutcome = outcome!;

        // Handle Soft-Steer continuation if user steered and did not cancel the turn.
        if (
          !this.aborted &&
          !signal.aborted &&
          (latestOutcome.steeredAbort || this.pendingSteers.length > 0) &&
          steerRound < maxSteerRounds
        ) {
          const steers = this.pendingSteers.splice(0, this.pendingSteers.length);
          if (steers.length > 0) {
            const steeredPrompt = steers
              .map((s) => formatAttachmentsForPrompt(s.prompt, s.attachments))
              .join('\n\n');
            yield {
              type: 'status',
              phase: 'info',
              message: 'Applying steering instruction…',
            };
            if (currentProviderSessionId && latestOutcome.promptPersisted) {
              currentEffectivePrompt = `[Previous turn was interrupted by a steering update from the user. Follow this updated instruction]:\n\n${steeredPrompt}`;
            } else {
              // The interrupted prompt never reached the conversation: resend it in full
              // (including any earlier steer it already carried) ahead of the new one.
              currentEffectivePrompt = `${currentEffectivePrompt}\n\n[Steering update from user]:\n${steeredPrompt}`;
            }
            continue;
          }
        }

        break;
      }

      const finalOutcome = latestOutcome!;
      const resolvedSessionId = currentProviderSessionId ?? finalOutcome.conversationId ?? input.providerSessionId;
      const finalText = (cumulativeFinalText || finalOutcome.finalText).trim();
      const finalUsage = cumulativeUsage ?? finalOutcome.usage;
      const sessionReset = Boolean(
        input.providerSessionId &&
          resolvedSessionId &&
          resolvedSessionId !== input.providerSessionId,
      );

      if (sessionReset) {
        this.needsHintOnNextTurn = true;
        yield {
          type: 'status',
          phase: 'session_reset',
          message: `Antigravity conversation ${input.providerSessionId} was not found; started new conversation ${resolvedSessionId}`,
        };
      }

      if (finalOutcome.aborted || this.aborted || signal.aborted) {
        return {
          finalText,
          providerSessionId: resolvedSessionId,
          ...(sessionReset ? { sessionReset: true } : {}),
          usage: finalUsage,
          aborted: true,
        };
      }

      const hasResultError =
        !finalOutcome.detachedOnSchedule &&
        (finalOutcome.resultStatus === 'ERROR' ||
          (finalOutcome.finishedReason !== undefined &&
            finalOutcome.finishedReason !== 'interrupted'));
      const hasNonZeroExit =
        !finalOutcome.detachedOnSchedule &&
        finalOutcome.exitCode !== null &&
        finalOutcome.exitCode !== 0;

      if (finalOutcome.stalled) {
        const error: NonNullable<TurnResult['error']> = {
          message: `Antigravity CLI stalled for ${Math.round(this.stallTimeoutMs / 1000)}s with no activity`,
          code: 'timeout',
          recoverable: false,
        };
        yield { type: 'error', ...error };
        return {
          finalText,
          providerSessionId: resolvedSessionId,
          ...(sessionReset ? { sessionReset: true } : {}),
          usage: finalUsage,
          aborted: false,
          error,
        };
      }

      if (hasResultError || hasNonZeroExit) {
        const detail =
          finalOutcome.errorText ||
          (finalOutcome.finishedReason === 'print_timeout'
            ? `Antigravity CLI reached print timeout (${this.printTimeout})`
            : `Antigravity CLI exited with code ${finalOutcome.exitCode ?? 'unknown'}`);
        const classified = classifyAgyError(detail, finalOutcome.finishedReason);
        const error: NonNullable<TurnResult['error']> = {
          message: detail,
          code: classified.code,
          recoverable: classified.recoverable,
        };
        yield { type: 'error', ...error };
        return {
          finalText,
          providerSessionId: resolvedSessionId,
          ...(sessionReset ? { sessionReset: true } : {}),
          usage: finalUsage,
          aborted: false,
          error,
        };
      }

      if (shouldInjectHint && !sessionReset) {
        this.needsHintOnNextTurn = false;
      }

      return {
        finalText,
        providerSessionId: resolvedSessionId,
        ...(sessionReset ? { sessionReset: true } : {}),
        usage: finalUsage,
        aborted: false,
        ...(finalOutcome.bridgedSchedules.length > 0
          ? { bridgedSchedules: finalOutcome.bridgedSchedules }
          : {}),
      };
    } finally {
      this.snapshot = undefined;
      this.activeTurnRunning = false;
      this.steeredAbort = false;
      this.pendingSteers = [];
      this.steerTerminatePromise = null;
      this.abortPromise = null;
    }
  }
}

export class AgyCliRunner implements AgentRunner {
  readonly id = 'agy' as const;
  readonly label = 'Antigravity';
  readonly capabilities: RunnerCapabilities = AGY_CAPABILITIES;

  private readonly command: string;
  private readonly runtimeDir: string;
  private readonly printTimeout: string;
  private readonly stallTimeoutMs: number;
  private readonly scheduleDetachGraceMs: number;
  private readonly brainDir?: string;
  private readonly activeHandles = new Set<RunnerHandle>();
  private readonly modelCatalog: CachedCatalog<RunnerModelDto>;
  private cachedHealth: RunnerHealthDto | null = null;
  private cachedVersion: { binaryPath?: string; version?: string; error?: string } | null = null;

  constructor(
    options: RunnerRuntimeOptions & {
      printTimeout?: string;
      stallTimeoutMs?: number;
      scheduleDetachGraceMs?: number;
      brainDir?: string;
    },
  ) {
    this.runtimeDir = options.runtimeDir;
    this.command =
      options.commandOverrides?.agy?.trim() ||
      process.env.AGY_COMMAND?.trim() ||
      'agy';
    this.printTimeout = options.printTimeout ?? DEFAULT_PRINT_TIMEOUT;
    const envStall = Number(process.env.AGY_STALL_TIMEOUT_MS);
    this.stallTimeoutMs =
      options.stallTimeoutMs ??
      (Number.isFinite(envStall) && envStall > 0 ? envStall : DEFAULT_STALL_TIMEOUT_MS);
    this.scheduleDetachGraceMs =
      options.scheduleDetachGraceMs ?? DEFAULT_SCHEDULE_DETACH_GRACE_MS;
    this.brainDir = options.brainDir;

    this.modelCatalog = createCachedCatalog<RunnerModelDto>({
      refreshIntervalMs: 5 * 60 * 1000,
      firstCallBudgetMs: 2_500,
      fallback: () => AGY_FALLBACK_MODELS.map((m) => ({ ...m })),
      fetch: async () => {
        // Global `--output-format json` MUST precede `models` subcommand (agy 1.1.12+).
        const res = await execCommand(this.command, ['--output-format', 'json', 'models'], {
          timeoutMs: 30_000,
        });
        const fromJson = parseAgyModelsOutput(res.stdout);
        if (fromJson.length > 0) return fromJson;

        const fromBoth = parseAgyModelsOutput(`${res.stdout}\n${res.stderr}`);
        if (fromBoth.length > 0) return fromBoth;

        // Legacy fallback when `--output-format json` isn't recognized by an older binary.
        const legacy = await execCommand(this.command, ['models'], { timeoutMs: 30_000 });
        return parseAgyModelsOutput(`${legacy.stdout}\n${legacy.stderr}`);
      },
    });
  }

  async checkHealth(opts?: { force?: boolean }): Promise<RunnerHealthDto> {
    if (!opts?.force && this.cachedHealth) {
      return this.cachedHealth;
    }

    const versionInfo =
      !opts?.force && this.cachedVersion
        ? this.cachedVersion
        : await detectCliVersion(this.command, ['--version']);
    if (versionInfo.version) {
      this.cachedVersion = versionInfo;
    }

    if (!versionInfo.version) {
      const health: RunnerHealthDto = {
        available: false,
        binaryPath: versionInfo.binaryPath,
        authenticated: false,
        error: versionInfo.error ?? `Command not found: ${this.command}`,
        checkedAt: Date.now(),
      };
      this.cachedHealth = health;
      return health;
    }

    let authenticated = false;
    let authSummary: string | undefined;

    if (process.env.GEMINI_API_KEY?.trim()) {
      authenticated = true;
      authSummary = 'env:GEMINI_API_KEY';
    } else if (process.env.AGY_ADC_AUTH?.trim()) {
      authenticated = true;
      authSummary = 'env:AGY_ADC_AUTH';
    } else {
      const tokenPath = path.join(
        process.env.HOME || os.homedir(),
        '.gemini',
        'antigravity-cli',
        'antigravity-oauth-token',
      );
      if (fs.existsSync(tokenPath)) {
        authenticated = true;
        authSummary = 'OAuth token file';
      } else if (probeKeychainEntry('gemini', 'antigravity')) {
        authenticated = true;
        authSummary = 'macOS Keychain';
      }
    }

    const health: RunnerHealthDto = {
      available: authenticated,
      binaryPath: versionInfo.binaryPath,
      version: versionInfo.version,
      authenticated,
      ...(authSummary ? { authSummary } : {}),
      ...(!authenticated
        ? { error: 'Antigravity CLI is not logged in (run `agy` to sign in or set GEMINI_API_KEY)' }
        : {}),
      checkedAt: Date.now(),
    };
    this.cachedHealth = health;
    return health;
  }

  async listModels(opts?: { force?: boolean }): Promise<RunnerModelDto[]> {
    return this.modelCatalog.get(opts);
  }

  createHandle(sessionId: string): RunnerHandle {
    const handle = new AgySessionHandle(
      {
        command: this.command,
        snapshotRoot: path.resolve(this.runtimeDir, 'agy-snapshots', sessionId),
        printTimeout: this.printTimeout,
        stallTimeoutMs: this.stallTimeoutMs,
        scheduleDetachGraceMs: this.scheduleDetachGraceMs,
        brainDir: this.brainDir,
      },
      (h) => {
        this.activeHandles.delete(h);
      },
    );
    this.activeHandles.add(handle);
    return handle;
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.activeHandles].map((h) => h.dispose()));
    this.activeHandles.clear();
  }
}
