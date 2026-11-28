import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AttachmentMeta, AudioAttachmentMeta, ChannelId, TtsConfigDto, TtsMessageResultDto, TtsSummaryDto, TtsTestResultDto, TtsVoiceOverride,
} from '../../shared/protocol.js';
import type { SecretStore } from '../config.js';
import { mapMessageRow, type AppStore } from '../db/store.js';
import type { EventBus } from '../events/bus.js';
import { assertPathWithin, isMaskedOrEmptySecret, maskSecret } from '../security.js';
import { GoogleGeminiTtsProvider } from './google-gemini-tts.js';
import { defaultTtsConfig, FLASH_TTS, LITE_TTS, TTS_VOICE_PRESETS } from './presets.js';
import { sanitizeTextForSpeech, splitSpeechText } from './sanitize.js';
import { AudioTranscoder, canEncodeMp3 } from './transcoder.js';
import { TtsError, type TtsConfigStored, type TtsGoogleConfig, type TtsProvider } from './types.js';
import { analyzePcm24k, PCM_SAMPLE_RATE } from './waveform.js';

export const TTS_CONFIG_KEY = 'tts:config';
const MAX_PCM_BYTES = 32 * 1024 * 1024;
const SILENCE = Buffer.alloc(PCM_SAMPLE_RATE * 2 * 0.2);
const TIMEOUT_MS = 180_000;
const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function readTtsConfig(secrets: SecretStore): TtsConfigStored {
  return secrets.get<TtsConfigStored>(TTS_CONFIG_KEY) ?? defaultTtsConfig();
}

function invalid(field: string): never {
  throw new TtsError('invalid_request', `语音设置无效：${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') invalid(field);
  return value;
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalid(`${field}（${min}–${max}）`);
  return value;
}

function string(value: unknown, field: string, limit: number): string | undefined {
  if (value === null) return undefined;
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) invalid(field);
  return value.trim() || undefined;
}

function url(value: unknown, field: 'baseUrl' | 'proxyUrl'): string | undefined {
  const text = string(value, field, 2048);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    if (field === 'baseUrl') {
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
        invalid('baseUrl（须为不含凭证、查询参数的 HTTPS 地址）');
      }
    } else if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      invalid('proxyUrl（须为 HTTP(S) 代理地址）');
    }
    return parsed.href.replace(/\/$/, '');
  } catch {
    invalid(field);
  }
}

function publicProxyUrl(value?: string): string | undefined {
  if (!value) return undefined;
  const parsed = new URL(value);
  if (parsed.username || parsed.password) {
    parsed.username = '***';
    parsed.password = '***';
  }
  return parsed.href.replace(/\/$/, '');
}

function applyConfigPatch(current: TtsConfigStored, raw: unknown): TtsConfigStored {
  const patch = record(raw, 'config');
  const google = { ...current.google };
  const cfg = { ...current, google };
  if (patch.enabled !== undefined) cfg.enabled = boolean(patch.enabled, 'enabled');
  if (patch.defaultMode !== undefined) {
    if (patch.defaultMode !== 'auto' && patch.defaultMode !== 'off' && patch.defaultMode !== 'always') invalid('defaultMode');
    cfg.defaultMode = patch.defaultMode;
  }
  if (patch.autoReplyInboundVoice !== undefined) cfg.autoReplyInboundVoice = boolean(patch.autoReplyInboundVoice, 'autoReplyInboundVoice');
  const limits = { maxCharsPerTurn: 4000, segmentTargetChars: 450, maxConcurrentJobs: 8, maxCliGeneratesPerTurn: 20, maxCliSendsPerTurn: 20 };
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    if (patch[key] !== undefined) cfg[key] = integer(patch[key], key, 1, limits[key]);
  }
  if (patch.ffmpegPath !== undefined) cfg.ffmpegPath = string(patch.ffmpegPath, 'ffmpegPath', 4096);
  if (patch.google === undefined) return cfg;
  const incoming = record(patch.google, 'google');
  if (incoming.apiKey !== undefined && typeof incoming.apiKey !== 'string') invalid('apiKey');
  if (incoming.clearApiKey !== undefined && boolean(incoming.clearApiKey, 'clearApiKey')) google.apiKey = '';
  else if (!isMaskedOrEmptySecret(incoming.apiKey, google.apiKey)) google.apiKey = string(incoming.apiKey, 'apiKey', 1024)!;
  if (incoming.endpointMode !== undefined) {
    if (incoming.endpointMode !== 'gemini-api' && incoming.endpointMode !== 'vertex-ai') invalid('endpointMode');
    google.endpointMode = incoming.endpointMode;
  }
  if (incoming.model !== undefined) {
    if (incoming.model !== FLASH_TTS && incoming.model !== LITE_TTS) invalid('model');
    google.model = incoming.model;
  }
  if (incoming.voice !== undefined) google.voice = string(incoming.voice, 'voice', 128) ?? invalid('voice');
  if (incoming.style !== undefined) google.style = string(incoming.style, 'style', 1000);
  if (incoming.languageCode !== undefined) google.languageCode = string(incoming.languageCode, 'languageCode', 35);
  if (incoming.seed !== undefined) google.seed = incoming.seed === null ? undefined : integer(incoming.seed, 'seed', -2147483648, 2147483647);
  if (incoming.baseUrl !== undefined) google.baseUrl = url(incoming.baseUrl, 'baseUrl');
  if (incoming.proxyUrl !== undefined && incoming.proxyUrl !== publicProxyUrl(google.proxyUrl)) {
    google.proxyUrl = url(incoming.proxyUrl, 'proxyUrl');
  }
  if (incoming.fallbackToLiteOn429 !== undefined) google.fallbackToLiteOn429 = boolean(incoming.fallbackToLiteOn429, 'fallbackToLiteOn429');
  return cfg;
}

function friendlyFailure(error: unknown, signal: AbortSignal): TtsError {
  if (signal.aborted) {
    return signal.reason instanceof TtsError ? signal.reason :
      new TtsError('synthesis_failed', '等待语音合成超时，请稍后重试。');
  }
  return error instanceof TtsError ? error : new TtsError('synthesis_failed', '语音合成失败，请重试。');
}

type VoiceSettings = Pick<TtsConfigStored,
  'enabled' | 'defaultMode' | 'autoReplyInboundVoice' | 'maxCharsPerTurn' | 'maxCliGeneratesPerTurn' | 'maxCliSendsPerTurn'
> & { configured: boolean; voice: string; model: TtsConfigStored['google']['model'] };

interface TtsServiceOptions {
  dataDir: string;
  secrets: SecretStore;
  store: AppStore;
  bus: EventBus;
  saveAttachmentBuffer(sessionId: string, name: string, data: Buffer, mime: string, audio?: AudioAttachmentMeta): Promise<AttachmentMeta>;
  provider?: TtsProvider;
  onMessageAttachment?(sessionId: string, messageId: string, attachment: AttachmentMeta): void;
}

interface MessageJob {
  sessionId: string;
  result: Promise<TtsMessageResultDto>;
}

interface AttachmentJob {
  sessionId: string;
  controller: AbortController;
  result: Promise<AttachmentMeta>;
}

export class TtsService {
  private readonly provider: TtsProvider;
  private readonly tempDir: string;
  readonly transcoder: AudioTranscoder;
  private readonly channelAudio = new Map<string, Promise<readonly Buffer[]>>();
  private readonly messages = new Map<string, MessageJob>();
  private readonly attachments = new Map<string, AttachmentJob>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private running = 0;
  private queue: Array<() => void> = [];
  private readonly sessionOperations = new Map<string, Set<{ controller: AbortController; result: Promise<unknown> }>>();
  private readonly deletingSessions = new Set<string>();

  constructor(private readonly opts: TtsServiceOptions) {
    this.provider = opts.provider ?? new GoogleGeminiTtsProvider();
    this.tempDir = path.join(opts.dataDir, 'tts-tmp');
    this.transcoder = new AudioTranscoder(this.tempDir);
  }

  private config() { return readTtsConfig(this.opts.secrets); }

  getVoiceSettings(override?: TtsVoiceOverride): VoiceSettings {
    const { enabled, defaultMode, autoReplyInboundVoice, maxCharsPerTurn, maxCliGeneratesPerTurn, maxCliSendsPerTurn, google } = this.config();
    return { enabled, defaultMode, autoReplyInboundVoice, maxCharsPerTurn, maxCliGeneratesPerTurn, maxCliSendsPerTurn,
      configured: Boolean(google.apiKey), voice: override?.voice ?? google.voice, model: override?.model ?? google.model };
  }

  async prepareChannelVoice(channel: ChannelId, filePath: string): Promise<readonly Buffer[]> {
    if (channel !== 'telegram' && channel !== 'feishu' && channel !== 'qq') throw new Error(`Unsupported voice channel: ${channel}`);
    const mp3 = await fs.readFile(filePath);
    const { ffmpegPath } = this.config();
    const key = `${channel}:${ffmpegPath ?? 'ffmpeg'}:${createHash('sha256').update(mp3).digest('hex')}`;
    const existing = this.channelAudio.get(key);
    if (existing) return existing;

    const options = { ffmpegPath, signal: this.shutdown.signal };
    const render = channel === 'qq'
      ? this.transcoder.transcodeMp3ToSilkSegments(mp3, options)
      : this.transcoder.transcodeMp3ToOpus(mp3, channel === 'telegram' ? 'telegram-opus' : 'feishu-opus', options)
        .then((opus) => [opus]);
    // Cache only recent derivatives, including in-flight work from mirrored targets.
    if (this.channelAudio.size >= 8) this.channelAudio.delete(this.channelAudio.keys().next().value!);
    this.channelAudio.set(key, render);
    void render.catch(() => { if (this.channelAudio.get(key) === render) this.channelAudio.delete(key); });
    return render;
  }

  /** Track draft work through its final storage step so shutdown and deletion can drain it. */
  runSessionOperation<T>(sessionId: string, callerSignal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.deletingSessions.has(sessionId) || !this.opts.store.getSessionRow(sessionId)) {
      throw new TtsError('not_found', '找不到会话。');
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal, AbortSignal.timeout(TIMEOUT_MS),
      ...(callerSignal ? [callerSignal] : [])]);
    let operations = this.sessionOperations.get(sessionId);
    if (!operations) this.sessionOperations.set(sessionId, operations = new Set());
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run(signal);
    }).catch((error) => { throw friendlyFailure(error, signal); });
    const operation = { controller, result };
    operations.add(operation);
    return this.track(result.finally(() => {
      operations.delete(operation);
      if (!operations.size) this.sessionOperations.delete(sessionId);
    }));
  }

  async renderDraft(text: unknown, sessionOverride: TtsVoiceOverride | undefined, override: TtsVoiceOverride | null, signal: AbortSignal) {
    const config = this.config();
    if (!config.enabled) throw new TtsError('tts_disabled', '请先在语音合成设置中启用朗读。');
    this.requireKey(config);
    config.google = applyConfigPatch(config, { google: { ...sessionOverride, ...override } }).google;
    return this.render(this.prepare(text, config.maxCharsPerTurn), config, signal);
  }

  async importAudio(file: Buffer, transcript: string | undefined, signal: AbortSignal) {
    const { ffmpegPath } = this.config();
    await this.acquire(signal);
    try {
      const options = { ffmpegPath, signal };
      const mp3 = await this.transcoder.transcodeToMp3(file, { ...options, probe: true });
      const pcm = await this.transcoder.decodeMp3ToPcm24k(mp3, options);
      const audio: AudioAttachmentMeta = { ...analyzePcm24k(pcm), transcript, origin: 'upload' };
      return { mp3, audio };
    } finally {
      this.running--;
      this.drainQueue();
    }
  }

  private summary(config: TtsConfigStored, ffmpegAvailable: boolean): TtsSummaryDto {
    return {
      enabled: config.enabled, configured: Boolean(config.google.apiKey), provider: config.provider,
      model: config.google.model, voice: config.google.voice, defaultMode: config.defaultMode, ffmpegAvailable,
    };
  }

  async getSummary(): Promise<TtsSummaryDto> {
    const config = this.config();
    return this.summary(config, canEncodeMp3(await this.transcoder.capabilities(config.ffmpegPath)));
  }

  async getConfig(config = this.config()): Promise<TtsConfigDto> {
    const { google: { apiKey, ...google }, ...settings } = config;
    const capabilities = await this.transcoder.capabilities(config.ffmpegPath);
    return {
      ...settings,
      ...this.summary(config, canEncodeMp3(capabilities)),
      google: { ...google, proxyUrl: publicProxyUrl(google.proxyUrl), hasApiKey: Boolean(apiKey), apiKeyMasked: maskSecret(apiKey) },
      ffprobeAvailable: capabilities.ffprobe, presets: [...TTS_VOICE_PRESETS],
    };
  }

  async updateConfig(raw: unknown): Promise<TtsConfigDto> {
    const config = applyConfigPatch(this.config(), raw);
    this.opts.secrets.set(TTS_CONFIG_KEY, config);
    this.drainQueue();
    const dto = await this.getConfig(config);
    // A concurrent save may finish probing first. Do not broadcast an outdated summary.
    if (JSON.stringify(this.config()) === JSON.stringify(config)) {
      this.opts.bus.publish({ type: 'tts_config_updated', summary: this.summary(config, dto.ffmpegAvailable) });
    }
    return dto;
  }

  getSynthesizingMessageIds(sessionId: string): string[] {
    return [...this.messages].filter(([, job]) => job.sessionId === sessionId).map(([id]) => id);
  }

  private drainQueue() {
    while (this.queue.length && !this.shutdown.signal.aborted && this.running < this.config().maxConcurrentJobs) {
      this.queue.shift()!();
    }
  }

  private acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) { reject(signal.reason); return; }
        this.running++;
        resolve();
      };
      const abort = () => {
        this.queue = this.queue.filter((item) => item !== start);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.queue.push(start);
      this.drainQueue();
    });
  }

  private track<T>(op: Promise<T>): Promise<T> {
    this.operations.add(op);
    const remove = () => this.operations.delete(op);
    void op.then(remove, remove);
    return op;
  }

  private prepare(text: unknown, maxChars: number): string {
    if (typeof text !== 'string' || text.length > 200_000) invalid('text');
    const cleaned = sanitizeTextForSpeech(text);
    if (!/[\p{L}\p{N}]/u.test(cleaned.replace(/<short pause>/gi, ''))) throw new TtsError('invalid_request', '这段内容没有可朗读的文字。');
    if (Array.from(cleaned).length > maxChars) throw new TtsError('invalid_request', `口播文字超过 ${maxChars} 字，请缩短后再试。`);
    return cleaned;
  }

  private requireKey(config: TtsConfigStored) {
    if (!config.google.apiKey) throw new TtsError('not_configured', '请先在语音合成设置中填写 Gemini API Key。');
  }

  private async render(text: string, config: TtsConfigStored, signal: AbortSignal): Promise<{ mp3: Buffer; audio: AudioAttachmentMeta }> {
    try {
      await this.acquire(signal);
      try {
        if (!canEncodeMp3(await this.transcoder.capabilities(config.ffmpegPath))) {
          throw new TtsError('ffmpeg_unavailable', 'FFmpeg 或 libmp3lame 不可用。请安装后重试；原消息不受影响。');
        }
        signal.throwIfAborted();
        const google = { ...config.google };
        const chunks: Buffer[] = [];
        let bytes = 0;
        for (const segment of splitSpeechText(text, config.segmentTargetChars)) {
          if (chunks.length) { chunks.push(SILENCE); bytes += SILENCE.length; }
          const generated = await this.provider.synthesize(segment, google, signal);
          bytes += generated.pcm.length;
          if (!generated.pcm.length || generated.pcm.length % 2 || bytes > MAX_PCM_BYTES) {
            throw new TtsError('synthesis_failed', '合成音频不完整或超过大小限制，请缩短文本后重试。');
          }
          chunks.push(generated.pcm);
          // If Flash hit quota, keep the remaining segments on the same Lite voice/model.
          google.model = generated.model;
        }
        const pcm = Buffer.concat(chunks, bytes);
        const mp3 = await this.transcoder.encodePcm24k(pcm, 'mp3', { ffmpegPath: config.ffmpegPath, signal });
        return {
          mp3,
          audio: {
            ...analyzePcm24k(pcm), transcript: text, origin: 'tts',
            tts: { provider: config.provider, model: google.model, voice: google.voice, languageCode: google.languageCode },
          },
        };
      } finally {
        this.running--;
        this.drainQueue();
      }
    } catch (error) {
      throw friendlyFailure(error, signal);
    }
  }

  testSynthesize(text: unknown, patch?: unknown): Promise<TtsTestResultDto> {
    const config = patch === undefined ? this.config() : applyConfigPatch(this.config(), patch);
    this.requireKey(config);
    const transcript = this.prepare(text, config.maxCharsPerTurn);
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    return this.track(this.render(transcript, config, signal).then(({ mp3, audio }) => ({
      mimeType: 'audio/mpeg', audioBase64: mp3.toString('base64'), audio, sizeBytes: mp3.length,
    })));
  }

  async listVoices(languageCode?: string) {
    const config = this.config();
    this.requireKey(config);
    const language = languageCode === undefined ? undefined : string(languageCode, 'languageCode', 35);
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)]);
    try { return await this.track(this.provider.listVoices(config.google, language, signal)); }
    catch (error) { throw friendlyFailure(error, signal); }
  }

  async synthesizeMessage(sessionId: string, messageId: string): Promise<TtsMessageResultDto> {
    this.shutdown.signal.throwIfAborted();
    const row = this.opts.store.getMessageById(messageId);
    const session = this.opts.store.getSessionRow(sessionId);
    if (!row || row.session_id !== sessionId || !session || this.deletingSessions.has(sessionId)) {
      throw new TtsError('not_found', '找不到这条消息。');
    }
    const activeMessage = this.messages.get(messageId);
    if (activeMessage) return activeMessage.result;
    const config = this.config();
    if (!config.enabled) throw new TtsError('tts_disabled', '请先在语音合成设置中启用朗读。');
    this.requireKey(config);
    if (row.role !== 'assistant' || !['done', 'interrupted'].includes(row.status)) {
      throw new TtsError('invalid_request', '只能朗读已结束的助手消息。');
    }
    const text = this.prepare(row.content, config.maxCharsPerTurn);
    const override = this.opts.store.toSessionDto(session, { linkedChannels: [] }).voiceOverride;
    if (override) config.google = applyConfigPatch(config, { google: override }).google;
    const { apiKey: _key, proxyUrl: _proxy, ...voice } = config.google;
    const hash = createHash('sha256').update(JSON.stringify([text, voiceSignature(voice), config.segmentTargetChars])).digest('hex');
    const existing = this.opts.store.findTtsAttachment(sessionId, hash);
    if (existing && await fs.stat(existing.path).then((stat) => stat.isFile(), () => false)) {
      const cached = this.attach(sessionId, messageId, existing, true);
      this.opts.bus.publish({ type: 'message_voice_state', sessionId, messageId, status: 'ready' });
      return cached;
    }
    this.shutdown.signal.throwIfAborted();
    // File lookup may have yielded; do not start new work during session deletion.
    if (this.deletingSessions.has(sessionId) || !this.opts.store.getSessionRow(sessionId)) throw new TtsError('not_found', '找不到这条消息。');
    const pending = this.messages.get(messageId);
    if (pending) return pending.result;
    const key = `${sessionId}:${hash}`;
    let job = this.attachments.get(key);
    const cached = Boolean(job);
    if (!job) {
      const controller = new AbortController();
      const signal = AbortSignal.any([this.shutdown.signal, controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      const result = this.render(text, config, signal).then(({ mp3, audio }) => {
        signal.throwIfAborted();
        audio.tts!.contentHash = hash;
        return this.opts.saveAttachmentBuffer(sessionId, 'voice.mp3', mp3, 'audio/mpeg', audio);
      }).catch((error) => { throw friendlyFailure(error, signal); })
        .finally(() => this.attachments.delete(key));
      this.attachments.set(key, job = { sessionId, controller, result: this.track(result) });
    }
    const result = job.result.then((attachment) => {
      const attached = this.attach(sessionId, messageId, attachment, cached);
      this.messages.delete(messageId);
      this.opts.bus.publish({ type: 'message_voice_state', sessionId, messageId, status: 'ready' });
      return attached;
    }).catch((error: unknown) => {
      const failure = error instanceof TtsError ? error : new TtsError('synthesis_failed', '无法保存语音，请重试。');
      this.messages.delete(messageId);
      this.opts.bus.publish({ type: 'message_voice_state', sessionId, messageId, status: 'error', error: failure.message });
      throw failure;
    });
    this.messages.set(messageId, { sessionId, result: this.track(result) });
    this.opts.bus.publish({ type: 'message_voice_state', sessionId, messageId, status: 'synthesizing' });
    return result;
  }

  private attach(sessionId: string, messageId: string, attachment: AttachmentMeta, cached: boolean): TtsMessageResultDto {
    if (this.deletingSessions.has(sessionId)) throw new TtsError('cancelled', '会话正在删除。');
    const old = this.opts.store.getMessageById(messageId);
    if (!old || old.session_id !== sessionId) throw new TtsError('not_found', '找不到这条消息。');
    const message = mapMessageRow(old);
    if (message.attachments.some((item) => item.id === attachment.id)) return { message, attachment, cached };
    const updated = mapMessageRow(this.opts.store.appendMessageAttachments(messageId, [attachment])!);
    this.opts.bus.publish({ type: 'message_updated', sessionId, message: updated });
    try { this.opts.onMessageAttachment?.(sessionId, messageId, attachment); }
    catch (error) { console.warn('[ngpa] Could not archive voice attachment:', error); }
    return { message: updated, attachment, cached };
  }

  async beginSessionDelete(sessionId: string): Promise<void> {
    this.deletingSessions.add(sessionId);
    await this.abortSession(sessionId);
  }

  async abortSession(sessionId: string): Promise<void> {
    const reason = new TtsError('cancelled', '会话的语音操作已取消。');
    for (const job of this.attachments.values()) {
      if (job.sessionId === sessionId) job.controller.abort(reason);
    }
    const operations = [...(this.sessionOperations.get(sessionId) ?? [])];
    for (const job of operations) job.controller.abort(reason);
    await Promise.allSettled([
      ...operations.map((job) => job.result),
      ...[...this.messages.values()].filter((job) => job.sessionId === sessionId).map((job) => job.result),
    ]);
  }

  finishSessionDelete(sessionId: string) { this.deletingSessions.delete(sessionId); }

  async abortAll(): Promise<void> {
    this.shutdown.abort(new TtsError('cancelled', '服务正在停止，已取消语音合成。'));
    await Promise.allSettled([...this.operations]);
  }

  async pruneTemp(now = Date.now()): Promise<void> {
    const root = assertPathWithin(this.opts.dataDir, this.tempDir);
    if (root !== path.join(await fs.realpath(this.opts.dataDir), 'tts-tmp')) return;
    const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^encode-[a-zA-Z0-9]+$/.test(entry.name)) continue;
      const file = path.join(root, entry.name);
      const age = await fs.lstat(file).then((stat) => now - stat.mtimeMs, () => 0);
      if (age > TMP_MAX_AGE_MS) await fs.rm(file, { recursive: true, force: true });
    }
  }
}

function voiceSignature(voice: Omit<TtsGoogleConfig, 'apiKey' | 'proxyUrl'>) {
  return [voice.endpointMode, voice.baseUrl, voice.model, voice.fallbackToLiteOn429, voice.voice, voice.languageCode, voice.style, voice.seed];
}
