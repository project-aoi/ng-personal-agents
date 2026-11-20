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

export interface TurnInput {
  prompt: string;
  /** Static transcript-search system prompt hint (100% prompt-cache safe) */
  systemPrompt?: string;
  /** Native CLI resume identifier (Claude session_id, Codex/TraeX threadId, AGY conversation_id) */
  providerSessionId?: string;
  cwd: string;
  /** Extra readable directories outside `cwd` (e.g., `[transcriptsDir, sessionAttachmentsDir]`) */
  addDirs: string[];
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
