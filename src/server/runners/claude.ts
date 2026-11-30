import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  RunnerHandle,
  RunnerHandleFingerprint,
  RunnerRuntimeOptions,
  TurnInput,
  TurnResult,
} from './types.js';
import {
  AsyncQueue,
  attachProcessExitGuard,
  createNdjsonSplitter,
  dedupeDirectories,
  detectCliVersion,
  execCommand,
  formatAttachmentsForPrompt,
  isRootUser,
  probeKeychainEntry,
  spawnDetached,
  summarizeToolInput,
  terminateProcessTree,
  truncateText,
} from './process.js';

const CLAUDE_CAPABILITIES: RunnerCapabilities = {
  midTurnSteer: true,
  toolStreaming: 'fine',
  thinkingStreaming: true,
  usage: 'exact',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  supportsBackendVariant: false,
};

const CLAUDE_MODELS: RunnerModelDto[] = [
  {
    id: 'opus',
    label: 'Claude Opus',
    description: 'Most capable Claude model alias',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'sonnet',
    label: 'Claude Sonnet',
    description: 'Balanced speed and reasoning alias',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    id: 'haiku',
    label: 'Claude Haiku',
    description: 'Fast lightweight Claude alias',
    supportedEfforts: ['low', 'medium', 'high'],
  },
];

type ErrorCode = NonNullable<TurnResult['error']>['code'];

function classifyClaudeError(message: string): { code: ErrorCode; recoverable: boolean } {
  if (
    /No conversation found with session ID|conversation.*not found|session.*not found|invalid.*resume/i.test(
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
    /not logged in|authentication failed|invalid api key|unauthorized|oauth.*expired|please run `claude/i.test(
      message,
    )
  ) {
    return { code: 'auth_failed', recoverable: false };
  }
  return { code: 'process_error', recoverable: false };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseClaudeUsage(event: Record<string, unknown>): TurnUsage | undefined {
  const usage = isObject(event.usage) ? event.usage : undefined;
  if (!usage) return undefined;
  return {
    inputTokens: asNumber(usage.input_tokens),
    outputTokens: asNumber(usage.output_tokens),
    cacheReadTokens: asNumber(usage.cache_read_input_tokens),
    cacheCreationTokens: asNumber(usage.cache_creation_input_tokens),
    ...(typeof event.total_cost_usd === 'number' && Number.isFinite(event.total_cost_usd)
      ? { costUsd: event.total_cost_usd }
      : {}),
    ...(typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms)
      ? { durationMs: event.duration_ms }
      : {}),
  };
}

function extractToolResultSummary(content: unknown): string | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed ? truncateText(trimmed, 300) : undefined;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isObject(block) && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    const joined = parts.join('\n').trim();
    return joined ? truncateText(joined, 300) : undefined;
  }
  return undefined;
}

function checkClaudeCredentialsFallback(env: NodeJS.ProcessEnv): {
  authenticated: boolean;
  authSummary?: string;
} {
  for (const key of [
    'ANTHROPIC_API_KEY',
    'CLAUDE_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ]) {
    if (env[key]?.trim()) {
      return { authenticated: true, authSummary: `env:${key}` };
    }
  }

  const credPath = path.join(env.HOME || os.homedir(), '.claude', '.credentials.json');
  try {
    if (fs.existsSync(credPath)) {
      const parsed = JSON.parse(fs.readFileSync(credPath, 'utf8')) as unknown;
      if (
        isObject(parsed) &&
        isObject(parsed.claudeAiOauth) &&
        asString(parsed.claudeAiOauth.accessToken) &&
        asString(parsed.claudeAiOauth.refreshToken)
      ) {
        return { authenticated: true, authSummary: 'OAuth credentials file' };
      }
    }
  } catch {
    // Ignore malformed credentials file.
  }

  if (probeKeychainEntry('Claude Code-credentials')) {
    return { authenticated: true, authSummary: 'macOS Keychain' };
  }

  return { authenticated: false };
}

class ClaudeSessionHandle implements RunnerHandle {
  private _fingerprint: RunnerHandleFingerprint;
  private readonly command: string;
  private readonly onDispose: (handle: RunnerHandle) => void;
  private activeProcess: ChildProcessWithoutNullStreams | null = null;
  private stdinChain: Promise<void> = Promise.resolve();
  private stdinEnding = false;
  private aborted = false;
  private abortPromise: Promise<void> | null = null;
  private writtenUserMessages = 0;
  private replayedUserMessages = 0;
  private sawAnyUserReplay = false;
  private pendingResultEndCheck = false;

  constructor(command: string, onDispose: (handle: RunnerHandle) => void) {
    this.command = command;
    this.onDispose = onDispose;
    this._fingerprint = { runner: 'claude', cwd: '' };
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

  private allWrittenMessagesReplayed(): boolean {
    return (
      this.replayedUserMessages >= this.writtenUserMessages ||
      (!this.sawAnyUserReplay && this.writtenUserMessages <= 1)
    );
  }

  private writeStdinLine(line: string): Promise<boolean> {
    const proc = this.activeProcess;
    if (
      !proc ||
      proc.killed ||
      this.stdinEnding ||
      !proc.stdin.writable ||
      proc.stdin.destroyed
    ) {
      return Promise.resolve(false);
    }

    let resolveWrite: (ok: boolean) => void = () => {};
    const done = new Promise<boolean>((resolve) => {
      resolveWrite = resolve;
    });

    this.stdinChain = this.stdinChain
      .catch(() => {})
      .then(
        () =>
          new Promise<void>((resolve) => {
            if (
              this.activeProcess !== proc ||
              proc.killed ||
              this.stdinEnding ||
              !proc.stdin.writable ||
              proc.stdin.destroyed
            ) {
              resolveWrite(false);
              resolve();
              return;
            }
            proc.stdin.write(line, (err) => {
              resolveWrite(!err);
              resolve();
            });
          }),
      );

    return done;
  }

  private endStdin(): Promise<void> {
    const proc = this.activeProcess;
    if (!proc || this.stdinEnding) return this.stdinChain;
    this.stdinEnding = true;
    this.stdinChain = this.stdinChain
      .catch(() => {})
      .then(
        () =>
          new Promise<void>((resolve) => {
            if (
              this.activeProcess !== proc ||
              proc.stdin.destroyed ||
              !proc.stdin.writable
            ) {
              resolve();
              return;
            }
            proc.stdin.end(() => resolve());
          }),
      );
    return this.stdinChain;
  }

  async steer(
    prompt: string,
    attachments?: AttachmentMeta[],
  ): Promise<{ accepted: boolean; reason?: string }> {
    if (!this.isAlive() || this.stdinEnding || this.aborted) {
      return {
        accepted: false,
        reason: 'Claude CLI stdin unavailable (no active turn or turn closing)',
      };
    }
    const content = formatAttachmentsForPrompt(prompt, attachments);
    const line = `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content },
    })}\n`;
    // Reserve slot synchronously so a racing `result` event before the write callback
    // cannot prematurely close stdin before this steer message is replayed.
    this.writtenUserMessages += 1;
    const ok = await this.writeStdinLine(line);
    if (!ok) {
      this.writtenUserMessages = Math.max(0, this.writtenUserMessages - 1);
      if (this.pendingResultEndCheck && this.allWrittenMessagesReplayed()) {
        this.pendingResultEndCheck = false;
        void this.endStdin();
      }
      return {
        accepted: false,
        reason: 'Claude CLI stdin closed before write completed',
      };
    }
    return { accepted: true };
  }

  abort(): Promise<void> {
    this.aborted = true;
    const proc = this.activeProcess;
    if (!proc) return Promise.resolve();
    if (!this.abortPromise) {
      const p = terminateProcessTree(proc, {
        firstSignal: 'SIGINT',
        sigtermAfterMs: 1_500,
        sigkillAfterMs: 2_000,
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

  discardIsolatedTurn(input: TurnInput, forkId?: string): void {
    if (!forkId || forkId === input.providerSessionId || !/^[a-zA-Z0-9_-]+$/.test(forkId)) return;
    const home = input.env?.HOME || process.env.HOME || os.homedir();
    const projects = path.join(input.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects');
    try {
      // Claude may hash long project names. Match the unique session ID, not a derived cwd slug.
      for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(projects, entry.name);
        const transcript = path.join(dir, forkId + '.jsonl');
        if (!fs.lstatSync(transcript, { throwIfNoEntry: false })?.isFile()) continue;
        fs.unlinkSync(transcript);
        fs.rmSync(path.join(dir, forkId), { recursive: true, force: true });
        break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[ngpa] Could not discard Claude fork:', error);
    }
  }

  async *runTurn(
    input: TurnInput,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent, TurnResult, void> {
    this._fingerprint = { runner: 'claude', cwd: input.cwd };
    this.aborted = signal.aborted;
    this.abortPromise = null;
    this.stdinChain = Promise.resolve();
    this.stdinEnding = false;
    this.writtenUserMessages = 0;
    this.replayedUserMessages = 0;
    this.sawAnyUserReplay = false;
    this.pendingResultEndCheck = false;

    if (signal.aborted) {
      return {
        finalText: '',
        providerSessionId: input.providerSessionId,
        aborted: true,
      };
    }

    const args = [
      '-p',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-mode',
      'bypassPermissions',
      '--allow-dangerously-skip-permissions',
      '--disable-slash-commands',
    ];

    if (input.systemPrompt?.trim()) {
      args.push('--append-system-prompt', input.systemPrompt.trim());
    }
    if (input.providerSessionId) {
      args.push('--resume', input.providerSessionId);
      if (input.isolated) args.push('--fork-session');
    }
    if (input.model) {
      args.push('--model', input.model);
    }
    if (input.effort) {
      args.push('--effort', input.effort);
    }
    for (const dir of dedupeDirectories(input.addDirs)) {
      args.push('--add-dir', dir);
    }

    const envOverrides: Record<string, string | undefined> = {
      ...input.env,
      ENABLE_CLAUDEAI_MCP_SERVERS: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? 'false',
    };
    if (isRootUser()) {
      envOverrides.IS_SANDBOX = '1';
    }

    const proc = spawnDetached(this.command, args, {
      cwd: input.cwd,
      env: envOverrides,
    });
    this.activeProcess = proc;

    const queue = new AsyncQueue<StreamEvent>();
    let providerSessionId = input.providerSessionId;
    let emittedInit = false;
    let accumulatedText = '';
    let needsBlockSeparator = false;
    let sawStreamTextBlock = false;
    let sawStreamTextInSubTurn = false;
    let turnUsage: TurnUsage | undefined;
    let turnError: TurnResult['error'] | undefined;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let stderrTail = '';
    let spawnErrorMessage: string | undefined;

    // Active tool tracking for clean tool_start / tool_end / TodoWrite parsing.
    // Keep a set so parallel tool_use blocks within the same assistant message
    // do not prematurely close each other before their real tool_result arrives.
    const activeTopLevelToolIds = new Set<string>();
    const openToolIds = new Set<string>();
    const taskToolIds = new Set<string>();
    const endedToolIds = new Set<string>();
    const pendingToolBlocks = new Map<
      number,
      { toolUseId: string; toolName: string; inputJson: string; parentToolUseId?: string }
    >();

    const emitToolEnd = (
      toolUseId: string,
      opts?: { outputSummary?: string; isError?: boolean; parentToolUseId?: string },
    ): void => {
      if (endedToolIds.has(toolUseId)) return;
      endedToolIds.add(toolUseId);
      activeTopLevelToolIds.delete(toolUseId);
      openToolIds.delete(toolUseId);
      queue.push({
        type: 'tool_end',
        toolUseId,
        ...(opts?.outputSummary ? { outputSummary: opts.outputSummary } : {}),
        ...(opts?.isError ? { isError: true } : {}),
        ...(opts?.parentToolUseId ? { parentToolUseId: opts.parentToolUseId } : {}),
      });
    };

    const maybeEmitInit = (raw: Record<string, unknown>): void => {
      const sid = asString(raw.session_id);
      const model = asString(raw.model);
      if (sid && (!emittedInit || sid !== providerSessionId)) {
        providerSessionId = sid;
        emittedInit = true;
        queue.push({
          type: 'init',
          providerSessionId: sid,
          ...(model ? { model } : {}),
        });
      }
    };

    const recordError = (message: string): void => {
      if (turnError) return;
      const classified = classifyClaudeError(message);
      turnError = {
        message,
        code: classified.code,
        recoverable: classified.recoverable,
      };
      queue.push({
        type: 'error',
        message,
        code: classified.code,
        recoverable: classified.recoverable,
      });
    };

    const handleJsonLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let raw: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!isObject(parsed)) return;
        raw = parsed;
      } catch {
        // Ignore stray non-JSON diagnostic lines rather than aborting turn.
        return;
      }

      maybeEmitInit(raw);
      const type = asString(raw.type);

      if (type === 'stream_event') {
        const parentToolUseId = asString(raw.parent_tool_use_id);
        const event = isObject(raw.event) ? raw.event : undefined;
        if (!event) return;
        const evtType = asString(event.type);

        if (evtType === 'message_start') {
          if (!parentToolUseId) {
            for (const id of [...activeTopLevelToolIds]) {
              if (!taskToolIds.has(id)) {
                emitToolEnd(id);
              }
            }
          }
          return;
        }

        if (evtType === 'content_block_start') {
          const block = isObject(event.content_block) ? event.content_block : undefined;
          const blockIndex = typeof event.index === 'number' ? event.index : undefined;
          if (!block) return;
          const blockType = asString(block.type);

          if (blockType === 'tool_use') {
            const toolUseId = asString(block.id) ?? `claude-tool-${blockIndex ?? Date.now()}`;
            const toolName = asString(block.name) ?? 'Tool';

            openToolIds.add(toolUseId);
            if (!parentToolUseId) {
              activeTopLevelToolIds.add(toolUseId);
            }
            if (toolName === 'Task' || toolName === 'Agent') {
              taskToolIds.add(toolUseId);
            }
            if (accumulatedText.length > 0 && !parentToolUseId) {
              needsBlockSeparator = true;
            }

            const inputObj = isObject(block.input) ? block.input : undefined;
            queue.push({
              type: 'tool_start',
              toolUseId,
              toolName,
              ...(inputObj && Object.keys(inputObj).length > 0 ? { input: inputObj } : {}),
              ...(summarizeToolInput(inputObj)
                ? { inputSummary: summarizeToolInput(inputObj) }
                : {}),
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });

            if (blockIndex !== undefined) {
              pendingToolBlocks.set(blockIndex, {
                toolUseId,
                toolName,
                inputJson: '',
                parentToolUseId,
              });
            }
          } else if (blockType === 'text') {
            if (!parentToolUseId) {
              for (const id of [...activeTopLevelToolIds]) {
                if (!taskToolIds.has(id)) {
                  emitToolEnd(id);
                }
              }
              if (sawStreamTextBlock && accumulatedText.length > 0) {
                needsBlockSeparator = true;
              }
              sawStreamTextBlock = true;
            }
          }
          return;
        }

        if (evtType === 'content_block_delta') {
          const delta = isObject(event.delta) ? event.delta : undefined;
          if (!delta) return;
          const deltaType = asString(delta.type);

          if (deltaType === 'text_delta') {
            const chunkText = typeof delta.text === 'string' ? delta.text : '';
            if (!chunkText) return;
            let emitted = chunkText;
            if (!parentToolUseId) {
              if (needsBlockSeparator && !accumulatedText.endsWith('\n\n') && !chunkText.startsWith('\n')) {
                emitted = `\n\n${chunkText}`;
              }
              needsBlockSeparator = false;
              sawStreamTextInSubTurn = true;
              accumulatedText += emitted;
            }
            queue.push({
              type: 'text_delta',
              text: emitted,
              ...(parentToolUseId ? { parentToolUseId } : {}),
            });
          } else if (deltaType === 'thinking_delta') {
            const thinking = typeof delta.thinking === 'string' ? delta.thinking : '';
            if (thinking) {
              queue.push({
                type: 'thinking_delta',
                text: thinking,
                ...(parentToolUseId ? { parentToolUseId } : {}),
              });
            }
          } else if (deltaType === 'input_json_delta') {
            const partial = typeof delta.partial_json === 'string' ? delta.partial_json : '';
            const blockIndex = typeof event.index === 'number' ? event.index : undefined;
            if (partial && blockIndex !== undefined) {
              const pending = pendingToolBlocks.get(blockIndex);
              if (pending) {
                pending.inputJson += partial;
              }
            }
          }
          return;
        }

        if (evtType === 'content_block_stop') {
          const blockIndex = typeof event.index === 'number' ? event.index : undefined;
          if (blockIndex === undefined) return;
          const pending = pendingToolBlocks.get(blockIndex);
          if (!pending) return;
          pendingToolBlocks.delete(blockIndex);

          if (pending.inputJson.trim()) {
            try {
              const parsedInput = JSON.parse(pending.inputJson) as unknown;
              if (pending.toolName === 'TodoWrite' && isObject(parsedInput) && Array.isArray(parsedInput.todos)) {
                const todos = parsedInput.todos
                  .filter(isObject)
                  .map((item, idx) => {
                    const status: 'pending' | 'in_progress' | 'completed' =
                      item.status === 'completed'
                        ? 'completed'
                        : item.status === 'in_progress'
                          ? 'in_progress'
                          : 'pending';
                    return {
                      id: asString(item.id) ?? `todo-${idx}`,
                      content: asString(item.content) ?? '',
                      status,
                    };
                  })
                  .filter((item) => item.content.length > 0);
                if (todos.length > 0) {
                  queue.push({ type: 'todo_update', todos });
                }
              } else {
                const summary = summarizeToolInput(parsedInput);
                if (summary) {
                  queue.push({
                    type: 'tool_progress',
                    toolUseId: pending.toolUseId,
                    toolName: pending.toolName,
                    summary,
                    ...(pending.parentToolUseId
                      ? { parentToolUseId: pending.parentToolUseId }
                      : {}),
                  });
                }
              }
            } catch {
              // Ignore incomplete/unparseable partial JSON.
            }
          }
        }
        return;
      }

      if (type === 'tool_progress') {
        const toolUseId = asString(raw.tool_use_id);
        const toolName = asString(raw.tool_name) ?? 'Tool';
        if (toolUseId) {
          queue.push({
            type: 'tool_progress',
            toolUseId,
            toolName,
            ...(typeof raw.elapsed_time_seconds === 'number'
              ? { elapsedSeconds: raw.elapsed_time_seconds }
              : {}),
            ...(asString(raw.parent_tool_use_id)
              ? { parentToolUseId: asString(raw.parent_tool_use_id) }
              : {}),
          });
        }
        return;
      }

      if (type === 'tool_use_summary') {
        const ids = Array.isArray(raw.preceding_tool_use_ids)
          ? raw.preceding_tool_use_ids.filter((id): id is string => typeof id === 'string')
          : [];
        for (const id of ids) {
          taskToolIds.delete(id);
          emitToolEnd(id);
        }
        return;
      }

      if (type === 'user') {
        if (raw.isReplay === true) {
          this.replayedUserMessages += 1;
          this.sawAnyUserReplay = true;
        }
        const parentToolUseId = asString(raw.parent_tool_use_id);
        const msg = isObject(raw.message) ? raw.message : undefined;
        const content = msg?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!isObject(block) || block.type !== 'tool_result') continue;
            const toolUseId = asString(block.tool_use_id);
            if (!toolUseId) continue;
            emitToolEnd(toolUseId, {
              outputSummary: extractToolResultSummary(block.content),
              isError: block.is_error === true,
              parentToolUseId,
            });
          }
        }
        return;
      }

      if (type === 'assistant') {
        // NEVER emit top-level assistant text here — `--include-partial-messages`
        // already streamed text via `stream_event` deltas, so emitting again would
        // duplicate every reply 2x. Only harvest TodoWrite fallback if needed.
        const msg = isObject(raw.message) ? raw.message : undefined;
        const content = msg?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (!isObject(block) || block.type !== 'tool_use') continue;
            if (block.name === 'TodoWrite' && isObject(block.input) && Array.isArray(block.input.todos)) {
              const todos = block.input.todos
                .filter(isObject)
                .map((item, idx) => {
                  const status: 'pending' | 'in_progress' | 'completed' =
                    item.status === 'completed'
                      ? 'completed'
                      : item.status === 'in_progress'
                        ? 'in_progress'
                        : 'pending';
                  return {
                    id: asString(item.id) ?? `todo-${idx}`,
                    content: asString(item.content) ?? '',
                    status,
                  };
                })
                .filter((item) => item.content.length > 0);
              if (todos.length > 0) {
                queue.push({ type: 'todo_update', todos });
              }
            }
          }
        }
        return;
      }

      if (type === 'system') {
        const subtype = asString(raw.subtype);
        if (subtype === 'compact_boundary') {
          queue.push({
            type: 'status',
            phase: 'compacted',
            message: 'Conversation context compacted',
          });
        } else if (subtype === 'api_retry') {
          const attempt = asNumber(raw.attempt);
          const maxRetries = asNumber(raw.max_retries);
          queue.push({
            type: 'status',
            phase: 'retrying',
            message: `Claude API retrying (${attempt}/${maxRetries})`,
            willRetry: true,
          });
        } else if (subtype === 'status') {
          const statusObj = isObject(raw.status) ? raw.status : undefined;
          const statusMsg = asString(statusObj?.type) || asString(raw.status);
          if (statusMsg) {
            queue.push({ type: 'status', phase: 'info', message: statusMsg });
          }
        }
        return;
      }

      if (type === 'result') {
        for (const id of [...activeTopLevelToolIds]) {
          emitToolEnd(id);
        }
        for (const id of [...openToolIds]) {
          emitToolEnd(id);
        }

        const resultText = typeof raw.result === 'string' ? raw.result : '';
        const subtype = asString(raw.subtype);
        const isCliError = raw.is_error === true || !!subtype?.startsWith('error');
        const isAbortedNow = this.aborted || signal.aborted;

        if (isAbortedNow || isCliError || this.allWrittenMessagesReplayed()) {
          this.pendingResultEndCheck = false;
          void this.endStdin();
        } else {
          // A steered user message is still pending replay — keep stdin open for subsequent sub-turns!
          this.pendingResultEndCheck = true;
        }

        if (isCliError) {
          // On user SIGINT, Claude emits `result` with `is_error: true, subtype: "error_during_execution"`;
          // never surface a spurious error during an intentional abort.
          if (!isAbortedNow) {
            recordError(resultText.trim() || `Claude CLI failed (${subtype ?? 'error'})`);
          }
          sawStreamTextInSubTurn = false;
          return;
        }

        if (!isAbortedNow && resultText && classifyClaudeError(resultText).code === 'context_overflow') {
          recordError(resultText);
          void this.endStdin();
          sawStreamTextInSubTurn = false;
          return;
        }

        const usage = parseClaudeUsage(raw);
        if (usage) {
          if (turnUsage) {
            // Per-result token & duration counts sum across steered sub-turns; total_cost_usd is cumulative.
            turnUsage = {
              inputTokens: turnUsage.inputTokens + usage.inputTokens,
              outputTokens: turnUsage.outputTokens + usage.outputTokens,
              cacheReadTokens: turnUsage.cacheReadTokens + usage.cacheReadTokens,
              cacheCreationTokens: turnUsage.cacheCreationTokens + usage.cacheCreationTokens,
              ...(usage.costUsd !== undefined
                ? { costUsd: usage.costUsd }
                : turnUsage.costUsd !== undefined
                  ? { costUsd: turnUsage.costUsd }
                  : {}),
              ...(turnUsage.durationMs !== undefined || usage.durationMs !== undefined
                ? { durationMs: (turnUsage.durationMs ?? 0) + (usage.durationMs ?? 0) }
                : {}),
            };
          } else {
            turnUsage = usage;
          }
          queue.push({ type: 'usage', ...turnUsage });
        }

        if (!sawStreamTextInSubTurn && resultText.trim()) {
          const sep =
            accumulatedText.length > 0 &&
            !accumulatedText.endsWith('\n\n') &&
            !resultText.startsWith('\n')
              ? '\n\n'
              : '';
          const emitted = `${sep}${resultText}`;
          accumulatedText += emitted;
          queue.push({ type: 'text_delta', text: emitted });
        }

        if (accumulatedText.length > 0) {
          needsBlockSeparator = true;
        }
        sawStreamTextInSubTurn = false;
      }
    };

    const splitter = createNdjsonSplitter(handleJsonLine);
    proc.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrTail = `${stderrTail}${text}`.slice(-16 * 1024);
    });

    const disposeExitGuard = attachProcessExitGuard(proc, {
      graceMs: 400,
      onFinalize: (code, sig) => {
        splitter.flush();
        for (const id of [...activeTopLevelToolIds]) {
          emitToolEnd(id);
        }
        for (const id of [...openToolIds]) {
          emitToolEnd(id);
        }
        exitCode = code;
        exitSignal = sig;
        queue.close();
      },
    });

    proc.once('error', (err) => {
      disposeExitGuard();
      spawnErrorMessage = err.message;
      for (const id of [...activeTopLevelToolIds]) {
        emitToolEnd(id);
      }
      for (const id of [...openToolIds]) {
        emitToolEnd(id);
      }
      queue.close();
    });

    const onSignalAbort = (): void => {
      void this.abort();
    };
    signal.addEventListener('abort', onSignalAbort, { once: true });

    // Write initial prompt line and keep stdin open for mid-turn steering.
    const initialContent = formatAttachmentsForPrompt(input.prompt, input.attachments);
    const initialLine = `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: initialContent },
    })}\n`;
    this.writtenUserMessages += 1;
    const wroteInitial = await this.writeStdinLine(initialLine);
    if (!wroteInitial) {
      this.writtenUserMessages = Math.max(0, this.writtenUserMessages - 1);
      if (!this.aborted) {
        recordError('Failed to write initial prompt to Claude CLI stdin');
        void this.abort();
      }
    }

    try {
      while (true) {
        const next = await queue.next();
        if (next.done) break;
        yield next.value;
      }

      const wasAborted =
        this.aborted ||
        signal.aborted ||
        exitSignal === 'SIGINT' ||
        exitSignal === 'SIGTERM' ||
        exitCode === 130 ||
        exitCode === 143;

      if (!wasAborted && !turnError) {
        if (spawnErrorMessage) {
          const classified = classifyClaudeError(spawnErrorMessage);
          turnError = {
            message: spawnErrorMessage,
            code: classified.code,
            recoverable: classified.recoverable,
          };
          yield { type: 'error', ...turnError };
        } else if (exitCode !== null && exitCode !== 0) {
          const detail =
            stderrTail.trim() || `Claude CLI exited with code ${exitCode}`;
          const classified = classifyClaudeError(detail);
          turnError = {
            message: detail,
            code: classified.code,
            recoverable: classified.recoverable,
          };
          yield { type: 'error', ...turnError };
        }
      }

      return {
        finalText: accumulatedText.trim(),
        providerSessionId,
        usage: turnUsage,
        aborted: wasAborted,
        ...(turnError && !wasAborted ? { error: turnError } : {}),
      };
    } finally {
      disposeExitGuard();
      signal.removeEventListener('abort', onSignalAbort);
      if (this.activeProcess === proc) {
        if (proc.exitCode === null && !proc.killed) {
          await terminateProcessTree(proc, {
            firstSignal: 'SIGINT',
            sigtermAfterMs: 1_500,
            sigkillAfterMs: 2_000,
          });
        }
        this.activeProcess = null;
      }
      this.abortPromise = null;
      this.stdinEnding = false;
      this.stdinChain = Promise.resolve();
      this.writtenUserMessages = 0;
      this.replayedUserMessages = 0;
      this.sawAnyUserReplay = false;
      this.pendingResultEndCheck = false;
    }
  }
}

export class ClaudeCliRunner implements AgentRunner {
  readonly id = 'claude' as const;
  readonly label = 'Claude';
  readonly capabilities: RunnerCapabilities = CLAUDE_CAPABILITIES;

  private readonly command: string;
  private readonly activeHandles = new Set<RunnerHandle>();
  private cachedHealth: RunnerHealthDto | null = null;
  private cachedVersion: { binaryPath?: string; version?: string; error?: string } | null = null;

  constructor(options: RunnerRuntimeOptions) {
    this.command =
      options.commandOverrides?.claude?.trim() ||
      process.env.CLAUDE_COMMAND?.trim() ||
      'claude';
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
    let error: string | undefined;

    const authRes = await execCommand(this.command, ['auth', 'status'], {
      timeoutMs: 5_000,
    });
    if (authRes.stdout.trim()) {
      try {
        const parsed = JSON.parse(authRes.stdout.trim()) as unknown;
        if (isObject(parsed) && typeof parsed.loggedIn === 'boolean') {
          authenticated = parsed.loggedIn;
          if (authenticated) {
            const parts = [
              asString(parsed.authMethod),
              asString(parsed.subscriptionType) || asString(parsed.planTier),
              asString(parsed.email),
            ].filter(Boolean);
            authSummary = parts.join(' · ') || 'Authenticated';
          } else {
            error = 'Claude CLI is not logged in (run `claude auth login`)';
          }
        }
      } catch {
        // Fallback below if CLI output is non-JSON.
      }
    }

    if (!authenticated && !error) {
      const fallback = checkClaudeCredentialsFallback(process.env);
      authenticated = fallback.authenticated;
      authSummary = fallback.authSummary;
      if (!authenticated) {
        error = 'Claude CLI authentication not detected (run `claude auth login` or set ANTHROPIC_API_KEY)';
      }
    }

    const health: RunnerHealthDto = {
      available: authenticated,
      binaryPath: versionInfo.binaryPath,
      version: versionInfo.version,
      authenticated,
      ...(authSummary ? { authSummary } : {}),
      ...(error ? { error } : {}),
      checkedAt: Date.now(),
    };
    this.cachedHealth = health;
    return health;
  }

  async listModels(): Promise<RunnerModelDto[]> {
    return CLAUDE_MODELS.map((model) => ({ ...model }));
  }

  createHandle(_sessionId: string): RunnerHandle {
    const handle = new ClaudeSessionHandle(this.command, (h) => {
      this.activeHandles.delete(h);
    });
    this.activeHandles.add(handle);
    return handle;
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.activeHandles].map((h) => h.dispose()));
    this.activeHandles.clear();
  }
}
