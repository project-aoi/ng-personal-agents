import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type {
  AttachmentMeta,
  BackendVariant,
  StreamEvent,
  TurnUsage,
} from '../../shared/protocol.js';
import type {
  PendingRollback,
  RunnerHandle,
  RunnerHandleFingerprint,
  TurnInput,
  TurnResult,
} from './types.js';
import {
  AsyncQueue,
  createNdjsonSplitter,
  formatAttachmentsForPrompt,
  isProcessExited,
  listDescendantProcesses,
  reapAppServerToolChildren,
  spawnDetached,
  summarizeToolInput,
  terminateProcessTree,
  truncateText,
} from './process.js';

export interface AppServerPreset {
  runnerId: 'codex' | 'traex';
  label: string;
  command: string;
  serviceName: string;
  instructionsMode: 'model_instructions_file' | 'developer_instructions';
  /** Persistent file path written once for `model_instructions_file` (codex). */
  instructionsFilePath?: string;
  includeWebSearchMode: boolean;
  mcpServersMode: 'default' | 'none';
  /** Codex supports `clientUserMessageId` on `turn/steer`; TraeX rejects it. */
  includeSteerClientUserMessageId: boolean;
  idleTimeoutMs?: number;
  interruptTimeoutMs?: number;
  steerTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

interface JsonRpcMessage {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string; code?: number; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface AppNotification {
  method: string;
  params: unknown;
}

type ErrorCode = NonNullable<TurnResult['error']>['code'];

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function isAppServerSessionResumeFailedError(message: string): boolean {
  return [
    /thread.*not found/i,
    /unknown.*thread/i,
    /invalid.*thread/i,
    /thread.*does not exist/i,
    /failed to (?:load|resume).*thread/i,
    /conversation.*not found/i,
    /no rollout found for thread id/i,
  ].some((pattern) => pattern.test(message));
}

/**
 * Matches both Codex and TraeX context-window exhaustion errors, including
 * TraeX's bespoke `"TraeCode CLI ran out of room in the model's context window"`.
 */
export function isAppServerContextOverflowError(message: string): boolean {
  return [
    /prompt is too long/i,
    /maximum context length/i,
    /context.*too (?:large|long)/i,
    /exceeds.*token limit/i,
    /context window.*exceeded/i,
    /ran out of room.*context window/i,
    /contextwindowexceeded/i,
  ].some((pattern) => pattern.test(message));
}

function isAppServerAuthError(message: string): boolean {
  return /not logged in|authentication failed|unauthorized|invalid.*api.?key|missing.*credentials|auth.*expired/i.test(
    message,
  );
}

export function classifyAppServerError(message: string): {
  code: ErrorCode;
  recoverable: boolean;
} {
  if (isAppServerSessionResumeFailedError(message)) {
    return { code: 'session_resume_failed', recoverable: true };
  }
  if (isAppServerContextOverflowError(message)) {
    return { code: 'context_overflow', recoverable: true };
  }
  if (isAppServerAuthError(message)) {
    return { code: 'auth_failed', recoverable: false };
  }
  return { code: 'process_error', recoverable: false };
}

function describeErrorInfo(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length !== 1) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  const [kind, payload] = entries[0]!;
  if (!isObject(payload)) return kind;
  const annotations: string[] = [];
  const status = asNumber(payload.httpStatusCode);
  if (status !== undefined) annotations.push(`HTTP ${status}`);
  const turnKind = asString(payload.turnKind);
  if (turnKind) annotations.push(`turn=${turnKind}`);
  return annotations.length > 0 ? `${kind} (${annotations.join(', ')})` : kind;
}

export function parseAppServerErrorNotification(value: unknown): {
  message: string;
  detail: string;
  willRetry: boolean;
  threadId?: string;
  turnId?: string;
} {
  const params = isObject(value) ? value : {};
  const error = isObject(params.error) ? params.error : {};
  const message =
    asString(error.message) || asString(params.message) || 'App-server error';
  const additionalDetails = asString(error.additionalDetails);
  const errorInfo = describeErrorInfo(error.codexErrorInfo);

  const lines = [message];
  if (errorInfo) lines.push(`Error type: ${errorInfo}`);
  if (additionalDetails && additionalDetails.trim() !== message.trim()) {
    lines.push(`Details: ${additionalDetails.trim()}`);
  }

  return {
    message,
    detail: lines.join('\n'),
    willRetry: params.willRetry === true,
    threadId: asString(params.threadId),
    turnId: asString(params.turnId),
  };
}

function buildAppServerUserInput(
  prompt: string,
  attachments?: AttachmentMeta[],
): Array<Record<string, unknown>> {
  const images = (attachments ?? []).filter((att) => att.isImage);
  const nonImages = (attachments ?? []).filter((att) => !att.isImage);
  const effectivePrompt = formatAttachmentsForPrompt(prompt, nonImages);

  const items: Array<Record<string, unknown>> = [
    { type: 'text', text: effectivePrompt, text_elements: [] },
  ];
  for (const image of images) {
    items.push({ type: 'localImage', path: image.path });
  }
  return items;
}

function usageFromTokenUsage(value: unknown): TurnUsage | null {
  if (!isObject(value)) return null;
  // Prefer `.last` (single-turn usage) over cumulative thread total.
  const source = isObject(value.last) ? value.last : value;
  return {
    inputTokens: asNumber(source.inputTokens) ?? 0,
    outputTokens: asNumber(source.outputTokens) ?? 0,
    cacheReadTokens: asNumber(source.cachedInputTokens) ?? 0,
    cacheCreationTokens: 0,
    ...(asNumber(source.reasoningOutputTokens) !== undefined
      ? { thinkingTokens: asNumber(source.reasoningOutputTokens) }
      : {}),
  };
}

function ensureStaticInstructionsFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
      return;
    }
  } catch {
    // Write fresh if unreadable.
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

function threadIdFromResponse(result: unknown): string | null {
  if (!isObject(result) || !isObject(result.thread)) return null;
  return asString(result.thread.id) ?? null;
}

function turnIdFromResponse(result: unknown): string | null {
  if (!isObject(result) || !isObject(result.turn)) return null;
  return asString(result.turn.id) ?? null;
}

function mapToolStartFromItem(item: Record<string, unknown>): StreamEvent | null {
  const id = asString(item.id) ?? `item-${Date.now()}`;
  switch (item.type) {
    case 'commandExecution': {
      const command = asString(item.command) ?? '';
      return {
        type: 'tool_start',
        toolUseId: id,
        toolName: 'Bash',
        input: { command },
        inputSummary: truncateText(command, 500),
      };
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.filter(isObject) : [];
      const summary = changes
        .map((c) => `${asString(c.kind) ?? 'update'}: ${asString(c.path) ?? ''}`)
        .join(', ');
      return {
        type: 'tool_start',
        toolUseId: id,
        toolName: 'Edit',
        input: { changes },
        ...(summary ? { inputSummary: truncateText(summary, 500) } : {}),
      };
    }
    case 'mcpToolCall': {
      const server = asString(item.server) ?? 'mcp';
      const tool = asString(item.tool) ?? 'call';
      return {
        type: 'tool_start',
        toolUseId: id,
        toolName: `mcp__${server}__${tool}`,
        ...(isObject(item.arguments)
          ? { input: item.arguments }
          : item.arguments !== undefined
            ? { input: { input: item.arguments } }
            : {}),
        ...(summarizeToolInput(item.arguments)
          ? { inputSummary: summarizeToolInput(item.arguments) }
          : {}),
      };
    }
    case 'dynamicToolCall': {
      const tool = asString(item.tool) ?? 'dynamic_tool';
      return {
        type: 'tool_start',
        toolUseId: id,
        toolName: tool,
        ...(isObject(item.arguments)
          ? { input: item.arguments }
          : item.arguments !== undefined
            ? { input: { input: item.arguments } }
            : {}),
        ...(summarizeToolInput(item.arguments)
          ? { inputSummary: summarizeToolInput(item.arguments) }
          : {}),
      };
    }
    case 'webSearch': {
      const query = asString(item.query) ?? '';
      return {
        type: 'tool_start',
        toolUseId: id,
        toolName: 'WebSearch',
        input: { query },
        ...(query ? { inputSummary: truncateText(query, 500) } : {}),
      };
    }
    case 'plan': {
      const text = asString(item.text);
      return {
        type: 'todo_update',
        todos: text ? [{ id: `${id}:0`, content: text, status: 'pending' }] : [],
      };
    }
    default:
      return null;
  }
}

function mapToolEndFromItem(item: Record<string, unknown>): StreamEvent | null {
  const id = asString(item.id) ?? 'unknown';
  const status = asString(item.status);
  const isError = status === 'failed' || status === 'declined';

  switch (item.type) {
    case 'commandExecution': {
      const out = asString(item.aggregatedOutput);
      const exitCode = asNumber(item.exitCode);
      const outputSummary = out
        ? truncateText(out.trim(), 300)
        : exitCode !== undefined
          ? `exit code ${exitCode}`
          : undefined;
      return {
        type: 'tool_end',
        toolUseId: id,
        ...(outputSummary ? { outputSummary } : {}),
        ...(isError || (exitCode !== undefined && exitCode !== 0) ? { isError: true } : {}),
      };
    }
    case 'fileChange':
    case 'webSearch':
      return {
        type: 'tool_end',
        toolUseId: id,
        ...(isError ? { isError: true } : {}),
      };
    case 'mcpToolCall':
    case 'dynamicToolCall': {
      const errorObj = isObject(item.error) ? item.error : undefined;
      const errMsg = asString(errorObj?.message);
      let outputSummary = errMsg ? truncateText(errMsg, 300) : undefined;
      if (!outputSummary && item.result !== undefined && item.result !== null) {
        outputSummary = summarizeToolInput(item.result, 300);
      } else if (!outputSummary && Array.isArray(item.contentItems)) {
        const joined = item.contentItems
          .filter(isObject)
          .map((c) => asString(c.text) ?? '')
          .filter(Boolean)
          .join('\n');
        if (joined) outputSummary = truncateText(joined, 300);
      }
      return {
        type: 'tool_end',
        toolUseId: id,
        ...(outputSummary ? { outputSummary } : {}),
        ...(isError || !!errMsg ? { isError: true } : {}),
      };
    }
    default:
      return null;
  }
}

function extractReasoningText(item: Record<string, unknown>): string {
  const summary = Array.isArray(item.summary) ? item.summary : [];
  const content = Array.isArray(item.content) ? item.content : [];
  return [...summary, ...content]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
}

/**
 * Per-session warm JSON-RPC 2.0 stdio client for `codex app-server` and
 * `traex app-server`. Owns its own ChildProcess, RPC map, thread ID, and idle
 * reaper so concurrent sessions never collide.
 */
export class AppServerHandle implements RunnerHandle {
  private readonly preset: AppServerPreset;
  private readonly onDispose: (handle: RunnerHandle) => void;
  private _fingerprint: RunnerHandleFingerprint;

  private child: ChildProcessWithoutNullStreams | null = null;
  private initialized = false;
  private nextRequestId = 1;
  private pending = new Map<string | number, PendingRequest>();
  private notifications = new AsyncQueue<AppNotification>();
  private threadId: string | null = null;
  private activeTurnId: string | null = null;
  private inFlightTurnSetup = false;
  private recordIsolatedTurn?: (turnId: string) => void;
  private closingProcess?: Promise<void>;
  private turnStartedId: string | null = null;
  private turnStartedWaiters: Array<(turnId: string | null) => void> = [];
  private abortPromise: Promise<void> | null = null;
  private lastSystemPromptHash: string | null = null;
  private lastUsageByTurn = new Map<string, TurnUsage>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private abortEscalationTimer: ReturnType<typeof setTimeout> | null = null;
  private aborted = false;

  constructor(preset: AppServerPreset, onDispose: (handle: RunnerHandle) => void) {
    this.preset = preset;
    this.onDispose = onDispose;
    this._fingerprint = { runner: preset.runnerId, cwd: '' };
  }

  get fingerprint(): RunnerHandleFingerprint {
    return { ...this._fingerprint };
  }

  isAlive(): boolean {
    return this.child !== null && !isProcessExited(this.child) && this.initialized;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleReaper(): void {
    this.clearIdleTimer();
    const idleTimeoutMs = this.preset.idleTimeoutMs ?? 5 * 60 * 1000;
    if (idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.activeTurnId) {
        void this.closeProcess();
      }
    }, idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearAbortEscalation(): void {
    if (this.abortEscalationTimer) {
      clearTimeout(this.abortEscalationTimer);
      this.abortEscalationTimer = null;
    }
  }

  private resolveTurnStartedWaiters(turnId: string | null): void {
    if (this.turnStartedWaiters.length === 0) return;
    const waiters = this.turnStartedWaiters.splice(0, this.turnStartedWaiters.length);
    for (const resolve of waiters) {
      resolve(turnId);
    }
  }

  private waitForTurnStarted(timeoutMs: number): Promise<string | null> {
    if (this.turnStartedId) return Promise.resolve(this.turnStartedId);
    if (!this.inFlightTurnSetup && !this.activeTurnId) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (id: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.turnStartedWaiters.indexOf(finish);
        if (idx >= 0) this.turnStartedWaiters.splice(idx, 1);
        resolve(id);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref();
      this.turnStartedWaiters.push(finish);
    });
  }

  private failAll(error: Error): void {
    for (const req of this.pending.values()) {
      if (req.timer) clearTimeout(req.timer);
      req.reject(error);
    }
    this.pending.clear();
    this.notifications.fail(error);
    this.child = null;
    this.initialized = false;
    this.activeTurnId = null;
    this.inFlightTurnSetup = false;
    this.turnStartedId = null;
    this.lastSystemPromptHash = null;
    this.threadId = null;
    this.resolveTurnStartedWaiters(null);
  }

  private async closeProcess(): Promise<void> {
    if (this.closingProcess) return this.closingProcess;
    this.clearIdleTimer();
    this.clearAbortEscalation();
    const proc = this.child;
    this.child = null;
    this.initialized = false;
    this.activeTurnId = null;
    this.inFlightTurnSetup = false;
    this.turnStartedId = null;
    this.lastSystemPromptHash = null;
    this.threadId = null;
    this.resolveTurnStartedWaiters(null);

    for (const req of this.pending.values()) {
      if (req.timer) clearTimeout(req.timer);
      req.reject(new Error(`${this.preset.label} app-server closed`));
    }
    this.pending.clear();
    this.notifications.close();

    if (proc && !isProcessExited(proc)) {
      this.closingProcess = terminateProcessTree(proc, {
        firstSignal: 'SIGTERM',
        sigkillAfterMs: 3_000,
      });
      try { await this.closingProcess; }
      finally { this.closingProcess = undefined; }
    }
  }

  private async ensureServer(
    cwd: string,
    extraEnv?: Record<string, string>,
  ): Promise<void> {
    if (this.isAlive()) return;
    // Reset stale queue/state after prior crash or idle close so respawn works cleanly.
    await this.closeProcess();
    this.notifications = new AsyncQueue<AppNotification>();
    this.nextRequestId = 1;

    const mergedEnv: Record<string, string | undefined> | undefined =
      extraEnv || this.preset.env ? { ...extraEnv, ...this.preset.env } : undefined;
    const proc = spawnDetached(this.preset.command, ['app-server'], {
      cwd,
      env: mergedEnv,
    });
    this.child = proc;

    const splitter = createNdjsonSplitter((line) => this.handleLine(line));
    proc.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
    // Drain stderr so pipe buffer never backpressures app-server.
    proc.stderr.on('data', () => {});

    proc.once('error', (err) => {
      if (this.child === proc) {
        this.failAll(err);
      }
    });

    proc.once('close', (code, sig) => {
      splitter.flush();
      if (this.child === proc) {
        this.failAll(
          new Error(
            `${this.preset.label} app-server exited (${code ?? sig ?? 'unknown'})`,
          ),
        );
      }
    });

    await this.request(
      'initialize',
      {
        clientInfo: {
          name: 'ng-personal-agents',
          title: 'ng-personal-agents',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      15_000,
    );
    this.notify('initialized');
    this.initialized = true;
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const proc = this.child;
    if (!proc || isProcessExited(proc) || !proc.stdin.writable || proc.stdin.destroyed) {
      return Promise.reject(new Error(`${this.preset.label} app-server is not running`));
    }
    const id = this.nextRequestId++;
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(new Error(`${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.timer.unref();
      }
      this.pending.set(id, pending);
      proc.stdin.write(payload, (err) => {
        if (!err) return;
        const removed = this.pending.get(id);
        this.pending.delete(id);
        if (removed?.timer) clearTimeout(removed.timer);
        reject(err);
      });
    });
  }

  private notify(method: string, params?: unknown): void {
    const proc = this.child;
    if (!proc || isProcessExited(proc) || !proc.stdin.writable || proc.stdin.destroyed) {
      return;
    }
    const payload = params === undefined ? { method } : { method, params };
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private respond(id: string | number, result: unknown): void {
    const proc = this.child;
    if (!proc || isProcessExited(proc) || !proc.stdin.writable || proc.stdin.destroyed) {
      return;
    }
    proc.stdin.write(`${JSON.stringify({ id, result })}\n`);
  }

  private respondError(id: string | number, message: string): void {
    const proc = this.child;
    if (!proc || isProcessExited(proc) || !proc.stdin.writable || proc.stdin.destroyed) {
      return;
    }
    proc.stdin.write(
      `${JSON.stringify({ id, error: { code: -32601, message } })}\n`,
    );
  }

  private handleServerRequest(message: JsonRpcMessage): void {
    if (message.id === undefined || typeof message.method !== 'string') return;
    switch (message.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        this.respond(message.id, { decision: 'decline' });
        return;
      case 'item/tool/requestUserInput':
        this.respond(message.id, { answers: {} });
        return;
      case 'mcpServer/elicitation/request':
        this.respond(message.id, {
          action: 'decline',
          content: null,
          _meta: null,
        });
        return;
      case 'applyPatchApproval':
      case 'execCommandApproval':
        this.respond(message.id, { decision: 'denied' });
        return;
      default:
        this.respondError(
          message.id,
          `Unsupported server request: ${message.method}`,
        );
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isObject(parsed)) return;
      message = parsed as JsonRpcMessage;
    } catch {
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        this.handleServerRequest(message);
        return;
      }
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(
          message.error.message || `JSON-RPC error ${message.error.code ?? ''}`,
        );
        pending.reject(Object.assign(err, { code: message.error.code }));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === 'string') {
      if (message.method === 'turn/started') {
        const p = isObject(message.params) ? message.params : {};
        const turnObj = isObject(p.turn) ? p.turn : undefined;
        const startedTid = asString(turnObj?.id) ?? asString(p.turnId);
        const notifThreadId = asString(p.threadId);
        if (startedTid && (this.inFlightTurnSetup || this.activeTurnId) &&
            (!notifThreadId || !this.threadId || notifThreadId === this.threadId)) {
          try { this.recordIsolatedTurn?.(startedTid); }
          catch (error) {
            console.error('[ngpa] Could not persist Codex rollback record:', error);
            void this.closeProcess();
            return;
          }
          this.turnStartedId = startedTid;
          this.resolveTurnStartedWaiters(startedTid);
        }
      }
      this.notifications.push({
        method: message.method,
        params: message.params,
      });
    }
  }

  private buildThreadParams(input: TurnInput): Record<string, unknown> {
    const config: Record<string, unknown> = {};

    if (
      this.preset.instructionsMode === 'model_instructions_file' &&
      this.preset.instructionsFilePath &&
      input.systemPrompt?.trim()
    ) {
      ensureStaticInstructionsFile(
        this.preset.instructionsFilePath,
        input.systemPrompt.trim(),
      );
      config.model_instructions_file = this.preset.instructionsFilePath;
    }

    if (input.effort) {
      config.model_reasoning_effort = input.effort;
    }
    if (input.backendVariant) {
      config.model_backend_variant = input.backendVariant;
    }
    if (this.preset.includeWebSearchMode) {
      config.web_search_mode = 'live';
    }
    // `mcpServersMode === 'none'` omits `mcp_servers` completely (required by TraeX).
    // `mcpServersMode === 'default'` also omits `mcp_servers` so Codex natively loads `~/.codex/config.toml`.

    return {
      ...(input.model ? { model: input.model } : {}),
      ...(input.modelProvider ? { modelProvider: input.modelProvider } : {}),
      cwd: input.cwd,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      serviceName: this.preset.serviceName,
      ...(this.preset.instructionsMode === 'developer_instructions' &&
      input.systemPrompt?.trim()
        ? { developerInstructions: input.systemPrompt.trim() }
        : {}),
      experimentalRawEvents: false,
      persistExtendedHistory: true,
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
  }

  async steer(
    prompt: string,
    attachments?: AttachmentMeta[],
  ): Promise<{ accepted: boolean; reason?: string }> {
    if (this.aborted || !this.isAlive() || !this.threadId) {
      return {
        accepted: false,
        reason: `${this.preset.label} has no active turn to steer`,
      };
    }

    if (!this.turnStartedId && (this.inFlightTurnSetup || this.activeTurnId)) {
      await this.waitForTurnStarted(500);
    }

    const turnId = this.turnStartedId ?? this.activeTurnId;
    if (this.aborted || !this.isAlive() || !this.threadId || !turnId) {
      return {
        accepted: false,
        reason: `${this.preset.label} has no active turn to steer`,
      };
    }

    const buildParams = (targetTurnId: string): Record<string, unknown> => {
      const params: Record<string, unknown> = {
        threadId: this.threadId,
        expectedTurnId: targetTurnId,
        input: buildAppServerUserInput(prompt, attachments),
      };
      if (this.preset.includeSteerClientUserMessageId) {
        params.clientUserMessageId = randomUUID();
      }
      return params;
    };

    const timeoutMs = this.preset.steerTimeoutMs ?? 15_000;
    try {
      await this.request('turn/steer', buildParams(turnId), timeoutMs);
      return { accepted: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /expected active turn id/i.test(msg) &&
        !this.aborted &&
        this.isAlive() &&
        this.threadId
      ) {
        await new Promise((r) => setTimeout(r, 60));
        const retryTurnId = this.turnStartedId ?? this.activeTurnId;
        if (!this.aborted && this.isAlive() && this.threadId && retryTurnId) {
          try {
            await this.request('turn/steer', buildParams(retryTurnId), timeoutMs);
            return { accepted: true };
          } catch (retryErr) {
            return {
              accepted: false,
              reason: retryErr instanceof Error ? retryErr.message : String(retryErr),
            };
          }
        }
      }
      return {
        accepted: false,
        reason: msg,
      };
    }
  }

  abort(): Promise<void> {
    this.aborted = true;
    if (this.abortPromise) return this.abortPromise;
    const p = this.performAbort().finally(() => {
      if (this.abortPromise === p) {
        this.abortPromise = null;
      }
    });
    this.abortPromise = p;
    return p;
  }

  private async performAbort(): Promise<void> {
    if (!this.child || isProcessExited(this.child)) return;

    // Empirically on codex 0.167+: `turn/start` returns `turn.id` 20-46ms BEFORE `turn/started`
    // arrives; calling `turn/interrupt` before `turn/started` fails with `-32600 expected active turn id`.
    if (!this.turnStartedId && (this.inFlightTurnSetup || this.activeTurnId)) {
      await this.waitForTurnStarted(800);
    }

    if (!this.child || isProcessExited(this.child)) return;

    const threadId = this.threadId;
    const turnId = this.turnStartedId ?? this.activeTurnId;

    if (!turnId && !this.inFlightTurnSetup) {
      // Turn already finished or aborted before turn/start — warm process is clean and idle.
      return;
    }

    if (!this.initialized || !threadId || !turnId) {
      await this.closeProcess();
      return;
    }

    const isSameTurn = () => this.activeTurnId === turnId || this.turnStartedId === turnId;
    const timeoutMs = this.preset.interruptTimeoutMs ?? 5_000;
    // Schedule hard escalation in case app-server never delivers terminal turn/completed.
    this.clearAbortEscalation();
    this.abortEscalationTimer = setTimeout(() => {
      this.abortEscalationTimer = null;
      if (isSameTurn()) {
        void this.closeProcess();
      }
    }, timeoutMs);
    this.abortEscalationTimer.unref();

    try {
      await this.request('turn/interrupt', { threadId, turnId }, timeoutMs);
    } catch (err) {
      // A natural completion can beat the interrupt reply. Never close a now-idle server.
      if (!isSameTurn()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/expected active turn id/i.test(msg) && this.child && !isProcessExited(this.child)) {
        await new Promise((r) => setTimeout(r, 60));
        if (!isSameTurn()) return;
        const retryThreadId = this.threadId;
        const retryTurnId = this.turnStartedId ?? this.activeTurnId;
        if (this.initialized && retryThreadId && retryTurnId) {
          try {
            await this.request(
              'turn/interrupt',
              { threadId: retryThreadId, turnId: retryTurnId },
              timeoutMs,
            );
            return;
          } catch {
            // Fall through to hard escalation below.
          }
        }
      }
      // The retry may also race a terminal notification.
      if (isSameTurn()) await this.closeProcess();
    }
  }

  async dispose(): Promise<void> {
    try {
      await this.closeProcess();
    } finally {
      this.onDispose(this);
    }
  }

  private fingerprintMatches(input: TurnInput): boolean {
    return (
      this._fingerprint.cwd === input.cwd &&
      this._fingerprint.modelProvider === input.modelProvider &&
      this._fingerprint.backendVariant === (input.backendVariant as BackendVariant | undefined)
    );
  }

  async rollbackIsolatedTurn(pending: PendingRollback, input: Pick<TurnInput, 'env'>): Promise<void> {
    if (this.preset.runnerId !== 'codex' || pending.runner !== 'codex') throw new Error('Invalid Codex recovery record');
    if (this.abortPromise) await this.abortPromise;
    const { threadId, beforeTurnId, cwd } = pending;
    this.clearIdleTimer();
    try {
      await this.ensureServer(cwd, input.env);
      if (this.threadId !== threadId) {
        try {
          await this.request('thread/resume', { threadId, cwd, excludeTurns: true }, 30_000);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (classifyAppServerError(message).code !== 'session_resume_failed') throw error;
          console.warn('[ngpa] Codex rollback skipped because the thread no longer exists:', message);
          return;
        }
        this.threadId = threadId;
        this.lastSystemPromptHash = null;
      }
      try {
        await this.request('thread/revert', { threadId, beforeTurnId }, 30_000);
      } catch (error) {
        const { code, message } = error as Error & { code?: number };
        // A crash after a successful revert can leave the metadata behind.
        if (code === -32600 && message === `turn not found: ${beforeTurnId}`) return;
        if (code !== -32601 &&
            !(code === -32600 && /unknown variant|not supported|does not support|only supports|unsupported|unknown method|method not found/i.test(message))) throw error;
        console.warn('[ngpa] Codex app-server does not support thread/revert:', message);
      }
    } finally {
      if (this.isAlive()) this.scheduleIdleReaper();
    }
  }

  async *runTurn(
    input: TurnInput,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent, TurnResult, void> {
    this.clearIdleTimer();
    this.aborted = signal.aborted;

    if (signal.aborted) {
      return {
        finalText: '',
        providerSessionId: input.providerSessionId,
        aborted: true,
      };
    }

    // If cwd/modelProvider/backendVariant changed mid-session on a warm handle,
    // invalidate the warm thread/process so the new parameters take effect cleanly.
    if (this._fingerprint.cwd && !this.fingerprintMatches(input)) {
      await this.closeProcess();
    }
    this._fingerprint = {
      runner: this.preset.runnerId,
      cwd: input.cwd,
      modelProvider: input.modelProvider,
      backendVariant: input.backendVariant,
    };

    const onSignalAbort = (): void => {
      void this.abort();
    };
    signal.addEventListener('abort', onSignalAbort, { once: true });

    let finalText = '';
    const isolatedCodex = input.isolated && this.preset.runnerId === 'codex';
    const replyItems = new Map<string, string>();
    const commentaryItems = new Set<string>();
    let turnUsage: TurnUsage | undefined;
    let fatalError: TurnResult['error'] | undefined;
    const openToolIds = new Set<string>();
    const nextPromptHash = createHash('sha256')
      .update(input.systemPrompt ?? '', 'utf8')
      .digest('hex');

    this.abortPromise = null;
    this.turnStartedId = null;
    this.inFlightTurnSetup = true;

    try {
      await this.ensureServer(input.cwd, input.env);
      if (this.aborted || signal.aborted) {
        return {
          finalText: '',
          providerSessionId: this.threadId ?? input.providerSessionId,
          aborted: true,
        };
      }

      const resumeTarget = input.providerSessionId;
      const systemPromptChanged =
        input.systemPrompt !== undefined &&
        this.lastSystemPromptHash !== nextPromptHash;

      if (!resumeTarget || resumeTarget !== this.threadId || systemPromptChanged) {
        const threadParams = this.buildThreadParams(input);
        try {
          const result = resumeTarget
            ? await this.request(
                'thread/resume',
                {
                  ...threadParams,
                  threadId: resumeTarget,
                  excludeTurns: true,
                },
                30_000,
              )
            : await this.request('thread/start', threadParams, 30_000);
          const resolvedId = threadIdFromResponse(result) ?? resumeTarget ?? null;
          if (!resolvedId) {
            throw new Error(`${this.preset.label} app-server did not return a thread id`);
          }
          this.threadId = resolvedId;
          this.lastSystemPromptHash = nextPromptHash;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const classified = classifyAppServerError(message);
          if (resumeTarget && classified.code === 'session_resume_failed') {
            this.threadId = null;
            this.lastSystemPromptHash = null;
          }
          fatalError = {
            message,
            code: classified.code,
            recoverable: classified.recoverable,
          };
          yield { type: 'error', ...fatalError };
          return {
            finalText: '',
            providerSessionId:
              classified.code === 'session_resume_failed' ? undefined : this.threadId ?? undefined,
            aborted: this.aborted || signal.aborted,
            error: fatalError,
          };
        }
      }

      if (this.aborted || signal.aborted) {
        return {
          finalText: '',
          providerSessionId: this.threadId ?? input.providerSessionId,
          aborted: true,
        };
      }

      const activeThreadId = this.threadId!;
      yield {
        type: 'init',
        providerSessionId: activeThreadId,
        ...(input.model ? { model: input.model } : {}),
      };

      // Snapshot baseline direct children of the warm app-server before `turn/start`
      // so interrupted tool subprocesses (e.g. `bash -c "sleep 20"` in a detached PTY)
      // can be reaped cleanly without touching persistent app-server helpers.
      const baselineChildPids = new Set<number>(
        this.child?.pid
          ? listDescendantProcesses(this.child.pid)
              .filter((p) => p.ppid === this.child!.pid)
              .map((p) => p.pid)
          : [],
      );

      // Discard any late notifications (e.g. delayed `item/completed`) from a prior turn
      // before starting a new turn on the same warm app-server process.
      this.notifications.drain();
      this.turnStartedId = null;

      if (isolatedCodex && input.providerSessionId && input.setPendingRollback) {
        this.recordIsolatedTurn = (beforeTurnId) => {
          input.setPendingRollback!({ runner: 'codex', threadId: activeThreadId, beforeTurnId, cwd: input.cwd });
          this.recordIsolatedTurn = undefined;
        };
      }
      const startResult = await this.request(
        'turn/start',
        {
          threadId: activeThreadId,
          input: buildAppServerUserInput(input.prompt, input.attachments),
          cwd: input.cwd,
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'dangerFullAccess' },
          ...(input.model ? { model: input.model } : {}),
          ...(input.modelProvider ? { modelProvider: input.modelProvider } : {}),
          ...(input.effort ? { effort: input.effort } : {}),
        },
        30_000,
      );

      const turnId = turnIdFromResponse(startResult);
      if (!turnId) {
        throw new Error(`${this.preset.label} app-server did not return a turn id`);
      }
      this.recordIsolatedTurn?.(turnId);
      this.activeTurnId = turnId;
      this.inFlightTurnSetup = false;

      const streamedTextItemIds = new Set<string>();
      const streamedReasoningItemIds = new Set<string>();
      let lastTextItemId: string | null = null;

      while (true) {
        const next = await this.notifications.next();
        if (next.done) break;

        const { method, params: rawParams } = next.value;
        const params = isObject(rawParams) ? rawParams : {};
        const notifThreadId = asString(params.threadId);
        if (notifThreadId && notifThreadId !== activeThreadId) continue;

        if (method === 'item/agentMessage/delta') {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!delta) continue;
          const itemId = asString(params.itemId) ?? asString(params.item_id) ?? 'default';
          if (isolatedCodex) {
            if (!commentaryItems.has(itemId)) replyItems.set(itemId, (replyItems.get(itemId) ?? '') + delta);
            continue;
          }
          streamedTextItemIds.add(itemId);
          let chunk = delta;
          if (
            lastTextItemId &&
            lastTextItemId !== itemId &&
            finalText.length > 0 &&
            !finalText.endsWith('\n\n') &&
            !delta.startsWith('\n')
          ) {
            chunk = `\n\n${delta}`;
          }
          lastTextItemId = itemId;
          finalText += chunk;
          yield { type: 'text_delta', text: chunk };
          continue;
        }

        if (
          method === 'item/reasoning/summaryTextDelta' ||
          method === 'item/reasoning/textDelta'
        ) {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (!delta) continue;
          const itemId = asString(params.itemId) ?? asString(params.item_id) ?? 'reasoning';
          streamedReasoningItemIds.add(itemId);
          yield { type: 'thinking_delta', text: delta };
          continue;
        }

        if (method === 'thread/tokenUsage/updated') {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          const usage = usageFromTokenUsage(params.tokenUsage);
          if (usage) {
            turnUsage = usage;
            this.lastUsageByTurn.set(turnId, usage);
          }
          continue;
        }

        if (method === 'item/started') {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          const item = isObject(params.item) ? params.item : undefined;
          if (!item) continue;
          if (isolatedCodex && item.type === 'agentMessage' && item.phase === 'commentary') {
            commentaryItems.add(asString(item.id) ?? 'default');
          }
          const event = mapToolStartFromItem(item);
          if (event) {
            if (event.type === 'tool_start') {
              openToolIds.add(event.toolUseId);
            }
            yield event;
          }
          continue;
        }

        if (method === 'item/completed') {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          const item = isObject(params.item) ? params.item : undefined;
          if (!item) continue;

          const itemId = asString(item.id) ?? 'unknown';
          if (item.type === 'agentMessage') {
            const text = asString(item.text) ?? '';
            if (isolatedCodex) {
              if (item.phase === 'commentary' || commentaryItems.has(itemId)) replyItems.delete(itemId);
              else replyItems.set(itemId, text);
              continue;
            }
            if (text && !streamedTextItemIds.has(itemId)) {
              const sep =
                finalText.length > 0 && !finalText.endsWith('\n\n') && !text.startsWith('\n')
                  ? '\n\n'
                  : '';
              const chunk = `${sep}${text}`;
              finalText += chunk;
              lastTextItemId = itemId;
              yield { type: 'text_delta', text: chunk };
            } else if (text && !finalText) {
              finalText = text;
            }
          } else if (item.type === 'reasoning') {
            const reasoning = extractReasoningText(item);
            if (reasoning && !streamedReasoningItemIds.has(itemId)) {
              yield { type: 'thinking_delta', text: reasoning };
            }
          } else if (item.type === 'contextCompaction') {
            yield {
              type: 'status',
              phase: 'compacted',
              message: 'Conversation context compacted',
            };
          } else if (item.type === 'plan') {
            const planEvent = mapToolStartFromItem(item);
            if (planEvent) yield planEvent;
          } else {
            const endEvent = mapToolEndFromItem(item);
            if (endEvent) {
              if (endEvent.type === 'tool_end') {
                openToolIds.delete(endEvent.toolUseId);
              }
              yield endEvent;
            }
          }
          continue;
        }

        if (method === 'thread/compacted') {
          const notifTurnId = asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;
          yield {
            type: 'status',
            phase: 'compacted',
            message: 'Conversation context compacted',
          };
          continue;
        }

        if (method === 'error') {
          const parsedErr = parseAppServerErrorNotification(params);
          if (parsedErr.turnId && parsedErr.turnId !== turnId) continue;
          if (parsedErr.willRetry) {
            yield {
              type: 'status',
              phase: 'retrying',
              message: parsedErr.detail,
              willRetry: true,
            };
          } else {
            const classified = classifyAppServerError(parsedErr.detail);
            if (!fatalError || parsedErr.detail.length > fatalError.message.length) {
              const isFirst = !fatalError;
              fatalError = {
                message: parsedErr.detail,
                code: classified.code,
                recoverable: classified.recoverable,
              };
              if (isFirst) {
                yield { type: 'error', ...fatalError };
              }
            }
          }
          continue;
        }

        if (method === 'turn/completed') {
          const turn = isObject(params.turn) ? params.turn : {};
          const notifTurnId = asString(turn.id) ?? asString(params.turnId);
          if (notifTurnId && notifTurnId !== turnId) continue;

          const status = asString(turn.status);
          if (status === 'interrupted' || status === 'cancelled') {
            this.aborted = true;
          } else if (status === 'failed') {
            const errObj = isObject(turn.error) ? turn.error : undefined;
            const errMsg = asString(errObj?.message) ?? `${this.preset.label} turn failed`;
            if (!fatalError) {
              const classified = classifyAppServerError(errMsg);
              fatalError = {
                message: errMsg,
                code: classified.code,
                recoverable: classified.recoverable,
              };
              yield { type: 'error', ...fatalError };
            }
          }
          break;
        }
      }

      // Synthesize `tool_end` for any open tools left unclosed when `turn/completed`
      // arrives early (e.g. during Codex `turn/steer` or `turn/interrupt`).
      for (const toolUseId of openToolIds) {
        yield { type: 'tool_end', toolUseId };
      }
      openToolIds.clear();

      const finalUsage = turnUsage ?? this.lastUsageByTurn.get(turnId);
      if (finalUsage) {
        yield { type: 'usage', ...finalUsage };
      }

      const wasAborted = this.aborted || signal.aborted;
      if (wasAborted && this.child?.pid && !isProcessExited(this.child)) {
        // Codex app-server emits `turn/completed (interrupted)` immediately while detached
        // PTY commandExecution shells may still be alive; reap those tool trees while keeping
        // the warm app-server and its internal helpers alive.
        await reapAppServerToolChildren(this.child.pid, {
          excludePids: baselineChildPids,
        });
      }
      return {
        finalText: (isolatedCodex ? [...replyItems.values()].filter(Boolean).join('\n\n') : finalText).trim(),
        providerSessionId: this.threadId ?? activeThreadId,
        usage: finalUsage,
        aborted: wasAborted,
        ...(fatalError && !wasAborted ? { error: fatalError } : {}),
      };
    } catch (err) {
      for (const toolUseId of openToolIds) {
        yield { type: 'tool_end', toolUseId };
      }
      openToolIds.clear();

      const wasAborted = this.aborted || signal.aborted;
      if (wasAborted) {
        return {
          finalText: (isolatedCodex ? [...replyItems.values()].filter(Boolean).join('\n\n') : finalText).trim(),
          providerSessionId: this.threadId ?? input.providerSessionId,
          usage: turnUsage,
          aborted: true,
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      const classified = classifyAppServerError(message);
      fatalError = {
        message,
        code: classified.code,
        recoverable: classified.recoverable,
      };
      yield { type: 'error', ...fatalError };
      return {
        finalText: (isolatedCodex ? [...replyItems.values()].filter(Boolean).join('\n\n') : finalText).trim(),
        providerSessionId: this.threadId ?? input.providerSessionId,
        usage: turnUsage,
        aborted: false,
        error: fatalError,
      };
    } finally {
      this.recordIsolatedTurn = undefined;
      signal.removeEventListener('abort', onSignalAbort);
      this.clearAbortEscalation();
      if (this.activeTurnId) {
        this.lastUsageByTurn.delete(this.activeTurnId);
      }
      this.activeTurnId = null;
      this.inFlightTurnSetup = false;
      this.turnStartedId = null;
      this.resolveTurnStartedWaiters(null);
      // Publish that the turn is finished before waiting on a late interrupt reply.
      if (this.abortPromise) await this.abortPromise;
      if (this.isAlive()) {
        this.scheduleIdleReaper();
      }
    }
  }
}
