import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { IMChannelCapabilities } from '../../../shared/protocol.js';
import type {
  IMChannelAdapter,
  InboundEvent,
  InboundMediaItem,
  OutboundTarget,
  VoiceOutboxPayload,
} from '../types.js';
import { hasTencentSilkHeader, QQ_VOICE_UPLOAD_MAX_BYTES } from '../../tts/transcoder.js';
import { fetchBounded } from '../media.js';
import { StopVoiceDelivery } from '../types.js';

const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const QQ_API_BASE = 'https://api.sgroup.qq.com';
const TOKEN_REFRESH_BUFFER_MS = 300_000; // Refresh 5m before expiry
const MSG_SPLIT_LIMIT = 5_000;
const RECONNECT_MIN_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
const PASSIVE_WINDOW_MS = 4.5 * 60 * 1000; // 4.5 min (QQ passive msg_id expires at 5 min)
const MAX_PASSIVE_REPLIES_PER_MSG_ID = 5;

// QQ Bot API v2 Intents: PUBLIC_MESSAGES (C2C + Group @bot)
const INTENTS = 1 << 25;

// WebSocket opcodes
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

const FATAL_AUTH_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export interface QQAdapterConfig {
  appId: string;
  appSecret: string;
}

export interface QQWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

export interface QQAdapterDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => QQWebSocketLike;
  onStatusChange?: (connected: boolean, error?: string) => void;
  now?: () => number;
  reconnectMinDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

interface QQWsPayload {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}

export function markdownToQQPlainText(md: string): string {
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

export function splitQQTextChunks(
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

export function parseQQChatId(
  chatId: string,
): { type: 'c2c' | 'group'; openid: string } | null {
  if (chatId.startsWith('c2c:') && chatId.length > 4) {
    return { type: 'c2c', openid: chatId.slice(4) };
  }
  if (chatId.startsWith('group:') && chatId.length > 6) {
    return { type: 'group', openid: chatId.slice(6) };
  }
  return null;
}

function isPassiveExpiredOrLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /40034005|40054005|msg_id.*expired|passive.*(limit|expired)|exceed.*passive|duplicate.*msg_seq/i.test(
    msg,
  );
}

function isProactiveQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /22009|proactive.*quota|quota.*exceeded|exceed.*push.*limit/i.test(msg);
}

export async function testQQCredentials(
  config: QQAdapterConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; detail: string }> {
  if (!config.appId || !config.appSecret) {
    return { ok: false, detail: 'Missing QQ appId or appSecret' };
  }
  try {
    const res = await fetchImpl(QQ_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: config.appId,
        clientSecret: config.appSecret,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number | string;
      message?: string;
    };
    if (!res.ok || !data.access_token) {
      return {
        ok: false,
        detail: data.message || `QQ token request failed (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      detail: `QQ OAuth token obtained (expires_in=${data.expires_in ?? 7200}s)`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export class QQAdapter implements IMChannelAdapter {
  readonly id = 'qq' as const;
  readonly label = 'QQ Bot';
  readonly capabilities: IMChannelCapabilities = {
    markdown: 'plain',
    maxTextLength: MSG_SPLIT_LIMIT,
    typing: false,
    threads: false,
    images: false,
    files: false,
    voice: true,
    cards: false,
    liveStream: false,
    liveProgress: false,
    requiresPairing: true,
  };

  private readonly config: QQAdapterConfig;
  private readonly deps: QQAdapterDeps;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;

  private tokenInfo: { accessToken: string; expiresAt: number } | null = null;
  private tokenRefreshPromise: Promise<string> | null = null;

  private ws: QQWebSocketLike | null = null;
  private onEventCb: ((event: InboundEvent) => Promise<void>) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private lastSequence: number | null = null;
  private sessionId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private stopping = false;
  private lastError: string | undefined;

  /** Tracks passive reply usage per inbound msg_id: { count, lastSeq, seenAt } */
  private readonly passiveUsage = new Map<
    string,
    { count: number; lastSeq: number; seenAt: number }
  >();

  constructor(config: QQAdapterConfig, deps: QQAdapterDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.fetchFn = deps.fetchImpl ?? fetch;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && !this.stopping;
  }

  getStatusError(): string | undefined {
    return this.lastError;
  }

  async start(onEvent: (event: InboundEvent) => Promise<void>): Promise<void> {
    if (!this.config.appId || !this.config.appSecret) {
      throw new Error('QQ appId and appSecret are required');
    }
    this.onEventCb = onEvent;
    this.stopping = false;
    this.lastError = undefined;
    this.reconnectAttempt = 0;
    this.sessionId = null;
    this.lastSequence = null;

    try {
      await this.getAccessToken();
      const gatewayUrl = await this.getGatewayUrl();
      await this.connectWs(gatewayUrl);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.deps.onStatusChange?.(false, this.lastError);
      this.scheduleReconnect();
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.onEventCb = null;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Disconnecting');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.tokenInfo = null;
    this.sessionId = null;
    this.lastSequence = null;
    this.resumeGatewayUrl = null;
  }

  /**
   * Send plain-text message(s) to a QQ C2C or Group chat.
   * Uses passive `msg_id` + unique `msg_seq` when within 4.5-min window and <=5 chunks,
   * automatically falling back to proactive send if expired or rejected by QQ passive limits.
   */
  async sendText(
    target: OutboundTarget,
    text: string,
  ): Promise<string | undefined> {
    const parsed = parseQQChatId(target.chatId);
    if (!parsed) {
      const err = new Error(`Invalid QQ chat ID: ${target.chatId}`) as Error & {
        permanent: boolean;
      };
      err.permanent = true;
      throw err;
    }

    const endpoint =
      parsed.type === 'c2c'
        ? `/v2/users/${parsed.openid}/messages`
        : `/v2/groups/${parsed.openid}/messages`;

    const plainText = markdownToQQPlainText(text);
    const chunks = splitQQTextChunks(plainText, MSG_SPLIT_LIMIT);
    let firstMsgId: string | undefined;

    for (const chunk of chunks) {
      const canUsePassive = this.canAttemptPassive(
        target.replyToMessageId,
        target.replyAnchorReceivedAtMs,
      );

      if (canUsePassive && target.replyToMessageId) {
        const msgSeq = this.allocatePassiveSeq(target.replyToMessageId);
        try {
          const res = await this.apiRequest<{ id?: string }>('POST', endpoint, {
            content: chunk,
            msg_type: 0,
            msg_id: target.replyToMessageId,
            msg_seq: msgSeq,
          });
          if (!firstMsgId && res?.id) firstMsgId = res.id;
          continue;
        } catch (err) {
          if (!isPassiveExpiredOrLimitError(err)) {
            throw this.maybeClassifyPermanent(err);
          }
          // Mark passive anchor exhausted and fall through to proactive retry
          this.markPassiveExhausted(target.replyToMessageId);
        }
      }

      if (target.passiveOnly) throw new StopVoiceDelivery('QQ voice summary skipped: no usable passive reply anchor or quota');
      // Proactive fallback (omits `msg_id`)
      try {
        const proactiveSeq = this.proactiveSeq();
        const res = await this.apiRequest<{ id?: string }>('POST', endpoint, {
          content: chunk,
          msg_type: 0,
          msg_seq: proactiveSeq,
        });
        if (!firstMsgId && res?.id) firstMsgId = res.id;
      } catch (err) {
        throw this.maybeClassifyPermanent(err);
      }
    }

    return firstMsgId;
  }

  async sendVoice(target: OutboundTarget, _voice: VoiceOutboxPayload, media: readonly Buffer[]): Promise<void> {
    const parsed = parseQQChatId(target.chatId);
    if (!parsed) throw new StopVoiceDelivery(`Invalid QQ chat ID: ${target.chatId}`);
    if (!media.length || media.some((part) => !hasTencentSilkHeader(part) ||
        Math.ceil(part.length / 3) * 4 > QQ_VOICE_UPLOAD_MAX_BYTES)) {
      throw Object.assign(new Error('QQ voice requires Tencent SILK v3 and at most 5 MB per upload'), { permanent: true });
    }

    const msgId = target.replyToMessageId;
    const ensurePassiveCapacity = (parts: number) => {
      if (!msgId) return; // An explicit push without an inbound anchor uses QQ's proactive path.
      if (!this.canAttemptPassive(msgId, target.replyAnchorReceivedAtMs)) {
        throw new StopVoiceDelivery('QQ voice skipped: passive reply anchor expired or quota exhausted');
      }
      if ((this.passiveUsage.get(msgId)?.count ?? 0) + parts > MAX_PASSIVE_REPLIES_PER_MSG_ID) {
        // A one-message summary may still fit in the passive budget.
        throw Object.assign(new Error('QQ passive reply budget cannot fit all voice segments'), { permanent: true });
      }
    };
    ensurePassiveCapacity(media.length);

    const endpoint = `/v2/${parsed.type === 'c2c' ? 'users' : 'groups'}/${encodeURIComponent(parsed.openid)}`;
    let sent = 0;
    try {
      for (const part of media) {
        ensurePassiveCapacity(1);
        const { file_info } = await this.apiRequest<{ file_info?: string }>('POST', endpoint + '/files', {
          file_type: 3, file_data: part.toString('base64'), srv_send_msg: false,
        });
        if (!file_info) throw new Error('QQ voice upload returned no file_info');
        // Upload is asynchronous: recheck the window and shared text/voice budget before sending.
        ensurePassiveCapacity(1);
        const seq = msgId ? this.allocatePassiveSeq(msgId) : this.proactiveSeq();
        await this.apiRequest('POST', endpoint + '/messages', {
          msg_type: 7, media: { file_info }, msg_seq: seq, ...(msgId ? { msg_id: msgId } : {}),
        });
        sent++;
      }
    } catch (error) {
      const anchorRejected = msgId && isPassiveExpiredOrLimitError(error);
      if (anchorRejected) this.markPassiveExhausted(msgId);
      if (sent > 0) throw new StopVoiceDelivery(`QQ voice stopped after ${sent}/${media.length} segments; not replaying delivered audio`);
      if (anchorRejected) throw new StopVoiceDelivery('QQ voice skipped: server rejected passive reply anchor or quota');
      throw this.maybeClassifyPermanent(error);
    }
  }

  private proactiveSeq(): number {
    return 1 + (crypto.randomBytes(2).readUInt16BE(0) % 60_000);
  }

  // ─── Passive Window Tracking ─────────────────────────────────

  private prunePassiveUsage(): void {
    const cutoff = this.nowFn() - 10 * 60 * 1000;
    for (const [id, entry] of this.passiveUsage) {
      if (entry.seenAt < cutoff) this.passiveUsage.delete(id);
    }
  }

  private canAttemptPassive(
    replyToMessageId?: string,
    anchorReceivedAtMs?: number,
  ): boolean {
    if (!replyToMessageId) return false;
    this.prunePassiveUsage();
    const now = this.nowFn();
    if (
      anchorReceivedAtMs !== undefined &&
      now - anchorReceivedAtMs >= PASSIVE_WINDOW_MS
    ) {
      return false;
    }
    const usage = this.passiveUsage.get(replyToMessageId);
    if (usage && usage.count >= MAX_PASSIVE_REPLIES_PER_MSG_ID) {
      return false;
    }
    return true;
  }

  private allocatePassiveSeq(msgId: string): number {
    const now = this.nowFn();
    const existing = this.passiveUsage.get(msgId);
    if (!existing) {
      // Seed starting sequence with low-collision random offset (1..50000) so restarts
      // within the 5-min window don't collide on `msg_seq = 1`.
      const seed = 1 + (crypto.randomBytes(2).readUInt16BE(0) % 50_000);
      this.passiveUsage.set(msgId, { count: 1, lastSeq: seed, seenAt: now });
      return seed;
    }
    existing.count += 1;
    existing.lastSeq += 1;
    existing.seenAt = now;
    return existing.lastSeq;
  }

  private markPassiveExhausted(msgId: string): void {
    const existing = this.passiveUsage.get(msgId);
    if (existing) {
      existing.count = MAX_PASSIVE_REPLIES_PER_MSG_ID;
    } else {
      this.passiveUsage.set(msgId, {
        count: MAX_PASSIVE_REPLIES_PER_MSG_ID,
        lastSeq: 1,
        seenAt: this.nowFn(),
      });
    }
  }

  private maybeClassifyPermanent(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    if (isProactiveQuotaError(base)) {
      const perm = new Error(`QQ proactive quota exhausted: ${base.message}`) as Error & {
        permanent: boolean;
      };
      perm.permanent = true;
      return perm;
    }
    return base;
  }

  // ─── OAuth & REST API ────────────────────────────────────────

  async getAccessToken(): Promise<string> {
    if (
      this.tokenInfo &&
      this.nowFn() < this.tokenInfo.expiresAt - TOKEN_REFRESH_BUFFER_MS
    ) {
      return this.tokenInfo.accessToken;
    }
    if (this.tokenRefreshPromise) {
      return this.tokenRefreshPromise;
    }
    this.tokenRefreshPromise = this.refreshToken().finally(() => {
      this.tokenRefreshPromise = null;
    });
    return this.tokenRefreshPromise;
  }

  private async refreshToken(): Promise<string> {
    const res = await this.fetchFn(QQ_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: this.config.appId,
        clientSecret: this.config.appSecret,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number | string;
      message?: string;
    };
    if (!res.ok || !data.access_token) {
      throw new Error(
        `QQ OAuth refresh failed (${res.status}): ${data.message || JSON.stringify(data)}`,
      );
    }
    const expiresInSec = Number(data.expires_in) || 7200;
    this.tokenInfo = {
      accessToken: data.access_token,
      expiresAt: this.nowFn() + expiresInSec * 1000,
    };
    return data.access_token;
  }

  private async apiRequest<T = Record<string, unknown>>(
    method: string,
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const token = await this.getAccessToken();
    const url = new URL(apiPath, QQ_API_BASE).toString();
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const code = parsed.code ?? parsed.err_code ?? res.status;
      const msg = parsed.message ?? parsed.msg ?? text;
      const err = new Error(
        `QQ API ${method} ${apiPath} failed (${res.status}, code=${String(code)}): ${String(msg)}`,
      ) as Error & { status: number };
      err.status = res.status;
      throw err;
    }
    return parsed as T;
  }

  private async getGatewayUrl(): Promise<string> {
    const data = await this.apiRequest<{ url?: string }>('GET', '/gateway/bot');
    if (!data.url) throw new Error('QQ /gateway/bot returned no url');
    return data.url;
  }

  // ─── WebSocket Gateway v2 ────────────────────────────────────

  private sendWs(payload: QQWsPayload): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.sendWs({ op: OP_HEARTBEAT, d: this.lastSequence });
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private connectWs(gatewayUrl: string): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws =
        this.deps.wsFactory?.(gatewayUrl) ??
        (new WebSocket(gatewayUrl) as unknown as QQWebSocketLike);
      this.ws = ws;

      const onSessionReady = (): void => {
        this.reconnectAttempt = 0;
        this.lastError = undefined;
        this.deps.onStatusChange?.(true);
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.on('message', (raw: unknown) => {
        void (async () => {
          try {
            const str =
              typeof raw === 'string'
                ? raw
                : Buffer.isBuffer(raw)
                  ? raw.toString('utf-8')
                  : String(raw);
            const payload = JSON.parse(str) as QQWsPayload;
            await this.handleWsPayload(payload, gatewayUrl, onSessionReady);
          } catch {
            // Ignore malformed gateway frames
          }
        })();
      });

      ws.on('close', (codeRaw: unknown, reasonRaw: unknown) => {
        const code = typeof codeRaw === 'number' ? codeRaw : 0;
        const reason =
          Buffer.isBuffer(reasonRaw)
            ? reasonRaw.toString('utf-8')
            : String(reasonRaw ?? '');
        this.clearTimers();

        if (!settled) {
          settled = true;
          reject(new Error(`QQ WebSocket closed before ready (${code}): ${reason}`));
          return;
        }

        if (this.stopping) return;

        if (FATAL_AUTH_CLOSE_CODES.has(code)) {
          this.lastError = `QQ fatal gateway close (${code}): ${reason}`;
          this.deps.onStatusChange?.(false, this.lastError);
          return;
        }

        this.lastError = `QQ WebSocket closed (${code})`;
        this.deps.onStatusChange?.(false, this.lastError);
        this.scheduleReconnect();
      });

      ws.on('error', (errRaw: unknown) => {
        const err =
          errRaw instanceof Error ? errRaw : new Error(String(errRaw ?? 'WS error'));
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  private async handleWsPayload(
    payload: QQWsPayload,
    gatewayUrl: string,
    onSessionReady: () => void,
  ): Promise<void> {
    switch (payload.op) {
      case OP_HELLO: {
        const d = (payload.d ?? {}) as { heartbeat_interval?: number };
        this.startHeartbeat(d.heartbeat_interval || 41_250);
        const token = await this.getAccessToken();
        if (this.sessionId) {
          this.sendWs({
            op: OP_RESUME,
            d: {
              token: `QQBot ${token}`,
              session_id: this.sessionId,
              seq: this.lastSequence,
            },
          });
        } else {
          this.sendWs({
            op: OP_IDENTIFY,
            d: {
              token: `QQBot ${token}`,
              intents: INTENTS,
              shard: [0, 1],
            },
          });
        }
        break;
      }

      case OP_DISPATCH: {
        if (typeof payload.s === 'number') {
          this.lastSequence = payload.s;
        }
        const d = (payload.d ?? {}) as Record<string, unknown>;
        if (payload.t === 'READY') {
          this.sessionId =
            typeof d.session_id === 'string' ? d.session_id : this.sessionId;
          this.resumeGatewayUrl = gatewayUrl;
          onSessionReady();
        } else if (payload.t === 'RESUMED') {
          onSessionReady();
        } else if (payload.t === 'C2C_MESSAGE_CREATE') {
          await this.handleInbound(d, 'dm');
        } else if (payload.t === 'GROUP_AT_MESSAGE_CREATE') {
          await this.handleInbound(d, 'group');
        }
        break;
      }

      case OP_HEARTBEAT_ACK:
        break;

      case OP_RECONNECT:
        this.ws?.close(4000, 'Server requested reconnect');
        break;

      case OP_INVALID_SESSION: {
        const canResume = payload.d === true;
        if (!canResume) {
          this.sessionId = null;
          this.lastSequence = null;
        }
        this.ws?.close(4000, 'Invalid session');
        break;
      }

      default:
        break;
    }
  }

  /**
   * 24/7 infinite capped exponential backoff reconnect (5s -> 60s with jitter).
   */
  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return;
    const minMs = this.deps.reconnectMinDelayMs ?? RECONNECT_MIN_DELAY_MS;
    const maxMs = this.deps.reconnectMaxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    const baseDelay = Math.min(minMs * Math.pow(2, this.reconnectAttempt), maxMs);
    // ±15% jitter
    const jitter = baseDelay * (0.85 + Math.random() * 0.3);
    const delay = Math.round(Math.min(jitter, maxMs));
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      void (async () => {
        try {
          const url =
            this.sessionId && this.resumeGatewayUrl
              ? this.resumeGatewayUrl
              : await this.getGatewayUrl();
          await this.connectWs(url);
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.deps.onStatusChange?.(false, this.lastError);
          this.scheduleReconnect();
        }
      })();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async handleInbound(
    data: Record<string, unknown>,
    chatType: 'dm' | 'group',
  ): Promise<void> {
    if (!this.onEventCb) return;
    const msgId = typeof data.id === 'string' ? data.id : '';
    if (!msgId) return;

    const author = (data.author ?? {}) as Record<string, unknown>;
    let chatId: string;
    let senderId: string | undefined;
    let senderName: string;
    let chatName: string;

    if (chatType === 'dm') {
      const userOpenId = String(author.user_openid ?? author.id ?? '');
      if (!userOpenId) return;
      chatId = `c2c:${userOpenId}`;
      senderId = userOpenId;
      senderName =
        typeof author.username === 'string' && author.username
          ? author.username
          : 'QQ用户';
      chatName = senderName;
    } else {
      const groupOpenId = String(data.group_openid ?? '');
      if (!groupOpenId) return;
      chatId = `group:${groupOpenId}`;
      senderId =
        typeof author.member_openid === 'string'
          ? author.member_openid
          : undefined;
      senderName =
        typeof author.username === 'string' && author.username
          ? author.username
          : 'QQ群成员';
      chatName = `QQ群 ${groupOpenId.slice(0, 8)}`;
    }

    const rawText = typeof data.content === 'string' ? data.content : '';
    const text =
      chatType === 'group'
        ? rawText.replace(/<@!?\w+>/g, '').trim()
        : rawText.trim();

    // Multi-attachment inbound support
    const media: InboundMediaItem[] = [];
    let hasInboundVoice = false;
    const attachments = Array.isArray(data.attachments)
      ? (data.attachments as Array<Record<string, unknown>>)
      : [];
    for (let idx = 0; idx < attachments.length; idx += 1) {
      const att = attachments[idx];
      const rawUrl = typeof att?.url === 'string' ? att.url : '';
      if (!rawUrl) continue;
      const url = rawUrl.startsWith('http')
        ? rawUrl
        : `https://${rawUrl.replace(/^\/+/, '')}`;
      const contentType =
        typeof att?.content_type === 'string' ? att.content_type : '';
      const type = contentType.trim().toLowerCase();
      // QQ voice attachments can be tagged `voice` or arrive as AMR/SILK audio.
      hasInboundVoice ||= type === 'voice' || /^(audio|application)\/(?:x-)?(?:amr(?:-wb)?|silk)(?:;|$)/.test(type);
      const name = typeof att?.filename === 'string' ? att.filename : '';
      const isAudio = type === 'voice' || type.startsWith('audio/') ||
        ((!type || type === 'application/octet-stream') && /\.(silk|amr|mp3|wav|ogg|opus|m4a|aac|flac)$/i.test(name));
      const kind = isAudio ? 'audio' : !type || type === 'image' || type.startsWith('image/') ? 'image' : 'file';
      media.push({
        kind,
        fileName: name || `qq_${kind}_${msgId.slice(-6)}_${idx}${kind === 'image' ? '.jpg' : ''}`,
        mimeType: type.includes('/') ? contentType : undefined,
        sizeBytes: typeof att?.size === 'number' ? att.size : undefined,
        download: (maxBytes: number) =>
          fetchBounded(url, {
            maxBytes,
            fetchImpl: this.fetchFn,
            label: 'QQ attachment',
          }),
      });
    }

    if (!text && media.length === 0) return;

    const parsedTime =
      typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : NaN;
    const timestampMs = Number.isFinite(parsedTime) ? parsedTime : this.nowFn();

    await this.onEventCb({
      kind: 'message',
      channel: 'qq',
      chatId,
      chatType,
      chatName,
      externalMessageId: msgId,
      senderId,
      senderName,
      text,
      // QQ only delivers GROUP_AT_MESSAGE_CREATE when bot was explicitly @mentioned
      mentions: chatType === 'group' ? [{ isBot: true }] : undefined,
      media: media.length > 0 ? media : undefined,
      hasInboundVoice,
      timestampMs,
    });
  }
}
