import { isMaskedOrEmptySecret, maskSecret } from '../security.js';
import { randomUUID } from 'node:crypto';
import {
  CHANNEL_IDS,
  type AllowlistEntryDto,
  type AttachmentMeta,
  type ChannelConnectionState,
  type ChannelId,
  type ChannelStatusDto,
  type IMChannelCapabilities,
  type LinkedChannelSummary,
  type OutboxRecordDto,
  type PairingRequestDto,
  type SessionDto,
} from '../../shared/protocol.js';
import type {
  IMChannelAdapter,
  IMGatewayLike,
  IMHostServices,
  InboundEvent,
  LiveProgressHandle,
  LiveStreamHandle,
  OutboundTarget,
  OutboundVoiceInput,
  TurnObserver,
  TurnProgressSnapshot,
} from './types.js';
import { mergeInboundEvents } from './album-buffer.js';
import {
  detectImageMimeTypeStrict,
  extensionForMime,
  extractOutboundImages,
  MAX_INBOUND_MEDIA_BYTES,
  MAX_TELEGRAM_DOWNLOAD_BYTES,
  MediaSizeLimitError,
  sanitizeFileName,
} from './media.js';
import { PairingStore } from './pairing.js';
import {
  executeImCommand,
  handleFeishuModelCardCallback,
  parseImSlashCommand,
  stripNamedMentions,
} from './commands.js';
import { buildOutboxTargetKey, OutboxWorker } from './outbox.js';
import {
  FeishuAdapter,
  testFeishuCredentials,
  type FeishuAdapterConfig,
} from './adapters/feishu.js';
import {
  FeishuProgressCardHandle,
  FeishuStopRegistry,
} from './adapters/feishu-cards.js';
import {
  TelegramAdapter,
  testTelegramCredentials,
  type TelegramAdapterConfig,
} from './adapters/telegram.js';
import {
  QQAdapter,
  testQQCredentials,
  type QQAdapterConfig,
} from './adapters/qq.js';
import {
  DEFAULT_WECHAT_BASE_URL,
  startWeChatQrLoginFlow,
  WeChatAdapter,
  type WeChatAdapterConfig,
  type WeChatPersistedState,
} from './adapters/wechat.js';

const FEISHU_PROGRESS_CARDS_KV_KEY = 'im:feishu:progress_cards';
const WECHAT_STATE_KV_KEY = 'im:wechat:state';
const TOPIC_TITLE_MAX_LEN = 40;

const CHANNEL_LABELS: Record<ChannelId, string> = {
  feishu: 'Feishu / Lark',
  telegram: 'Telegram',
  qq: 'QQ Bot',
  wechat: 'WeChat (iLink)',
};

const DEFAULT_CAPABILITIES: Record<ChannelId, IMChannelCapabilities> = {
  feishu: {
    markdown: 'card2',
    maxTextLength: 28_000,
    typing: true,
    threads: true,
    images: true,
    files: true,
    voice: true,
    cards: true,
    liveStream: true,
    liveProgress: true,
    requiresPairing: false,
  },
  telegram: {
    markdown: 'html',
    maxTextLength: 3_800,
    typing: true,
    threads: false,
    images: true,
    files: true,
    voice: true,
    cards: false,
    liveStream: true,
    liveProgress: false,
    requiresPairing: true,
  },
  qq: {
    markdown: 'plain',
    maxTextLength: 5_000,
    typing: false,
    threads: false,
    images: false,
    files: false,
    voice: true,
    cards: false,
    liveStream: false,
    liveProgress: false,
    requiresPairing: true,
  },
  wechat: {
    markdown: 'plain',
    maxTextLength: 2_000,
    typing: true,
    threads: false,
    images: false,
    files: true,
    voice: false,
    cards: false,
    liveStream: false,
    liveProgress: false,
    requiresPairing: true,
  },
};

export interface StoredChannelConfig {
  enabled?: boolean;
  // Feishu
  appId?: string;
  appSecret?: string;
  apiDomain?: string;
  streamingCard?: boolean;
  progressCard?: boolean;
  replyThreadingMode?: 'auto' | 'agent';
  // Telegram
  botToken?: string;
  proxyUrl?: string;
  liveStream?: boolean;
  // WeChat
  ilinkBotId?: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
}

export interface CreateIMGatewayOptions {
  adapters?: Partial<Record<ChannelId, IMChannelAdapter>>;
  fetchImpl?: typeof fetch;
  outboxRetryDelaysMs?: readonly number[];
  outboxPollIntervalMs?: number;
  now?: () => number;
}

function secretKey(channel: ChannelId): string {
  return `im:${channel}`;
}

function hasCredentialsForChannel(
  channel: ChannelId,
  cfg: StoredChannelConfig | null,
): boolean {
  if (!cfg) return false;
  switch (channel) {
    case 'feishu':
    case 'qq':
      return Boolean(cfg.appId?.trim() && cfg.appSecret?.trim());
    case 'telegram':
      return Boolean(cfg.botToken?.trim());
    case 'wechat':
      return Boolean(cfg.botToken?.trim() && cfg.ilinkBotId?.trim());
  }
}

function compactTopicTitle(text: string | undefined, anchor: string): string {
  if (text) {
    const line = text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\[(?:图片|文件|image|file)(?::[^\]]*)?\]\s*/iu, '').trim())
      .map((l) => l.replace(/^@\S+\s*/u, '').trim())
      .find((l) => l.length > 0);
    if (line) {
      const sentence =
        line.match(/^(.+?)(?:[。！？!?]|\.(?=\s|$)|[\n\r])/u)?.[1] ?? line;
      const compacted = sentence.replace(/\s+/g, ' ').trim();
      if (compacted) {
        return compacted.length <= TOPIC_TITLE_MAX_LEN
          ? compacted
          : `${compacted.slice(0, TOPIC_TITLE_MAX_LEN - 1)}…`;
      }
    }
  }
  return anchor.slice(-6);
}

interface ActiveTurnRuntime {
  abortForShutdown(): Promise<void>;
}

/**
 * Create the unified single-owner Multi-IM Gateway.
 *
 * Responsibilities:
 * - Transport adapter lifecycle, secret-backed config CRUD & hot-reload
 * - Strict inbound pipeline: dedup -> pairing -> fail-closed mention -> slash -> bounded media -> topic/session -> submit
 * - Live turn observation: Feishu Progress Card + CardKit streaming, Telegram throttled edits, outbox fallback, outbound image extraction
 * - Durable per-target FIFO OutboxWorker + crash recovery + stale Feishu progress-card cleanup
 */
export function createIMGateway(
  host: IMHostServices,
  opts: CreateIMGatewayOptions = {},
): IMGatewayLike {
  const pairingStore = new PairingStore(host, { now: opts.now });
  const stopRegistry = new FeishuStopRegistry();
  const injectedAdapters = new Map<ChannelId, IMChannelAdapter>();
  const activeAdapters = new Map<ChannelId, IMChannelAdapter>();
  const channelStates = new Map<ChannelId, ChannelConnectionState>();
  const channelErrors = new Map<ChannelId, string | undefined>();
  const activeTurnRuntimes = new Set<ActiveTurnRuntime>();
  let activeQrAbort: AbortController | null = null;

  for (const ch of CHANNEL_IDS) {
    const injected = opts.adapters?.[ch];
    if (injected) {
      injectedAdapters.set(ch, injected);
    }
    channelStates.set(ch, 'disabled');
  }

  const outboxWorker = new OutboxWorker({
    store: host.outbox,
    getAdapter: (ch) => activeAdapters.get(ch),
    prepareVoice: host.prepareVoice,
    onCountsChanged: (counts) => {
      host.publishEvent({
        type: 'outbox_updated',
        pending: counts.pending,
        failed: counts.failed,
      });
    },
    retryDelaysMs: opts.outboxRetryDelaysMs,
    pollIntervalMs: opts.outboxPollIntervalMs,
    now: opts.now,
  });

  // ─── Progress Card Persistence Helpers (for crash recovery) ──

  function trackFeishuProgressCard(messageId: string): void {
    const current = host.getKv<string[]>(FEISHU_PROGRESS_CARDS_KV_KEY) ?? [];
    if (!current.includes(messageId)) {
      host.setKv(FEISHU_PROGRESS_CARDS_KV_KEY, [...current, messageId]);
    }
  }

  function untrackFeishuProgressCard(messageId: string): void {
    const current = host.getKv<string[]>(FEISHU_PROGRESS_CARDS_KV_KEY) ?? [];
    const next = current.filter((id) => id !== messageId);
    if (next.length !== current.length) {
      host.setKv(FEISHU_PROGRESS_CARDS_KV_KEY, next);
    }
  }

  // ─── Config & Status Helpers ─────────────────────────────────

  function readStoredConfig(channel: ChannelId): StoredChannelConfig {
    const stored = host.getSecret<StoredChannelConfig>(secretKey(channel));
    return stored ? { ...stored } : {};
  }

  function buildMaskedConfig(channel: ChannelId): Record<string, unknown> {
    const cfg = readStoredConfig(channel);
    switch (channel) {
      case 'feishu':
        return {
          enabled: cfg.enabled ?? false,
          appId: cfg.appId ?? '',
          appSecret: '',
          hasAppSecret: Boolean(cfg.appSecret),
          appSecretMasked: maskSecret(cfg.appSecret),
          apiDomain: cfg.apiDomain ?? 'open.feishu.cn',
          streamingCard: cfg.streamingCard ?? true,
          progressCard: cfg.progressCard ?? true,
          replyThreadingMode: cfg.replyThreadingMode ?? 'auto',
        };
      case 'telegram':
        return {
          enabled: cfg.enabled ?? false,
          botToken: '',
          hasBotToken: Boolean(cfg.botToken),
          botTokenMasked: maskSecret(cfg.botToken),
          proxyUrl: cfg.proxyUrl ?? '',
          liveStream: cfg.liveStream ?? true,
        };
      case 'qq':
        return {
          enabled: cfg.enabled ?? false,
          appId: cfg.appId ?? '',
          appSecret: '',
          hasAppSecret: Boolean(cfg.appSecret),
          appSecretMasked: maskSecret(cfg.appSecret),
        };
      case 'wechat':
        return {
          enabled: cfg.enabled ?? false,
          ilinkBotId: cfg.ilinkBotId ?? '',
          botToken: '',
          hasBotToken: Boolean(cfg.botToken),
          botTokenMasked: maskSecret(cfg.botToken),
          baseUrl: cfg.baseUrl ?? DEFAULT_WECHAT_BASE_URL,
          cdnBaseUrl: cfg.cdnBaseUrl ?? '',
        };
    }
  }

  function buildChannelStatus(channel: ChannelId): ChannelStatusDto {
    const cfg = readStoredConfig(channel);
    const adapter = activeAdapters.get(channel) ?? injectedAdapters.get(channel);
    const injected = injectedAdapters.has(channel);
    const hasCreds = injected || hasCredentialsForChannel(channel, cfg);
    const enabled = injected ? (cfg.enabled ?? true) : cfg.enabled === true;

    let state: ChannelConnectionState = channelStates.get(channel) ?? 'disabled';
    if (adapter?.isConnected()) {
      state = 'connected';
    } else if (!enabled || !hasCreds) {
      if (state !== 'expired') state = 'disabled';
    }

    const lastError = adapter?.getStatusError?.() ?? channelErrors.get(channel);
    const statusText =
      state === 'connected'
        ? 'Connected'
        : state === 'expired'
          ? 'Session expired — re-scan QR'
          : state === 'reconnecting'
            ? 'Reconnecting…'
            : state === 'connecting'
              ? 'Connecting…'
              : state === 'error'
                ? lastError || 'Connection error'
                : 'Disabled';

    return {
      channel,
      label: adapter?.label ?? CHANNEL_LABELS[channel],
      enabled,
      state,
      statusText,
      lastError,
      hasCredentials: hasCreds,
      maskedConfig: buildMaskedConfig(channel),
      capabilities: adapter?.capabilities ?? DEFAULT_CAPABILITIES[channel],
    };
  }

  function emitChannelStatus(channel: ChannelId): ChannelStatusDto {
    const status = buildChannelStatus(channel);
    host.publishEvent({ type: 'channel_status', status });
    return status;
  }

  function emitPairingUpdated(): void {
    const state = pairingStore.getState();
    host.publishEvent({
      type: 'pairing_updated',
      pending: state.pending,
      allowlist: state.allowlist,
    });
  }

  // ─── Adapter Instantiation & Lifecycle ───────────────────────

  function createAdapterFromConfig(
    channel: ChannelId,
    cfg: StoredChannelConfig,
  ): IMChannelAdapter | null {
    const injected = injectedAdapters.get(channel);
    if (injected) return injected;
    if (!hasCredentialsForChannel(channel, cfg)) return null;

    switch (channel) {
      case 'feishu': {
        const feishuCfg: FeishuAdapterConfig = {
          appId: cfg.appId!,
          appSecret: cfg.appSecret!,
          apiDomain: cfg.apiDomain,
          streamingCard: cfg.streamingCard ?? true,
          progressCard: cfg.progressCard ?? true,
        };
        return new FeishuAdapter(feishuCfg, {
          stopRegistry,
          onProgressCardTracked: trackFeishuProgressCard,
          onProgressCardUntracked: untrackFeishuProgressCard,
          onStatusChange: (connected, err) => {
            channelStates.set('feishu', connected ? 'connected' : 'reconnecting');
            channelErrors.set('feishu', err);
            emitChannelStatus('feishu');
            if (connected) outboxWorker.wake();
          },
        });
      }

      case 'telegram': {
        const tgCfg: TelegramAdapterConfig = {
          botToken: cfg.botToken!,
          proxyUrl: cfg.proxyUrl,
          liveStream: cfg.liveStream ?? true,
        };
        return new TelegramAdapter(tgCfg, {
          onStatusChange: (connected, err) => {
            channelStates.set('telegram', connected ? 'connected' : 'reconnecting');
            channelErrors.set('telegram', err);
            emitChannelStatus('telegram');
            if (connected) outboxWorker.wake();
          },
        });
      }

      case 'qq': {
        const qqCfg: QQAdapterConfig = {
          appId: cfg.appId!,
          appSecret: cfg.appSecret!,
        };
        return new QQAdapter(qqCfg, {
          fetchImpl: opts.fetchImpl,
          onStatusChange: (connected, err) => {
            channelStates.set('qq', connected ? 'connected' : 'reconnecting');
            channelErrors.set('qq', err);
            emitChannelStatus('qq');
            if (connected) outboxWorker.wake();
          },
        });
      }

      case 'wechat': {
        const wcCfg: WeChatAdapterConfig = {
          botToken: cfg.botToken!,
          ilinkBotId: cfg.ilinkBotId!,
          baseUrl: cfg.baseUrl,
          cdnBaseUrl: cfg.cdnBaseUrl,
        };
        return new WeChatAdapter(wcCfg, {
          fetchImpl: opts.fetchImpl,
          loadState: () => host.getKv<WeChatPersistedState>(WECHAT_STATE_KV_KEY),
          saveState: (state) => host.setKv(WECHAT_STATE_KV_KEY, state),
          onStatusChange: (state, err) => {
            channelStates.set('wechat', state);
            channelErrors.set('wechat', err);
            emitChannelStatus('wechat');
            if (state === 'connected') outboxWorker.wake();
          },
        });
      }
    }
  }

  async function stopChannelAdapter(channel: ChannelId): Promise<void> {
    const existing = activeAdapters.get(channel);
    if (existing) {
      activeAdapters.delete(channel);
      try {
        await existing.stop();
      } catch {
        // Ignore stop errors
      }
    }
    channelStates.set(channel, 'disabled');
    channelErrors.set(channel, undefined);
  }

  async function startChannelAdapter(channel: ChannelId): Promise<void> {
    await stopChannelAdapter(channel);
    const cfg = readStoredConfig(channel);
    const injected = injectedAdapters.get(channel);

    if (
      injected
        ? cfg.enabled === false
        : cfg.enabled !== true || !hasCredentialsForChannel(channel, cfg)
    ) {
      channelStates.set(channel, 'disabled');
      emitChannelStatus(channel);
      return;
    }

    const adapter = createAdapterFromConfig(channel, cfg);
    if (!adapter) {
      channelStates.set(channel, 'disabled');
      emitChannelStatus(channel);
      return;
    }

    channelStates.set(channel, 'connecting');
    channelErrors.set(channel, undefined);
    emitChannelStatus(channel);

    try {
      await adapter.start((event) => handleInboundEvent(event));
      activeAdapters.set(channel, adapter);
      channelStates.set(channel, adapter.isConnected() ? 'connected' : 'reconnecting');
      channelErrors.set(channel, undefined);
      emitChannelStatus(channel);
      if (adapter.isConnected()) {
        outboxWorker.wake();
      }

      // Clean up any stale Feishu progress cards left by a previous crash
      if (channel === 'feishu' && adapter instanceof FeishuAdapter) {
        const staleIds = host.getKv<string[]>(FEISHU_PROGRESS_CARDS_KV_KEY) ?? [];
        if (staleIds.length > 0) {
          const remaining = await adapter.cleanupStaleProgressCards(staleIds);
          host.setKv(FEISHU_PROGRESS_CARDS_KV_KEY, remaining);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      channelStates.set(channel, 'error');
      channelErrors.set(channel, msg);
      emitChannelStatus(channel);
    }
  }

  // ─── Session & Feishu Topic Resolution ───────────────────────

  function resolveOrCreateBindingAndSession(
    event: InboundEvent,
    cleanText: string,
  ): {
    bindingKey: string;
    binding: LinkedChannelSummary & { sessionId: string };
    session: SessionDto;
  } {
    const baseKey = `${event.channel}:${event.chatId}`;
    const baseBinding = host.getBinding(baseKey);

    // Feishu Topic Auto-Splitting (groups only, never DMs)
    const feishuAgentThreading =
      event.channel === 'feishu' &&
      event.chatType === 'group' &&
      readStoredConfig('feishu').replyThreadingMode === 'agent';
    const shouldSplitTopic =
      event.channel === 'feishu' &&
      event.chatType === 'group' &&
      (Boolean(event.thread?.threadId) ||
        baseBinding?.conversationMode === 'thread' ||
        (!baseBinding && feishuAgentThreading));

    if (shouldSplitTopic) {
      const anchor =
        event.thread?.threadId ||
        event.thread?.rootId ||
        event.thread?.replyToId ||
        event.externalMessageId;
      if (anchor) {
        const topicKey = `${baseKey}:topic:${anchor}`;
        const existingTopicBinding = host.getBinding(topicKey);
        if (existingTopicBinding) {
          const existingSession = host.getSession(existingTopicBinding.sessionId);
          if (existingSession) {
            return {
              bindingKey: topicKey,
              binding: existingTopicBinding,
              session: existingSession,
            };
          }
        }

        const parentSession = baseBinding
          ? host.getSession(baseBinding.sessionId)
          : null;
        const baseName = event.chatName || baseBinding?.chatName || 'Feishu';
        const topicTitle = `${baseName} · ${compactTopicTitle(cleanText, anchor)}`;
        const created = host.createSession({
          title: topicTitle,
          cwd: parentSession?.cwd ?? host.getDefaultCwd(),
          runner: parentSession?.runner,
          model: parentSession?.model,
          effort: parentSession?.effort,
        });
        const topicBinding = host.upsertBinding({
          bindingKey: topicKey,
          channel: 'feishu',
          chatId: event.chatId,
          chatType: 'group',
          chatName: topicTitle,
          sessionId: created.id,
          requireMention: baseBinding?.requireMention ?? true,
          conversationMode: 'thread',
          replyPolicy: baseBinding?.replyPolicy ?? 'origin',
          enabled: true,
        });
        return { bindingKey: topicKey, binding: topicBinding, session: created };
      }
    }

    if (baseBinding) {
      const existingSession = host.getSession(baseBinding.sessionId);
      if (existingSession) {
        // Refresh chat name if newly learned
        if (event.chatName && event.chatName !== baseBinding.chatName) {
          const refreshed = host.upsertBinding({
            ...baseBinding,
            chatName: event.chatName,
          });
          return {
            bindingKey: baseKey,
            binding: refreshed,
            session: existingSession,
          };
        }
        return {
          bindingKey: baseKey,
          binding: baseBinding,
          session: existingSession,
        };
      }
    }

    // Auto-create a default session on first authorized message
    const title =
      event.chatName || event.senderName || `${CHANNEL_LABELS[event.channel]} ${event.chatId}`;
    const created = host.createSession({
      title,
      cwd: host.getDefaultCwd(),
    });
    const binding = host.upsertBinding({
      bindingKey: baseKey,
      channel: event.channel,
      chatId: event.chatId,
      chatType: event.chatType,
      chatName: event.chatName ?? title,
      sessionId: created.id,
      requireMention: event.chatType === 'group',
      conversationMode:
        baseBinding?.conversationMode ?? (feishuAgentThreading ? 'thread' : 'chat'),
      replyPolicy: baseBinding?.replyPolicy ?? 'origin',
      enabled: true,
    });
    return { bindingKey: baseKey, binding, session: created };
  }

  function resolveExistingBindingContext(event: InboundEvent): {
    bindingKey: string;
    binding: (LinkedChannelSummary & { sessionId: string }) | null;
    session: SessionDto | null;
  } {
    const baseKey = `${event.channel}:${event.chatId}`;
    const baseBinding = host.getBinding(baseKey);

    if (
      event.channel === 'feishu' &&
      event.chatType === 'group' &&
      (event.thread?.threadId || baseBinding?.conversationMode === 'thread')
    ) {
      const anchor =
        event.thread?.threadId || event.thread?.rootId || event.thread?.replyToId;
      if (anchor) {
        const topicKey = `${baseKey}:topic:${anchor}`;
        const topicBinding = host.getBinding(topicKey);
        if (topicBinding) {
          return {
            bindingKey: topicKey,
            binding: topicBinding,
            session: host.getSession(topicBinding.sessionId),
          };
        }
      }
    }

    return {
      bindingKey: baseKey,
      binding: baseBinding,
      session: baseBinding ? host.getSession(baseBinding.sessionId) : null,
    };
  }

  async function sendDirectOrOutbox(
    target: OutboundTarget,
    text: string,
    card?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    const adapter = activeAdapters.get(target.channel);
    if (adapter?.isConnected()) {
      try {
        await adapter.sendText(target, text, card);
        return;
      } catch {
        // Fall through to durable outbox
      }
    }
    host.outbox.enqueue({
      id: randomUUID(),
      channel: target.channel,
      targetKey: buildOutboxTargetKey(target),
      sessionId,
      payload: { target, kind: 'text', text, card },
    });
    outboxWorker.wake();
  }

  // ─── Strict Inbound Event Pipeline ───────────────────────────

  async function handleInboundEvent(inbound: InboundEvent): Promise<void> {
    let event = inbound;
    if (event.kind === 'card_action') {
      await handleCardAction(event);
      return;
    }

    if (event.kind === 'group_added') {
      // SECURITY INVARIANT: NEVER auto-approve groups on `my_chat_member` / bot-added!
      // Only update metadata if an explicit binding already exists.
      const baseKey = `${event.channel}:${event.chatId}`;
      const existing = host.getBinding(baseKey);
      if (existing && event.chatName && event.chatName !== existing.chatName) {
        host.upsertBinding({ ...existing, chatName: event.chatName });
      }
      return;
    }

    if (event.kind === 'group_removed') {
      const baseKey = `${event.channel}:${event.chatId}`;
      host.deleteBinding(baseKey);
      return;
    }

    // ── Stage 1: Atomic DB Deduplication ──
    if (event.mergedFrom && event.mergedFrom.length > 0) {
      // Claim every merged message so a partial redelivery never repeats an already handled one.
      const fresh = event.mergedFrom.filter(
        (part) =>
          !part.externalMessageId ||
          host.claimInboundDedup(part.channel, part.externalMessageId),
      );
      if (fresh.length === 0) return;
      if (fresh.length < event.mergedFrom.length) {
        // The mention covers the whole album, even if its carrier was handled earlier.
        event = { ...mergeInboundEvents(fresh), mentions: event.mentions };
      }
    } else if (event.externalMessageId) {
      const unseen = host.claimInboundDedup(event.channel, event.externalMessageId);
      if (!unseen) return;
    }

    const adapter =
      activeAdapters.get(event.channel) ?? injectedAdapters.get(event.channel);
    const caps = adapter?.capabilities ?? DEFAULT_CAPABILITIES[event.channel];
    const mentionNames = (event.mentions ?? [])
      .map((m) => m.name ?? '')
      .filter(Boolean);
    const rawText = event.text ?? '';

    // Telegram scopes dedup IDs by chat; its Bot API expects just the numeric message ID.
    const originMessageId = event.channel === 'telegram'
      ? event.externalMessageId?.split(':')[0] : event.externalMessageId;
    const quickReplyTarget: OutboundTarget = {
      channel: event.channel,
      chatId: event.chatId,
      replyToMessageId:
        event.channel === 'qq' || event.thread?.threadId
          ? originMessageId
          : undefined,
      replyAnchorReceivedAtMs: event.timestampMs,
      threadId: event.thread?.threadId,
      replyInThread:
        event.channel === 'feishu' && Boolean(event.thread?.threadId),
    };

    // ── Stage 2: Pairing / Access Gate (BEFORE mention, slash, and media!) ──
    if (caps.requiresPairing && !pairingStore.isAllowed(event.channel, event.chatId)) {
      const parsedForPair = parseImSlashCommand(rawText, mentionNames);
      if (parsedForPair?.name === 'pair' && parsedForPair.args[0]) {
        const approved = pairingStore.redeemOwnerCode(
          event.channel,
          parsedForPair.args[0],
          {
            chatId: event.chatId,
            chatType: event.chatType,
            label: event.chatName || event.senderName || event.chatId,
          },
        );
        if (approved) {
          emitPairingUpdated();
          await sendDirectOrOutbox(
            quickReplyTarget,
            '✅ Pairing successful! This chat is now authorized.',
          );
        } else {
          await sendDirectOrOutbox(
            quickReplyTarget,
            '❌ Invalid or expired pairing code. Generate a new code in WebUI Settings.',
          );
        }
        return;
      }

      const { request, created, shouldReply } =
        pairingStore.createOrReusePendingRequest({
          channel: event.channel,
          chatId: event.chatId,
          chatType: event.chatType,
          senderId: event.senderId,
          senderName: event.senderName,
          chatName: event.chatName,
        });
      if (created) emitPairingUpdated();

      if (shouldReply) {
        await sendDirectOrOutbox(
          quickReplyTarget,
          [
            '🔒 This chat is not paired yet.',
            `Pairing code: ${request.code}`,
            `Approve in WebUI Settings → IM Channels, run: ngpa pair ${request.code}, or send /pair <owner-code> here.`,
          ].join('\n'),
        );
      }
      return;
    }

    // ── Stage 3: Fail-Closed Mention Gate (Groups, BEFORE media download!) ──
    const existingCtx = resolveExistingBindingContext(event);
    const requireMention = existingCtx.binding
      ? existingCtx.binding.requireMention
      : event.chatType === 'group';
    const botMentioned = event.mentions?.some((m) => m.isBot === true) ?? false;

    if (event.chatType === 'group' && requireMention && !botMentioned) return;

    // ── Stage 4: Slash Commands (BEFORE media download!) ──
    const slashCmd = parseImSlashCommand(rawText, mentionNames);
    if (slashCmd) {
      const reply = await executeImCommand(
        slashCmd,
        {
          channel: event.channel,
          chatId: event.chatId,
          chatType: event.chatType,
          chatName: event.chatName,
          bindingKey: existingCtx.bindingKey,
          binding: existingCtx.binding,
          session: existingCtx.session,
          supportsCards: caps.cards,
        },
        host,
      );
      const cmdTarget: OutboundTarget = {
        ...quickReplyTarget,
        replyToMessageId:
          event.channel === 'feishu' || event.channel === 'qq'
            ? event.externalMessageId
            : quickReplyTarget.replyToMessageId,
        replyInThread:
          event.channel === 'feishu' &&
          (Boolean(event.thread?.threadId) ||
            existingCtx.binding?.conversationMode === 'thread'),
      };
      await sendDirectOrOutbox(
        cmdTarget,
        reply.text,
        caps.cards ? reply.card : undefined,
        existingCtx.session?.id,
      );
      return;
    }

    // ── Stage 5: Session & Feishu Topic Routing ──
    const cleanedText = stripNamedMentions(rawText, mentionNames);
    const { binding, session } = resolveOrCreateBindingAndSession(
      event,
      cleanedText,
    );

    if (!binding.enabled) return;

    if (
      event.channel === 'telegram' &&
      event.chatType === 'group' &&
      botMentioned &&
      !cleanedText &&
      !event.media?.length &&
      !event.hasInboundVoice
    ) {
      await sendDirectOrOutbox(
        quickReplyTarget,
        '我在。直接 @我 并带上你的问题就行。',
        undefined,
        session.id,
      );
      return;
    }

    // ── Stage 6: Bounded Dual-Track Media Download (AFTER auth + mention!) ──
    const savedAttachments: AttachmentMeta[] = [];
    const mediaNotes: string[] = [];
    const maxBytes =
      event.channel === 'telegram'
        ? MAX_TELEGRAM_DOWNLOAD_BYTES
        : MAX_INBOUND_MEDIA_BYTES;

    if (event.media && event.media.length > 0) {
      for (const item of event.media) {
        try {
          if (item.sizeBytes !== undefined && item.sizeBytes > maxBytes) {
            mediaNotes.push(
              `[${item.kind} exceeds size limit: ${item.fileName ?? item.kind}]`,
            );
            continue;
          }
          const buffer = await item.download(maxBytes);
          if (!buffer || buffer.length === 0) {
            mediaNotes.push(
              `[${item.kind} download failed: ${item.fileName ?? item.kind}]`,
            );
            continue;
          }
          if (buffer.length > maxBytes) {
            mediaNotes.push(
              `[${item.kind} exceeds size limit: ${item.fileName ?? item.kind}]`,
            );
            continue;
          }

          const detectedImgMime =
            item.kind === 'image' ? detectImageMimeTypeStrict(buffer) : null;
          const mimeType =
            detectedImgMime ??
            item.mimeType ??
            (item.kind === 'image' ? 'image/jpeg' : 'application/octet-stream');

          let fileName = sanitizeFileName(
            item.fileName ?? `${event.channel}_${item.kind}`,
            item.kind,
          );
          if (detectedImgMime && !fileName.includes('.')) {
            fileName += extensionForMime(detectedImgMime, '.jpg');
          }

          const meta = await host.saveAttachmentBuffer(
            session.id,
            fileName,
            buffer,
            mimeType,
          );
          savedAttachments.push(meta);
          const tag = meta.isImage ? '图片' : '文件';
          mediaNotes.push(`[${tag}: ${meta.path}]`);
        } catch (err) {
          if (err instanceof MediaSizeLimitError) {
            mediaNotes.push(
              `[${item.kind} exceeds size limit: ${item.fileName ?? item.kind}]`,
            );
          } else {
            mediaNotes.push(
              `[${item.kind} download failed: ${item.fileName ?? item.kind}]`,
            );
          }
        }
      }
    }

    const preferVoiceReply = event.hasInboundVoice === true;
    const contentParts = [...mediaNotes];
    if (preferVoiceReply && !cleanedText && !mediaNotes.length) contentParts.push('[语音消息]');
    if (cleanedText) contentParts.push(cleanedText);
    const finalContent = contentParts.join('\n').trim();
    if (!finalContent && savedAttachments.length === 0) return;

    // ── Stage 7: Build OutboundTarget & Submit to SessionRuntime ──
    const replyInThread =
      event.channel === 'feishu' &&
      (Boolean(event.thread?.threadId) || binding.conversationMode === 'thread');

    const replyTarget: OutboundTarget = {
      channel: event.channel,
      chatId: event.chatId,
      replyToMessageId:
        event.channel === 'qq' || replyInThread || (event.channel === 'telegram' && event.thread?.threadId)
          ? originMessageId
          : undefined,
      replyAnchorReceivedAtMs: event.timestampMs,
      threadId: event.thread?.threadId,
      replyInThread,
    };

    await host.submitInboundMessage({
      sessionId: session.id,
      content: finalContent || '[Attachment]',
      sourceChannel: event.channel,
      sourceChatId: event.chatId,
      sourceMessageId: event.externalMessageId,
      senderName: event.senderName,
      attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
      replyTarget,
      preferVoiceReply,
    });
  }

  async function handleCardAction(event: InboundEvent): Promise<void> {
    if (!event.action) return;
    const payload = event.action.payload;

    // 1. Check stateless `/model` card callback
    const modelRes = await handleFeishuModelCardCallback(payload, host);
    if (modelRes) {
      event.action.respond(modelRes);
      return;
    }

    // 2. Check one-time Stop button callback
    const actionObj = (payload.action ?? {}) as Record<string, unknown>;
    const stopOutcome = await stopRegistry.consume(actionObj.value);
    if (stopOutcome === 'stopped') {
      event.action.respond({
        toast: { type: 'success', content: '已停止当前执行' },
      });
      return;
    }
    if (stopOutcome === 'already_finished') {
      event.action.respond({
        toast: { type: 'info', content: '该执行已结束' },
      });
      return;
    }

    event.action.respond({
      toast: { type: 'warning', content: '无法识别此操作' },
    });
  }

  // ─── Turn Observer (Live Progress + Live Stream + Outbox) ────

  function buildTargetFromBinding(
    binding: LinkedChannelSummary,
  ): OutboundTarget {
    const topicMatch = binding.bindingKey.match(/:topic:(.+)$/);
    const anchor = topicMatch?.[1];
    const target: OutboundTarget = {
      channel: binding.channel,
      chatId: binding.chatId,
      replyInThread: binding.conversationMode === 'thread' || Boolean(anchor),
    };
    if (anchor) {
      if (anchor.startsWith('omt_')) {
        target.threadId = anchor;
      } else if (anchor.startsWith('om_')) {
        target.replyToMessageId = anchor;
      }
    }
    return target;
  }

  function resolveTargetsForTurn(opts: {
    sessionId: string;
    replyTarget?: OutboundTarget;
    notifyBindingKey?: string;
  }): OutboundTarget[] {
    const targets: OutboundTarget[] = [];
    const seenKeys = new Set<string>();

    const add = (target: OutboundTarget): void => {
      const key = buildOutboxTargetKey(target);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      targets.push(target);
    };

    if (opts.replyTarget) {
      add(opts.replyTarget);
    }

    if (opts.notifyBindingKey) {
      const notifyBinding = host.getBinding(opts.notifyBindingKey);
      if (notifyBinding && notifyBinding.enabled) {
        add(buildTargetFromBinding(notifyBinding));
      }
    }

    for (const binding of host.listBindingsForSession(opts.sessionId)) {
      if (binding.enabled && binding.replyPolicy === 'mirror') {
        const candidate = buildTargetFromBinding(binding);
        // Avoid sending a duplicate mirror message to the exact same origin chat/topic
        if (
          opts.replyTarget &&
          opts.replyTarget.channel === candidate.channel &&
          opts.replyTarget.chatId === candidate.chatId &&
          (!candidate.threadId ||
            !opts.replyTarget.threadId ||
            candidate.threadId === opts.replyTarget.threadId)
        ) {
          continue;
        }
        add(candidate);
      }
    }

    return targets;
  }

  function createTurnObserver(turnOpts: {
    sessionId: string;
    sourceChannel: 'web' | 'cron' | ChannelId;
    buffered?: boolean;
    replyTarget?: OutboundTarget;
    notifyBindingKey?: string;
  }): TurnObserver | null {
    const targets = resolveTargetsForTurn(turnOpts);
    if (targets.length === 0) return null;

    interface TargetHandleSet {
      target: OutboundTarget;
      adapter?: IMChannelAdapter;
      progress?: LiveProgressHandle;
      stream?: LiveStreamHandle;
      typingActive: boolean;
    }

    const sets: TargetHandleSet[] = targets.map((target) => ({
      target,
      adapter: activeAdapters.get(target.channel),
      typingActive: false,
    }));

    function ensureStream(set: TargetHandleSet): void {
      const adapter = set.adapter;
      if (set.stream || !adapter?.isConnected() || !adapter.capabilities.liveStream || !adapter.startStream) return;
      try { set.stream = adapter.startStream(set.target); }
      catch { /* fall back to outbox on completion */ }
    }

    // Track multi-segment spacing across `text -> tool -> text` boundaries
    let lastRawCumulative = '';
    let displayMarkdown = '';
    let lastToolCount = 0;
    let hadToolSinceLastText = false;
    let finished = false;

    const runtimeHandle: ActiveTurnRuntime = {
      async abortForShutdown() {
        if (finished) return;
        finished = true;
        await Promise.allSettled(
          sets.map(async (set) => {
            if (set.typingActive) {
              set.typingActive = false;
              await set.adapter?.setTyping?.(set.target.chatId, false);
            }
            if (set.progress) {
              if (set.progress instanceof FeishuProgressCardHandle) {
                await set.progress.forceCleanup();
              } else {
                await set.progress.finish('aborted', 'Daemon shutting down');
              }
            }
            if (set.stream) {
              await set.stream.abort('Daemon shutting down');
            }
          }),
        );
      },
    };

    const enqueueToOutbox = (
      target: OutboundTarget,
      text: string,
      sessionId: string,
    ): void => {
      host.outbox.enqueue({
        id: randomUUID(),
        channel: target.channel,
        targetKey: buildOutboxTargetKey(target),
        sessionId,
        payload: { target, kind: 'text', text },
      });
      outboxWorker.wake();
    };

    return {
      onStart(snapshot: TurnProgressSnapshot): void {
        if (turnOpts.buffered) return;
        activeTurnRuntimes.add(runtimeHandle);
        const session = host.getSession(turnOpts.sessionId);

        for (const set of sets) {
          const adapter = activeAdapters.get(set.target.channel);
          set.adapter = adapter;
          if (!adapter || !adapter.isConnected()) continue;

          if (adapter.capabilities.typing && adapter.setTyping) {
            set.typingActive = true;
            void adapter
              .setTyping(set.target.chatId, true, set.target.replyToMessageId)
              .catch(() => {});
          }

          if (adapter.capabilities.liveProgress && adapter.startProgress) {
            try {
              set.progress = adapter.startProgress(set.target, {
                title: session?.title,
                model: snapshot.model,
                onStop: () => host.interruptSession(turnOpts.sessionId),
              });
              set.progress.update(snapshot);
            } catch {
              // Ignore progress card start errors
            }
          }

        }
      },

      onProgress(snapshot: TurnProgressSnapshot): void {
        if (finished || turnOpts.buffered) return;
        if (snapshot.tools.length > lastToolCount && lastRawCumulative.length > 0) {
          hadToolSinceLastText = true;
        }
        lastToolCount = snapshot.tools.length;

        for (const set of sets) {
          set.progress?.update(snapshot);
        }
      },

      onText(cumulativeMarkdown: string): void {
        if (finished || turnOpts.buffered) return;
        if (!cumulativeMarkdown.trim()) return;

        if (!lastRawCumulative) {
          for (const set of sets) ensureStream(set);
        }

        if (
          hadToolSinceLastText &&
          lastRawCumulative.length > 0 &&
          cumulativeMarkdown.length > lastRawCumulative.length &&
          cumulativeMarkdown.startsWith(lastRawCumulative)
        ) {
          const delta = cumulativeMarkdown.slice(lastRawCumulative.length);
          const needsGap =
            !displayMarkdown.endsWith('\n\n') &&
            !delta.startsWith('\n\n') &&
            !(displayMarkdown.endsWith('\n') && delta.startsWith('\n'));
          displayMarkdown = needsGap
            ? `${displayMarkdown.replace(/\n+$/, '')}\n\n${delta.replace(/^\n+/, '')}`
            : `${displayMarkdown}${delta}`;
          hadToolSinceLastText = false;
        } else if (
          lastRawCumulative.length > 0 &&
          cumulativeMarkdown.startsWith(lastRawCumulative)
        ) {
          const delta = cumulativeMarkdown.slice(lastRawCumulative.length);
          displayMarkdown = `${displayMarkdown}${delta}`;
        } else {
          displayMarkdown = cumulativeMarkdown;
          hadToolSinceLastText = false;
        }
        lastRawCumulative = cumulativeMarkdown;

        for (const set of sets) {
          set.stream?.pushText(displayMarkdown);
        }
      },

      async onComplete(result): Promise<void> {
        if (finished) return;
        finished = true;
        activeTurnRuntimes.delete(runtimeHandle);

        // Preserve any multi-segment `\n\n` inserted during live streaming if finalText matches raw text
        const effectiveFinalText =
          result.finalText && result.finalText === lastRawCumulative && displayMarkdown
            ? displayMarkdown
            : result.finalText;

        const outboundImages =
          !result.aborted && effectiveFinalText
            ? extractOutboundImages(effectiveFinalText, {
                sessionCwd: result.sessionCwd,
                sessionAttachmentsDir: result.sessionAttachmentsDir,
              })
            : [];

        await Promise.allSettled(
          sets.map(async (set) => {
            const adapter = set.adapter ?? activeAdapters.get(set.target.channel);

            if (set.typingActive && adapter?.setTyping) {
              set.typingActive = false;
              await adapter.setTyping(set.target.chatId, false).catch(() => {});
            }

            if (set.progress) {
              const progressState = result.aborted
                ? 'aborted'
                : result.error
                  ? 'failed'
                  : 'completed';
              await set.progress
                .finish(progressState, result.error)
                .catch(() => {});
            }

            if (result.aborted) {
              if (set.stream) {
                await set.stream.abort('已中断').catch(() => {});
              } else if (effectiveFinalText.trim()) {
                enqueueToOutbox(
                  set.target,
                  `${effectiveFinalText}\n\n*(已中断)*`,
                  turnOpts.sessionId,
                );
              }
              return;
            }

            if (result.error && !effectiveFinalText.trim()) {
              if (set.stream) {
                await set.stream.abort(result.error).catch(() => {});
              }
              enqueueToOutbox(
                set.target,
                `⚠️ Error: ${result.error}`,
                turnOpts.sessionId,
              );
              return;
            }

            if (effectiveFinalText.trim()) {
              if (!turnOpts.buffered) ensureStream(set);
              const outboundText = result.error
                ? `${effectiveFinalText}\n\n⚠️ Error: ${result.error}`
                : effectiveFinalText;
              if (set.stream) {
                let delivered = false;
                try {
                  const res = await set.stream.finish(outboundText);
                  delivered = res.delivered;
                } catch {
                  delivered = false;
                }
                // ONLY fallback to outbox if NO platform message was delivered!
                if (!delivered) {
                  enqueueToOutbox(
                    set.target,
                    outboundText,
                    turnOpts.sessionId,
                  );
                }
              } else {
                enqueueToOutbox(
                  set.target,
                  outboundText,
                  turnOpts.sessionId,
                );
              }
            }

            if (!effectiveFinalText.trim() && set.stream) {
              await set.stream.abort().catch(() => {});
            }

            // Enqueue extracted local Markdown images under the same targetKey (FIFO after text!)
            if (
              outboundImages.length > 0 &&
              adapter?.capabilities.images
            ) {
              const targetKey = buildOutboxTargetKey(set.target);
              for (const img of outboundImages) {
                host.outbox.enqueue({
                  id: randomUUID(),
                  channel: set.target.channel,
                  targetKey,
                  sessionId: turnOpts.sessionId,
                  payload: {
                    target: set.target,
                    kind: 'image',
                    filePath: img.filePath,
                    mimeType: img.mimeType,
                    fileName: img.fileName,
                  },
                });
              }
              outboxWorker.wake();
            }
          }),
        );
      },
    };
  }

  // ─── Public IMGatewayLike Interface ──────────────────────────

  return {
    async start(): Promise<void> {
      await Promise.allSettled(
        CHANNEL_IDS.map((channel) => startChannelAdapter(channel)),
      );
      outboxWorker.start();
    },

    async stop(): Promise<void> {
      activeQrAbort?.abort();
      activeQrAbort = null;

      // Finalize live progress/stream handles BEFORE stopping adapters (architecture §7.2)
      const pendingRuntimes = Array.from(activeTurnRuntimes);
      activeTurnRuntimes.clear();
      await Promise.allSettled(
        pendingRuntimes.map((rt) => rt.abortForShutdown()),
      );

      await outboxWorker.stop();
      await Promise.allSettled(
        CHANNEL_IDS.map((channel) => stopChannelAdapter(channel)),
      );
    },

    getChannelStatuses(): ChannelStatusDto[] {
      return CHANNEL_IDS.map((ch) => buildChannelStatus(ch));
    },

    getChannelConfig(channel: ChannelId): Record<string, unknown> {
      return buildMaskedConfig(channel);
    },

    async updateChannelConfig(
      channel: ChannelId,
      patch: Record<string, unknown>,
    ): Promise<ChannelStatusDto> {
      const current = readStoredConfig(channel);
      const next: StoredChannelConfig = { ...current };

      if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;

      if (channel === 'feishu') {
        if (typeof patch.appId === 'string') next.appId = patch.appId.trim();
        if (patch.clearAppSecret === true) {
          next.appSecret = '';
        } else if (!isMaskedOrEmptySecret(patch.appSecret, current.appSecret)) {
          next.appSecret = (patch.appSecret as string).trim();
        }
        if (typeof patch.apiDomain === 'string' && patch.apiDomain.trim()) {
          next.apiDomain = patch.apiDomain.trim();
        }
        if (typeof patch.streamingCard === 'boolean') {
          next.streamingCard = patch.streamingCard;
        }
        if (typeof patch.progressCard === 'boolean') {
          next.progressCard = patch.progressCard;
        }
        if (
          patch.replyThreadingMode === 'auto' ||
          patch.replyThreadingMode === 'agent'
        ) {
          next.replyThreadingMode = patch.replyThreadingMode;
        }
      } else if (channel === 'telegram') {
        if (patch.clearBotToken === true) {
          next.botToken = '';
        } else if (!isMaskedOrEmptySecret(patch.botToken, current.botToken)) {
          next.botToken = (patch.botToken as string).trim();
        }
        if (patch.clearProxyUrl === true) {
          next.proxyUrl = '';
        } else if (typeof patch.proxyUrl === 'string') {
          next.proxyUrl = patch.proxyUrl.trim();
        }
        if (typeof patch.liveStream === 'boolean') {
          next.liveStream = patch.liveStream;
        }
      } else if (channel === 'qq') {
        if (typeof patch.appId === 'string') next.appId = patch.appId.trim();
        if (patch.clearAppSecret === true) {
          next.appSecret = '';
        } else if (!isMaskedOrEmptySecret(patch.appSecret, current.appSecret)) {
          next.appSecret = (patch.appSecret as string).trim();
        }
      } else if (channel === 'wechat') {
        if (patch.clearBotToken === true) {
          next.botToken = '';
          next.ilinkBotId = '';
        } else if (!isMaskedOrEmptySecret(patch.botToken, current.botToken)) {
          next.botToken = (patch.botToken as string).trim();
        }
        if (typeof patch.ilinkBotId === 'string' && patch.ilinkBotId.trim()) {
          next.ilinkBotId = patch.ilinkBotId.trim();
        }
        if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
          next.baseUrl = patch.baseUrl.trim();
        }
        if (typeof patch.cdnBaseUrl === 'string') {
          next.cdnBaseUrl = patch.cdnBaseUrl.trim();
        }
      }

      // First-time save with credentials auto-enables if caller didn't explicitly disable
      if (
        patch.enabled === undefined &&
        current.enabled === undefined &&
        hasCredentialsForChannel(channel, next)
      ) {
        next.enabled = true;
      }

      host.setSecret(secretKey(channel), next as Record<string, unknown>);
      await startChannelAdapter(channel);
      return buildChannelStatus(channel);
    },

    async testChannel(
      channel: ChannelId,
    ): Promise<{ ok: boolean; detail: string }> {
      const injected = injectedAdapters.get(channel);
      if (injected) {
        return {
          ok: injected.isConnected(),
          detail: injected.isConnected()
            ? `${injected.label} connected`
            : `${injected.label} not connected`,
        };
      }

      const cfg = readStoredConfig(channel);
      switch (channel) {
        case 'feishu':
          return testFeishuCredentials({
            appId: cfg.appId ?? '',
            appSecret: cfg.appSecret ?? '',
            apiDomain: cfg.apiDomain,
          });
        case 'telegram':
          return testTelegramCredentials({
            botToken: cfg.botToken ?? '',
            proxyUrl: cfg.proxyUrl,
          });
        case 'qq':
          return testQQCredentials(
            { appId: cfg.appId ?? '', appSecret: cfg.appSecret ?? '' },
            opts.fetchImpl,
          );
        case 'wechat': {
          if (!cfg.botToken || !cfg.ilinkBotId) {
            return {
              ok: false,
              detail: 'WeChat is not logged in — scan QR code first',
            };
          }
          const adapter = activeAdapters.get('wechat');
          if (adapter instanceof WeChatAdapter && adapter.isExpired()) {
            return {
              ok: false,
              detail: 'WeChat session expired — scan QR code again',
            };
          }
          return {
            ok: adapter?.isConnected() ?? false,
            detail: adapter?.isConnected()
              ? `Connected as ${cfg.ilinkBotId}`
              : 'WeChat credentials saved but adapter is not connected',
          };
        }
      }
    },

    async startWechatQrLogin(): Promise<{
      qrDataUrl?: string;
      qrUrl?: string;
      message: string;
    }> {
      activeQrAbort?.abort();
      activeQrAbort = new AbortController();
      const cfg = readStoredConfig('wechat');

      return startWeChatQrLoginFlow({
        baseUrl: cfg.baseUrl,
        fetchImpl: opts.fetchImpl,
        abortSignal: activeQrAbort.signal,
        onUpdate: async (update) => {
          host.publishEvent({
            type: 'wechat_qr',
            state: update.state,
            qrDataUrl: update.qrDataUrl,
            qrUrl: update.qrUrl,
            message: update.message,
          });

          if (update.state === 'confirmed' && update.credentials) {
            const creds = update.credentials;
            const nextCfg: StoredChannelConfig = {
              ...readStoredConfig('wechat'),
              botToken: creds.botToken,
              ilinkBotId: creds.ilinkBotId,
              baseUrl: creds.baseUrl || cfg.baseUrl,
              enabled: true,
            };
            host.setSecret(secretKey('wechat'), nextCfg as Record<string, unknown>);

            // Auto-allowlist the QR scanner's own `ilink_user_id` for zero-friction secure DM!
            if (creds.ownerUserId) {
              pairingStore.allowDirectly({
                channel: 'wechat',
                chatId: creds.ownerUserId,
                chatType: 'dm',
                label: `${creds.ownerUserId.split('@')[0] || 'Owner'} (QR Owner)`,
              });
              emitPairingUpdated();
            }

            await startChannelAdapter('wechat');
          }
        },
      });
    },

    getPairingState(): {
      pending: PairingRequestDto[];
      allowlist: AllowlistEntryDto[];
    } {
      return pairingStore.getState();
    },

    async approvePairing(code: string): Promise<AllowlistEntryDto | null> {
      const approved = pairingStore.approvePendingCode(code);
      if (!approved) return null;
      emitPairingUpdated();

      // Send a friendly approval confirmation back to the chat
      const target: OutboundTarget = {
        channel: approved.channel,
        chatId: approved.chatId,
      };
      await sendDirectOrOutbox(
        target,
        '✅ This chat has been approved and paired. You can start chatting now!',
      );
      return approved;
    },

    async generateOwnerPairingCode(
      channel: ChannelId,
    ): Promise<{ code: string; expiresAt: number }> {
      return pairingStore.generateOwnerCode(channel);
    },

    revokeAllowlist(channel: ChannelId, chatId: string): boolean {
      const removed = pairingStore.revoke(channel, chatId);
      if (removed) emitPairingUpdated();
      return removed;
    },

    createTurnObserver,

    async enqueueVoice(input: OutboundVoiceInput): Promise<ChannelId[]> {
      const { audio, path: filePath, name: fileName, mimeType } = input.attachment;
      if (!audio || mimeType !== 'audio/mpeg' || !host.getSession(input.sessionId)) return [];
      const channels = new Set<ChannelId>();
      for (const target of resolveTargetsForTurn(input)) {
        host.outbox.enqueue({
          channel: target.channel,
          targetKey: buildOutboxTargetKey(target),
          sessionId: input.sessionId,
          payload: { kind: 'voice', target, filePath, fileName, mimeType,
            durationMs: audio.durationMs, transcript: audio.transcript, caption: input.caption, waveform: audio.waveform },
        });
        channels.add(target.channel);
      }
      if (channels.size) {
        outboxWorker.wake();
        host.publishEvent({ type: 'outbox_updated', ...host.outbox.counts() });
      }
      return [...channels];
    },

    enqueueText(
      target: OutboundTarget,
      text: string,
      sessionId?: string,
    ): OutboxRecordDto {
      const record = host.outbox.enqueue({
        id: randomUUID(),
        channel: target.channel,
        targetKey: buildOutboxTargetKey(target),
        sessionId,
        payload: { target, kind: 'text', text },
      });
      outboxWorker.wake();
      host.publishEvent({
        type: 'outbox_updated',
        ...host.outbox.counts(),
      });
      return record;
    },

    async flushOutboxNow(): Promise<void> {
      const processed = await outboxWorker.flushOnce();
      if (processed > 0) {
        outboxWorker.wake();
      }
    },
  };
}
