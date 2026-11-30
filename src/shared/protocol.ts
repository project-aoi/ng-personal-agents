// Shared protocol contracts between ng-personal-agents server and WebUI.
// Pure TypeScript types & constants — zero Node or DOM imports.

export type RunnerId = 'claude' | 'codex' | 'agy' | 'traex';
export const RUNNER_IDS: readonly RunnerId[] = ['claude', 'codex', 'agy', 'traex'] as const;

export type ChannelId = 'feishu' | 'telegram' | 'qq' | 'wechat';
export const CHANNEL_IDS: readonly ChannelId[] = ['feishu', 'telegram', 'qq', 'wechat'] as const;

export type MessageSource = 'web' | 'cron' | ChannelId;
export type MessageRole = 'user' | 'assistant' | 'system';
export type MessageStatus = 'queued' | 'running' | 'steered' | 'done' | 'interrupted' | 'error';

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type BackendVariant = 'standard' | 'max';

export type TtsVoiceMode = 'off' | 'auto' | 'always';
export type TtsModel = 'gemini-3.8-flash-tts' | 'gemini-3.8-flash-lite-tts';
export type TtsEndpointMode = 'gemini-api' | 'vertex-ai';

export interface TtsVoiceOverride {
  model?: TtsModel;
  voice?: string;
  languageCode?: string | null;
  style?: string | null;
  seed?: number | null;
}

export interface AudioAttachmentMeta {
  durationMs: number;
  waveform: number[];
  transcript?: string;
  origin: 'tts' | 'upload' | 'inbound';
  tts?: {
    provider: 'google-gemini';
    model: TtsModel;
    voice: string;
    languageCode?: string;
    contentHash?: string;
  };
}

export interface TtsVoicePresetDto {
  id: string;
  label: string;
  description: string;
  model: TtsModel;
  voice: string;
  languageCode: string | null;
  style: string;
  seed: number;
  isDefault?: boolean;
}

export interface TtsVoiceDto {
  name: string;
  displayName?: string;
  languageCodes?: string[];
  regionCode?: string;
  gender?: string;
  accent?: string;
  description?: string;
}

export interface TtsSummaryDto {
  enabled: boolean;
  configured: boolean;
  provider: 'google-gemini';
  model: TtsModel;
  voice: string;
  defaultMode: TtsVoiceMode;
  ffmpegAvailable: boolean;
}

export interface TtsGoogleConfigDto {
  endpointMode: TtsEndpointMode;
  baseUrl?: string;
  proxyUrl?: string;
  model: TtsModel;
  fallbackToLiteOn429: boolean;
  voice: string;
  languageCode?: string;
  style?: string;
  seed?: number;
}

interface TtsLimitsDto {
  defaultMode: TtsVoiceMode;
  autoReplyInboundVoice: boolean;
  maxCharsPerTurn: number;
  segmentTargetChars: number;
  maxConcurrentJobs: number;
  maxCliGeneratesPerTurn: number;
  maxCliSendsPerTurn: number;
  ffmpegPath?: string;
}

export interface TtsConfigDto extends TtsLimitsDto, TtsSummaryDto {
  google: TtsGoogleConfigDto & { hasApiKey: boolean; apiKeyMasked: string | null };
  ffprobeAvailable: boolean;
  presets: TtsVoicePresetDto[];
}

type TtsGoogleConfigPatch = {
  [K in keyof TtsGoogleConfigDto]?: TtsGoogleConfigDto[K] | (undefined extends TtsGoogleConfigDto[K] ? null : never);
};

export interface TtsConfigUpdateDto extends Partial<Omit<TtsLimitsDto, 'ffmpegPath'>> {
  enabled?: boolean;
  ffmpegPath?: string | null;
  google?: TtsGoogleConfigPatch & { apiKey?: string; clearApiKey?: boolean };
}

export interface TtsTestRequestDto {
  text: string;
  /** Overrides for this audition only; never persisted. */
  config?: TtsConfigUpdateDto;
}

export interface TtsTestResultDto {
  mimeType: 'audio/mpeg';
  audioBase64: string;
  audio: AudioAttachmentMeta;
  sizeBytes: number;
}

export interface TtsMessageResultDto {
  message: MessageDto;
  attachment: AttachmentMeta;
  cached: boolean;
}

export type MessageVoiceState =
  | { status: 'synthesizing' | 'ready' }
  | { status: 'error'; error: string };

export interface AttachmentMeta {
  id: string;
  name: string;
  /** Absolute or session-scoped file path on disk */
  path: string;
  /** Server-relative URL (`/api/attachments/...`) for WebUI display */
  url: string;
  mimeType: string;
  sizeBytes: number;
  isImage: boolean;
  kind?: 'image' | 'audio' | 'file';
  audio?: AudioAttachmentMeta;
}

export interface ToolTraceStep {
  toolUseId: string;
  toolName: string;
  inputSummary?: string;
  input?: Record<string, unknown>;
  outputSummary?: string;
  isError?: boolean;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  parentToolUseId?: string;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  thinkingTokens?: number;
  costUsd?: number;
  durationMs?: number;
}

export interface TurnTrace {
  runner: RunnerId;
  model?: string;
  modelProvider?: string;
  effort?: string;
  thinkingText?: string;
  tools: ToolTraceStep[];
  usage?: TurnUsage;
  error?: string;
}

export type StreamEvent =
  | { type: 'init'; providerSessionId?: string; model?: string }
  | { type: 'text_delta'; text: string; parentToolUseId?: string }
  | { type: 'thinking_delta'; text: string; parentToolUseId?: string }
  | {
      type: 'tool_start';
      toolUseId: string;
      toolName: string;
      input?: Record<string, unknown>;
      inputSummary?: string;
      parentToolUseId?: string;
    }
  | {
      type: 'tool_progress';
      toolUseId: string;
      toolName: string;
      elapsedSeconds?: number;
      summary?: string;
      parentToolUseId?: string;
    }
  | {
      type: 'tool_end';
      toolUseId: string;
      outputSummary?: string;
      isError?: boolean;
      parentToolUseId?: string;
    }
  | {
      type: 'todo_update';
      todos: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' }>;
    }
  | ({ type: 'usage' } & TurnUsage)
  | {
      type: 'status';
      phase: 'retrying' | 'compacting' | 'compacted' | 'session_reset' | 'info';
      message: string;
      willRetry?: boolean;
    }
  | {
      type: 'error';
      message: string;
      code: 'context_overflow' | 'session_resume_failed' | 'auth_failed' | 'timeout' | 'process_error';
      recoverable: boolean;
    };

export interface RunnerSessionEntry {
  sessionId: string;
  lastMsgSeq: number;
  agentsMdHash?: string;
  systemHintHash?: string;
}

export interface LinkedChannelSummary {
  bindingKey: string;
  channel: ChannelId;
  chatId: string;
  chatType: 'dm' | 'group';
  chatName?: string;
  requireMention: boolean;
  conversationMode: 'chat' | 'thread';
  replyPolicy: 'origin' | 'mirror';
  enabled: boolean;
}

export interface SessionDto {
  id: string;
  title: string;
  cwd: string;
  runner: RunnerId;
  model?: string;
  modelProvider?: string;
  effort?: string;
  backendVariant?: BackendVariant;
  voiceMode?: TtsVoiceMode;
  voiceOverride?: TtsVoiceOverride;
  transcriptRelPath: string;
  pinned: boolean;
  archived: boolean;
  turnCount: number;
  lastMessagePreview?: string;
  isRunning: boolean;
  activeTurnId?: string;
  linkedChannels: LinkedChannelSummary[];
  createdAt: number;
  updatedAt: number;
}

export interface MessageDto {
  seq: number;
  id: string;
  sessionId: string;
  turnId?: string;
  role: MessageRole;
  status: MessageStatus;
  sourceChannel: MessageSource;
  sourceChatId?: string;
  senderName?: string;
  content: string;
  attachments: AttachmentMeta[];
  trace?: TurnTrace;
  createdAt: number;
}

export interface ActiveTurnSnapshot {
  turnId: string;
  sessionId: string;
  runner: RunnerId;
  model?: string;
  modelProvider?: string;
  effort?: string;
  sourceChannel: MessageSource;
  startedAt: number;
  status: string;
  thinkingText: string;
  partialText: string;
  tools: ToolTraceStep[];
  usage?: TurnUsage;
  /** EventBus sequence watermark when this snapshot was captured */
  eventSeq: number;
}

export interface SessionHistoryResponse {
  session: SessionDto;
  messages: MessageDto[];
  hasMore: boolean;
  activeTurn: ActiveTurnSnapshot | null;
  queuedMessages: MessageDto[];
  synthesizingMessageIds?: string[];
  eventSeq: number;
}

export interface RunnerCapabilities {
  midTurnSteer: boolean;
  toolStreaming: 'fine' | 'coarse';
  thinkingStreaming: boolean;
  usage: 'exact' | 'approx';
  supportedEfforts: string[];
  supportsBackendVariant?: boolean;
}

export interface RunnerModelDto {
  id: string;
  label: string;
  description?: string;
  modelProvider?: string;
  supportedEfforts?: string[];
  backendVariants?: Array<{
    id: BackendVariant;
    label: string;
    contextWindow?: number;
  }>;
}

export interface RunnerHealthDto {
  available: boolean;
  binaryPath?: string;
  version?: string;
  authenticated: boolean;
  authSummary?: string;
  error?: string;
  checkedAt: number;
}

export interface RunnerInfoDto {
  id: RunnerId;
  label: string;
  capabilities: RunnerCapabilities;
  health: RunnerHealthDto;
  models: RunnerModelDto[];
}

export interface IMChannelCapabilities {
  markdown: 'card2' | 'html' | 'plain';
  maxTextLength: number;
  typing: boolean;
  threads: boolean;
  images: boolean;
  files: boolean;
  voice?: boolean;
  cards: boolean;
  liveStream: boolean;
  liveProgress: boolean;
  requiresPairing: boolean;
}

export type ChannelConnectionState =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'expired'
  | 'error';

export interface ChannelStatusDto {
  channel: ChannelId;
  label: string;
  enabled: boolean;
  state: ChannelConnectionState;
  statusText?: string;
  lastError?: string;
  hasCredentials: boolean;
  maskedConfig: Record<string, unknown>;
  capabilities: IMChannelCapabilities;
}

export interface PairingRequestDto {
  code: string;
  channel: ChannelId;
  chatId: string;
  chatType: 'dm' | 'group';
  senderId?: string;
  senderName?: string;
  chatName?: string;
  createdAt: number;
  expiresAt: number;
}

export interface AllowlistEntryDto {
  channel: ChannelId;
  chatId: string;
  chatType: 'dm' | 'group';
  label?: string;
  approvedAt: number;
}

export interface OutboxRecordDto {
  seq: number;
  id: string;
  channel: ChannelId;
  targetKey: string;
  sessionId?: string;
  status: 'pending' | 'sending' | 'sent' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  preview?: string;
  createdAt: number;
  updatedAt: number;
}

export interface CronJobDto {
  id: string;
  name: string;
  sessionId: string;
  allowSilent?: boolean;
  scheduleType: 'cron' | 'once';
  scheduleExpr: string;
  prompt: string;
  notifyBindingKey?: string;
  enabled: boolean;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: string;
  lastError?: string;
  createdAt: number;
}

export interface TranscriptEntryDto {
  sessionId: string;
  title: string;
  relPath: string;
  absPath: string;
  channels: string[];
  turnCount: number;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
  snippet?: string;
  matchLine?: number;
}

export interface TranscriptDetailDto {
  sessionId: string;
  title: string;
  relPath: string;
  absPath: string;
  content: string;
  sizeBytes: number;
  updatedAt: number;
}

export interface AgentsMdDto {
  path: string;
  content: string;
  hash: string;
  sizeBytes: number;
  updatedAt: number;
}

export interface SystemPreferencesDto {
  defaultCwd: string;
  defaultRunner: RunnerId;
  defaultModel?: string;
  defaultEffort?: string;
  maxConcurrentTurns: number;
}

export interface SystemStatusDto {
  version: string;
  serverEpoch: string;
  uptimeSec: number;
  pid: number;
  rssBytes: number;
  host: string;
  port: number;
  dataDir: string;
  transcriptsDir: string;
  agentsMdPath?: string;
  authRequired: boolean;
  authenticated: boolean;
  activeTurns: number;
  outboxPending: number;
  outboxFailed: number;
  preferences: SystemPreferencesDto;
  tts?: TtsSummaryDto;
  channels: ChannelStatusDto[];
  runners: RunnerInfoDto[];
}

export type LiveEvent =
  | {
      type: 'hello';
      serverEpoch: string;
      latestSeq: number;
      runningSessionIds: string[];
      channels: ChannelStatusDto[];
      authRequired: boolean;
    }
  | { type: 'resync_required'; serverEpoch: string; latestSeq: number }
  | { type: 'session_upsert'; session: SessionDto }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'message_created'; sessionId: string; message: MessageDto }
  | { type: 'message_updated'; sessionId: string; message: MessageDto }
  | ({ type: 'message_voice_state'; sessionId: string; messageId: string } & MessageVoiceState)
  | { type: 'tts_config_updated'; summary: TtsSummaryDto }
  | { type: 'turn_started'; sessionId: string; turn: ActiveTurnSnapshot }
  | {
      type: 'turn_delta';
      sessionId: string;
      turnId: string;
      textDelta?: string;
      thinkingDelta?: string;
    }
  | { type: 'turn_tool'; sessionId: string; turnId: string; step: ToolTraceStep }
  | {
      type: 'turn_status';
      sessionId: string;
      turnId: string;
      status: string;
      usage?: TurnUsage;
    }
  | {
      type: 'turn_completed';
      sessionId: string;
      turnId: string;
      status: 'done' | 'interrupted' | 'error';
      message?: MessageDto;
      error?: string;
    }
  | { type: 'channel_status'; status: ChannelStatusDto }
  | {
      type: 'wechat_qr';
      state: 'qrcode' | 'scanned' | 'confirmed' | 'expired' | 'error';
      qrDataUrl?: string;
      qrUrl?: string;
      message?: string;
    }
  | {
      type: 'pairing_updated';
      pending: PairingRequestDto[];
      allowlist: AllowlistEntryDto[];
    }
  | { type: 'outbox_updated'; pending: number; failed: number }
  | { type: 'agents_md_updated'; agentsMd: AgentsMdDto };

export interface SequencedLiveEvent {
  seq: number;
  timestamp: number;
  event: LiveEvent;
}
