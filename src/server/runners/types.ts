import type {
  AttachmentMeta,
  BackendVariant,
  RunnerCapabilities,
  RunnerHealthDto,
  RunnerId,
  RunnerInfoDto,
  RunnerModelDto,
  StreamEvent,
  TurnUsage,
} from '../../shared/protocol.js';

export interface BridgedScheduleRequest {
  /** Relative delay in seconds for a one-shot timer (mutually exclusive with cronExpression). */
  durationSeconds?: number;
  /** Standard 5-field cron expression for a recurring schedule (mutually exclusive with durationSeconds). */
  cronExpression?: string;
  /** Prompt delivered back into the session when the timer fires. */
  prompt: string;
  /** Timestamp (ms) when the runner tool call started. */
  calledAtMs: number;
}

export type PendingRollback =
  | { runner: 'codex'; threadId: string; beforeTurnId: string; cwd: string }
  | { runner: 'agy'; conversationId: string; snapshotDir: string; writerPid?: number };

export interface TurnInput {
  isolated?: boolean;
  /** Persist recovery information before allowing an isolated turn to advance. */
  setPendingRollback?(pending: PendingRollback): void;
  prompt: string;
  /** Static transcript-search system prompt hint (100% prompt-cache safe) */
  systemPrompt?: string;
  /** Native CLI resume identifier (Claude session_id, Codex/TraeX threadId, AGY conversation_id) */
  providerSessionId?: string;
  cwd: string;
  /** Extra readable directories outside `cwd` (e.g., `[transcriptsDir, sessionAttachmentsDir]`) */
  addDirs: string[];
  /** Optional per-session/per-turn environment variables injected into the runner subprocess */
  env?: Record<string, string>;
  attachments?: AttachmentMeta[];
  model?: string;
  /** TraeX provider disambiguation (`trae` | `openai` | custom) */
  modelProvider?: string;
  effort?: string;
  /** TraeX backend variant (`standard` | `max`) */
  backendVariant?: BackendVariant;
}

export interface TurnResult {
  finalText: string;
  providerSessionId?: string;
  /** Set true if the runner silently started a new conversation instead of resuming `providerSessionId` */
  sessionReset?: boolean;
  usage?: TurnUsage;
  aborted: boolean;
  /** Ephemeral runner-internal `schedule` calls intercepted and promoted to host-daemon persistent cron jobs */
  bridgedSchedules?: BridgedScheduleRequest[];
  error?: {
    message: string;
    code: 'context_overflow' | 'session_resume_failed' | 'auth_failed' | 'timeout' | 'process_error';
    recoverable: boolean;
  };
}

export interface RunnerHandleFingerprint {
  runner: RunnerId;
  cwd: string;
  modelProvider?: string;
  backendVariant?: BackendVariant;
}

export interface RunnerHandle {
  readonly fingerprint: RunnerHandleFingerprint;
  runTurn(input: TurnInput, signal: AbortSignal): AsyncGenerator<StreamEvent, TurnResult, void>;
  rollbackIsolatedTurn?(pending: PendingRollback, input: Pick<TurnInput, 'env'>): Promise<void>;
  cleanupRollback?(pending: PendingRollback): void;
  discardIsolatedTurn?(input: TurnInput, providerSessionId?: string): void;
  steer?(prompt: string, attachments?: AttachmentMeta[]): Promise<{ accepted: boolean; reason?: string }>;
  abort(): Promise<void>;
  dispose(): Promise<void>;
  isAlive?(): boolean;
}

export interface RunnerRuntimeOptions {
  /** Directory for static runner files such as `<dataDir>/runtime` */
  runtimeDir: string;
  /** Command override map for testing or custom binary paths */
  commandOverrides?: Partial<Record<RunnerId, string>>;
}

export interface AgentRunner {
  readonly id: RunnerId;
  readonly label: string;
  readonly capabilities: RunnerCapabilities;
  checkHealth(opts?: { force?: boolean }): Promise<RunnerHealthDto>;
  listModels(opts?: { force?: boolean }): Promise<RunnerModelDto[]>;
  /** Optional model/provider normalization hook (e.g. TraeX legacy provider remap) */
  resolveModelSelection?(selection: {
    model?: string;
    modelProvider?: string;
    providerSessionId?: string;
  }): Promise<{
    model?: string;
    modelProvider?: string;
    dropProviderSession?: boolean;
  }>;
  createHandle(sessionId: string): RunnerHandle;
}

export interface RunnerRegistryLike {
  get(id: RunnerId): AgentRunner;
  listAll(opts?: { force?: boolean }): Promise<RunnerInfoDto[]>;
  refresh(id: RunnerId): Promise<RunnerInfoDto>;
  disposeAll(): Promise<void>;
}
