import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import type { IMChannelCapabilities } from '../../../shared/protocol.js';
import type {
  CardActionResponse,
  IMChannelAdapter,
  InboundEvent,
  InboundMediaItem,
  LiveProgressHandle,
  LiveStreamHandle,
  OutboundTarget,
  VoiceOutboxPayload,
} from '../types.js';
import {
  MAX_OUTBOUND_FILE_BYTES,
  readStreamBounded,
} from '../media.js';
import {
  buildStaticReplyCard,
  defaultFeishuStopRegistry,
  FeishuCardKitStreamHandle,
  FeishuProgressCardHandle,
  isFeishuAudit230028,
  isMissingFeishuMessageError,
  sanitizeEmailsForFeishuAudit,
  type FeishuCardClient,
  type FeishuStopRegistry,
} from './feishu-cards.js';

const WS_HEALTH_CHECK_INTERVAL_MS = 15_000;
const WS_RECONNECT_OFFLINE_THRESHOLD = 4;
const WS_RECONNECT_MIN_INTERVAL_MS = 30_000;
const WS_CONNECT_TIMEOUT_MS = 30_000;
const WS_CONNECT_POLL_INTERVAL_MS = 100;
const BACKFILL_LOOKBACK_MS = 5 * 60 * 1000;
const BACKFILL_PAGE_SIZE = 50;
const BACKFILL_MAX_PAGES = 5;
const BOT_OPEN_ID_RETRY_MS = 60_000;
const CARD_ACTION_TIMEOUT_MS = 2_500;

export interface FeishuAdapterConfig {
  appId: string;
  appSecret: string;
  apiDomain?: string;
  streamingCard?: boolean;
  progressCard?: boolean;
}

export interface FeishuFileRef {
  fileKey: string;
  fileName: string;
  kind: 'file' | 'video' | 'audio';
}

export interface ExtractedFeishuContent {
  text: string;
  imageKeys: string[];
  files: FeishuFileRef[];
}

export interface FeishuSdkClient extends FeishuCardClient {
  request(args: {
    method: string;
    url: string;
    params?: Record<string, unknown>;
    data?: Record<string, unknown>;
  }): Promise<unknown>;
  im: FeishuCardClient['im'] & {
    v1: FeishuCardClient['im']['v1'] & {
      message: FeishuCardClient['im']['v1']['message'] & {
        get(args: { path: { message_id: string } }): Promise<unknown>;
        list(args: { params: Record<string, unknown> }): Promise<unknown>;
      };
      messageResource: {
        get(args: {
          path: { message_id: string; file_key: string };
          params: { type: 'image' | 'file' };
        }): Promise<{ getReadableStream(): AsyncIterable<Buffer | Uint8Array> }>;
      };
      messageReaction: {
        create(args: {
          path: { message_id: string };
          data: { reaction_type: { emoji_type: string } };
        }): Promise<unknown>;
        delete(args: {
          path: { message_id: string; reaction_id: string };
        }): Promise<unknown>;
      };
      image: {
        create(args: {
          data: { image_type: 'message'; image: Buffer };
        }): Promise<unknown>;
      };
      file: {
        create(args: {
          data: {
            file_type: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';
            file_name: string;
            duration?: number;
            file: Buffer;
          };
        }): Promise<unknown>;
      };
      chat: {
        get(args: { path: { chat_id: string } }): Promise<unknown>;
      };
    };
  };
}

export interface FeishuWsClientLike {
  start(args: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(args?: { force?: boolean }): Promise<void> | void;
  getConnectionStatus(): {
    state: string;
    nextConnectTime?: number;
  };
}

export interface FeishuAdapterDeps {
  createClient?: (config: FeishuAdapterConfig, domain: lark.Domain | string) => FeishuSdkClient;
  createWsClient?: (config: FeishuAdapterConfig, domain: lark.Domain | string) => FeishuWsClientLike;
  stopRegistry?: FeishuStopRegistry;
  onProgressCardTracked?: (messageId: string) => void;
  onProgressCardUntracked?: (messageId: string) => void;
  onStatusChange?: (connected: boolean, error?: string) => void;
  healthCheckIntervalMs?: number;
  cardActionTimeoutMs?: number;
  streamCoalesceMs?: number;
  progressThrottleMs?: number;
  progressDeleteDelayMs?: number;
}

export function resolveFeishuDomain(apiDomain?: string): lark.Domain | string {
  const configured = (apiDomain || 'open.feishu.cn')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '');
  if (
    configured === 'feishu' ||
    configured === 'feishu.cn' ||
    configured === 'open.feishu.cn' ||
    configured === 'https://open.feishu.cn'
  ) {
    return lark.Domain.Feishu;
  }
  if (
    configured === 'lark' ||
    configured === 'larksuite' ||
    configured === 'larksuite.com' ||
    configured === 'open.larksuite.com' ||
    configured === 'https://open.larksuite.com' ||
    configured === 'open.larkoffice.com' ||
    configured === 'https://open.larkoffice.com'
  ) {
    return lark.Domain.Lark;
  }
  return /^https?:\/\//.test(configured) ? configured : `https://${configured}`;
}

export function deriveStableUuid(
  seed: string | undefined,
  suffix: string,
): string | undefined {
  if (!seed) return undefined;
  const hex = createHash('sha256').update(`${seed}:${suffix}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function toEpochMs(value: string | number | undefined): number {
  const numeric = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return Date.now();
  return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
}

function getFeishuFileType(
  ext: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const map: Record<
    string,
    'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream'
  > = {
    '.pdf': 'pdf',
    '.doc': 'doc',
    '.docx': 'doc',
    '.xls': 'xls',
    '.xlsx': 'xls',
    '.ppt': 'ppt',
    '.pptx': 'ppt',
    '.mp4': 'mp4',
    '.opus': 'opus',
  };
  return map[ext.toLowerCase()] ?? 'stream';
}

/**
 * Pure parser for Feishu inbound message payloads (`text`, `post`, `image`, `file`,
 * `media`, `audio`, `sticker`, `share_chat`, `share_user`, `merge_forward`, `system`).
 */
export function extractFeishuMessageContent(
  messageType: string,
  content: string,
): ExtractedFeishuContent {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;

    if (messageType === 'text') {
      return {
        text: typeof parsed.text === 'string' ? parsed.text : '',
        imageKeys: [],
        files: [],
      };
    }

    if (messageType === 'post') {
      const lines: string[] = [];
      const imageKeys: string[] = [];
      const files: FeishuFileRef[] = [];
      const post = (parsed.post ?? parsed) as Record<string, unknown>;
      if (!post || typeof post !== 'object') {
        return { text: '', imageKeys, files };
      }

      const contentData = Array.isArray(post.content)
        ? post
        : ((post.zh_cn ??
            post.en_us ??
            Object.values(post)[0]) as Record<string, unknown> | undefined);
      if (!contentData || !Array.isArray(contentData.content)) {
        return { text: '', imageKeys, files };
      }

      if (typeof contentData.title === 'string' && contentData.title.trim()) {
        lines.push(contentData.title.trim());
      }

      for (const paragraph of contentData.content) {
        const segments = Array.isArray(paragraph)
          ? paragraph
          : paragraph && typeof paragraph === 'object'
            ? [paragraph]
            : [];
        const parts: string[] = [];
        for (const rawSeg of segments) {
          if (!rawSeg || typeof rawSeg !== 'object') continue;
          const seg = rawSeg as Record<string, unknown>;
          if ((seg.tag === 'text' || seg.tag === 'a') && typeof seg.text === 'string') {
            parts.push(seg.text);
          } else if (seg.tag === 'at') {
            const name =
              typeof seg.user_name === 'string'
                ? seg.user_name
                : typeof seg.text === 'string'
                  ? seg.text
                  : typeof seg.name === 'string'
                    ? seg.name
                    : '用户';
            parts.push(`@${name}`);
          } else if (seg.tag === 'img' && typeof seg.image_key === 'string') {
            imageKeys.push(seg.image_key);
          } else if (seg.tag === 'media' && typeof seg.file_key === 'string') {
            const fileName =
              typeof seg.file_name === 'string' && seg.file_name
                ? seg.file_name
                : `${seg.file_key}.mp4`;
            files.push({ fileKey: seg.file_key, fileName, kind: 'video' });
          } else if (seg.tag === 'emotion' && typeof seg.emoji_type === 'string') {
            parts.push(`:${seg.emoji_type}:`);
          } else if (typeof seg.text === 'string') {
            parts.push(seg.text);
          }
        }
        if (parts.length > 0) lines.push(parts.join(''));
      }

      return { text: lines.join('\n'), imageKeys, files };
    }

    if (messageType === 'image' && typeof parsed.image_key === 'string') {
      return { text: '', imageKeys: [parsed.image_key], files: [] };
    }

    if (messageType === 'file' && typeof parsed.file_key === 'string') {
      const fileName =
        typeof parsed.file_name === 'string' && parsed.file_name
          ? parsed.file_name
          : `file_${parsed.file_key}`;
      return {
        text: '',
        imageKeys: [],
        files: [{ fileKey: parsed.file_key, fileName, kind: 'file' }],
      };
    }

    if (messageType === 'media' && typeof parsed.file_key === 'string') {
      const fileName =
        typeof parsed.file_name === 'string' && parsed.file_name
          ? parsed.file_name
          : `${parsed.file_key}.mp4`;
      return {
        text: '',
        imageKeys: [],
        files: [{ fileKey: parsed.file_key, fileName, kind: 'video' }],
      };
    }

    if (messageType === 'audio') {
      const durationMs = typeof parsed.duration === 'number' ? parsed.duration : 0;
      const durationText =
        durationMs > 0 ? `: ${Math.round(durationMs / 1000)}s` : '';
      const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key : '';
      return {
        text: `[语音消息${durationText}]`,
        imageKeys: [],
        files: fileKey
          ? [{ fileKey, fileName: `voice_${fileKey}.opus`, kind: 'audio' }]
          : [],
      };
    }

    if (messageType === 'sticker') {
      const desc =
        typeof parsed.description === 'string'
          ? parsed.description
          : typeof parsed.sticker_id === 'string'
            ? parsed.sticker_id
            : '表情包';
      return { text: `[表情包: ${desc}]`, imageKeys: [], files: [] };
    }

    if (messageType === 'share_chat') {
      const name =
        typeof parsed.chat_name === 'string'
          ? parsed.chat_name
          : typeof parsed.chat_id === 'string'
            ? parsed.chat_id
            : '未知群聊';
      return { text: `[分享群聊: ${name}]`, imageKeys: [], files: [] };
    }

    if (messageType === 'share_user') {
      const name =
        typeof parsed.user_name === 'string'
          ? parsed.user_name
          : typeof parsed.user_id === 'string'
            ? parsed.user_id
            : '未知用户';
      return { text: `[分享用户: ${name}]`, imageKeys: [], files: [] };
    }

    if (messageType === 'merge_forward') {
      const items = Array.isArray(parsed.message_list)
        ? parsed.message_list
        : Array.isArray(parsed.items)
          ? parsed.items
          : [];
      if (items.length === 0) {
        return { text: '[合并转发消息]', imageKeys: [], files: [] };
      }
      const lines = ['[合并转发消息]:'];
      for (const rawItem of items.slice(0, 20)) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const sender = String(item.sender_name ?? item.sender ?? '未知');
        const body =
          typeof (item.body as { content?: unknown } | undefined)?.content === 'string'
            ? String((item.body as { content: string }).content)
            : typeof item.content === 'string'
              ? item.content
              : '';
        const subType = String(item.msg_type ?? item.message_type ?? 'text');
        const sub = extractFeishuMessageContent(subType, body);
        if (sub.text) {
          lines.push(`> ${sender}: ${sub.text.split('\n')[0]?.slice(0, 200) ?? ''}`);
        }
      }
      return { text: lines.join('\n'), imageKeys: [], files: [] };
    }

    if (messageType === 'system') {
      const body = parsed.body ?? parsed.content ?? '';
      const sysText = typeof body === 'string' ? body : JSON.stringify(body);
      return { text: `[系统消息: ${sysText.slice(0, 200)}]`, imageKeys: [], files: [] };
    }

    return { text: '', imageKeys: [], files: [] };
  } catch {
    return { text: '', imageKeys: [], files: [] };
  }
}

interface FeishuMentionRaw {
  key?: string;
  name?: string;
  id?: { open_id?: string; user_id?: string };
}

interface RawFeishuMessageInput {
  chatId: string;
  messageId: string;
  createTimeMs: number;
  messageType: string;
  content: string;
  chatType?: string;
  mentions?: FeishuMentionRaw[];
  senderOpenId?: string;
  parentId?: string;
  threadId?: string;
  rootId?: string;
}

export async function testFeishuCredentials(
  config: FeishuAdapterConfig,
  createClient?: FeishuAdapterDeps['createClient'],
): Promise<{ ok: boolean; detail: string }> {
  if (!config.appId || !config.appSecret) {
    return { ok: false, detail: 'Missing Feishu appId or appSecret' };
  }
  const domain = resolveFeishuDomain(config.apiDomain);
  const client =
    createClient?.(config, domain) ??
    (new lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      domain,
      appType: lark.AppType.SelfBuild,
    }) as unknown as FeishuSdkClient);
  try {
    const res = (await client.request({
      method: 'GET',
      url: '/open-apis/bot/v3/info/',
    })) as {
      bot?: { app_name?: string; open_id?: string };
      data?: { bot?: { app_name?: string; open_id?: string } };
    };
    const bot = res?.bot ?? res?.data?.bot;
    if (!bot?.open_id) {
      return { ok: false, detail: 'Feishu API responded without bot open_id' };
    }
    return {
      ok: true,
      detail: `Connected to Feishu bot ${bot.app_name || bot.open_id}`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export class FeishuAdapter implements IMChannelAdapter {
  readonly id = 'feishu' as const;
  readonly label = 'Feishu / Lark';
  readonly capabilities: IMChannelCapabilities;

  private readonly config: FeishuAdapterConfig;
  private readonly deps: FeishuAdapterDeps;
  private readonly domain: lark.Domain | string;

  private client: FeishuSdkClient | null = null;
  private wsClient: FeishuWsClientLike | null = null;
  private eventDispatcher: lark.EventDispatcher | null = null;
  private onEventCb: ((event: InboundEvent) => Promise<void>) | null = null;

  private botOpenId = '';
  private botOpenIdTimer: ReturnType<typeof setInterval> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private lastWsConnected = false;
  private offlineChecks = 0;
  private disconnectedSince: number | null = null;
  private reconnecting = false;
  private reconnectRequestedAt = 0;
  private backfillRunning = false;
  private lastError: string | undefined;

  private readonly knownChatIds = new Set<string>();
  private readonly chatTypeById = new Map<string, 'dm' | 'group'>();
  private readonly chatNameById = new Map<string, string>();
  private readonly lastCreateTimeByChat = new Map<string, number>();
  /** Single-lifecycle `OnIt` reaction map: chatId -> { messageId, reactionId } */
  private readonly typingReactions = new Map<
    string,
    { messageId: string; reactionId: string }
  >();

  constructor(config: FeishuAdapterConfig, deps: FeishuAdapterDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.domain = resolveFeishuDomain(config.apiDomain);
    this.capabilities = {
      markdown: 'card2',
      maxTextLength: 28_000,
      typing: true,
      threads: true,
      images: true,
      files: true,
      voice: true,
      cards: true,
      liveStream: config.streamingCard !== false,
      liveProgress: config.progressCard !== false,
      requiresPairing: false,
    };
  }

  getBotOpenId(): string {
    return this.botOpenId;
  }

  getStatusError(): string | undefined {
    return this.lastError;
  }

  isConnected(): boolean {
    if (!this.wsClient) return false;
    try {
      return this.wsClient.getConnectionStatus().state === 'connected';
    } catch {
      return false;
    }
  }

  async start(onEvent: (event: InboundEvent) => Promise<void>): Promise<void> {
    if (!this.config.appId || !this.config.appSecret) {
      throw new Error('Feishu appId and appSecret are required');
    }
    this.onEventCb = onEvent;
    this.lastError = undefined;
    this.offlineChecks = 0;
    this.disconnectedSince = null;
    this.reconnectRequestedAt = Date.now();

    this.client =
      this.deps.createClient?.(this.config, this.domain) ??
      (new lark.Client({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
        domain: this.domain,
        appType: lark.AppType.SelfBuild,
      }) as unknown as FeishuSdkClient);

    // Fail-closed mention detection until bot open_id is known
    await this.refreshBotOpenId();
    this.startBotOpenIdRetry();

    this.eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: Record<string, unknown>) => {
        const message = (data.message ?? {}) as Record<string, unknown>;
        const sender = (data.sender ?? {}) as {
          sender_id?: { open_id?: string };
        };
        await this.handleRawMessage({
          chatId: String(message.chat_id ?? ''),
          messageId: String(message.message_id ?? ''),
          createTimeMs: toEpochMs(message.create_time as string | number | undefined),
          messageType: String(message.message_type ?? ''),
          content: String(message.content ?? ''),
          chatType: typeof message.chat_type === 'string' ? message.chat_type : undefined,
          mentions: Array.isArray(message.mentions)
            ? (message.mentions as FeishuMentionRaw[])
            : undefined,
          senderOpenId: sender.sender_id?.open_id ?? '',
          parentId: typeof message.parent_id === 'string' ? message.parent_id : undefined,
          threadId: typeof message.thread_id === 'string' ? message.thread_id : undefined,
          rootId: typeof message.root_id === 'string' ? message.root_id : undefined,
        });
      },
      'card.action.trigger': async (data: Record<string, unknown>) => {
        return this.handleCardActionEvent(data);
      },
      'im.chat.member.bot.added_v1': async (data: Record<string, unknown>) => {
        const chatId = String(data.chat_id ?? '');
        if (!chatId) return;
        const chatName = typeof data.name === 'string' ? data.name : undefined;
        if (chatName) this.chatNameById.set(chatId, chatName);
        this.knownChatIds.add(chatId);
        this.chatTypeById.set(chatId, 'group');
        await this.onEventCb?.({
          kind: 'group_added',
          channel: 'feishu',
          chatId,
          chatType: 'group',
          chatName,
          timestampMs: Date.now(),
        });
      },
      'im.chat.member.bot.deleted_v1': async (data: Record<string, unknown>) => {
        const chatId = String(data.chat_id ?? '');
        if (!chatId) return;
        await this.onEventCb?.({
          kind: 'group_removed',
          channel: 'feishu',
          chatId,
          chatType: 'group',
          timestampMs: Date.now(),
        });
      },
      'im.chat.disbanded_v1': async (data: Record<string, unknown>) => {
        const chatId = String(data.chat_id ?? '');
        if (!chatId) return;
        await this.onEventCb?.({
          kind: 'group_removed',
          channel: 'feishu',
          chatId,
          chatType: 'group',
          timestampMs: Date.now(),
        });
      },
    });

    try {
      this.wsClient = await this.connectWs(this.eventDispatcher);
      this.lastWsConnected = true;
      this.startHealthMonitor();
      this.deps.onStatusChange?.(true);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.stopTimers();
      this.wsClient = null;
      this.client = null;
      this.deps.onStatusChange?.(false, this.lastError);
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopTimers();
    this.onEventCb = null;
    this.eventDispatcher = null;
    this.reconnecting = false;
    this.lastWsConnected = false;

    if (this.wsClient) {
      try {
        await this.wsClient.close({ force: true });
      } catch {
        // ignore close errors
      }
      this.wsClient = null;
    }
    this.client = null;
  }

  /** Delete orphaned progress cards persisted from a previous daemon run. */
  async cleanupStaleProgressCards(messageIds: string[]): Promise<string[]> {
    if (!this.client || messageIds.length === 0) return messageIds;
    const remaining: string[] = [];
    for (const messageId of messageIds) {
      try {
        await this.client.im.v1.message.delete({ path: { message_id: messageId } });
      } catch (err) {
        if (!isMissingFeishuMessageError(err)) {
          remaining.push(messageId);
        }
      }
    }
    return remaining;
  }

  async sendText(
    target: OutboundTarget,
    text: string,
    card?: Record<string, unknown>,
  ): Promise<string | undefined> {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    const client = this.client;

    const sendPayload = async (msgText: string): Promise<string | undefined> => {
      const cardObj = card ?? buildStaticReplyCard(msgText, 'completed');
      const cardContent = JSON.stringify(cardObj);
      const replyInThread =
        target.replyInThread === true || Boolean(target.threadId?.trim());

      if (target.replyToMessageId) {
        try {
          const res = (await client.im.v1.message.reply({
            path: { message_id: target.replyToMessageId },
            data: {
              content: cardContent,
              msg_type: 'interactive',
              reply_in_thread: replyInThread,
              uuid: target.idempotencyKey,
            },
          })) as { data?: { message_id?: string }; message_id?: string };
          return res?.data?.message_id ?? res?.message_id;
        } catch (err) {
          if (isFeishuAudit230028(err)) throw err;
          const res = (await client.im.v1.message.reply({
            path: { message_id: target.replyToMessageId },
            data: {
              content: JSON.stringify({ text: msgText }),
              msg_type: 'text',
              reply_in_thread: replyInThread,
              uuid: target.idempotencyKey,
            },
          })) as { data?: { message_id?: string }; message_id?: string };
          return res?.data?.message_id ?? res?.message_id;
        }
      }

      const receiveIdType = target.chatId.startsWith('ou_') ? 'open_id' : 'chat_id';
      try {
        const res = (await client.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: {
            receive_id: target.chatId,
            msg_type: 'interactive',
            content: cardContent,
            uuid: target.idempotencyKey,
          },
        })) as { data?: { message_id?: string }; message_id?: string };
        return res?.data?.message_id ?? res?.message_id;
      } catch (err) {
        if (isFeishuAudit230028(err)) throw err;
        const res = (await client.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: {
            receive_id: target.chatId,
            msg_type: 'text',
            content: JSON.stringify({ text: msgText }),
            uuid: target.idempotencyKey,
          },
        })) as { data?: { message_id?: string }; message_id?: string };
        return res?.data?.message_id ?? res?.message_id;
      }
    };

    let sentMsgId: string | undefined;
    try {
      sentMsgId = await sendPayload(text);
    } catch (err) {
      if (!isFeishuAudit230028(err)) throw err;
      sentMsgId = await sendPayload(sanitizeEmailsForFeishuAudit(text));
    }

    // Optional Feishu urgent/加急 notification
    const urgentIds = target.urgentUserIds?.filter(Boolean);
    if (sentMsgId && urgentIds && urgentIds.length > 0) {
      try {
        await client.request({
          method: 'PATCH',
          url: `/open-apis/im/v1/messages/${sentMsgId}/urgent_app`,
          params: { user_id_type: 'open_id' },
          data: { user_id_list: urgentIds },
        });
      } catch {
        // Urgent notification is best-effort
      }
    }

    return sentMsgId;
  }

  async sendImage(
    target: OutboundTarget,
    data: Buffer,
    _mimeType: string,
    caption?: string,
  ): Promise<void> {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    const uploadRes = (await this.client.im.v1.image.create({
      data: { image_type: 'message', image: data },
    })) as { image_key?: string; data?: { image_key?: string } } | null;

    const imageKey = uploadRes?.image_key ?? uploadRes?.data?.image_key;
    if (!imageKey) {
      throw new Error('Feishu image upload returned no image_key');
    }

    const content = JSON.stringify({ image_key: imageKey });
    const replyInThread =
      target.replyInThread === true || Boolean(target.threadId?.trim());
    const receiveIdType = target.chatId.startsWith('ou_') ? 'open_id' : 'chat_id';

    if (target.replyToMessageId) {
      await this.client.im.v1.message.reply({
        path: { message_id: target.replyToMessageId },
        data: {
          msg_type: 'image',
          content,
          reply_in_thread: replyInThread,
          uuid: target.idempotencyKey,
        },
      });
    } else {
      await this.client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: target.chatId,
          msg_type: 'image',
          content,
          uuid: target.idempotencyKey,
        },
      });
    }

    if (caption) {
      const captionUuid = deriveStableUuid(target.idempotencyKey, 'caption');
      const captionContent = JSON.stringify({ text: caption });
      if (target.replyToMessageId) {
        await this.client.im.v1.message.reply({
          path: { message_id: target.replyToMessageId },
          data: {
            msg_type: 'text',
            content: captionContent,
            reply_in_thread: replyInThread,
            uuid: captionUuid,
          },
        });
      } else {
        await this.client.im.v1.message.create({
          params: { receive_id_type: receiveIdType },
          data: {
            receive_id: target.chatId,
            msg_type: 'text',
            content: captionContent,
            uuid: captionUuid,
          },
        });
      }
    }
  }

  async sendFile(target: OutboundTarget, filePath: string, fileName: string): Promise<void> {
    await this.sendUploadedMedia(target, await fs.readFile(filePath), fileName, 'file');
  }

  async sendVoice(target: OutboundTarget, voice: VoiceOutboxPayload, media: readonly Buffer[]): Promise<void> {
    const opus = media[0];
    if (!opus?.length) throw Object.assign(new Error('Feishu voice is empty'), { permanent: true });
    await this.sendUploadedMedia(target, opus, 'voice.opus', 'audio', Math.round(voice.durationMs));
    if (voice.caption) {
      const uuid = target.idempotencyKey
        ? createHash('sha256').update(target.idempotencyKey + ':caption').digest('hex').slice(0, 32)
        : undefined;
      // Use a separate plain-text message; a caption failure must not repeat the voice bubble.
      await this.sendMediaMessage({ ...target, idempotencyKey: uuid }, 'text', { text: voice.caption }).catch(() => {});
    }
  }

  private async sendUploadedMedia(
    target: OutboundTarget, buffer: Buffer, fileName: string, kind: 'file' | 'audio', duration?: number,
  ): Promise<void> {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    if (buffer.length > MAX_OUTBOUND_FILE_BYTES) {
      throw Object.assign(new Error(`File exceeds Feishu 30MB limit (${buffer.length} bytes)`), { permanent: true });
    }
    const res = (await this.client.im.v1.file.create({
      data: { file_type: kind === 'audio' ? 'opus' : getFeishuFileType(path.extname(fileName)),
        file_name: fileName, file: buffer, ...(duration === undefined ? {} : { duration }) },
    })) as { code?: number; file_key?: string; data?: { file_key?: string } } | null;
    if (res?.code) throw Object.assign(new Error(`Feishu file upload failed (${res.code})`), { code: res.code });
    const fileKey = res?.file_key ?? res?.data?.file_key;
    if (!fileKey) throw new Error('Feishu file upload returned no file_key');
    await this.sendMediaMessage(target, kind, { file_key: fileKey });
  }

  private async sendMediaMessage(
    target: OutboundTarget, msgType: 'file' | 'audio' | 'text', body: Record<string, string>,
  ): Promise<void> {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    const data = { msg_type: msgType, content: JSON.stringify(body), uuid: target.idempotencyKey };
    const res = (target.replyToMessageId
      ? await this.client.im.v1.message.reply({
        path: { message_id: target.replyToMessageId },
        data: { ...data, reply_in_thread: target.replyInThread === true || Boolean(target.threadId?.trim()) },
      })
      : await this.client.im.v1.message.create({
        params: { receive_id_type: target.chatId.startsWith('ou_') ? 'open_id' : 'chat_id' },
        data: { ...data, receive_id: target.chatId },
      })) as { code?: number } | null;
    if (res?.code) throw Object.assign(new Error(`Feishu ${msgType} send failed (${res.code})`), { code: res.code });
  }

  /**
   * Single-lifecycle `OnIt` reaction for typing/processing feedback.
   * Never adds duplicate reactions for the same chat.
   */
  async setTyping(
    chatId: string,
    active: boolean,
    anchorMsgId?: string,
  ): Promise<void> {
    if (!this.client) return;
    if (active) {
      if (!anchorMsgId || this.typingReactions.has(chatId)) return;
      try {
        const res = (await this.client.im.v1.messageReaction.create({
          path: { message_id: anchorMsgId },
          data: { reaction_type: { emoji_type: 'OnIt' } },
        })) as { data?: { reaction_id?: string } };
        const reactionId = res?.data?.reaction_id;
        if (reactionId) {
          this.typingReactions.set(chatId, { messageId: anchorMsgId, reactionId });
        }
      } catch {
        // Best-effort reaction
      }
      return;
    }

    const existing = this.typingReactions.get(chatId);
    if (!existing) return;
    this.typingReactions.delete(chatId);
    try {
      await this.client.im.v1.messageReaction.delete({
        path: {
          message_id: existing.messageId,
          reaction_id: existing.reactionId,
        },
      });
    } catch {
      // Best-effort removal
    }
  }

  startProgress(
    target: OutboundTarget,
    opts: { title?: string; model?: string; onStop?: () => Promise<boolean> },
  ): LiveProgressHandle {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    return new FeishuProgressCardHandle({
      client: this.client,
      target,
      title: opts.title,
      modelLabel: opts.model,
      onStop: opts.onStop,
      stopRegistry: this.deps.stopRegistry ?? defaultFeishuStopRegistry,
      flushIntervalMs: this.deps.progressThrottleMs,
      completionDeleteDelayMs: this.deps.progressDeleteDelayMs,
      onCardTracked: this.deps.onProgressCardTracked,
      onCardUntracked: this.deps.onProgressCardUntracked,
    });
  }

  startStream(target: OutboundTarget): LiveStreamHandle {
    if (!this.client) throw new Error('Feishu adapter is not connected');
    return new FeishuCardKitStreamHandle({
      client: this.client,
      target,
      coalesceIntervalMs: this.deps.streamCoalesceMs,
      useCardKit: this.config.streamingCard !== false,
    });
  }

  /** Exposed for health-monitor & reconnect backfill testing */
  async runBackfill(): Promise<void> {
    if (!this.client || this.backfillRunning) return;
    const chatIds = Array.from(this.knownChatIds);
    if (chatIds.length === 0) return;

    this.backfillRunning = true;
    try {
      const recoveredFrom = this.disconnectedSince ?? Date.now();
      for (const chatId of chatIds) {
        const lastSeen = this.lastCreateTimeByChat.get(chatId) ?? 0;
        const baseTs = lastSeen > 0 ? lastSeen : recoveredFrom;
        const sinceMs = Math.max(0, baseTs - BACKFILL_LOOKBACK_MS);
        try {
          await this.backfillChat(chatId, sinceMs);
        } catch {
          // Continue backfilling other chats
        }
      }
    } finally {
      this.backfillRunning = false;
    }
  }

  /** Exposed for health-monitor unit testing */
  async checkConnectionHealth(): Promise<void> {
    if (!this.wsClient || this.reconnecting) return;
    let status: { state: string; nextConnectTime?: number };
    try {
      status = this.wsClient.getConnectionStatus();
    } catch {
      return;
    }

    if (status.state === 'connected') {
      this.offlineChecks = 0;
      if (!this.lastWsConnected) {
        this.lastWsConnected = true;
        this.deps.onStatusChange?.(true);
        await this.runBackfill();
        this.disconnectedSince = null;
      }
      return;
    }

    if (this.lastWsConnected) {
      this.disconnectedSince = Date.now();
      this.lastWsConnected = false;
      this.deps.onStatusChange?.(false, 'Feishu WebSocket offline');
    }

    const now = Date.now();
    const nextReady = !status.nextConnectTime || status.nextConnectTime <= now;
    if (!nextReady) return;

    this.offlineChecks += 1;
    if (
      this.offlineChecks >= WS_RECONNECT_OFFLINE_THRESHOLD &&
      now - this.reconnectRequestedAt >= WS_RECONNECT_MIN_INTERVAL_MS
    ) {
      await this.forceReconnect();
    }
  }

  // ─── Internal Helpers ────────────────────────────────────────

  private async connectWs(
    dispatcher: lark.EventDispatcher,
  ): Promise<FeishuWsClientLike> {
    const ws =
      this.deps.createWsClient?.(this.config, this.domain) ??
      (new lark.WSClient({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
        domain: this.domain,
        loggerLevel: lark.LoggerLevel.info,
      }) as unknown as FeishuWsClientLike);

    await ws.start({ eventDispatcher: dispatcher });
    const deadline = Date.now() + WS_CONNECT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const status = ws.getConnectionStatus();
      if (status.state === 'connected') return ws;
      if (status.state === 'failed') {
        await ws.close({ force: true });
        throw new Error('Feishu WebSocket connection failed');
      }
      await new Promise((resolve) => setTimeout(resolve, WS_CONNECT_POLL_INTERVAL_MS));
    }
    await ws.close({ force: true });
    throw new Error(`Feishu WebSocket timed out after ${WS_CONNECT_TIMEOUT_MS}ms`);
  }

  private async forceReconnect(): Promise<void> {
    if (this.reconnecting || !this.eventDispatcher) return;
    this.reconnecting = true;
    this.reconnectRequestedAt = Date.now();
    this.offlineChecks = 0;
    try {
      if (this.wsClient) {
        try {
          await this.wsClient.close({ force: true });
        } catch {
          // ignore
        }
      }
      this.wsClient = await this.connectWs(this.eventDispatcher);
      this.lastWsConnected = true;
      this.deps.onStatusChange?.(true);
      await this.runBackfill();
      this.disconnectedSince = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.deps.onStatusChange?.(false, this.lastError);
    } finally {
      this.reconnecting = false;
    }
  }

  private async refreshBotOpenId(): Promise<void> {
    if (!this.client || this.botOpenId) return;
    try {
      const res = (await this.client.request({
        method: 'GET',
        url: '/open-apis/bot/v3/info/',
      })) as {
        bot?: { open_id?: string };
        data?: { bot?: { open_id?: string } };
      };
      const openId = res?.bot?.open_id ?? res?.data?.bot?.open_id ?? '';
      if (openId) {
        this.botOpenId = openId;
        if (this.botOpenIdTimer) {
          clearInterval(this.botOpenIdTimer);
          this.botOpenIdTimer = null;
        }
      }
    } catch {
      // Fail-closed until next retry
    }
  }

  private startBotOpenIdRetry(): void {
    if (this.botOpenId || this.botOpenIdTimer) return;
    this.botOpenIdTimer = setInterval(() => {
      void this.refreshBotOpenId();
    }, BOT_OPEN_ID_RETRY_MS);
    this.botOpenIdTimer.unref?.();
  }

  private startHealthMonitor(): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      void this.checkConnectionHealth();
    }, this.deps.healthCheckIntervalMs ?? WS_HEALTH_CHECK_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.botOpenIdTimer) {
      clearInterval(this.botOpenIdTimer);
      this.botOpenIdTimer = null;
    }
  }

  private async resolveChatName(
    chatId: string,
    chatType: 'dm' | 'group',
  ): Promise<string | undefined> {
    if (chatType === 'dm') return '飞书私聊';
    const cached = this.chatNameById.get(chatId);
    if (cached) return cached;
    if (!this.client) return undefined;
    try {
      const res = (await this.client.im.v1.chat.get({
        path: { chat_id: chatId },
      })) as { data?: { name?: string } };
      const name = res?.data?.name;
      if (name) {
        this.chatNameById.set(chatId, name);
        return name;
      }
    } catch {
      // Missing im:chat:readonly scope — fall back gracefully
    }
    return undefined;
  }

  private async expandMergeForward(messageId: string): Promise<string | null> {
    if (!this.client) return null;
    try {
      const resp = (await this.client.im.v1.message.get({
        path: { message_id: messageId },
      })) as {
        data?: {
          items?: Array<{
            sender?: { id?: string; sender_type?: string };
            msg_type?: string;
            body?: { content?: string };
          }>;
        };
      };
      const items = resp?.data?.items;
      if (!Array.isArray(items) || items.length === 0) return null;
      const lines = ['[合并转发消息]:'];
      for (const item of items.slice(0, 30)) {
        const sender =
          item.sender?.sender_type === 'user'
            ? item.sender.id?.slice(0, 10) || '用户'
            : '系统';
        const sub = extractFeishuMessageContent(
          item.msg_type ?? 'text',
          item.body?.content ?? '',
        );
        if (sub.text) {
          lines.push(`> ${sender}: ${sub.text.split('\n')[0]?.slice(0, 300) ?? ''}`);
        } else if (sub.imageKeys.length > 0) {
          lines.push(`> ${sender}: [图片]`);
        } else if (sub.files.length > 0) {
          lines.push(`> ${sender}: [文件]`);
        }
      }
      if (items.length > 30) {
        lines.push(`> ... 共 ${items.length} 条消息`);
      }
      return lines.length > 1 ? lines.join('\n') : null;
    } catch {
      return null;
    }
  }

  private async backfillChat(chatId: string, sinceMs: number): Promise<void> {
    if (!this.client) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = Math.max(0, Math.floor(sinceMs / 1000));
    const params: Record<string, unknown> = {
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: 'ByCreateTimeDesc',
      start_time: String(startSec),
      end_time: String(nowSec),
      page_size: BACKFILL_PAGE_SIZE,
    };

    for (let page = 0; page < BACKFILL_MAX_PAGES; page += 1) {
      const resp = (await this.client.im.v1.message.list({ params })) as {
        data?: {
          items?: Array<Record<string, unknown>>;
          has_more?: boolean;
          page_token?: string;
        };
      };
      const items = resp?.data?.items ?? [];
      const msgs: RawFeishuMessageInput[] = items
        .filter((item) => {
          if (item.deleted === true || !item.message_id) return false;
          const sender = item.sender as { sender_type?: string } | undefined;
          if (sender?.sender_type === 'app') return false;
          return true;
        })
        .map((item) => {
          const sender = item.sender as
            | { id?: string; sender_id?: { open_id?: string } }
            | undefined;
          const body = item.body as { content?: string } | undefined;
          return {
            chatId,
            messageId: String(item.message_id),
            createTimeMs: toEpochMs(item.create_time as string | number | undefined),
            messageType: String(item.msg_type ?? item.message_type ?? ''),
            content: String(body?.content ?? item.content ?? ''),
            chatType:
              typeof item.chat_type === 'string'
                ? item.chat_type
                : this.chatTypeById.get(chatId) === 'dm'
                  ? 'p2p'
                  : 'group',
            mentions: Array.isArray(item.mentions)
              ? (item.mentions as FeishuMentionRaw[])
              : undefined,
            senderOpenId: sender?.sender_id?.open_id ?? sender?.id ?? '',
            parentId: typeof item.parent_id === 'string' ? item.parent_id : undefined,
            threadId: typeof item.thread_id === 'string' ? item.thread_id : undefined,
            rootId: typeof item.root_id === 'string' ? item.root_id : undefined,
          };
        })
        .sort((a, b) => a.createTimeMs - b.createTimeMs);

      for (const msg of msgs) {
        await this.handleRawMessage(msg);
      }

      if (!resp?.data?.has_more || !resp.data.page_token) break;
      params.page_token = resp.data.page_token;
    }
  }

  private async handleRawMessage(raw: RawFeishuMessageInput): Promise<void> {
    if (!raw.chatId || !raw.messageId || !this.onEventCb) return;

    const chatType: 'dm' | 'group' = raw.chatType === 'p2p' ? 'dm' : 'group';
    this.knownChatIds.add(raw.chatId);
    this.chatTypeById.set(raw.chatId, chatType);
    const prevTs = this.lastCreateTimeByChat.get(raw.chatId) ?? 0;
    if (raw.createTimeMs > prevTs) {
      this.lastCreateTimeByChat.set(raw.chatId, raw.createTimeMs);
    }

    let content = raw.content;
    let messageType = raw.messageType;
    if (messageType === 'merge_forward') {
      const expanded = await this.expandMergeForward(raw.messageId);
      if (expanded) {
        content = JSON.stringify({ text: expanded });
        messageType = 'text';
      }
    }

    const extracted = extractFeishuMessageContent(messageType, content);
    let text = extracted.text;

    // Replace mention placeholder keys (`@_user_1`) with `@DisplayName`
    const normalizedMentions: NonNullable<InboundEvent['mentions']> = [];
    if (raw.mentions) {
      for (const mention of raw.mentions) {
        if (mention.key) {
          text = text.replace(mention.key, `@${mention.name ?? ''}`);
        }
        const openId = mention.id?.open_id;
        // Fail-closed: only mark isBot=true when botOpenId has been resolved
        const isBot = Boolean(this.botOpenId && openId && openId === this.botOpenId);
        normalizedMentions.push({
          id: openId,
          name: mention.name,
          isBot,
        });
      }
    }

    const media: InboundMediaItem[] = [];
    const client = this.client;
    for (const imageKey of extracted.imageKeys) {
      media.push({
        kind: 'image',
        fileName: `feishu_img_${imageKey.slice(-8)}.png`,
        download: async (maxBytes: number) => {
          if (!client) return null;
          const res = await client.im.v1.messageResource.get({
            path: { message_id: raw.messageId, file_key: imageKey },
            params: { type: 'image' },
          });
          return readStreamBounded(res.getReadableStream(), maxBytes, 'Feishu image');
        },
      });
    }
    for (const f of extracted.files) {
      media.push({
        kind: f.kind,
        fileName: f.fileName,
        download: async (maxBytes: number) => {
          if (!client) return null;
          const res = await client.im.v1.messageResource.get({
            path: { message_id: raw.messageId, file_key: f.fileKey },
            params: { type: 'file' },
          });
          return readStreamBounded(
            res.getReadableStream(),
            maxBytes,
            `Feishu ${f.kind}`,
          );
        },
      });
    }

    if (!text.trim() && media.length === 0) return;

    const chatName = await this.resolveChatName(raw.chatId, chatType);
    const hasThread = Boolean(raw.threadId || raw.rootId || raw.parentId);

    await this.onEventCb({
      kind: 'message',
      channel: 'feishu',
      hasInboundVoice: messageType === 'audio',
      chatId: raw.chatId,
      chatType,
      chatName,
      externalMessageId: raw.messageId,
      senderId: raw.senderOpenId || undefined,
      senderName: raw.senderOpenId || undefined,
      text,
      mentions: normalizedMentions.length > 0 ? normalizedMentions : undefined,
      thread: hasThread
        ? {
            threadId: raw.threadId,
            rootId: raw.rootId,
            replyToId: raw.parentId,
          }
        : undefined,
      media: media.length > 0 ? media : undefined,
      timestampMs: raw.createTimeMs,
    });
  }

  /**
   * Handle Feishu `card.action.trigger` with a strict 2.5s timeout SLA (Feishu enforces 3s).
   */
  private async handleCardActionEvent(
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onEventCb) {
      return { toast: { type: 'warning', content: '服务尚未就绪' } };
    }

    const timeoutMs = this.deps.cardActionTimeoutMs ?? CARD_ACTION_TIMEOUT_MS;
    const actionObj = (data.action ?? {}) as Record<string, unknown>;
    const valueObj = (actionObj.value ?? {}) as Record<string, unknown>;
    const contextObj = (data.context ?? {}) as Record<string, unknown>;
    const operatorObj = (data.operator ?? {}) as Record<string, unknown>;

    const chatId = String(contextObj.open_chat_id ?? valueObj.chatId ?? '');
    const actionId =
      typeof valueObj.action_id === 'string' ? valueObj.action_id : undefined;

    const response = await new Promise<CardActionResponse>((resolve) => {
      let settled = false;
      const done = (res: CardActionResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        done({ toast: { type: 'info', content: '操作已提交，正在处理…' } });
      }, timeoutMs);
      timer.unref?.();

      void this.onEventCb!({
        kind: 'card_action',
        channel: 'feishu',
        chatId,
        chatType: 'group',
        senderId:
          typeof operatorObj.open_id === 'string' ? operatorObj.open_id : undefined,
        action: {
          actionId,
          payload: data,
          respond: done,
        },
        timestampMs: Date.now(),
      })
        .then(() => {
          if (!settled) {
            done({ toast: { type: 'warning', content: '无法识别此操作' } });
          }
        })
        .catch(() => {
          done({ toast: { type: 'error', content: '操作失败，请稍后重试' } });
        });
    });

    return {
      ...(response.toast ? { toast: response.toast } : {}),
      ...(response.card
        ? { card: { type: 'raw', data: response.card } }
        : {}),
    };
  }
}
