import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import QRCode from 'qrcode';
import type { IMChannelCapabilities } from '../../../shared/protocol.js';
import type {
  IMChannelAdapter,
  InboundEvent,
  InboundMediaItem,
  OutboundTarget,
} from '../types.js';
import { MAX_OUTBOUND_FILE_BYTES } from '../media.js';
import {
  DEFAULT_WECHAT_CDN_BASE,
  downloadAndDecryptMedia,
  randomWechatUin,
  uploadMediaFile,
  WECHAT_ERRCODE_SESSION_EXPIRED,
} from './wechat-crypto.js';

export const DEFAULT_WECHAT_BASE_URL = 'https://ilinkai.weixin.qq.com';
const WECHAT_QR_BOT_TYPE = '3';
const MSG_SPLIT_LIMIT = 2_000;
const DEFAULT_LONGPOLL_TIMEOUT_MS = 35_000;
const LONGPOLL_EXTRA_TIMEOUT_MS = 5_000;
const RECONNECT_MIN_DELAY_MS = 3_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
const CONTEXT_TOKEN_LRU_MAX = 200;
const CHANNEL_VERSION = '0.1.0';

// iLink protocol constants
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_ITEM_TYPE_TEXT = 1;
const MESSAGE_ITEM_TYPE_IMAGE = 2;
const MESSAGE_ITEM_TYPE_VOICE = 3;
const MESSAGE_ITEM_TYPE_FILE = 4;
const MESSAGE_ITEM_TYPE_VIDEO = 5;
const MESSAGE_STATE_FINISH = 2;
const UPLOAD_MEDIA_TYPE_FILE = 3;
export { WECHAT_ERRCODE_SESSION_EXPIRED } from './wechat-crypto.js';

export interface WeChatAdapterConfig {
  botToken: string;
  ilinkBotId: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
}

export interface WeChatPersistedState {
  getUpdatesBuf?: string;
  contextTokens?: Record<string, { token: string; updatedAt: number }>;
}

export interface WeChatAdapterDeps {
  fetchImpl?: typeof fetch;
  loadState?: () => WeChatPersistedState | null;
  saveState?: (state: WeChatPersistedState) => void;
  onStatusChange?: (
    state: 'connected' | 'reconnecting' | 'expired' | 'error',
    error?: string,
  ) => void;
  reconnectMinDelayMs?: number;
  reconnectMaxDelayMs?: number;
  now?: () => number;
}

interface CDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
}

interface WeChatMessageItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: CDNMedia; aeskey?: string };
  voice_item?: { media?: CDNMedia; text?: string };
  file_item?: { media?: CDNMedia; file_name?: string; len?: string };
  video_item?: { media?: CDNMedia };
}

interface WeChatInboundMsg {
  seq?: number;
  message_id?: number | string;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  message_type?: number;
  item_list?: WeChatMessageItem[];
  context_token?: string;
}

interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeChatInboundMsg[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export function markdownToWeChatPlainText(md: string): string {
  let text = md;
  text = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, code: string) =>
    code.replace(/\n$/, ''),
  );
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
  text = text.replace(/\*\*(.+?)\*\*/g, '$1');
  text = text.replace(/__(.+?)__/g, '$1');
  text = text.replace(/~~(.+?)~~/g, '$1');
  text = text.replace(/(?<!\w)\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, '$1');
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '$1');
  return text;
}

export function splitWeChatChunks(
  text: string,
  limit = MSG_SPLIT_LIMIT,
): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n\n', limit);
    if (splitIdx < limit * 0.3) splitIdx = remaining.lastIndexOf('\n', limit);
    if (splitIdx < limit * 0.3) splitIdx = remaining.lastIndexOf(' ', limit);
    if (splitIdx < limit * 0.3) splitIdx = limit;
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }
  return chunks;
}

// ─── WeChat iLink QR Login Flow ────────────────────────────────

export interface WeChatQrLoginResult {
  qrDataUrl?: string;
  qrUrl?: string;
  message: string;
}

export interface WeChatQrCredentials {
  botToken: string;
  ilinkBotId: string;
  baseUrl?: string;
  ownerUserId?: string;
}

export interface WeChatQrPollUpdate {
  state: 'qrcode' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrDataUrl?: string;
  qrUrl?: string;
  message?: string;
  credentials?: WeChatQrCredentials;
}

export async function startWeChatQrLoginFlow(opts: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  onUpdate: (update: WeChatQrPollUpdate) => Promise<void> | void;
  maxPollCycles?: number;
  pollTimeoutMs?: number;
  abortSignal?: AbortSignal;
}): Promise<WeChatQrLoginResult> {
  const baseUrl = (opts.baseUrl || DEFAULT_WECHAT_BASE_URL).replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? fetch;

  const qrRes = await fetchFn(
    `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(WECHAT_QR_BOT_TYPE)}`,
    { signal: AbortSignal.timeout(15_000) },
  );
  if (!qrRes.ok) {
    throw new Error(`WeChat get_bot_qrcode failed: HTTP ${qrRes.status}`);
  }
  const qrData = (await qrRes.json()) as {
    qrcode?: string;
    qrcode_img_content?: string;
  };
  if (!qrData.qrcode) {
    throw new Error('WeChat get_bot_qrcode returned no qrcode');
  }

  let qrDataUrl: string | undefined;
  if (qrData.qrcode_img_content) {
    try {
      qrDataUrl = await QRCode.toDataURL(qrData.qrcode_img_content, {
        width: 512,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
      });
    } catch {
      // Leave qrUrl available even if image generation fails
    }
  }

  const initial: WeChatQrLoginResult = {
    qrDataUrl,
    qrUrl: qrData.qrcode_img_content,
    message: 'Scan the QR code with WeChat to link your personal bot.',
  };

  await opts.onUpdate({
    state: 'qrcode',
    qrDataUrl,
    qrUrl: qrData.qrcode_img_content,
    message: initial.message,
  });

  // Launch background status poller
  const qrcodeToken = qrData.qrcode;
  const maxCycles = opts.maxPollCycles ?? 10;
  const pollTimeoutMs = opts.pollTimeoutMs ?? 35_000;

  void (async () => {
    let lastScannedEmitted = false;
    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      if (opts.abortSignal?.aborted) return;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), pollTimeoutMs);
        timer.unref?.();
        const onOuterAbort = () => controller.abort();
        opts.abortSignal?.addEventListener('abort', onOuterAbort, { once: true });

        let statusRes: Response;
        try {
          statusRes = await fetchFn(
            `${baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcodeToken)}`,
            {
              headers: { 'iLink-App-ClientVersion': '1' },
              signal: controller.signal,
            },
          );
        } finally {
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener('abort', onOuterAbort);
        }

        if (!statusRes.ok) {
          await opts.onUpdate({
            state: 'error',
            message: `QR status poll failed: HTTP ${statusRes.status}`,
          });
          return;
        }

        const data = (await statusRes.json()) as {
          status?: 'wait' | 'scaned' | 'scanned' | 'confirmed' | 'expired';
          bot_token?: string;
          ilink_bot_id?: string;
          baseurl?: string;
          ilink_user_id?: string;
        };

        if (data.status === 'confirmed' && data.bot_token && data.ilink_bot_id) {
          await opts.onUpdate({
            state: 'confirmed',
            message: 'WeChat login confirmed.',
            credentials: {
              botToken: data.bot_token,
              ilinkBotId: data.ilink_bot_id.replace(/[^a-zA-Z0-9@._-]/g, ''),
              baseUrl: data.baseurl || undefined,
              ownerUserId: data.ilink_user_id || undefined,
            },
          });
          return;
        }

        if (data.status === 'expired') {
          await opts.onUpdate({
            state: 'expired',
            message: 'WeChat QR code expired. Generate a new code to retry.',
          });
          return;
        }

        if (
          (data.status === 'scaned' || data.status === 'scanned') &&
          !lastScannedEmitted
        ) {
          lastScannedEmitted = true;
          await opts.onUpdate({
            state: 'scanned',
            message: 'QR code scanned — confirm login on your phone.',
          });
        }
      } catch (err) {
        if (opts.abortSignal?.aborted) return;
        // AbortError on a 35s long-poll just means keep polling next cycle
        if (err instanceof Error && err.name === 'AbortError') continue;
        await opts.onUpdate({
          state: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    await opts.onUpdate({
      state: 'expired',
      message: 'WeChat QR login timed out.',
    });
  })();

  return initial;
}

// ─── WeChat iLink Adapter ──────────────────────────────────────

export class WeChatAdapter implements IMChannelAdapter {
  readonly id = 'wechat' as const;
  readonly label = 'WeChat (iLink)';
  readonly capabilities: IMChannelCapabilities = {
    markdown: 'plain',
    maxTextLength: MSG_SPLIT_LIMIT,
    typing: true,
    threads: false,
    images: false,
    files: true,
    voice: false,
    cards: false,
    liveStream: false,
    liveProgress: false,
    requiresPairing: true,
  };

  private readonly config: WeChatAdapterConfig;
  private readonly deps: WeChatAdapterDeps;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly baseUrl: string;
  private readonly cdnBaseUrl: string;
  private readonly wechatUin: string;

  private getUpdatesBuf = '';
  private readonly contextTokens = new Map<
    string,
    { token: string; updatedAt: number }
  >();
  private longpollTimeoutMs = DEFAULT_LONGPOLL_TIMEOUT_MS;
  private stopping = false;
  private connected = false;
  private expired = false;
  private lastError: string | undefined;
  private cancelSleep: (() => void) | null = null;
  private activePollAbort: AbortController | null = null;
  private pollPromise: Promise<void> | null = null;

  constructor(config: WeChatAdapterConfig, deps: WeChatAdapterDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.nowFn = deps.now ?? (() => Date.now());
    this.baseUrl = (config.baseUrl || DEFAULT_WECHAT_BASE_URL).replace(/\/+$/, '');
    this.cdnBaseUrl = (config.cdnBaseUrl || DEFAULT_WECHAT_CDN_BASE).replace(
      /\/+$/,
      '',
    );
    this.wechatUin = randomWechatUin();
    this.hydratePersistedState();
  }

  isConnected(): boolean {
    return this.connected && !this.stopping && !this.expired;
  }

  isExpired(): boolean {
    return this.expired;
  }

  getStatusError(): string | undefined {
    return this.lastError;
  }

  getCursor(): string {
    return this.getUpdatesBuf;
  }

  getContextToken(userId: string): string | undefined {
    return this.contextTokens.get(userId)?.token;
  }

  async start(onEvent: (event: InboundEvent) => Promise<void>): Promise<void> {
    if (!this.config.botToken || !this.config.ilinkBotId) {
      throw new Error('WeChat botToken and ilinkBotId are required');
    }
    this.stopping = false;
    this.expired = false;
    this.lastError = undefined;
    this.connected = true;
    this.deps.onStatusChange?.('connected');

    this.pollPromise = this.pollLoop(onEvent).finally(() => {
      this.pollPromise = null;
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connected = false;
    this.activePollAbort?.abort();
    this.activePollAbort = null;
    this.cancelSleep?.();
    this.cancelSleep = null;
    if (this.pollPromise) {
      await this.pollPromise.catch(() => {});
    }
  }

  async sendText(target: OutboundTarget, text: string): Promise<string | undefined> {
    const contextToken = this.requireContextToken(target.chatId);
    const chunks = splitWeChatChunks(markdownToWeChatPlainText(text), MSG_SPLIT_LIMIT);
    let firstClientId: string | undefined;
    for (const chunk of chunks) {
      const clientId = await this.sendItem(target, contextToken, {
        type: MESSAGE_ITEM_TYPE_TEXT, text_item: { text: chunk },
      });
      firstClientId ??= clientId;
    }
    return firstClientId;
  }

  async sendFile(target: OutboundTarget, filePath: string, fileName: string): Promise<void> {
    this.requireContextToken(target.chatId); // Do not upload without a valid reply context.
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_OUTBOUND_FILE_BYTES) {
      throw Object.assign(new Error('Invalid WeChat file or file exceeds 30MB limit'), { permanent: true });
    }
    const uploaded = await uploadMediaFile({
      filePath, toUserId: target.chatId, baseUrl: this.baseUrl, cdnBaseUrl: this.cdnBaseUrl,
      token: this.config.botToken, mediaType: UPLOAD_MEDIA_TYPE_FILE, fetchImpl: this.fetchFn,
    }).catch((error: unknown) => {
      if ((error as { code?: number } | null)?.code === WECHAT_ERRCODE_SESSION_EXPIRED) this.markSessionExpired();
      throw error;
    });
    await this.sendItem(target, this.requireContextToken(target.chatId), {
      type: MESSAGE_ITEM_TYPE_FILE,
      file_item: {
        file_name: fileName,
        len: String(uploaded.fileSize),
        media: {
          encrypt_query_param: uploaded.downloadEncryptedQueryParam,
          aes_key: Buffer.from(uploaded.aeskey, 'ascii').toString('base64'),
          encrypt_type: 1,
        },
      },
    });
  }

  private requireContextToken(chatId: string): string {
    if (this.expired) {
      throw Object.assign(new Error('WeChat session expired — scan QR code to reconnect'), { permanent: true });
    }
    const token = this.contextTokens.get(chatId)?.token;
    if (!token) {
      throw Object.assign(new Error(`Missing WeChat context_token for user ${chatId}`), { permanent: true });
    }
    return token;
  }

  private async sendItem(target: OutboundTarget, contextToken: string, item: WeChatMessageItem): Promise<string> {
    const clientId = String(crypto.randomBytes(4).readUInt32BE(0));
    const resp = await this.apiPost<{ ret?: number; errcode?: number; errmsg?: string }>('ilink/bot/sendmessage', {
      msg: {
        to_user_id: target.chatId,
        context_token: contextToken,
        item_list: [item],
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        client_id: clientId,
      },
      base_info: { channel_version: CHANNEL_VERSION },
    });

    const ret = resp.ret ?? 0;
    const errcode = resp.errcode ?? 0;
    if (ret === WECHAT_ERRCODE_SESSION_EXPIRED || errcode === WECHAT_ERRCODE_SESSION_EXPIRED) {
      this.markSessionExpired();
      throw Object.assign(new Error('WeChat session expired (errcode -14)'), { permanent: true });
    }
    if (ret !== 0 || errcode !== 0) {
      const errmsg = resp.errmsg ?? '';
      throw Object.assign(new Error(`WeChat sendmessage failed: ret=${ret} errcode=${errcode} ${errmsg}`), {
        permanent: /context_token|invalid.*token|expired/i.test(errmsg),
      });
    }
    return clientId;
  }

  async setTyping(chatId: string, active: boolean): Promise<void> {
    const contextEntry = this.contextTokens.get(chatId);
    if (!contextEntry?.token || !this.isConnected()) return;
    try {
      const cfg = await this.apiPost<{ typing_ticket?: string }>(
        'ilink/bot/getconfig',
        {
          ilink_user_id: chatId,
          context_token: contextEntry.token,
          base_info: { channel_version: CHANNEL_VERSION },
        },
        10_000,
      );
      if (!cfg.typing_ticket) return;
      await this.apiPost(
        'ilink/bot/sendtyping',
        {
          ilink_user_id: chatId,
          typing_ticket: cfg.typing_ticket,
          status: active ? 1 : 2,
          base_info: { channel_version: CHANNEL_VERSION },
        },
        10_000,
      );
    } catch {
      // Typing indicator is best-effort
    }
  }

  /** Exposed for deterministic unit tests to run one poll iteration */
  async pollOnce(onEvent: (event: InboundEvent) => Promise<void>): Promise<'ok' | 'expired' | 'error'> {
    const httpTimeout = this.longpollTimeoutMs + LONGPOLL_EXTRA_TIMEOUT_MS;
    const response = await this.apiPost<GetUpdatesResponse>(
      'ilink/bot/getupdates',
      {
        get_updates_buf: this.getUpdatesBuf,
        base_info: { channel_version: CHANNEL_VERSION },
      },
      httpTimeout,
      true,
    );

    if (response.longpolling_timeout_ms) {
      this.longpollTimeoutMs = response.longpolling_timeout_ms;
    }

    if (
      response.ret === WECHAT_ERRCODE_SESSION_EXPIRED ||
      response.errcode === WECHAT_ERRCODE_SESSION_EXPIRED
    ) {
      this.markSessionExpired();
      return 'expired';
    }

    if (response.ret !== undefined && response.ret !== 0) {
      this.lastError = `WeChat getupdates ret=${response.ret} ${response.errmsg ?? ''}`.trim();
      return 'error';
    }

    const msgs = response.msgs ?? [];
    for (const msg of msgs) {
      await this.processMessage(msg, onEvent);
    }

    // Persist cursor ONLY AFTER the entire batch has been ingested by IMGateway!
    if (response.get_updates_buf && response.get_updates_buf !== this.getUpdatesBuf) {
      this.getUpdatesBuf = response.get_updates_buf;
      this.persistState();
    }

    return 'ok';
  }

  // ─── Internal Helpers ────────────────────────────────────────

  private hydratePersistedState(): void {
    const saved = this.deps.loadState?.();
    if (!saved) return;
    if (typeof saved.getUpdatesBuf === 'string') {
      this.getUpdatesBuf = saved.getUpdatesBuf;
    }
    if (saved.contextTokens && typeof saved.contextTokens === 'object') {
      const entries = Object.entries(saved.contextTokens)
        .filter(([, v]) => typeof v?.token === 'string' && v.token.length > 0)
        .sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0))
        .slice(-CONTEXT_TOKEN_LRU_MAX);
      for (const [userId, val] of entries) {
        this.contextTokens.set(userId, val);
      }
    }
  }

  private persistState(): void {
    if (!this.deps.saveState) return;
    const tokensObj: Record<string, { token: string; updatedAt: number }> = {};
    for (const [uid, entry] of this.contextTokens) {
      tokensObj[uid] = entry;
    }
    this.deps.saveState({
      getUpdatesBuf: this.getUpdatesBuf,
      contextTokens: tokensObj,
    });
  }

  private rememberContextToken(userId: string, token: string): void {
    this.contextTokens.delete(userId);
    this.contextTokens.set(userId, { token, updatedAt: this.nowFn() });
    while (this.contextTokens.size > CONTEXT_TOKEN_LRU_MAX) {
      const oldestKey = this.contextTokens.keys().next().value;
      if (oldestKey) this.contextTokens.delete(oldestKey);
      else break;
    }
    this.persistState();
  }

  private markSessionExpired(): void {
    this.expired = true;
    this.connected = false;
    this.lastError = 'WeChat session expired (errcode -14) — scan QR again';
    this.deps.onStatusChange?.('expired', this.lastError);
  }

  private async apiPost<T>(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs = 20_000,
    trackActivePoll = false,
  ): Promise<T> {
    const url = `${this.baseUrl}/${endpoint.replace(/^\/+/, '')}`;
    const bodyStr = JSON.stringify(body);
    const controller = new AbortController();
    if (trackActivePoll) this.activePollAbort = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          AuthorizationType: 'ilink_bot_token',
          Authorization: `Bearer ${this.config.botToken}`,
          'X-WECHAT-UIN': this.wechatUin,
        },
        body: bodyStr,
        signal: controller.signal,
      });
      const text = await res.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`WeChat API ${endpoint} invalid JSON: ${text.slice(0, 200)}`);
      }
    } finally {
      clearTimeout(timer);
      if (trackActivePoll && this.activePollAbort === controller) {
        this.activePollAbort = null;
      }
    }
  }

  private async processMessage(
    msg: WeChatInboundMsg,
    onEvent: (event: InboundEvent) => Promise<void>,
  ): Promise<void> {
    if (msg.message_type === MESSAGE_TYPE_BOT) return;
    const fromUserId = msg.from_user_id;
    if (!fromUserId) return;

    if (msg.context_token) {
      this.rememberContextToken(fromUserId, msg.context_token);
    }

    const externalMessageId =
      msg.message_id !== undefined
        ? `mid:${String(msg.message_id)}`
        : msg.seq !== undefined
          ? `seq:${String(msg.seq)}`
          : `fallback:${fromUserId}:${String(msg.create_time_ms ?? 0)}:${msg.client_id ?? ''}`;

    const textParts: string[] = [];
    let hasInboundVoice = false;
    const media: InboundMediaItem[] = [];
    const items = msg.item_list ?? [];
    const idSuffix = externalMessageId.replace(/[^a-zA-Z0-9]/g, '').slice(-8);

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;

      if (item.type === MESSAGE_ITEM_TYPE_TEXT && item.text_item?.text) {
        textParts.push(item.text_item.text);
      } else if (item.type === MESSAGE_ITEM_TYPE_VOICE) {
        hasInboundVoice = true;
        if (item.voice_item?.text) {
          textParts.push(item.voice_item.text);
        } else {
          textParts.push('[语音消息]');
        }
      } else if (item.type === MESSAGE_ITEM_TYPE_IMAGE) {
        const mediaRef = item.image_item?.media;
        const aesKey = mediaRef?.aes_key ?? item.image_item?.aeskey;
        if (mediaRef?.encrypt_query_param && aesKey) {
          const encParam = mediaRef.encrypt_query_param;
          media.push({
            kind: 'image',
            fileName: `wechat_img_${idSuffix}_${i}.jpg`,
            download: (maxBytes: number) =>
              downloadAndDecryptMedia(encParam, aesKey, {
                cdnBaseUrl: this.cdnBaseUrl,
                maxBytes,
                fetchImpl: this.fetchFn,
              }),
          });
        } else {
          textParts.push('[图片]');
        }
      } else if (item.type === MESSAGE_ITEM_TYPE_FILE && item.file_item) {
        const fileName = item.file_item.file_name || `wechat_file_${idSuffix}_${i}`;
        const mediaRef = item.file_item.media;
        if (mediaRef?.encrypt_query_param && mediaRef.aes_key) {
          const encParam = mediaRef.encrypt_query_param;
          const aesKey = mediaRef.aes_key;
          media.push({
            kind: 'file',
            fileName,
            download: (maxBytes: number) =>
              downloadAndDecryptMedia(encParam, aesKey, {
                cdnBaseUrl: this.cdnBaseUrl,
                maxBytes,
                fetchImpl: this.fetchFn,
              }),
          });
        } else {
          textParts.push(`[文件: ${fileName}]`);
        }
      } else if (item.type === MESSAGE_ITEM_TYPE_VIDEO) {
        textParts.push('[视频]');
      }
    }

    const text = textParts.join('\n').trim();
    if (!text && media.length === 0) return;

    const senderName = fromUserId.split('@')[0] || 'WeChat用户';
    await onEvent({
      kind: 'message',
      channel: 'wechat',
      chatId: fromUserId,
      chatType: 'dm',
      chatName: senderName,
      externalMessageId,
      senderId: fromUserId,
      senderName,
      text,
      hasInboundVoice,
      media: media.length > 0 ? media : undefined,
      timestampMs: msg.create_time_ms ?? this.nowFn(),
    });
  }

  private async pollLoop(
    onEvent: (event: InboundEvent) => Promise<void>,
  ): Promise<void> {
    const minDelay = this.deps.reconnectMinDelayMs ?? RECONNECT_MIN_DELAY_MS;
    const maxDelay = this.deps.reconnectMaxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    let delay = minDelay;

    while (!this.stopping && !this.expired) {
      try {
        const outcome = await this.pollOnce(onEvent);
        if (outcome === 'expired') return;
        if (outcome === 'ok') {
          delay = minDelay;
          if (!this.connected) {
            this.connected = true;
            this.lastError = undefined;
            this.deps.onStatusChange?.('connected');
          }
        } else {
          this.deps.onStatusChange?.('reconnecting', this.lastError);
          await this.sleep(delay);
          delay = Math.min(delay * 2, maxDelay);
        }
      } catch (err) {
        if (this.stopping || this.expired) return;
        // Normal long-poll timeout aborts cleanly; retry immediately
        if (err instanceof Error && err.name === 'AbortError') continue;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.deps.onStatusChange?.('reconnecting', this.lastError);
        await this.sleep(delay);
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.cancelSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.cancelSleep = () => {
        clearTimeout(timer);
        this.cancelSleep = null;
        resolve();
      };
    });
  }
}
