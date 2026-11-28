import fs from 'node:fs/promises';
import https from 'node:https';
import { Bot, InputFile } from 'grammy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { IMChannelCapabilities } from '../../../shared/protocol.js';
import type {
  IMChannelAdapter,
  InboundEvent,
  InboundMediaItem,
  LiveStreamFinishResult,
  LiveStreamHandle,
  OutboundTarget,
  VoiceOutboxPayload,
} from '../types.js';
import { AlbumBuffer } from '../album-buffer.js';
import {
  fetchBounded,
  MAX_OUTBOUND_FILE_BYTES,
  MAX_TELEGRAM_DOWNLOAD_BYTES,
  MediaSizeLimitError,
} from '../media.js';

const POLLING_RESTART_MIN_MS = 5_000;
const POLLING_RESTART_MAX_MS = 60_000;
const TYPING_REFRESH_MS = 4_000;
const TYPING_SAFETY_TTL_MS = 10 * 60 * 1000;
const STREAM_DM_INTERVAL_MS = 1_200;
const STREAM_GROUP_INTERVAL_MS = 3_000;
const STREAM_PREVIEW_LIMIT = 3_500;
const FINAL_CHUNK_LIMIT = 3_800;
/** Telegram delivers an album as separate messages sharing `media_group_id` (max 10 items). */
const ALBUM_QUIET_MS = 1_000;
const ALBUM_MAX_WAIT_MS = 5_000;
const ALBUM_MAX_ITEMS = 10;
const ALBUM_STOP_FLUSH_MS = 5_000;

export interface TelegramAdapterConfig {
  botToken: string;
  proxyUrl?: string;
  liveStream?: boolean;
}

export interface TelegramApiLike {
  getMe(): Promise<{
    id: number;
    username?: string;
    first_name?: string;
    can_read_all_group_messages?: boolean;
  }>;
  getFile(fileId: string): Promise<{ file_path?: string; file_size?: number }>;
  sendMessage(
    chatId: number | string,
    text: string,
    other?: Record<string, unknown>,
  ): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number | string,
    messageId: number,
    text: string,
    other?: Record<string, unknown>,
  ): Promise<unknown>;
  sendPhoto(
    chatId: number | string,
    photo: InputFile,
    other?: Record<string, unknown>,
  ): Promise<unknown>;
  sendAnimation(
    chatId: number | string,
    animation: InputFile,
    other?: Record<string, unknown>,
  ): Promise<unknown>;
  sendDocument(
    chatId: number | string,
    document: InputFile,
    other?: Record<string, unknown>,
  ): Promise<unknown>;
  sendVoice(
    chatId: number | string,
    voice: InputFile,
    other?: Record<string, unknown>,
  ): Promise<unknown>;
  sendChatAction?(
    chatId: number | string,
    action: 'typing',
  ): Promise<unknown>;
}

function telegramReplyOptions(target: OutboundTarget, reply = true): Record<string, unknown> {
  return {
    ...(reply && target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
      ? { reply_parameters: { message_id: Number(target.replyToMessageId), allow_sending_without_reply: true } } : {}),
    ...(target.threadId && /^\d+$/.test(target.threadId)
      ? { message_thread_id: Number(target.threadId) } : {}),
  };
}

export interface TelegramBotLike {
  api: TelegramApiLike;
  botInfo?: { id?: number; username?: string };
  on(filter: string, handler: (ctx: Record<string, unknown>) => Promise<void> | void): void;
  start(options?: Record<string, unknown>): Promise<void>;
  stop(): Promise<void> | void;
}

export interface TelegramAdapterDeps {
  createBot?: (config: TelegramAdapterConfig, agent: https.Agent) => TelegramBotLike;
  downloadFile?: (url: string, maxBytes: number, agent: https.Agent) => Promise<Buffer>;
  onStatusChange?: (connected: boolean, error?: string) => void;
  dmStreamIntervalMs?: number;
  groupStreamIntervalMs?: number;
  albumQuietMs?: number;
  albumMaxWaitMs?: number;
}

// ─── Markdown -> Telegram HTML & Chunking Helpers ──────────────

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Auto-close an odd number of triple-backtick code fences so mid-stream Markdown
 * converts cleanly into valid Telegram HTML `<pre><code>` blocks.
 */
export function closeUnclosedCodeFences(md: string): string {
  const matches = md.match(/```/g);
  if (!matches || matches.length % 2 === 0) return md;
  return md.endsWith('\n') ? `${md}\`\`\`` : `${md}\n\`\`\``;
}

export function markdownToTelegramHtml(
  md: string,
  opts?: { streaming?: boolean },
): string {
  const input = opts?.streaming ? closeUnclosedCodeFences(md) : md;

  const codeBlocks: string[] = [];
  let text = input.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, code: string) => {
    const cleaned = code.replace(/\n$/, '');
    codeBlocks.push(`<pre><code>${escapeHtml(cleaned)}</code></pre>`);
    return `\x00CB${codeBlocks.length - 1}\x00`;
  });

  const inlineCodes: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return `\x00IC${inlineCodes.length - 1}\x00`;
  });

  text = escapeHtml(text);

  // Links: [label](url)
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
  // Bold: **text** or __text__
  text = text.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  text = text.replace(/__(.+?)__/g, '<b>$1</b>');
  // Strikethrough: ~~text~~
  text = text.replace(/~~(.+?)~~/g, '<s>$1</s>');
  // Italic: *text*
  text = text.replace(/(?<!\w)\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, '<i>$1</i>');
  // Headings: # Heading -> bold
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');

  text = text.replace(/\x00CB(\d+)\x00/g, (_m, i: string) => codeBlocks[Number(i)] ?? '');
  text = text.replace(/\x00IC(\d+)\x00/g, (_m, i: string) => inlineCodes[Number(i)] ?? '');
  return text;
}

/**
 * Split Markdown into chunks <= `limit` characters at safe paragraph/line/space boundaries,
 * balancing open code fences across chunk seams.
 */
export function splitTelegramChunks(text: string, limit = FINAL_CHUNK_LIMIT): string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;
  let openFenceHeader: string | null = null;

  while (remaining.length > 0) {
    const prefix: string = openFenceHeader ? `${openFenceHeader}\n` : '';
    const effectiveLimit = Math.max(200, limit - prefix.length - 6);

    if (remaining.length <= effectiveLimit) {
      chunks.push(`${prefix}${remaining}`);
      break;
    }

    let splitIdx = remaining.lastIndexOf('\n\n', effectiveLimit);
    if (splitIdx < effectiveLimit * 0.3) {
      splitIdx = remaining.lastIndexOf('\n', effectiveLimit);
    }
    if (splitIdx < effectiveLimit * 0.3) {
      splitIdx = remaining.lastIndexOf(' ', effectiveLimit);
    }
    if (splitIdx < effectiveLimit * 0.3) {
      splitIdx = effectiveLimit;
    }

    let chunkBody = remaining.slice(0, splitIdx);
    const fullChunk: string = `${prefix}${chunkBody}`;

    // Track whether a code fence is left open at the end of this chunk
    const fenceLines: string[] = fullChunk.match(/^```[^\n]*/gm) ?? [];
    if (fenceLines.length % 2 === 1) {
      const lastFence = fenceLines[fenceLines.length - 1] ?? '```';
      openFenceHeader = lastFence;
      chunkBody = `${fullChunk}\n\`\`\``;
    } else {
      openFenceHeader = null;
      chunkBody = fullChunk;
    }

    chunks.push(chunkBody);
    remaining = remaining.slice(splitIdx).trimStart();
  }

  return chunks;
}

function isMessageNotModifiedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /message is not modified/i.test(msg);
}

function isEntityParseError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /can't parse entities|parse_mode|tag|entity/i.test(msg);
}

function extractRetryAfterSeconds(err: unknown): number | null {
  const candidate = err as {
    error_code?: number;
    status?: number;
    parameters?: { retry_after?: number };
    message?: string;
  } | null;
  if (typeof candidate?.parameters?.retry_after === 'number') {
    return candidate.parameters.retry_after;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const match = msg.match(/retry after (\d+)/i);
  if (match?.[1]) return Number(match[1]);
  return null;
}

/**
 * Short ID for fallback file names. The tail of `file_id` is identical across a bot's photos,
 * so prefer `file_unique_id` to keep album items distinguishable.
 */
function shortFileId(file: { file_id?: string; file_unique_id?: string }): string {
  return file.file_unique_id || (file.file_id ?? '').slice(-8);
}

function createApiAgent(proxyUrl?: string): https.Agent {
  const trimmed = proxyUrl?.trim();
  if (trimmed) {
    return new HttpsProxyAgent(trimmed);
  }
  return new https.Agent({ keepAlive: true, family: 4 });
}

function defaultDownloadWithAgent(
  url: string,
  maxBytes: number,
  agent: https.Agent,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const req = https.get(url, { agent }, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        reject(new Error(`Telegram file download HTTP ${res.statusCode}`));
        return;
      }
      const declaredLen = Number(res.headers['content-length']);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        res.destroy();
        reject(new MediaSizeLimitError(maxBytes, declaredLen, 'Telegram file'));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy(new MediaSizeLimitError(maxBytes, total, 'Telegram file'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks, total)));
      res.on('error', reject);
    });
    req.setTimeout(60_000, () => req.destroy(new Error('Telegram download timed out')));
    req.on('error', reject);
  });
}

// ─── Throttled `editMessageText` Live Stream Handle ────────────

export class TelegramStreamHandle implements LiveStreamHandle {
  private readonly api: TelegramApiLike;
  private readonly chatIdNum: number;
  private readonly replyToMsgId?: number;
  private readonly threadId?: number;
  private readonly throttleMs: number;

  private state: 'idle' | 'streaming' | 'completed' | 'aborted' = 'idle';
  private messageId: number | null = null;
  private latestText = '';
  private lastRendered = '';
  private lastEditAt = 0;
  private nextAllowedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: {
    api: TelegramApiLike;
    chatIdNum: number;
    replyToMsgId?: number;
    threadId?: number;
    throttleMs: number;
  }) {
    this.api = opts.api;
    this.chatIdNum = opts.chatIdNum;
    this.replyToMsgId = opts.replyToMsgId;
    this.threadId = opts.threadId;
    this.throttleMs = opts.throttleMs;
  }

  get currentMessageId(): number | null {
    return this.messageId;
  }

  pushText(cumulativeMarkdown: string): void {
    if (this.state === 'completed' || this.state === 'aborted') return;
    if (!cumulativeMarkdown.trim()) return;

    this.latestText = cumulativeMarkdown;
    if (this.state === 'idle') {
      this.state = 'streaming';
    }
    this.scheduleEdit();
  }

  async finish(finalMarkdown: string): Promise<LiveStreamFinishResult> {
    if (this.state === 'completed') {
      return {
        delivered: this.messageId !== null,
        externalMessageId: this.messageId !== null ? String(this.messageId) : undefined,
      };
    }
    this.clearTimer();
    const text = finalMarkdown.trim() || this.latestText.trim();
    this.state = 'completed';

    if (!text) {
      return {
        delivered: this.messageId !== null,
        externalMessageId: this.messageId !== null ? String(this.messageId) : undefined,
      };
    }

    let delivered = false;
    await this.enqueue(async () => {
      const chunks = splitTelegramChunks(text, FINAL_CHUNK_LIMIT);
      try {
        if (this.messageId !== null) {
          // Edit live message in place with chunk 0
          await this.editWithFallback(this.messageId, chunks[0] ?? text, false);
          delivered = true;
          // Send remaining overflow chunks sequentially
          for (let i = 1; i < chunks.length; i += 1) {
            await this.sendChunkWithFallback(chunks[i]!, undefined);
          }
          return;
        }

        // No live message created yet: send chunk 0..N
        for (let i = 0; i < chunks.length; i += 1) {
          const sentId = await this.sendChunkWithFallback(
            chunks[i]!,
            i === 0 ? this.replyToMsgId : undefined,
          );
          if (i === 0 && sentId !== null) {
            this.messageId = sentId;
            delivered = true;
          }
        }
      } catch {
        delivered = this.messageId !== null;
      }
    });

    return {
      delivered,
      externalMessageId: this.messageId !== null ? String(this.messageId) : undefined,
    };
  }

  async abort(reason?: string): Promise<void> {
    if (this.state === 'completed' || this.state === 'aborted') return;
    this.state = 'aborted';
    this.clearTimer();

    await this.enqueue(async () => {
      if (this.messageId === null) return;
      const body = reason
        ? `${this.latestText}${this.latestText ? '\n\n' : ''}[${reason}]`
        : this.latestText;
      if (!body.trim()) return;
      const preview = this.buildStreamingPreview(body);
      try {
        await this.editWithFallback(this.messageId, preview, false);
      } catch {
        // Best-effort abort edit
      }
    });
  }

  private enqueue(op: () => Promise<void>): Promise<void> {
    const next = this.queue.then(op, op);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private buildStreamingPreview(md: string): string {
    if (md.length <= STREAM_PREVIEW_LIMIT) return md;
    const header = '… (streaming — full reply will appear on completion)\n\n';
    const tailBudget = STREAM_PREVIEW_LIMIT - header.length;
    return `${header}${md.slice(-tailBudget)}`;
  }

  private scheduleEdit(): void {
    if (this.timer) return;
    const now = Date.now();
    const earliest = Math.max(this.lastEditAt + this.throttleMs, this.nextAllowedAt);
    const delay = Math.max(0, earliest - now);

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state !== 'streaming') return;
      void this.enqueue(async () => {
        if (this.state !== 'streaming') return;
        const preview = this.buildStreamingPreview(this.latestText);
        const rendered = markdownToTelegramHtml(preview, { streaming: true });
        if (rendered === this.lastRendered) return;

        try {
          if (this.messageId === null) {
            const sentId = await this.sendChunkWithFallback(
              preview,
              this.replyToMsgId,
              true,
            );
            this.messageId = sentId;
          } else {
            await this.editWithFallback(this.messageId, preview, true);
          }
          this.lastRendered = rendered;
          this.lastEditAt = Date.now();
        } catch (err) {
          if (isMessageNotModifiedError(err)) {
            this.lastRendered = rendered;
            return;
          }
          const retryAfter = extractRetryAfterSeconds(err);
          if (retryAfter !== null) {
            this.nextAllowedAt = Date.now() + retryAfter * 1000;
          }
        }
      });
    }, delay);
    this.timer.unref?.();
  }

  private async sendChunkWithFallback(
    md: string,
    replyToMsgId?: number,
    streaming = false,
  ): Promise<number> {
    const html = markdownToTelegramHtml(md, { streaming });
    const baseOpts = {
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      ...(this.threadId ? { message_thread_id: this.threadId } : {}),
    };
    try {
      const res = await this.api.sendMessage(this.chatIdNum, html, {
        ...baseOpts,
        parse_mode: 'HTML',
      });
      return res.message_id;
    } catch (err) {
      if (!isEntityParseError(err)) throw err;
      const res = await this.api.sendMessage(this.chatIdNum, md, baseOpts);
      return res.message_id;
    }
  }

  private async editWithFallback(
    messageId: number,
    md: string,
    streaming: boolean,
  ): Promise<void> {
    const html = markdownToTelegramHtml(md, { streaming });
    try {
      await this.api.editMessageText(this.chatIdNum, messageId, html, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      if (isMessageNotModifiedError(err)) return;
      if (!isEntityParseError(err)) throw err;
      await this.api.editMessageText(this.chatIdNum, messageId, md);
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

// ─── Credential Tester ─────────────────────────────────────────

export async function testTelegramCredentials(
  config: TelegramAdapterConfig,
  createBot?: TelegramAdapterDeps['createBot'],
): Promise<{ ok: boolean; detail: string }> {
  if (!config.botToken) {
    return { ok: false, detail: 'Missing Telegram botToken' };
  }
  const agent = createApiAgent(config.proxyUrl);
  try {
    const bot =
      createBot?.(config, agent) ??
      (new Bot(config.botToken, {
        client: {
          timeoutSeconds: 15,
          baseFetchConfig: { agent },
        },
      }) as unknown as TelegramBotLike);
    const me = await bot.api.getMe();
    const groupPrivacy =
      me.can_read_all_group_messages === false
        ? ' · 群隐私模式已开启，普通 @ 消息需要 Bot 在该群担任管理员。'
        : '';
    return {
      ok: true,
      detail: `Connected to @${me.username || me.first_name || me.id}${groupPrivacy}`,
    };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    agent.destroy();
  }
}

// ─── Telegram Adapter ──────────────────────────────────────────

export class TelegramAdapter implements IMChannelAdapter {
  readonly id = 'telegram' as const;
  readonly label = 'Telegram';
  readonly capabilities: IMChannelCapabilities;

  private readonly config: TelegramAdapterConfig;
  private readonly deps: TelegramAdapterDeps;

  private bot: TelegramBotLike | null = null;
  private apiAgent: https.Agent | null = null;
  private botId: number | null = null;
  private botUsername = '';
  private stopping = false;
  private connected = false;
  private lastError: string | undefined;
  private pollingPromise: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartDelayMs = POLLING_RESTART_MIN_MS;
  private albums: AlbumBuffer | null = null;

  /** Per-chat typing timers (fixes single-timer clobbering across concurrent chats) */
  private readonly typingTimers = new Map<
    string,
    { interval: ReturnType<typeof setInterval>; safety: ReturnType<typeof setTimeout> }
  >();

  constructor(config: TelegramAdapterConfig, deps: TelegramAdapterDeps = {}) {
    this.config = config;
    this.deps = deps;
    this.capabilities = {
      markdown: 'html',
      maxTextLength: FINAL_CHUNK_LIMIT,
      typing: true,
      threads: false,
      images: true,
      files: true,
      voice: true,
      cards: false,
      liveStream: config.liveStream !== false,
      liveProgress: false,
      requiresPairing: true,
    };
  }

  isConnected(): boolean {
    return this.connected && !this.stopping && this.bot !== null;
  }

  getStatusError(): string | undefined {
    return this.lastError;
  }

  async start(onEvent: (event: InboundEvent) => Promise<void>): Promise<void> {
    if (!this.config.botToken) {
      throw new Error('Telegram botToken is required');
    }

    this.stopping = false;
    this.lastError = undefined;
    this.restartDelayMs = POLLING_RESTART_MIN_MS;
    this.apiAgent = createApiAgent(this.config.proxyUrl);

    this.bot =
      this.deps.createBot?.(this.config, this.apiAgent) ??
      (new Bot(this.config.botToken, {
        client: {
          timeoutSeconds: 30,
          baseFetchConfig: { agent: this.apiAgent },
        },
      }) as unknown as TelegramBotLike);

    try {
      const me = await this.bot.api.getMe();
      this.botId = me.id;
      this.botUsername = me.username ?? '';
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.apiAgent.destroy();
      this.apiAgent = null;
      this.bot = null;
      this.deps.onStatusChange?.(false, this.lastError);
      throw err;
    }

    const albums = new AlbumBuffer({
      emit: onEvent,
      onError: (err) => {
        console.error(
          '[telegram] Failed to dispatch album:',
          err instanceof Error ? err.message : String(err),
        );
      },
      quietMs: this.deps.albumQuietMs ?? ALBUM_QUIET_MS,
      maxWaitMs: this.deps.albumMaxWaitMs ?? ALBUM_MAX_WAIT_MS,
      maxItems: ALBUM_MAX_ITEMS,
    });
    this.albums = albums;

    const handleMessage = async (ctx: Record<string, unknown>): Promise<void> => {
      const msg = (ctx.message ?? {}) as Record<string, unknown>;
      const chat = (ctx.chat ?? msg.chat ?? {}) as Record<string, unknown>;
      const from = (ctx.from ?? msg.from ?? {}) as Record<string, unknown>;
      if (chat.id === undefined || msg.message_id === undefined) return;

      const chatId = String(chat.id);
      const chatType: 'dm' | 'group' =
        chat.type === 'private' ? 'dm' : 'group';
      const chatName =
        typeof chat.title === 'string' && chat.title
          ? chat.title
          : [chat.first_name, chat.last_name].filter(Boolean).join(' ') ||
            `Telegram ${chatId}`;
      const senderId = from.id !== undefined ? String(from.id) : undefined;
      const senderName =
        [from.first_name, from.last_name].filter(Boolean).join(' ') ||
        (typeof from.username === 'string' ? from.username : 'Unknown');
      const externalMessageId = `${String(msg.message_id)}:${chatId}`;
      const timestampMs =
        typeof msg.date === 'number' ? msg.date * 1000 : Date.now();

      const textParts: string[] = [];
      const rawText =
        typeof msg.text === 'string'
          ? msg.text
          : typeof msg.caption === 'string'
            ? msg.caption
            : '';
      if (rawText) textParts.push(rawText);

      // Detect @botUsername mention in entities or direct reply to bot
      const entities = [
        ...(Array.isArray(msg.entities) ? msg.entities : []),
        ...(Array.isArray(msg.caption_entities) ? msg.caption_entities : []),
      ] as Array<{ type?: string; offset?: number; length?: number }>;

      let mentionedUsername: string | undefined;
      let addressedCommand = false;
      const mentions: NonNullable<InboundEvent['mentions']> = [];
      if (this.botUsername) {
        const expectedLower = `@${this.botUsername.toLowerCase()}`;
        for (const ent of entities) {
          if (
            (ent.type === 'mention' || ent.type === 'bot_command') &&
            typeof ent.offset === 'number' &&
            typeof ent.length === 'number'
          ) {
            const token = rawText.slice(ent.offset, ent.offset + ent.length);
            const lower = token.toLowerCase();
            if (ent.type === 'mention' && lower === expectedLower) {
              // Use the spelling in the message so even a bare @BOT can be stripped.
              mentionedUsername = token.slice(1);
              break;
            }
            if (ent.type === 'bot_command' && lower.endsWith(expectedLower)) {
              addressedCommand = true;
            }
          }
        }
      }
      const replyTo = msg.reply_to_message as
        | { message_id?: number; from?: { id?: number } }
        | undefined;
      const repliedToBot = this.botId !== null && replyTo?.from?.id === this.botId;
      if (mentionedUsername || addressedCommand || repliedToBot) {
        mentions.push({
          id: this.botId !== null ? String(this.botId) : undefined,
          name: mentionedUsername ?? (this.botUsername || undefined),
          isBot: true,
        });
      }

      const media: InboundMediaItem[] = [];
      const addTelegramFile = (
        kind: InboundMediaItem['kind'],
        fileId: string,
        fileName: string,
        mimeType?: string,
        fileSize?: number,
      ): void => {
        if (fileSize !== undefined && fileSize > MAX_TELEGRAM_DOWNLOAD_BYTES) {
          textParts.push(
            `[文件超过 Telegram Bot API 20MB 下载限制: ${fileName}]`,
          );
          return;
        }
        media.push({
          kind,
          fileName,
          mimeType,
          sizeBytes: fileSize,
          download: (maxBytes: number) =>
            this.downloadTelegramFile(
              fileId,
              Math.min(maxBytes, MAX_TELEGRAM_DOWNLOAD_BYTES),
            ),
        });
      };

      // Photo (take highest resolution)
      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const best = msg.photo[msg.photo.length - 1] as {
          file_id?: string;
          file_unique_id?: string;
          file_size?: number;
        };
        if (best?.file_id) {
          addTelegramFile(
            'image',
            best.file_id,
            `telegram_photo_${shortFileId(best)}.jpg`,
            'image/jpeg',
            best.file_size,
          );
        }
      }

      // Document
      const doc = msg.document as
        | {
            file_id?: string;
            file_unique_id?: string;
            file_name?: string;
            mime_type?: string;
            file_size?: number;
          }
        | undefined;
      if (doc?.file_id) {
        addTelegramFile(
          'file',
          doc.file_id,
          doc.file_name || `telegram_doc_${shortFileId(doc)}`,
          doc.mime_type,
          doc.file_size,
        );
      }

      // Voice
      const voice = msg.voice as
        | { file_id?: string; file_unique_id?: string; mime_type?: string; file_size?: number }
        | undefined;
      if (voice?.file_id) {
        addTelegramFile(
          'audio',
          voice.file_id,
          `telegram_voice_${shortFileId(voice)}.ogg`,
          voice.mime_type || 'audio/ogg',
          voice.file_size,
        );
      }

      // Audio
      const audio = msg.audio as
        | {
            file_id?: string;
            file_unique_id?: string;
            file_name?: string;
            mime_type?: string;
            file_size?: number;
          }
        | undefined;
      if (audio?.file_id) {
        addTelegramFile(
          'audio',
          audio.file_id,
          audio.file_name || `telegram_audio_${shortFileId(audio)}.mp3`,
          audio.mime_type || 'audio/mpeg',
          audio.file_size,
        );
      }

      // Video
      const video = msg.video as
        | {
            file_id?: string;
            file_unique_id?: string;
            file_name?: string;
            mime_type?: string;
            file_size?: number;
          }
        | undefined;
      if (video?.file_id) {
        addTelegramFile(
          'video',
          video.file_id,
          video.file_name || `telegram_video_${shortFileId(video)}.mp4`,
          video.mime_type || 'video/mp4',
          video.file_size,
        );
      }

      const text = textParts.join('\n').trim();
      if (!text && media.length === 0) return;

      const event: InboundEvent = {
        kind: 'message',
        channel: 'telegram',
        chatId,
        chatType,
        chatName,
        externalMessageId,
        senderId,
        senderName,
        text,
        mentions: mentions.length > 0 ? mentions : undefined,
        thread: msg.is_topic_message === true && typeof msg.message_thread_id === 'number'
          ? { threadId: String(msg.message_thread_id), replyToId: replyTo?.message_id ? String(replyTo.message_id) : undefined }
          : replyTo?.message_id ? { replyToId: String(replyTo.message_id) } : undefined,
        media: media.length > 0 ? media : undefined,
        hasInboundVoice: Boolean(voice?.file_id),
        timestampMs,
      };

      const scope = `${chatId}:${senderId ?? ''}`;
      if (typeof msg.media_group_id === 'string' && msg.media_group_id) {
        // Must not await: grammY handles updates one at a time, so waiting here would
        // keep the remaining album items from ever arriving.
        albums.add(scope, msg.media_group_id, Number(msg.message_id), event);
        return;
      }
      await albums.settle(scope);
      await onEvent(event);
    };

    for (const filter of [
      'message:text',
      'message:photo',
      'message:document',
      'message:voice',
      'message:audio',
      'message:video',
    ]) {
      this.bot.on(filter, handleMessage);
    }

    // Group join / leave membership events (NEVER auto-authorizes!)
    this.bot.on('my_chat_member', async (ctx) => {
      const update = (ctx.myChatMember ?? {}) as {
        chat?: { id?: number; type?: string; title?: string };
        old_chat_member?: { status?: string };
        new_chat_member?: { status?: string };
      };
      const chatTypeRaw = update.chat?.type;
      if (chatTypeRaw !== 'group' && chatTypeRaw !== 'supergroup') return;
      if (update.chat?.id === undefined) return;

      const chatId = String(update.chat.id);
      const chatName = update.chat.title || `Telegram ${chatId}`;
      const oldStatus = update.old_chat_member?.status;
      const newStatus = update.new_chat_member?.status;

      if (
        (oldStatus === 'left' || oldStatus === 'kicked') &&
        (newStatus === 'member' || newStatus === 'administrator')
      ) {
        await onEvent({
          kind: 'group_added',
          channel: 'telegram',
          chatId,
          chatType: 'group',
          chatName,
          timestampMs: Date.now(),
        });
      } else if (
        (oldStatus === 'member' || oldStatus === 'administrator') &&
        (newStatus === 'left' || newStatus === 'kicked')
      ) {
        await onEvent({
          kind: 'group_removed',
          channel: 'telegram',
          chatId,
          chatType: 'group',
          chatName,
          timestampMs: Date.now(),
        });
      }
    });

    this.connected = true;
    this.deps.onStatusChange?.(true);
    this.startPolling();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.connected = false;
    this.clearAllTypingTimers();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.bot) {
      try {
        await this.bot.stop();
      } catch {
        // ignore stop errors
      }
      try {
        await this.pollingPromise;
      } catch {
        // ignore abort error
      }
      this.pollingPromise = null;
      await this.flushAlbumsForStop();
      this.bot = null;
    }
    if (this.apiAgent) {
      this.apiAgent.destroy();
      this.apiAgent = null;
    }
  }

  /** Hand over buffered albums while downloads still work, without stalling shutdown. */
  private async flushAlbumsForStop(): Promise<void> {
    const albums = this.albums;
    this.albums = null;
    if (!albums) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      albums.settleAll(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ALBUM_STOP_FLUSH_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  async sendText(
    target: OutboundTarget,
    text: string,
  ): Promise<string | undefined> {
    if (!this.bot) throw new Error('Telegram adapter is not connected');
    const chatIdNum = Number(target.chatId);
    if (!Number.isFinite(chatIdNum)) {
      const err = new Error(`Invalid Telegram chat ID: ${target.chatId}`) as Error & {
        permanent: boolean;
      };
      err.permanent = true;
      throw err;
    }

    const chunks = splitTelegramChunks(text, FINAL_CHUNK_LIMIT);
    let firstMessageId: string | undefined;

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const html = markdownToTelegramHtml(chunk, { streaming: false });
      const baseOpts = telegramReplyOptions(target, i === 0);
      try {
        const res = await this.bot.api.sendMessage(chatIdNum, html, {
          ...baseOpts,
          parse_mode: 'HTML',
        });
        if (i === 0) firstMessageId = String(res.message_id);
      } catch (err) {
        if (!isEntityParseError(err)) throw err;
        const res = await this.bot.api.sendMessage(chatIdNum, chunk, baseOpts);
        if (i === 0) firstMessageId = String(res.message_id);
      }
    }

    return firstMessageId;
  }

  async sendImage(
    target: OutboundTarget,
    data: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram adapter is not connected');
    const chatIdNum = Number(target.chatId);
    if (!Number.isFinite(chatIdNum)) {
      const err = new Error(`Invalid Telegram chat ID: ${target.chatId}`) as Error & {
        permanent: boolean;
      };
      err.permanent = true;
      throw err;
    }

    const extMap: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/bmp': '.bmp',
      'image/tiff': '.tiff',
    };
    const effectiveName = fileName || `image${extMap[mimeType] ?? '.png'}`;
    const inputFile = new InputFile(data, effectiveName);
    const safeCaption =
      caption && caption.length > 1024
        ? `${caption.slice(0, 1021)}...`
        : caption || undefined;

    if (mimeType === 'image/gif') {
      await this.bot.api.sendAnimation(chatIdNum, inputFile, {
        caption: safeCaption,
      });
    } else if (
      mimeType === 'image/png' ||
      mimeType === 'image/jpeg' ||
      mimeType === 'image/webp'
    ) {
      await this.bot.api.sendPhoto(chatIdNum, inputFile, {
        caption: safeCaption,
      });
    } else {
      await this.bot.api.sendDocument(chatIdNum, inputFile, {
        caption: safeCaption,
      });
    }
  }

  async sendFile(
    target: OutboundTarget,
    filePath: string,
    fileName: string,
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram adapter is not connected');
    const chatIdNum = Number(target.chatId);
    if (!Number.isFinite(chatIdNum)) {
      const err = new Error(`Invalid Telegram chat ID: ${target.chatId}`) as Error & {
        permanent: boolean;
      };
      err.permanent = true;
      throw err;
    }

    const stat = await fs.stat(filePath);
    if (stat.size > MAX_OUTBOUND_FILE_BYTES) {
      const err = new Error(
        `File exceeds 30MB limit (${stat.size} bytes)`,
      ) as Error & { permanent: boolean };
      err.permanent = true;
      throw err;
    }
    await this.bot.api.sendDocument(chatIdNum, new InputFile(filePath, fileName), telegramReplyOptions(target));
  }

  async sendVoice(target: OutboundTarget, voice: VoiceOutboxPayload, media: readonly Buffer[]): Promise<void> {
    if (!this.bot) throw new Error('Telegram adapter is not connected');
    const chatId = Number(target.chatId);
    if (!Number.isFinite(chatId)) throw new Error(`Invalid Telegram chat ID: ${target.chatId}`);
    const opus = media[0];
    if (!opus?.length || opus.length > MAX_OUTBOUND_FILE_BYTES) {
      throw Object.assign(new Error('Invalid Telegram voice size'), { permanent: true });
    }
    await this.bot.api.sendVoice(chatId, new InputFile(opus, 'voice.ogg'), {
      ...telegramReplyOptions(target),
      duration: Math.max(1, Math.round(voice.durationMs / 1000)),
      caption: voice.caption?.slice(0, 1024),
    });
  }

  async setTyping(chatId: string, active: boolean): Promise<void> {
    this.clearTypingForChat(chatId);
    if (!active || !this.bot) return;

    const chatIdNum = Number(chatId);
    if (!Number.isFinite(chatIdNum)) return;

    const sendOnce = (): void => {
      if (!this.bot) return;
      void this.bot.api.sendChatAction?.(chatIdNum, 'typing').catch(() => {});
    };

    sendOnce();
    const interval = setInterval(sendOnce, TYPING_REFRESH_MS);
    interval.unref?.();
    const safety = setTimeout(() => {
      this.clearTypingForChat(chatId);
    }, TYPING_SAFETY_TTL_MS);
    safety.unref?.();
    this.typingTimers.set(chatId, { interval, safety });
  }

  startStream(target: OutboundTarget): LiveStreamHandle {
    if (!this.bot) throw new Error('Telegram adapter is not connected');
    const chatIdNum = Number(target.chatId);
    const isGroup = chatIdNum < 0;
    const throttleMs = isGroup
      ? (this.deps.groupStreamIntervalMs ?? STREAM_GROUP_INTERVAL_MS)
      : (this.deps.dmStreamIntervalMs ?? STREAM_DM_INTERVAL_MS);
    const replyToMsgId =
      target.replyToMessageId && /^\d+$/.test(target.replyToMessageId)
        ? Number(target.replyToMessageId)
        : undefined;

    return new TelegramStreamHandle({
      api: this.bot.api,
      chatIdNum,
      replyToMsgId,
      threadId: target.threadId && /^\d+$/.test(target.threadId) ? Number(target.threadId) : undefined,
      throttleMs,
    });
  }

  // ─── Internal Helpers ────────────────────────────────────────

  private async downloadTelegramFile(
    fileId: string,
    maxBytes: number,
  ): Promise<Buffer | null> {
    if (!this.bot || !this.apiAgent) return null;
    const file = await this.bot.api.getFile(fileId);
    if (!file.file_path) return null;
    const url = `https://api.telegram.org/file/bot${this.config.botToken}/${file.file_path}`;
    if (this.deps.downloadFile) {
      return this.deps.downloadFile(url, maxBytes, this.apiAgent);
    }
    if (!this.config.proxyUrl?.trim()) {
      return fetchBounded(url, { maxBytes, label: 'Telegram file' });
    }
    return defaultDownloadWithAgent(url, maxBytes, this.apiAgent);
  }

  private startPolling(): void {
    if (!this.bot || this.stopping) return;
    this.pollingPromise = this.bot
      .start({
        allowed_updates: ['message', 'my_chat_member'],
        onStart: () => {
          this.connected = true;
          this.lastError = undefined;
          this.restartDelayMs = POLLING_RESTART_MIN_MS;
          this.deps.onStatusChange?.(true);
        },
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (this.stopping && /abort/i.test(msg)) return;
        this.connected = false;
        this.lastError = msg;
        this.deps.onStatusChange?.(false, msg);
        if (this.stopping || !this.bot) return;

        const delay = this.restartDelayMs;
        this.restartDelayMs = Math.min(
          this.restartDelayMs * 2,
          POLLING_RESTART_MAX_MS,
        );
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          if (!this.stopping && this.bot) {
            this.startPolling();
          }
        }, delay);
        this.restartTimer.unref?.();
      });
  }

  private clearTypingForChat(chatId: string): void {
    const entry = this.typingTimers.get(chatId);
    if (!entry) return;
    clearInterval(entry.interval);
    clearTimeout(entry.safety);
    this.typingTimers.delete(chatId);
  }

  private clearAllTypingTimers(): void {
    for (const chatId of Array.from(this.typingTimers.keys())) {
      this.clearTypingForChat(chatId);
    }
  }
}
