import type {
  AgentsMdDto,
  AllowlistEntryDto,
  AttachmentMeta,
  BackendVariant,
  ChannelId,
  ChannelStatusDto,
  IMChannelCapabilities,
  LinkedChannelSummary,
  LiveEvent,
  OutboxRecordDto,
  PairingRequestDto,
  RunnerId,
  RunnerInfoDto,
  SessionDto,
  ToolTraceStep,
  TtsVoiceMode,
  TtsVoiceOverride,
  TurnUsage,
} from '../../shared/protocol.js';

export interface OutboundTarget {
  channel: ChannelId;
  chatId: string;
  replyToMessageId?: string;
  /** Timestamp (ms) when the inbound anchor message was received (used for QQ 5-min passive reply window) */
  replyAnchorReceivedAtMs?: number;
  threadId?: string;
  replyInThread?: boolean;
  idempotencyKey?: string;
  /** Voice fallback must never turn into a proactive QQ text push. */
  passiveOnly?: boolean;
  urgentUserIds?: string[];
}

/** Delivery context is resolved by the daemon at send time, never passed through a runner's environment. */
export interface OutboundVoiceInput {
  sessionId: string;
  messageId: string;
  attachment: AttachmentMeta;
  caption?: string;
  sourceChannel: 'web' | 'cron' | ChannelId;
  replyTarget?: OutboundTarget;
  notifyBindingKey?: string;
}

export interface CardActionResponse {
  toast?: { type?: 'info' | 'success' | 'warning' | 'error'; content: string };
  card?: Record<string, unknown>;
}

export interface InboundMediaItem {
  kind: 'image' | 'file' | 'audio' | 'video';
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Lazy downloader enforcing maxBytes inside gateway/adapter */
  download: (maxBytes: number) => Promise<Buffer | null>;
}

export interface InboundEvent {
  kind: 'message' | 'card_action' | 'group_added' | 'group_removed';
  channel: ChannelId;
  chatId: string;
  chatType: 'dm' | 'group';
  chatName?: string;
  externalMessageId?: string;
  senderId?: string;
  senderName?: string;
  text?: string;
  mentions?: Array<{ id?: string; name?: string; isBot?: boolean }>;
  thread?: { threadId?: string; rootId?: string; replyToId?: string };
  media?: InboundMediaItem[];
  hasInboundVoice?: boolean;
  /** Original per-message events when several platform messages (e.g. an album) were merged */
  mergedFrom?: InboundEvent[];
  action?: {
    actionId?: string;
    payload: Record<string, unknown>;
    respond: (res: CardActionResponse) => void;
  };
  timestampMs: number;
}

export interface TurnProgressSnapshot {
  turnId: string;
  sessionId: string;
  runner: RunnerId;
  model?: string;
  effort?: string;
  startedAt: number;
  status: string;
  thinkingText: string;
  tools: ToolTraceStep[];
  usage?: TurnUsage;
  error?: string;
}

export interface LiveProgressHandle {
  update(snapshot: TurnProgressSnapshot): void;
  finish(status: 'completed' | 'aborted' | 'failed', detail?: string): Promise<void>;
}

export interface LiveStreamFinishResult {
  /** True if the final message is already visible on the platform (do NOT fallback to outbox) */
  delivered: boolean;
  externalMessageId?: string;
}

export interface LiveStreamHandle {
  pushText(cumulativeMarkdown: string): void;
  finish(finalMarkdown: string): Promise<LiveStreamFinishResult>;
  abort(reason?: string): Promise<void>;
}

export interface IMChannelAdapter {
  readonly id: ChannelId;
  readonly label: string;
  readonly capabilities: IMChannelCapabilities;
  start(onEvent: (event: InboundEvent) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  isConnected(): boolean;
  getStatusError?(): string | undefined;

  sendText(
    target: OutboundTarget,
    text: string,
    card?: Record<string, unknown>,
  ): Promise<string | undefined>;
  sendImage?(
    target: OutboundTarget,
    data: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
  ): Promise<void>;
  sendFile?(target: OutboundTarget, filePath: string, fileName: string): Promise<void>;
  sendVoice?(target: OutboundTarget, voice: VoiceOutboxPayload, media: readonly Buffer[]): Promise<void>;
  setTyping?(chatId: string, active: boolean, anchorMsgId?: string): Promise<void>;
  startProgress?(
    target: OutboundTarget,
    opts: { title?: string; model?: string; onStop?: () => Promise<boolean> },
  ): LiveProgressHandle;
  startStream?(target: OutboundTarget): LiveStreamHandle;
}

/** Stop the voice record instead of retrying or delivering a different format. */
export class StopVoiceDelivery extends Error {
  readonly permanent = true;
}

export interface VoiceOutboxPayload {
  kind: 'voice';
  target: OutboundTarget;
  /** Canonical WebUI MP3. Native formats are derived at delivery, including after a restart. */
  filePath: string;
  fileName: string;
  mimeType: 'audio/mpeg';
  durationMs: number;
  /** A permanently rejected native variant stays skipped if the MP3 attempt needs a retry. */
  skipNative?: boolean;
  caption?: string;
  transcript?: string;
  waveform?: number[];
}

export type OutboxPayload = VoiceOutboxPayload | StandardOutboxPayload;

interface StandardOutboxPayload {
  target: OutboundTarget;
  kind: 'text' | 'image' | 'file';
  text?: string;
  card?: Record<string, unknown>;
  filePath?: string;
  mimeType?: string;
  caption?: string;
  fileName?: string;
}

export interface OutboxStoreLike {
  enqueue(input: {
    id?: string;
    channel: ChannelId;
    targetKey: string;
    sessionId?: string;
    payload: OutboxPayload;
  }): OutboxRecordDto;
  claimReady(limit?: number): Array<OutboxRecordDto & { payload: OutboxPayload }>;
  markSent(id: string, externalId?: string): void;
  markRetry(id: string, nextAttemptAt: number, error: string, payload?: OutboxPayload): void;
  markFailed(id: string, error: string): void;
  resetSendingToPending(): number;
  list(status?: 'pending' | 'sending' | 'sent' | 'failed', limit?: number): OutboxRecordDto[];
  retryOne(id: string): boolean;
  deleteOne(id: string): boolean;
  counts(): { pending: number; failed: number };
}

export interface TurnObserver {
  onStart(snapshot: TurnProgressSnapshot): void;
  onProgress(snapshot: TurnProgressSnapshot): void;
  onText(cumulativeMarkdown: string): void;
  onComplete(result: {
    finalText: string;
    aborted: boolean;
    error?: string;
    sessionCwd: string;
    sessionAttachmentsDir: string;
  }): Promise<void>;
}

/** Narrow host facade provided by Core to IMGateway (zero circular imports) */
export interface IMHostServices {
  readonly dataDir: string;
  getDefaultCwd(): string;
  getSecret<T = Record<string, unknown>>(key: string): T | null;
  setSecret(key: string, value: Record<string, unknown>): void;
  getKv<T = unknown>(key: string): T | null;
  setKv(key: string, value: unknown): void;

  /** Atomic dedup check; returns true if unseen (and records it), false if duplicate */
  claimInboundDedup(channel: ChannelId, externalId: string): boolean;

  listSessions(): SessionDto[];
  getSession(sessionId: string): SessionDto | null;
  createSession(input: {
    title?: string;
    cwd?: string;
    runner?: RunnerId;
    model?: string;
    effort?: string;
  }): SessionDto;
  updateSession(
    sessionId: string,
    patch: {
      title?: string;
      cwd?: string;
      runner?: RunnerId;
      model?: string | null;
      modelProvider?: string | null;
      effort?: string | null;
      backendVariant?: BackendVariant | null;
      voiceMode?: TtsVoiceMode | null;
      voiceOverride?: TtsVoiceOverride | null;
    },
  ): SessionDto | null;
  getVoiceSettings?(): { enabled: boolean; configured: boolean; defaultMode: TtsVoiceMode; voice: string };
  clearSessionContext(sessionId: string): Promise<boolean>;

  getBinding(bindingKey: string): (LinkedChannelSummary & { sessionId: string }) | null;
  listBindingsForSession(sessionId: string): LinkedChannelSummary[];
  listAllBindings(): Array<LinkedChannelSummary & { sessionId: string }>;
  upsertBinding(input: {
    bindingKey: string;
    channel: ChannelId;
    chatId: string;
    chatType: 'dm' | 'group';
    chatName?: string;
    sessionId: string;
    requireMention?: boolean;
    conversationMode?: 'chat' | 'thread';
    replyPolicy?: 'origin' | 'mirror';
    enabled?: boolean;
  }): LinkedChannelSummary & { sessionId: string };
  deleteBinding(bindingKey: string): boolean;

  saveAttachmentBuffer(
    sessionId: string,
    fileName: string,
    data: Buffer,
    mimeTypeHint?: string,
  ): Promise<AttachmentMeta>;
  getSessionAttachmentsDir(sessionId: string): string;
  prepareVoice?(channel: ChannelId, filePath: string): Promise<readonly Buffer[]>;

  listRunners(opts?: { force?: boolean }): Promise<RunnerInfoDto[]>;

  submitInboundMessage(input: {
    sessionId: string;
    content: string;
    sourceChannel: ChannelId;
    sourceChatId: string;
    sourceMessageId?: string;
    senderName?: string;
    attachments?: AttachmentMeta[];
    replyTarget: OutboundTarget;
    preferVoiceReply?: boolean;
  }): Promise<{ messageId: string; action: 'started' | 'steered' | 'queued' }>;

  interruptSession(sessionId: string): Promise<boolean>;
  getAgentsMd?(): AgentsMdDto;
  updateAgentsMd?(content: string): AgentsMdDto;
  readonly outbox: OutboxStoreLike;
  publishEvent(event: LiveEvent): void;
}

export interface IMGatewayLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  getChannelStatuses(): ChannelStatusDto[];
  getChannelConfig(channel: ChannelId): Record<string, unknown>;
  updateChannelConfig(channel: ChannelId, config: Record<string, unknown>): Promise<ChannelStatusDto>;
  testChannel(channel: ChannelId): Promise<{ ok: boolean; detail: string }>;
  startWechatQrLogin(): Promise<{ qrDataUrl?: string; qrUrl?: string; message: string }>;
  getPairingState(): { pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] };
  approvePairing(code: string): Promise<AllowlistEntryDto | null>;
  generateOwnerPairingCode(channel: ChannelId): Promise<{ code: string; expiresAt: number }>;
  revokeAllowlist(channel: ChannelId, chatId: string): boolean;
  createTurnObserver(opts: {
    sessionId: string;
    sourceChannel: 'web' | 'cron' | ChannelId;
    buffered?: boolean;
    replyTarget?: OutboundTarget;
    notifyBindingKey?: string;
  }): TurnObserver | null;
  /** Return the channels with a durable voice delivery queued. */
  enqueueVoice?(input: OutboundVoiceInput): Promise<ChannelId[]>;
  enqueueText(target: OutboundTarget, text: string, sessionId?: string): OutboxRecordDto;
  flushOutboxNow(): Promise<void>;
}
