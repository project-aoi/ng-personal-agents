import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActiveTurnSnapshot,
  AttachmentMeta,
  BackendVariant,
  MessageDto,
  MessageSource,
  RunnerId,
  StreamEvent,
  SystemPreferencesDto,
  ToolTraceStep,
  TurnTrace,
  TurnUsage,
} from '../../shared/protocol.js';
import type { AgentsMdManager } from '../agents-md/manager.js';
import { AgentsMdManager as DefaultAgentsMdManager } from '../agents-md/manager.js';
import type { DaemonConfig } from '../config.js';
import type { AppStore, CronOutcome, CronRunRow, MessageRow, SessionRow } from '../db/store.js';
import { mapMessageRow } from '../db/store.js';
import type { EventBus } from '../events/bus.js';
import type {
  IMGatewayLike,
  OutboundVoiceInput,
  OutboundTarget,
  TurnObserver,
  TurnProgressSnapshot,
} from '../im/types.js';
import type {
  BridgedScheduleRequest,
  RunnerHandle,
  RunnerHandleFingerprint,
  RunnerRegistryLike,
  TurnInput,
  TurnResult,
} from '../runners/types.js';
import type { TranscriptManager } from '../transcripts/manager.js';
import { buildMidSessionVoiceNotice, buildStaticVoicePromptHint } from '../tts/prompt.js';
import type { TtsService } from '../tts/service.js';
import { TtsError } from '../tts/types.js';
import {
  buildMidSessionSchedulingNotice,
  buildStaticSchedulingPromptHint,
  computeNextRunAt,
  formatCronActivity,
  formatDefaultCronJobName,
} from './cron.js';

interface ScheduledTurn {
  jobId: string;
  jobName: string;
  triggeredAt: number;
  allowSilent: boolean;
  recurring: boolean;
}

export interface SubmitMessageInput {
  sessionId: string;
  content: string;
  sourceChannel: MessageSource;
  sourceChatId?: string;
  sourceMessageId?: string;
  senderName?: string;
  attachments?: AttachmentMeta[];
  replyTarget?: OutboundTarget;
  notifyBindingKey?: string;
  cron?: ScheduledTurn;
  preferVoiceReply?: boolean;
  mode?: 'auto' | 'steer' | 'queue';
}

export interface SubmitMessageResult {
  action: 'started' | 'steered' | 'queued';
  message: MessageDto;
}

export interface InterruptSessionResult {
  interrupted: boolean;
  cancelledQueuedCount: number;
}

interface SteeredPromptEntry {
  seq: number;
  messageId: string;
  prompt: string;
  attachments?: AttachmentMeta[];
}

interface ActiveTurnState {
  turnId: string;
  generation: number;
  sessionId: string;
  runner: RunnerId;
  model?: string;
  modelProvider?: string;
  effort?: string;
  sourceChannel: MessageSource;
  targetKey: string;
  replyTarget?: OutboundTarget;
  notifyBindingKey?: string;
  startedAt: number;
  status: string;
  thinkingText: string;
  partialText: string;
  tools: ToolTraceStep[];
  usage?: TurnUsage;
  abortController: AbortController;
  handle: RunnerHandle | null;
  finishing: boolean;
  agentsMdHash?: string;
  systemHintHash?: string;
  disposeHandleAfterTurn: boolean;
  forgetNativeContext?: boolean;
  skipDrainAfterTurn: boolean;
  userMessages: MessageRow[];
  steeredPrompts: SteeredPromptEntry[];
  observer: TurnObserver | null;
  voiceSentCount: number;
  cron?: ScheduledTurn;
  silentDecision?: { source: 'cli'; note?: string; declaredAt: number };
  runnerRunning: boolean;
  isolatedProviderId?: string;
  deferredUserPersisted: boolean;
  preferVoiceReply: boolean;
  lastVoiceMessageId?: string;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

const MAX_THINKING_CHARS = 32 * 1024;
const MAX_TOOL_STEPS = 200;

function computeReplyTargetKey(
  sourceChannel: MessageSource,
  replyTarget?: OutboundTarget,
  notifyBindingKey?: string,
): string {
  if (replyTarget) {
    return `${replyTarget.channel}:${replyTarget.chatId}:${replyTarget.threadId ?? ''}`;
  }
  if (sourceChannel === 'cron') {
    return notifyBindingKey ? `cron:${notifyBindingKey}` : 'cron';
  }
  return sourceChannel;
}

function fingerprintsEqual(a: RunnerHandleFingerprint, b: RunnerHandleFingerprint): boolean {
  return (
    a.runner === b.runner &&
    a.cwd === b.cwd &&
    (a.modelProvider ?? undefined) === (b.modelProvider ?? undefined) &&
    (a.backendVariant ?? undefined) === (b.backendVariant ?? undefined)
  );
}

function buildExpectedFingerprint(
  session: SessionRow,
  effectiveModelProvider?: string,
): RunnerHandleFingerprint {
  return {
    runner: session.runner,
    cwd: session.cwd,
    modelProvider: effectiveModelProvider ?? session.model_provider ?? undefined,
    backendVariant: session.backend_variant ?? undefined,
  };
}

// Inbound delivery intent lives with the durable reply target, including queued messages.
type StoredReplyTarget = OutboundTarget & { preferVoiceReply?: boolean };

function parseStoredReplyTarget(raw: string | null): StoredReplyTarget | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as StoredReplyTarget;
  } catch {
    return undefined;
  }
}

function parseStoredAttachments(raw: string): AttachmentMeta[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AttachmentMeta[]) : [];
  } catch {
    return [];
  }
}

class DynamicSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly getLimit: () => number) {}

  get activeCount(): number {
    return this.active;
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Aborted while waiting for turn capacity'));
    }
    const limit = Math.max(1, this.getLimit());
    if (this.active < limit) {
      this.active += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('Aborted while waiting for turn capacity'));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.pump();
  }

  private pump(): void {
    const limit = Math.max(1, this.getLimit());
    while (this.active < limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      this.active += 1;
      next.resolve();
    }
  }
}

export interface ActiveTurnDeliveryContext {
  turnId: string;
  signal: AbortSignal;
  acceptingVoice: boolean;
  voiceSentCount: number;
  sourceChannel: MessageSource;
  replyTarget?: OutboundTarget;
  notifyBindingKey?: string;
}

export interface TurnCoordinatorDeps {
  config: DaemonConfig;
  store: AppStore;
  bus: EventBus;
  transcripts: TranscriptManager;
  agentsMd?: AgentsMdManager;
  tts?: TtsService;
  runnerRegistry: RunnerRegistryLike;
  getIMGateway: () => IMGatewayLike | null;
  getPreferences: () => SystemPreferencesDto;
  /** Optional hook called after persisting bridged cron jobs so CronScheduler arms immediately. */
  onCronJobsMutated?: () => void;
}

export class TurnCoordinator {
  private readonly deferredCron = new Map<string, Array<{ row: MessageRow; cron: ScheduledTurn; afterSeq: number }>>();
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly warmHandles = new Map<string, RunnerHandle>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly suppressDrainSessions = new Set<string>();
  private readonly deletingSessions = new Set<string>();
  private readonly semaphore: DynamicSemaphore;
  private readonly agentsMd: AgentsMdManager;
  private shuttingDown = false;

  constructor(private readonly deps: TurnCoordinatorDeps) {
    this.semaphore = new DynamicSemaphore(() => deps.getPreferences().maxConcurrentTurns);
    this.agentsMd = deps.agentsMd ?? new DefaultAgentsMdManager(deps.config.agentsMdPath);
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  getRunningSessionIds(): string[] {
    return [...this.activeTurns.keys()];
  }

  getActiveTurnId(sessionId: string): string | undefined {
    const active = this.activeTurns.get(sessionId);
    return active?.cron?.allowSilent ? undefined : active?.turnId;
  }

  declareSilent(sessionId: string, note?: string):
    { ok: true; abort: () => void } | { ok: false; error: string } {
    const active = this.activeTurns.get(sessionId);
    if (!active?.runnerRunning || active.finishing || active.abortController.signal.aborted || this.shuttingDown) {
      return { ok: false, error: '会话没有正在执行的轮次。' };
    }
    if (active.sourceChannel !== 'cron' || !active.cron?.allowSilent) {
      return { ok: false, error: '只有允许静默的定时唤醒可以执行 ngpa silent。' };
    }
    // Candidate text is buffered by both WebUI and IM, so only voice can have
    // made an irreversible delivery before the turn is sealed.
    if (active.voiceSentCount || active.deferredUserPersisted) {
      return { ok: false, error: '本轮已向用户发送内容，无法标记为静默。' };
    }
    if (active.silentDecision) return { ok: false, error: '本轮已标记为静默。' };
    active.silentDecision = { source: 'cli', note: note?.trim().slice(0, 200) || undefined, declaredAt: Date.now() };
    return {
      ok: true,
      abort: () => {
        if (this.activeTurns.get(sessionId) === active && !active.finishing) active.abortController.abort();
      },
    };
  }

  getActiveTurnDeliveryContext(sessionId: string): ActiveTurnDeliveryContext | undefined {
    const active = this.activeTurns.get(sessionId);
    if (!active) return;
    return {
      turnId: active.turnId,
      signal: active.abortController.signal,
      acceptingVoice: !active.silentDecision && !active.finishing && !active.abortController.signal.aborted && !this.shuttingDown,
      voiceSentCount: active.voiceSentCount,
      sourceChannel: active.sourceChannel,
      replyTarget: active.replyTarget,
      notifyBindingKey: this.resolveTurnNotifyBindingKey(sessionId, active),
    };
  }

  recordVoiceSent(sessionId: string, messageId: string, turnId: string): void {
    const current = this.activeTurns.get(sessionId);
    if (!current || current.turnId !== turnId) return;
    current.voiceSentCount++;
    current.lastVoiceMessageId = messageId;
  }

  publishVoiceMessage(sessionId: string, attachment: AttachmentMeta, caption: string | undefined, turn?: ActiveTurnDeliveryContext): MessageDto {
    const active = turn ? this.activeTurns.get(sessionId) : undefined;
    const commitUser = active?.turnId === turn?.turnId && active?.cron?.allowSilent && !active.deferredUserPersisted;
    let user: MessageRow | undefined;
    const message = this.deps.store.withTransaction(() => {
      if (commitUser && active) user = this.persistDeferredUser(active, 'running');
      return mapMessageRow(this.deps.store.insertMessage({
        sessionId, turnId: turn?.turnId, role: 'assistant', status: 'done',
        sourceChannel: turn?.sourceChannel ?? 'web', content: caption ?? '', attachments: [attachment],
      }));
    });
    if (user && active) {
      active.userMessages = [user];
      active.deferredUserPersisted = true;
      this.deps.bus.publish({ type: 'message_created', sessionId, message: mapMessageRow(user) });
    }
    if (turn) this.recordVoiceSent(sessionId, message.id, turn.turnId);
    if (!caption) this.deps.store.recordTurnCompletionMeta(sessionId, { lastMessagePreview: '🎙 语音消息' });
    this.deps.bus.publish({ type: 'message_created', sessionId, message });
    if (!turn) {
      try { this.deps.transcripts.flushSessionMessages(sessionId); }
      catch (error) { console.warn('[ngpa] Could not archive voice message:', error); }
    }
    this.emitSessionUpsert(sessionId);
    return message;
  }

  hasVoiceDelivery(): boolean {
    return Boolean(this.deps.getIMGateway()?.enqueueVoice);
  }

  async enqueueVoice(input: OutboundVoiceInput) {
    try {
      return await this.deps.getIMGateway()?.enqueueVoice?.(input) ?? [];
    } catch {
      // The canonical WebUI message has already been delivered; report only queued destinations.
      return [];
    }
  }

  private finalizeAssistant(active: ActiveTurnState, text: string, status: MessageRow['status'], trace: TurnTrace): MessageRow {
    const voice = active.voiceSentCount > 0 && !text.trim() && active.lastVoiceMessageId
      ? this.deps.store.updateMessage(active.lastVoiceMessageId, { trace, status }) : null;
    if (voice) return voice;
    return this.deps.store.insertMessage({
      sessionId: active.sessionId, turnId: active.turnId, role: 'assistant', status,
      sourceChannel: active.sourceChannel, content: text || (trace.error ? `Error: ${trace.error}` : ''), trace,
    });
  }

  private autoRead(active: ActiveTurnState, session: SessionRow, message: MessageDto): void {
    const tts = this.deps.tts;
    if (!tts || active.voiceSentCount > 0 || this.shuttingDown || this.suppressDrainSessions.has(session.id)) return;
    const settings = tts.getVoiceSettings();
    const mode = session.voice_mode ?? settings.defaultMode;
    if (!settings.enabled || !settings.configured ||
        !(mode === 'always' || (mode === 'auto' && settings.autoReplyInboundVoice && active.preferVoiceReply))) return;
    const notifyBindingKey = this.resolveTurnNotifyBindingKey(session.id, active);
    void tts.synthesizeMessage(session.id, message.id).then(async ({ attachment }) => {
      await this.enqueueVoice({ sessionId: session.id, messageId: message.id, attachment, sourceChannel: active.sourceChannel,
        replyTarget: active.replyTarget, notifyBindingKey });
    }).catch((error: unknown) => {
      // The text is already delivered independently. Don't send IM errors or provider details.
      if (error instanceof TtsError && error.code !== 'cancelled') {
        console.warn(`[ngpa] Auto voice skipped for ${message.id}: ${error.code}`);
      }
    });
  }

  getActiveTurnSnapshot(sessionId: string): ActiveTurnSnapshot | null {
    const active = this.activeTurns.get(sessionId);
    if (!active || active.cron?.allowSilent) return null;
    // Flush any coalesced delta chunks so snapshot.eventSeq aligns exactly with snapshot text.
    this.deps.bus.flushSessionDeltas(sessionId);
    return {
      turnId: active.turnId,
      sessionId: active.sessionId,
      runner: active.runner,
      model: active.model,
      modelProvider: active.modelProvider,
      effort: active.effort,
      sourceChannel: active.sourceChannel,
      startedAt: active.startedAt,
      status: active.status,
      thinkingText: active.thinkingText,
      partialText: active.partialText,
      tools: active.tools.map((t) => ({ ...t })),
      usage: active.usage ? { ...active.usage } : undefined,
      eventSeq: this.deps.bus.getLatestSeq(),
    };
  }

  getSessionAttachmentsDir(sessionId: string): string {
    return path.join(this.deps.config.attachmentsDir, sessionId);
  }

  /**
   * Startup crash recovery:
   * 1. Mark orphaned `status = 'running'` messages as `'interrupted'` (never blindly re-run mid-flight CLI turns).
   * 2. Drain any untouched `status = 'queued'` user messages.
   */
  recoverOnStartup(): { interruptedCount: number; drainedSessions: number } {
    const interruptedCount = this.deps.store.markRunningMessagesInterrupted();
    const queuedSessionIds = this.deps.store.listSessionsWithQueuedMessages();
    let drainedSessions = 0;
    for (const sessionId of queuedSessionIds) {
      if (this.deps.store.getSessionRow(sessionId)) {
        drainedSessions += 1;
        queueMicrotask(() => {
          this.drainNextQueuedTurn(sessionId);
        });
      }
    }
    return { interruptedCount, drainedSessions };
  }

  /**
   * Submit a user or cron message into a session.
   * - If idle: starts a new turn immediately.
   * - If active + same reply target + runner supports midTurnSteer + mode !== 'queue': attempts `handle.steer()`.
   * - Otherwise: persists as `status = 'queued'` in SQLite for deterministic FIFO drain.
   */
  async submitMessage(input: SubmitMessageInput): Promise<SubmitMessageResult> {
    if (this.shuttingDown) {
      throw new Error('Daemon is shutting down');
    }
    if (this.deletingSessions.has(input.sessionId)) {
      throw new Error(`Session is being deleted: ${input.sessionId}`);
    }
    const session = this.deps.store.getSessionRow(input.sessionId);
    if (!session) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }

    const cron = input.sourceChannel === 'cron' ? input.cron : undefined;
    if (cron?.allowSilent) {
      const row: MessageRow = {
        id: 'msg_' + crypto.randomUUID(), seq: 0, session_id: session.id, turn_id: null,
        role: 'user', status: 'queued', source_channel: 'cron', source_chat_id: input.notifyBindingKey ?? null,
        source_message_id: cron.jobId, sender_name: input.senderName ?? null, reply_target_json: null,
        content: input.content, attachments_json: JSON.stringify(input.attachments ?? []),
        trace_json: null, transcript_flushed: 0, created_at: cron.triggeredAt,
      };
      if (this.activeTurns.has(session.id)) {
        const queue = this.deferredCron.get(session.id) ?? [];
        const afterSeq = this.deps.store.listQueuedMessages(session.id).at(-1)?.seq ?? 0;
        queue.push({ row, cron, afterSeq });
        this.deferredCron.set(session.id, queue);
        return { action: 'queued', message: mapMessageRow(row) };
      }
      this.startTurnForMessages(session, [row], { cron });
      return { action: 'started', message: mapMessageRow({ ...row, status: 'running' }) };
    }

    const replyTarget: StoredReplyTarget | undefined = input.replyTarget && {
      ...input.replyTarget, ...(input.preferVoiceReply ? { preferVoiceReply: true } : {}),
    };
    const row = this.deps.store.insertMessage({
      sessionId: input.sessionId,
      role: 'user',
      status: 'queued',
      sourceChannel: input.sourceChannel,
      // Persist cron's notifyBindingKey in source_chat_id so queued/restarted cron turns never lose IM delivery target.
      sourceChatId:
        input.sourceChannel === 'cron'
          ? (input.sourceChatId ?? input.notifyBindingKey)
          : input.sourceChatId,
      sourceMessageId: cron?.jobId ?? input.sourceMessageId,
      createdAt: cron?.triggeredAt,
      senderName: input.senderName,
      replyTarget,
      content: input.content,
      attachments: input.attachments,
    });

    const createdDto = mapMessageRow(row);
    this.deps.bus.publish({
      type: 'message_created',
      sessionId: input.sessionId,
      message: createdDto,
    });

    const active = this.activeTurns.get(input.sessionId);
    if (!active) {
      this.startTurnForMessages(session, [row], {
        notifyBindingKey: input.notifyBindingKey,
        cron,
      });
      const updated = this.deps.store.getMessageById(row.id) ?? row;
      return { action: 'started', message: mapMessageRow(updated) };
    }

    // Active turn exists: evaluate same-target-only mid-turn steering.
    const incomingTargetKey = computeReplyTargetKey(
      input.sourceChannel,
      input.replyTarget,
      input.notifyBindingKey,
    );
    const mode = input.mode ?? 'auto';
    const runner = this.deps.runnerRegistry.get(active.runner);
    const canAttemptSteer =
      !cron && !active.cron?.allowSilent &&
      mode !== 'queue' &&
      incomingTargetKey === active.targetKey &&
      runner.capabilities.midTurnSteer &&
      active.handle !== null &&
      typeof active.handle.steer === 'function' &&
      !active.finishing &&
      !active.abortController.signal.aborted;

    if (canAttemptSteer && active.handle?.steer) {
      try {
        // Pass raw content + attachments (each runner formats attachments once natively).
        const steerRes = await active.handle.steer(input.content, input.attachments);
        if (steerRes.accepted) {
          // Guard against steer-vs-turn-completion race: verify this exact turn is still actively executing.
          const stillActive =
            this.activeTurns.get(input.sessionId) === active &&
            !active.finishing &&
            !active.abortController.signal.aborted;
          if (stillActive) {
            const updatedRow =
              this.deps.store.updateMessage(row.id, {
                turnId: active.turnId,
                status: 'steered',
              }) ?? row;
            active.userMessages.push(updatedRow);
            active.preferVoiceReply ||= input.preferVoiceReply === true;
            active.steeredPrompts.push({
              seq: updatedRow.seq,
              messageId: updatedRow.id,
              prompt: input.content,
              attachments: input.attachments,
            });
            const updatedDto = mapMessageRow(updatedRow);
            this.deps.bus.publish({
              type: 'message_updated',
              sessionId: input.sessionId,
              message: updatedDto,
            });
            return { action: 'steered', message: updatedDto };
          }
          // Turn completed while steer() was in flight — keep message queued and trigger FIFO drain.
          queueMicrotask(() => {
            this.drainNextQueuedTurn(input.sessionId);
          });
          return { action: 'queued', message: createdDto };
        }
      } catch {
        // Fall through to SQLite FIFO queue if steer rejects.
      }
      // If active turn finished while steer was rejecting/throwing, ensure queued message drains.
      if (!this.activeTurns.has(input.sessionId)) {
        queueMicrotask(() => {
          this.drainNextQueuedTurn(input.sessionId);
        });
      }
    }

    return { action: 'queued', message: createdDto };
  }

  /**
   * Handle session configuration changes (runner / cwd / modelProvider / backendVariant).
   * Invalidates warm handles and clears native runner sessions when required by §7.3.
   */
  async onSessionUpdated(prev: SessionRow, next: SessionRow): Promise<void> {
    const cwdChanged = prev.cwd !== next.cwd;
    const runnerChanged = prev.runner !== next.runner;
    const traexConfigChanged =
      next.runner === 'traex' &&
      (prev.model_provider !== next.model_provider ||
        prev.backend_variant !== next.backend_variant);

    const needsHandleDispose =
      cwdChanged ||
      runnerChanged ||
      prev.model_provider !== next.model_provider ||
      prev.backend_variant !== next.backend_variant;
    const active = this.activeTurns.get(next.id);
    if (needsHandleDispose && active) active.disposeHandleAfterTurn = true;

    if (cwdChanged) {
      this.deps.store.clearAllRunnerSessions(next.id, false);
      await this.discardPendingRollback(next.id);
    } else if (traexConfigChanged) {
      this.deps.store.setRunnerSession(next.id, 'traex', null);
    }

    if (needsHandleDispose && !active) await this.disposeWarmHandle(next.id);
  }

  async interruptSession(
    sessionId: string,
    opts?: { cancelQueued?: boolean; waitForSettleMs?: number },
  ): Promise<InterruptSessionResult> {
    const cancelQueued = opts?.cancelQueued ?? true;
    const active = this.activeTurns.get(sessionId);

    let cancelledQueuedCount = 0;
    if (cancelQueued) {
      if (active) {
        active.skipDrainAfterTurn = true;
      }
      const cancelledRows = this.deps.store.cancelQueuedMessages(sessionId);
      cancelledQueuedCount = cancelledRows.length + this.cancelDeferredCron(sessionId);
      for (const row of cancelledRows) {
        this.deps.bus.publish({
          type: 'message_updated',
          sessionId,
          message: mapMessageRow(row),
        });
      }
    }

    if (!active) {
      if (cancelledQueuedCount > 0) {
        this.emitSessionUpsert(sessionId);
      }
      return {
        interrupted: cancelledQueuedCount > 0,
        cancelledQueuedCount,
      };
    }

    active.status = 'Interrupting…';
    if (!active.cron?.allowSilent) this.deps.bus.publish({
      type: 'turn_status',
      sessionId,
      turnId: active.turnId,
      status: active.status,
    });

    active.abortController.abort();
    if (active.handle) {
      try {
        await active.handle.abort();
      } catch {
        // ignore abort errors
      }
    }

    if (opts?.waitForSettleMs && opts.waitForSettleMs > 0) {
      await Promise.race([
        active.donePromise,
        new Promise<void>((resolve) => setTimeout(resolve, opts.waitForSettleMs)),
      ]);
    }

    return { interrupted: true, cancelledQueuedCount };
  }

  cancelQueuedMessage(
    sessionId: string,
    messageId: string,
  ):
    | { ok: true; message: MessageDto }
    | { ok: false; reason: 'not_found' | 'not_queued' } {
    const res = this.deps.store.cancelQueuedMessage(sessionId, messageId);
    if (res.status !== 'cancelled') {
      return { ok: false, reason: res.status };
    }
    const dto = mapMessageRow(res.row);
    this.deps.bus.publish({
      type: 'message_updated',
      sessionId,
      message: dto,
    });
    return { ok: true, message: dto };
  }

  /**
   * Abort any active turn, await settlement, dispose warm handle, reset native runner sessions,
   * set `context_reset_seq`, and append a `--- [context reset] ---` divider to transcript.
   */
  async clearSessionContext(sessionId: string): Promise<SessionRow | null> {
    this.suppressDrainSessions.add(sessionId);
    try {
      await this.abortAndDisposeSession(sessionId);
      await this.discardPendingRollback(sessionId);
      const updated = this.deps.store.clearAllRunnerSessions(sessionId, true);
      if (!updated) return null;
      this.deps.transcripts.appendContextResetDivider(sessionId);
      this.emitSessionUpsert(sessionId);
      return updated;
    } finally {
      this.suppressDrainSessions.delete(sessionId);
    }
  }

  /**
   * Abort active turn (if any), wait for it to finish cleanly, and dispose warm handle.
   * Suppresses automatic queued-turn draining so deleting or clearing a session never races with a newly drained turn.
   * When `opts.forDelete` is true, call `finishSessionDelete(sessionId)` in a `finally` block after deleting the DB row.
   */
  async abortAndDisposeSession(
    sessionId: string,
    opts?: { forDelete?: boolean },
  ): Promise<void> {
    this.suppressDrainSessions.add(sessionId);
    this.cancelDeferredCron(sessionId);
    if (opts?.forDelete) {
      this.deletingSessions.add(sessionId);
    }
    try {
      const active = this.activeTurns.get(sessionId);
      if (active) {
        active.skipDrainAfterTurn = true;
        await this.interruptSession(sessionId, { cancelQueued: false });
        await Promise.race([
          active.donePromise,
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]);
      }
      await this.deps.tts?.abortSession(sessionId);
      await this.disposeWarmHandle(sessionId);
    } finally {
      if (opts?.forDelete) await this.discardPendingRollback(sessionId);
      else this.suppressDrainSessions.delete(sessionId);
    }
  }

  finishSessionDelete(sessionId: string): void {
    this.deletingSessions.delete(sessionId);
    this.suppressDrainSessions.delete(sessionId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const sessionId of this.deferredCron.keys()) this.cancelDeferredCron(sessionId);

    const activeList = [...this.activeTurns.values()];
    await Promise.allSettled(
      activeList.map((active) => this.interruptSession(active.sessionId, { cancelQueued: false })),
    );
    await Promise.race([
      Promise.allSettled(activeList.map((active) => active.donePromise)),
      new Promise<void>((resolve) => setTimeout(resolve, 5000)),
    ]);

    await Promise.allSettled(
      [...this.warmHandles.keys()].map((sessionId) => this.disposeWarmHandle(sessionId)),
    );
    await this.deps.runnerRegistry.disposeAll();
  }

  private async disposeWarmHandle(sessionId: string): Promise<void> {
    const handle = this.warmHandles.get(sessionId);
    if (!handle) return;
    this.warmHandles.delete(sessionId);
    try {
      await handle.dispose();
    } catch {
      // ignore dispose failure
    }
  }

  private nextGeneration(sessionId: string): number {
    const next = (this.sessionGenerations.get(sessionId) ?? 0) + 1;
    this.sessionGenerations.set(sessionId, next);
    return next;
  }

  private emitSessionUpsert(sessionId: string): void {
    const row = this.deps.store.getSessionRow(sessionId);
    if (!row) return;
    const dto = this.deps.store.toSessionDto(row, {
      activeTurnId: this.getActiveTurnId(sessionId),
    });
    this.deps.bus.publish({ type: 'session_upsert', session: dto });
  }

  private startTurnForMessages(
    session: SessionRow,
    userRows: MessageRow[],
    opts?: { notifyBindingKey?: string; cron?: ScheduledTurn },
  ): void {
    const primaryMsg = userRows[0]!;
    let replyTarget: OutboundTarget | undefined;
    const storedTarget = parseStoredReplyTarget(primaryMsg.reply_target_json);
    if (storedTarget) {
      const { preferVoiceReply: _, ...target } = storedTarget;
      replyTarget = target;
    }
    const effectiveNotifyBindingKey =
      opts?.notifyBindingKey ??
      (primaryMsg.source_channel === 'cron'
        ? (primaryMsg.source_chat_id ?? undefined)
        : undefined);
    const turnId = `turn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const generation = this.nextGeneration(session.id);

    for (const u of opts?.cron?.allowSilent ? [] : userRows) {
      this.deps.store.updateMessage(u.id, { turnId, status: 'running' });
      const updated = this.deps.store.getMessageById(u.id);
      if (updated) {
        this.deps.bus.publish({
          type: 'message_updated',
          sessionId: session.id,
          message: mapMessageRow(updated),
        });
      }
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const targetKey = computeReplyTargetKey(
      primaryMsg.source_channel,
      replyTarget,
      effectiveNotifyBindingKey,
    );

    const active: ActiveTurnState = {
      turnId,
      generation,
      sessionId: session.id,
      runner: session.runner,
      model: session.model ?? undefined,
      modelProvider: session.model_provider ?? undefined,
      effort: session.effort ?? undefined,
      sourceChannel: primaryMsg.source_channel,
      targetKey,
      replyTarget,
      notifyBindingKey: effectiveNotifyBindingKey,
      startedAt: Date.now(),
      status: 'Starting…',
      thinkingText: '',
      partialText: '',
      tools: [],
      abortController: new AbortController(),
      handle: null,
      finishing: false,
      disposeHandleAfterTurn: false,
      skipDrainAfterTurn: false,
      userMessages: [...userRows],
      steeredPrompts: [],
      observer: null,
      voiceSentCount: 0,
      cron: opts?.cron,
      runnerRunning: false,
      deferredUserPersisted: false,
      preferVoiceReply: userRows.some((row) => parseStoredReplyTarget(row.reply_target_json)?.preferVoiceReply === true),
      donePromise,
      resolveDone,
    };

    this.activeTurns.set(session.id, active);

    const initialSnapshot: ActiveTurnSnapshot = {
      turnId: active.turnId,
      sessionId: active.sessionId,
      runner: active.runner,
      model: active.model,
      modelProvider: active.modelProvider,
      effort: active.effort,
      sourceChannel: active.sourceChannel,
      startedAt: active.startedAt,
      status: active.status,
      thinkingText: '',
      partialText: '',
      tools: [],
      eventSeq: this.deps.bus.getLatestSeq(),
    };

    if (!active.cron?.allowSilent) this.deps.bus.publish({
      type: 'turn_started',
      sessionId: session.id,
      turn: initialSnapshot,
    });
    this.emitSessionUpsert(session.id);

    void this.executeTurn(active);
  }

  private buildProgressSnapshot(active: ActiveTurnState): TurnProgressSnapshot {
    return {
      turnId: active.turnId,
      sessionId: active.sessionId,
      runner: active.runner,
      model: active.model,
      effort: active.effort,
      startedAt: active.startedAt,
      status: active.status,
      thinkingText: active.thinkingText,
      tools: active.tools.map((t) => ({ ...t })),
      usage: active.usage ? { ...active.usage } : undefined,
    };
  }

  private async getOrCreateHandle(
    session: SessionRow,
    effectiveModelProvider?: string,
  ): Promise<RunnerHandle> {
    const desiredFp = buildExpectedFingerprint(session, effectiveModelProvider);
    const existing = this.warmHandles.get(session.id);
    if (existing) {
      const alive = existing.isAlive ? existing.isAlive() : true;
      if (alive && fingerprintsEqual(existing.fingerprint, desiredFp)) {
        return existing;
      }
      await this.disposeWarmHandle(session.id);
    }

    const runner = this.deps.runnerRegistry.get(session.runner);
    const handle = runner.createHandle(session.id);
    this.warmHandles.set(session.id, handle);
    return handle;
  }

  private resolveTurnNotifyBindingKey(
    sessionId: string,
    active: ActiveTurnState,
  ): string | undefined {
    if (active.notifyBindingKey) return active.notifyBindingKey;
    if (active.sourceChannel === 'cron') return undefined;

    const enabledBindings = this.deps.store
      .listBindingsForSession(sessionId)
      .filter((b) => b.enabled);
    if (enabledBindings.length === 0) return undefined;

    if (active.replyTarget) {
      const rt = active.replyTarget;
      if (rt.threadId) {
        const topicMatch = enabledBindings.find(
          (b) =>
            b.channel === rt.channel &&
            b.chatId === rt.chatId &&
            b.bindingKey.endsWith(`:topic:${rt.threadId}`),
        );
        if (topicMatch) return topicMatch.bindingKey;
      }
      const exactMatch = enabledBindings.find(
        (b) => b.channel === rt.channel && b.chatId === rt.chatId,
      );
      if (exactMatch) return exactMatch.bindingKey;
    }

    return enabledBindings[0]?.bindingKey;
  }

  private persistBridgedSchedules(
    sessionId: string,
    notifyBindingKey: string | undefined,
    schedules: BridgedScheduleRequest[],
  ): Array<{ name: string; nextRunAt: number | null; scheduleType: 'cron' | 'once' }> {
    const created: Array<{ name: string; nextRunAt: number | null; scheduleType: 'cron' | 'once' }> =
      [];
    for (const req of schedules) {
      try {
        let scheduleType: 'cron' | 'once';
        let scheduleExpr: string;
        let nextRunAt: number | null;

        if (typeof req.durationSeconds === 'number' && Number.isFinite(req.durationSeconds) && req.durationSeconds > 0) {
          scheduleType = 'once';
          nextRunAt = Math.max(
            Date.now() + 1_000,
            Math.round(req.calledAtMs + req.durationSeconds * 1_000),
          );
          scheduleExpr = new Date(nextRunAt).toISOString();
        } else if (req.cronExpression?.trim()) {
          scheduleType = 'cron';
          scheduleExpr = req.cronExpression.trim();
          nextRunAt = computeNextRunAt('cron', scheduleExpr);
        } else {
          continue;
        }

        const name = formatDefaultCronJobName(req.prompt);
        this.deps.store.createCronJob({
          name,
          sessionId,
          scheduleType,
          scheduleExpr,
          prompt: req.prompt,
          notifyBindingKey,
          enabled: true,
          nextRunAt,
        });
        created.push({ name, nextRunAt, scheduleType });
      } catch {
        // Ignore malformed bridged schedule parameters rather than failing the turn.
      }
    }
    if (created.length > 0) {
      this.deps.onCronJobsMutated?.();
    }
    return created;
  }

  private persistDeferredUser(active: ActiveTurnState, status: MessageRow['status']): MessageRow {
    const user = active.userMessages[0]!;
    return this.deps.store.insertMessage({
      id: user.id, sessionId: active.sessionId, turnId: active.turnId, role: 'user', status,
      sourceChannel: 'cron', sourceChatId: user.source_chat_id ?? undefined,
      sourceMessageId: user.source_message_id ?? undefined, senderName: user.sender_name ?? undefined,
      content: user.content, attachments: parseStoredAttachments(user.attachments_json), createdAt: user.created_at,
    });
  }

  private cancelDeferredCron(sessionId: string): number {
    const queued = this.deferredCron.get(sessionId);
    if (!queued) return 0;
    this.deps.store.withTransaction(() => {
      for (const { cron } of queued) this.recordCronRun({ sessionId, cron }, 'interrupted');
    });
    this.deferredCron.delete(sessionId);
    return queued.length;
  }

  private recordCronRun(
    turn: Pick<ActiveTurnState, 'sessionId' | 'cron'> &
      Partial<Pick<ActiveTurnState, 'startedAt' | 'tools' | 'silentDecision'>>,
    outcome: CronOutcome, error?: string, signalSource?: CronRunRow['signal_source'],
  ): void {
    const cron = turn.cron;
    if (!cron || !this.deps.store.getSessionRow(turn.sessionId)) return;
    const finishedAt = Date.now();
    this.deps.store.insertCronRun({
      job_id: cron.jobId, job_name: cron.jobName, session_id: turn.sessionId, triggered_at: cron.triggeredAt,
      finished_at: finishedAt, outcome, signal_source: signalSource ?? null,
      summary: (error ?? turn.silentDecision?.note)?.slice(0, 200) ?? null,
      tool_count: turn.tools?.length ?? 0, duration_ms: Math.max(0, finishedAt - (turn.startedAt ?? finishedAt)),
      injected_at: outcome === 'replied' ? finishedAt : null,
    });
    this.deps.store.updateCronJobRunResult(cron.jobId, cron.triggeredAt, outcome, outcome === 'error' ? error : undefined);
  }

  private async discardPendingRollback(sessionId: string): Promise<void> {
    // Explicit context resets disown the native history, even if a retiring turn
    // has not yet finished or an old snapshot cannot be removed.
    const active = this.activeTurns.get(sessionId);
    if (active) active.forgetNativeContext = true;
    const pending = this.deps.store.getPendingRollback(sessionId);
    this.deps.store.setPendingRollback(sessionId, null);
    if (!pending) return;
    const warm = this.warmHandles.get(sessionId);
    try {
      const handle = warm?.fingerprint.runner === pending.runner
        ? warm : this.deps.runnerRegistry.get(pending.runner).createHandle(sessionId);
      try { handle.cleanupRollback?.(pending); }
      finally { if (handle !== warm) await handle.dispose(); }
    } catch (error) {
      console.warn('[ngpa] Could not clean up the abandoned rollback:', error);
    }
  }

  private async recoverPendingRollback(session: SessionRow, env: Record<string, string>): Promise<void> {
    const pending = this.deps.store.getPendingRollback(session.id);
    if (!pending) return;
    const warm = this.warmHandles.get(session.id);
    const handle = warm?.fingerprint.runner === pending.runner
      ? warm : this.deps.runnerRegistry.get(pending.runner).createHandle(session.id);
    try {
      if (!handle.rollbackIsolatedTurn) throw new Error(`Missing rollback support for ${pending.runner}`);
      await handle.rollbackIsolatedTurn(pending, { env });
      this.deps.store.setPendingRollback(session.id, null);
      handle.cleanupRollback?.(pending);
    } finally {
      if (handle !== warm) await handle.dispose();
    }
  }

  private async executeTurn(active: ActiveTurnState): Promise<void> {
    let slotAcquired = false;
    let pendingAutoVoice: { session: SessionRow; message: MessageDto } | undefined;
    const isolated = active.cron?.allowSilent === true;
    let deliver = !isolated;
    let isolationResolved = false;
    let isolatedInput: TurnInput | undefined;
    let finalText = '';
    let finalStatus: 'done' | 'interrupted' | 'error' = 'done';
    let finalError: string | undefined;
    let sessionCwd = '';
    let preTurnGlobalAgentsHash: string | null = null;
    const sessionAttachmentsDir = this.getSessionAttachmentsDir(active.sessionId);

    const settleQuietCron = async (outcome: 'noop' | 'error' | 'interrupted') => {
      if (isolatedInput) {
        try {
          const pending = this.deps.store.getPendingRollback(active.sessionId);
          if (pending) {
            if (!active.handle?.rollbackIsolatedTurn) throw new Error(`Missing rollback support for ${pending.runner}`);
            await active.handle.rollbackIsolatedTurn(pending, isolatedInput);
            this.deps.store.setPendingRollback(active.sessionId, null);
            active.handle.cleanupRollback?.(pending);
          }
          active.handle?.discardIsolatedTurn?.(isolatedInput, active.isolatedProviderId);
        } catch (error) {
          outcome = 'error';
          finalError = `Cron rollback failed: ${error instanceof Error ? error.message : String(error)}`;
          console.error('[ngpa]', finalError);
        }
      }
      this.deps.store.withTransaction(() => {
        this.recordCronRun(active, outcome, finalError,
          outcome === 'noop' ? (active.silentDecision?.source ?? 'empty_fallback') : undefined);
      });
      finalText = '';
      finalStatus = outcome === 'interrupted' ? 'interrupted' : outcome === 'error' ? 'error' : 'done';
      deliver = outcome === 'error' && (!active.cron?.recurring ||
        this.deps.store.countConsecutiveCronErrors(active.cron.jobId) >= 2);
      isolationResolved = true;
    };

    const publishAgentsMdIfChanged = (): void => {
      if (preTurnGlobalAgentsHash === null) return;
      try {
        const afterDoc = this.agentsMd.read();
        if (afterDoc.hash !== preTurnGlobalAgentsHash) {
          preTurnGlobalAgentsHash = afterDoc.hash;
          this.deps.bus.publish({
            type: 'agents_md_updated',
            agentsMd: afterDoc,
          });
        }
      } catch {
        // non-fatal
      }
    };

    try {
      await this.semaphore.acquire(active.abortController.signal);
      slotAcquired = true;

      const session = this.deps.store.getSessionRow(active.sessionId);
      if (!session) {
        finalStatus = 'interrupted';
        return;
      }
      sessionCwd = session.cwd;
      fs.mkdirSync(sessionAttachmentsDir, { recursive: true });

      const runner = this.deps.runnerRegistry.get(session.runner);
      active.runner = session.runner;
      active.model = session.model ?? undefined;
      active.modelProvider = session.model_provider ?? undefined;
      active.effort = session.effort ?? undefined;

      // Attach IM TurnObserver (for IM-originated turns, cron notifications, or mirrored bindings).
      const imGateway = this.deps.getIMGateway();
      if (imGateway) {
        active.observer = imGateway.createTurnObserver({
          sessionId: session.id,
          sourceChannel: active.sourceChannel,
          buffered: isolated,
          replyTarget: active.replyTarget,
          notifyBindingKey: active.notifyBindingKey,
        });
      }
      active.status = 'Thinking…';

      const turnNotifyBindingKey = this.resolveTurnNotifyBindingKey(session.id, active);
      const turnEnv: Record<string, string> = {
        NGPA_DATA_DIR: this.deps.config.dataDir,
        NGPA_SESSION_ID: session.id,
        NGPA_CLI_PATH: this.deps.config.cliPath,
        ...(turnNotifyBindingKey ? { NGPA_NOTIFY_BINDING_KEY: turnNotifyBindingKey } : {}),
      };

      await this.recoverPendingRollback(session, turnEnv);
      active.abortController.signal.throwIfAborted();

      // Optional runner model/provider normalization hook (e.g., TraeX legacy openai->trae remap).
      let runnerSessions = this.deps.store.getRunnerSessions(session.id);
      let runnerEntry = runnerSessions[session.runner];
      let effectiveModel = session.model ?? undefined;
      let effectiveModelProvider = session.model_provider ?? undefined;

      if (runner.resolveModelSelection) {
        const prevModel = effectiveModel;
        const prevModelProvider = effectiveModelProvider;
        const resolved = await runner.resolveModelSelection({
          model: effectiveModel,
          modelProvider: effectiveModelProvider,
          providerSessionId: runnerEntry?.sessionId,
        });
        effectiveModel = resolved.model;
        effectiveModelProvider = resolved.modelProvider;
        active.model = effectiveModel;
        active.modelProvider = effectiveModelProvider;
        if (resolved.dropProviderSession) {
          this.deps.store.setRunnerSession(session.id, session.runner, null);
          await this.disposeWarmHandle(session.id);
          runnerSessions = this.deps.store.getRunnerSessions(session.id);
          runnerEntry = undefined;
        }
        // Persist normalized/repaired model & provider back to SQLite so subsequent turns
        // do not repeatedly re-trigger `dropProviderSession` and lose fresh threads!
        if (effectiveModel !== prevModel || effectiveModelProvider !== prevModelProvider) {
          this.deps.store.updateSession(session.id, {
            model: effectiveModel ?? null,
            modelProvider: effectiveModelProvider ?? null,
          });
          this.emitSessionUpsert(session.id);
        }
      }

      // Build initial combined prompt & attachments from coalesced user messages.
      // Pass raw prompt text + attachments; each runner formats attachments natively once.
      const combinedAttachments: AttachmentMeta[] = [];
      const basePrompts: string[] = [];
      for (const u of active.userMessages) {
        const atts = parseStoredAttachments(u.attachments_json);
        combinedAttachments.push(...atts);
        if (u.content.trim()) {
          basePrompts.push(u.content);
        }
      }
      const basePromptText = basePrompts.join('\n\n');

      // Cross-runner continuity bridge respecting `context_reset_seq`!
      const seenSeq = Math.max(session.context_reset_seq, runnerEntry?.lastMsgSeq ?? 0);
      const excludeSeqs = active.userMessages.map((u) => u.seq);
      const needsBridge = this.deps.store.hasFinalizedMessageAfter(
        session.id,
        seenSeq,
        excludeSeqs,
      );
      let bridgePrefix = '';
      if (needsBridge) {
        this.deps.transcripts.flushSessionMessages(session.id);
        const absTranscriptPath = this.deps.transcripts.getSessionTranscriptAbsPath(session);
        bridgePrefix = this.deps.transcripts.buildCrossRunnerBridgePrefix(absTranscriptPath);
      }

      if (!isolated) active.observer?.onStart(this.buildProgressSnapshot(active));

      const addDirs = [
        this.deps.config.transcriptsDir,
        this.deps.config.agentsDir,
        sessionAttachmentsDir,
      ];
      const agentsSection = this.agentsMd.buildSystemPromptSection({
        runner: session.runner,
        cwd: session.cwd,
      });
      const schedulingHint = buildStaticSchedulingPromptHint(this.deps.config.cliPath);
      preTurnGlobalAgentsHash = agentsSection.globalHash;
      active.agentsMdHash = agentsSection.effectiveHash;
      const voiceSettings = this.deps.tts?.getVoiceSettings();
      const voiceEnabled = Boolean(voiceSettings?.enabled && voiceSettings.configured);
      const voiceHint = buildStaticVoicePromptHint(this.deps.config.cliPath);
      const voiceHash = crypto.createHash('sha256').update(schedulingHint.hash + '\n' + voiceHint).digest('hex');
      active.systemHintHash = voiceEnabled ? voiceHash : schedulingHint.hash;

      const combinedSystemPrompt = [
        this.deps.transcripts.getStaticSystemPromptHint(),
        schedulingHint.text,
        voiceEnabled ? voiceHint : '',
        agentsSection.text,
      ]
        .filter(Boolean)
        .join('\n\n');

      let agentsUpdatePrefix = '';
      if (
        runnerEntry?.sessionId &&
        runnerEntry.agentsMdHash &&
        runnerEntry.agentsMdHash !== agentsSection.effectiveHash
      ) {
        agentsUpdatePrefix = this.agentsMd.buildMidSessionUpdateNotice({
          runner: session.runner,
          cwd: session.cwd,
        });
      }

      let schedulingUpdatePrefix = '';
      if (
        runnerEntry?.sessionId &&
        runnerEntry.agentsMdHash &&
        runnerEntry.systemHintHash !== schedulingHint.hash &&
        runnerEntry.systemHintHash !== voiceHash
      ) {
        schedulingUpdatePrefix = buildMidSessionSchedulingNotice(this.deps.config.cliPath);
      }

      const voiceUpdatePrefix = voiceEnabled && runnerEntry?.sessionId && runnerEntry.systemHintHash !== voiceHash
        ? buildMidSessionVoiceNotice(this.deps.config.cliPath) : '';

      const pendingRuns = this.deps.store.listPendingCronRuns(session.id);
      const cronActivity = formatCronActivity(pendingRuns);
      let providerSessionId = runnerEntry?.sessionId;
      let turnResult: TurnResult | null = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        const handle = await this.getOrCreateHandle(session, effectiveModelProvider);
        active.handle = handle;

        // Include any steered prompts if this is a recoverable retry (attempt === 1).
        const promptParts: string[] = [];
        if (bridgePrefix) promptParts.push(bridgePrefix);
        if (attempt === 0 && agentsUpdatePrefix) promptParts.push(agentsUpdatePrefix);
        if (attempt === 0 && schedulingUpdatePrefix) promptParts.push(schedulingUpdatePrefix);
        if (attempt === 0 && voiceUpdatePrefix) promptParts.push(voiceUpdatePrefix);
        if (basePromptText) promptParts.push(basePromptText);
        if (attempt > 0 && active.steeredPrompts.length > 0) {
          for (const sp of active.steeredPrompts) {
            if (sp.prompt.trim()) {
              promptParts.push(sp.prompt);
            }
          }
        }
        if (cronActivity) promptParts.push(cronActivity);
        const effectiveAttachments: AttachmentMeta[] = [...combinedAttachments];
        if (attempt > 0) {
          for (const sp of active.steeredPrompts) {
            if (sp.attachments) effectiveAttachments.push(...sp.attachments);
          }
        }

        const turnInput: TurnInput = {
          prompt: promptParts.join('\n\n'),
          ...(isolated ? {
            isolated: true,
            setPendingRollback: (pending) => {
              if (active.forgetNativeContext) handle.cleanupRollback?.(pending);
              else this.deps.store.setPendingRollback(active.sessionId, pending);
            },
          } : {}),
          systemPrompt: combinedSystemPrompt,
          providerSessionId,
          cwd: session.cwd,
          addDirs,
          env: turnEnv,
          attachments: effectiveAttachments.length > 0 ? effectiveAttachments : undefined,
          model: effectiveModel,
          modelProvider: effectiveModelProvider,
          effort: session.effort ?? undefined,
          backendVariant: session.backend_variant ?? undefined,
        };

        if (isolated) isolatedInput = turnInput;
        active.runnerRunning = true;
        try {
          turnResult = await this.consumeRunnerTurn(active, handle, turnInput);
        } catch (error) {
          if (!isolated) throw error;
          turnResult = {
            finalText: active.partialText, providerSessionId: active.isolatedProviderId,
            aborted: active.abortController.signal.aborted,
            error: { code: 'process_error', recoverable: false, message: error instanceof Error ? error.message : String(error) },
          };
        } finally {
          active.runnerRunning = false;
        }
        if (isolated) active.isolatedProviderId = turnResult.providerSessionId ?? active.isolatedProviderId;

        const isRecoverableResetError =
          !isolated && attempt === 0 &&
          !turnResult.aborted &&
          !active.abortController.signal.aborted &&
          turnResult.error?.recoverable === true &&
          (turnResult.error.code === 'session_resume_failed' ||
            turnResult.error.code === 'context_overflow');

        if (!isRecoverableResetError) {
          active.finishing = true;
          break;
        }

        // 1x automatic recovery: drop broken provider session, dispose warm handle, retry with steered prompts intact.
        this.deps.store.setRunnerSession(session.id, session.runner, null);
        providerSessionId = undefined;
        await this.disposeWarmHandle(session.id);
        active.handle = null;
        active.partialText = '';
        active.thinkingText = '';
        active.tools = [];
        active.status = `Recovering (${turnResult.error!.code})…`;
        this.deps.bus.publish({
          type: 'turn_status',
          sessionId: session.id,
          turnId: active.turnId,
          status: active.status,
        });
        active.observer?.onProgress(this.buildProgressSnapshot(active));
      }

      active.finishing = true;

      if (turnResult) finalText = isolated ? turnResult.finalText : turnResult.finalText || active.partialText;
      if (!turnResult) {
        finalStatus = 'error';
        finalError = 'Runner exited without result';
      } else if (turnResult.aborted || active.abortController.signal.aborted) {
        finalStatus = 'interrupted';
      } else if (turnResult.error) {
        finalStatus = 'error';
        finalError = turnResult.error.message;
      }

      if (turnResult?.usage) {
        active.usage = turnResult.usage;
      }

      if (isolated && active.silentDecision) {
        finalError = undefined;
        await settleQuietCron('noop');
        publishAgentsMdIfChanged();
        return;
      }

      // Persist assistant reply & update user message statuses ONLY if session still exists.
      const stillExists = this.deps.store.getSessionRow(active.sessionId);
      if (stillExists) {
        if (
          finalStatus === 'done' &&
          turnResult?.bridgedSchedules &&
          turnResult.bridgedSchedules.length > 0
        ) {
          const persisted = this.persistBridgedSchedules(
            active.sessionId,
            turnNotifyBindingKey,
            turnResult.bridgedSchedules,
          );
          if (!finalText.trim() && persisted.length > 0) {
            const summary = persisted
              .map((j) =>
                j.nextRunAt
                  ? `「${j.name}」（${new Date(j.nextRunAt).toLocaleString()}）`
                  : `「${j.name}」`,
              )
              .join('、');
            finalText = `已为你通过常驻守护进程保存定时提醒：${summary}。到点会自动唤醒会话并推送消息。`;
          }
        }

        // Local attachments are delivered from Markdown links in finalText. A
        // valid image-only reply therefore also has non-whitespace finalText.
        if (isolated && !finalText.trim() && active.voiceSentCount === 0) {
          await settleQuietCron(finalStatus === 'done' ? 'noop' : finalStatus);
          publishAgentsMdIfChanged();
          return;
        }

        const userFinalStatus = finalStatus === 'interrupted' ? 'interrupted' : 'done';
        for (const u of active.userMessages) {
          const current = this.deps.store.getMessageById(u.id);
          if (current && current.status === 'running') {
            const upd = this.deps.store.updateMessage(u.id, { status: userFinalStatus });
            if (upd) {
              this.deps.bus.publish({
                type: 'message_updated',
                sessionId: active.sessionId,
                message: mapMessageRow(upd),
              });
            }
          }
        }

        const trace: TurnTrace = {
          runner: active.runner,
          model: active.model,
          modelProvider: active.modelProvider,
          effort: active.effort,
          thinkingText: active.thinkingText || undefined,
          tools: active.tools,
          usage: active.usage,
          error: finalError,
        };

        const pending = isolated ? this.deps.store.getPendingRollback(active.sessionId) : null;
        let committedUser: MessageRow | undefined;
        const assistantRow = this.deps.store.withTransaction(() => {
          if (isolated && !active.deferredUserPersisted) committedUser = this.persistDeferredUser(active, userFinalStatus);
          const assistantRow = this.finalizeAssistant(active, finalText, finalStatus, trace);

          if (!active.forgetNativeContext) {
            // Save native provider session + latest message seq + agentsMdHash for cross-runner bridge & rule sync.
            // Handle silent runner session resets (e.g. AGY `sessionReset: true`) & resume failures cleanly.
            if (turnResult?.sessionReset) {
              if (
                turnResult.providerSessionId &&
                turnResult.providerSessionId !== providerSessionId &&
                turnResult.error?.code !== 'session_resume_failed'
              ) {
                this.deps.store.setRunnerSession(active.sessionId, active.runner, {
                  sessionId: turnResult.providerSessionId,
                  lastMsgSeq: stillExists.context_reset_seq,
                  agentsMdHash: active.agentsMdHash,
                  systemHintHash: active.systemHintHash,
                });
              } else {
                this.deps.store.setRunnerSession(active.sessionId, active.runner, null);
              }
            } else if (turnResult?.error?.code === 'session_resume_failed') {
              this.deps.store.setRunnerSession(active.sessionId, active.runner, null);
            } else {
              const resultingProviderId =
                turnResult?.providerSessionId ?? providerSessionId;
              if (resultingProviderId) {
                this.deps.store.setRunnerSession(active.sessionId, active.runner, {
                  sessionId: resultingProviderId,
                  lastMsgSeq: Math.max(assistantRow.seq, committedUser?.seq ?? 0, ...active.userMessages.map((msg) => msg.seq)),
                  agentsMdHash: active.agentsMdHash,
                  systemHintHash: active.systemHintHash,
                });
              }
            }
          }

          this.deps.store.recordTurnCompletionMeta(active.sessionId, {
            incrementTurn: true,
            lastMessagePreview: finalText.trim() || finalError || (active.voiceSentCount ? assistantRow.content || '🎙 语音消息' : undefined),
          });

          if (isolated || finalStatus === 'done') {
            this.deps.store.markCronRunsInjected(pendingRuns.map((run) => run.id), Date.now());
          }
          this.recordCronRun(active, isolated || finalStatus === 'done' ? 'replied' : finalStatus, finalError);
          if (pending) this.deps.store.setPendingRollback(active.sessionId, null);
          return assistantRow;
        });
        isolationResolved = true;
        deliver = true;
        if (pending) active.handle?.cleanupRollback?.(pending);
        if (committedUser) {
          active.deferredUserPersisted = true;
          this.deps.bus.publish({ type: 'message_created', sessionId: active.sessionId, message: mapMessageRow(committedUser) });
        }
        const assistantDto = mapMessageRow(assistantRow);

        // Append newly finalized turns (user + steered + assistant) to Markdown transcript.
        try { this.deps.transcripts.flushSessionMessages(active.sessionId); }
        catch (error) { console.warn('[ngpa] Could not archive completed turn:', error); }

        // Broadcast SSE `agents_md_updated` if the agent edited global AGENTS.md during this turn.
        publishAgentsMdIfChanged();

        this.deps.bus.publish({
          type: 'turn_completed',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: finalStatus,
          message: assistantDto,
          error: finalError,
        });
        if (finalStatus === 'done' && finalText.trim()) pendingAutoVoice = { session: stillExists, message: assistantDto };
      } else {
        publishAgentsMdIfChanged();
        this.deps.bus.publish({
          type: 'turn_completed',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: 'interrupted',
        });
      }
    } catch (err) {
      active.finishing = true;
      publishAgentsMdIfChanged();
      const errMsg = err instanceof Error ? err.message : String(err);
      const isAbort = active.abortController.signal.aborted;
      finalStatus = isAbort ? 'interrupted' : 'error';
      finalError = isAbort ? undefined : errMsg;
      finalText = active.partialText;
      if (isolated && !isolationResolved && !active.deferredUserPersisted) {
        await settleQuietCron(active.silentDecision ? 'noop' : finalStatus);
        return;
      }
      if (!isolationResolved) this.deps.store.withTransaction(() => {
        this.recordCronRun(active, isAbort ? 'interrupted' : 'error', finalError);
      });
      const stillExists = this.deps.store.getSessionRow(active.sessionId);
      if (stillExists) {
        for (const u of active.userMessages) {
          const current = this.deps.store.getMessageById(u.id);
          if (current && current.status === 'running') {
            const upd = this.deps.store.updateMessage(u.id, {
              status: isAbort ? 'interrupted' : 'error',
            });
            if (upd) {
              this.deps.bus.publish({
                type: 'message_updated',
                sessionId: active.sessionId,
                message: mapMessageRow(upd),
              });
            }
          }
        }
        const assistantRow = this.finalizeAssistant(active, finalText, finalStatus, {
          runner: active.runner,
          model: active.model,
          modelProvider: active.modelProvider,
          effort: active.effort,
          thinkingText: active.thinkingText || undefined,
          tools: active.tools,
          usage: active.usage,
          error: finalError,
        });
        this.deps.transcripts.flushSessionMessages(active.sessionId);
        this.deps.bus.publish({
          type: 'turn_completed',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: finalStatus,
          message: mapMessageRow(assistantRow),
          error: finalError,
        });
      } else {
        this.deps.bus.publish({
          type: 'turn_completed',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: finalStatus,
          error: finalError,
        });
      }
    } finally {
      active.finishing = true;
      if (deliver && active.observer) {
        try {
          await active.observer.onComplete({
            finalText,
            aborted: finalStatus === 'interrupted',
            error: finalError,
            sessionCwd: sessionCwd || this.deps.config.defaultCwd,
            sessionAttachmentsDir,
          });
        } catch {
          // Never allow IM delivery error to break coordinator cleanup.
        }
      }

      if (pendingAutoVoice) this.autoRead(active, pendingAutoVoice.session, pendingAutoVoice.message);

      if (active.disposeHandleAfterTurn) {
        await this.disposeWarmHandle(active.sessionId);
      }

      // Generation guard ensures we only remove our own active turn entry.
      const current = this.activeTurns.get(active.sessionId);
      if (current && current.generation === active.generation) {
        this.activeTurns.delete(active.sessionId);
      }

      if (slotAcquired) {
        this.semaphore.release();
      }

      this.emitSessionUpsert(active.sessionId);
      active.resolveDone();

      if (
        !this.shuttingDown &&
        !active.skipDrainAfterTurn &&
        !this.suppressDrainSessions.has(active.sessionId) &&
        !this.deletingSessions.has(active.sessionId) &&
        this.deps.store.getSessionRow(active.sessionId)
      ) {
        this.drainNextQueuedTurn(active.sessionId);
      }
    }
  }

  private async consumeRunnerTurn(
    active: ActiveTurnState,
    handle: RunnerHandle,
    input: TurnInput,
  ): Promise<TurnResult> {
    const gen = handle.runTurn(input, active.abortController.signal);
    while (true) {
      const next = await gen.next();
      if (next.done) {
        return next.value;
      }
      this.handleStreamEvent(active, next.value);
    }
  }

  private handleStreamEvent(active: ActiveTurnState, event: StreamEvent): void {
    const buffered = active.cron?.allowSilent === true;
    switch (event.type) {
      case 'init': {
        if (event.model) active.model = event.model;
        if (buffered) active.isolatedProviderId = event.providerSessionId ?? active.isolatedProviderId;
        if (event.providerSessionId && !buffered && !active.forgetNativeContext) {
          const existing = this.deps.store.getRunnerSessions(active.sessionId)[active.runner];
          const sessionRow = this.deps.store.getSessionRow(active.sessionId);
          const resetLastSeq =
            existing?.sessionId && existing.sessionId !== event.providerSessionId
              ? (sessionRow?.context_reset_seq ?? 0)
              : (existing?.lastMsgSeq ?? 0);
          this.deps.store.setRunnerSession(active.sessionId, active.runner, {
            sessionId: event.providerSessionId,
            lastMsgSeq: resetLastSeq,
            agentsMdHash: active.agentsMdHash ?? existing?.agentsMdHash,
            systemHintHash: active.systemHintHash ?? existing?.systemHintHash,
          });
        }
        break;
      }
      case 'text_delta': {
        if (!event.text) break;
        active.partialText += event.text;
        active.status = 'Writing…';
        if (!buffered) this.deps.bus.publishDelta(active.sessionId, active.turnId, {
          textDelta: event.text,
        });
        if (!buffered) active.observer?.onText(active.partialText);
        break;
      }
      case 'thinking_delta': {
        if (!event.text) break;
        if (active.thinkingText.length < MAX_THINKING_CHARS) {
          active.thinkingText += event.text.slice(
            0,
            MAX_THINKING_CHARS - active.thinkingText.length,
          );
        }
        active.status = 'Thinking…';
        if (!buffered) this.deps.bus.publishDelta(active.sessionId, active.turnId, {
          thinkingDelta: event.text,
        });
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'tool_start': {
        const step: ToolTraceStep = {
          toolUseId: event.toolUseId,
          toolName: event.toolName,
          input: event.input,
          inputSummary: event.inputSummary,
          startedAt: Date.now(),
          parentToolUseId: event.parentToolUseId,
        };
        if (active.tools.length < MAX_TOOL_STEPS) {
          active.tools.push(step);
        }
        active.status = `Running ${event.toolName}…`;
        if (!buffered) this.deps.bus.publish({
          type: 'turn_tool',
          sessionId: active.sessionId,
          turnId: active.turnId,
          step: { ...step },
        });
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'tool_progress': {
        const existing = active.tools.find((t) => t.toolUseId === event.toolUseId);
        if (existing && event.summary) {
          if (!existing.inputSummary) {
            existing.inputSummary = event.summary;
          } else {
            existing.outputSummary = event.summary;
          }
          if (!buffered) this.deps.bus.publish({
            type: 'turn_tool',
            sessionId: active.sessionId,
            turnId: active.turnId,
            step: { ...existing },
          });
        }
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'tool_end': {
        const existing = active.tools.find((t) => t.toolUseId === event.toolUseId);
        const now = Date.now();
        if (existing) {
          existing.endedAt = now;
          existing.durationMs = Math.max(0, now - existing.startedAt);
          if (event.outputSummary !== undefined) {
            existing.outputSummary = event.outputSummary;
          }
          if (event.isError !== undefined) {
            existing.isError = event.isError;
          }
          if (!buffered) this.deps.bus.publish({
            type: 'turn_tool',
            sessionId: active.sessionId,
            turnId: active.turnId,
            step: { ...existing },
          });
        }
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'usage': {
        const { type: _t, ...usage } = event;
        active.usage = usage;
        if (!buffered) this.deps.bus.publish({
          type: 'turn_status',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: active.status,
          usage: { ...usage },
        });
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'status': {
        active.status = event.message;
        if (!buffered) this.deps.bus.publish({
          type: 'turn_status',
          sessionId: active.sessionId,
          turnId: active.turnId,
          status: event.message,
          usage: active.usage ? { ...active.usage } : undefined,
        });
        if (!buffered) active.observer?.onProgress(this.buildProgressSnapshot(active));
        break;
      }
      case 'todo_update':
      case 'error':
        break;
    }
  }

  private drainNextQueuedTurn(sessionId: string): void {
    if (this.shuttingDown) return;
    if (this.activeTurns.has(sessionId)) return;

    const session = this.deps.store.getSessionRow(sessionId);
    if (!session) return;

    const queued = this.deps.store.listQueuedMessages(sessionId);
    const deferred = this.deferredCron.get(sessionId);
    const nextCron = deferred?.[0];
    if (nextCron && (!queued[0] || queued[0].seq > nextCron.afterSeq)) {
      deferred!.shift();
      if (!deferred!.length) this.deferredCron.delete(sessionId);
      this.startTurnForMessages(session, [nextCron.row], { cron: nextCron.cron });
      return;
    }
    if (queued.length === 0) return;

    // Coalesce contiguous queued messages that share the exact same reply target (including cron notifyBindingKey).
    const first = queued[0]!;
    const firstNotifyKey =
      first.source_channel === 'cron' ? (first.source_chat_id ?? undefined) : undefined;
    const firstTargetKey = computeReplyTargetKey(
      first.source_channel,
      parseStoredReplyTarget(first.reply_target_json),
      firstNotifyKey,
    );
    const batch: MessageRow[] = [first];
    for (let i = 1; i < queued.length; i++) {
      const candidate = queued[i]!;
      const candidateNotifyKey =
        candidate.source_channel === 'cron' ? (candidate.source_chat_id ?? undefined) : undefined;
      if ((nextCron && candidate.seq > nextCron.afterSeq) ||
          (first.source_channel === 'cron' && (first.source_message_id || candidate.source_message_id))) break;
      const candidateKey = computeReplyTargetKey(
        candidate.source_channel,
        parseStoredReplyTarget(candidate.reply_target_json),
        candidateNotifyKey,
      );
      if (candidateKey !== firstTargetKey) break;
      batch.push(candidate);
    }

    const cron = first.source_channel === 'cron' && first.source_message_id ? {
      jobId: first.source_message_id, jobName: first.sender_name?.replace(/^cron:/, '') ?? 'Scheduled',
      triggeredAt: first.created_at, allowSilent: false, recurring: false,
    } : undefined;
    this.startTurnForMessages(session, batch, { notifyBindingKey: firstNotifyKey, cron });
  }
}
