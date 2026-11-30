import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AttachmentMeta, AudioAttachmentMeta } from '../../shared/protocol.js';
import type { DaemonConfig } from '../config.js';
import type { AppStore } from '../db/store.js';
import type { TurnCoordinator } from '../runtime/coordinator.js';
import { sniffAudioMagic } from '../app.js';
import { VoiceDrafts } from './drafts.js';
import { voiceIpcPaths } from './ipc-address.js';
import { TTS_VOICE_PRESETS } from './presets.js';
import type { TtsService } from './service.js';
import { TtsError } from './types.js';
import { parseVoiceOverride } from './voice-settings.js';
import path from 'node:path';

const BODY_LIMIT = 64 * 1024;
const SESSION_WINDOW_MS = 5 * 60_000;
const SESSION_LIMIT = 15;

interface VoiceIpcOptions {
  config: DaemonConfig;
  store: AppStore;
  tts: TtsService;
  coordinator: TurnCoordinator;
  saveAttachmentBuffer(sessionId: string, name: string, bytes: Buffer, mime: string, audio: AudioAttachmentMeta): AttachmentMeta;
}

const invalid = (message: string) => new TtsError('invalid_request', message);
const notFound = () => new TtsError('not_found', '找不到会话，请设置 NGPA_SESSION_ID 或传入 --session。');

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') throw invalid('请提交 JSON 请求。');
  if (Number(req.headers['content-length']) > BODY_LIMIT) throw invalid('语音请求过大。');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > BODY_LIMIT) throw invalid('语音请求过大。');
    chunks.push(bytes);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch { throw invalid('无效的 JSON 请求。'); }
}

function optionalText(value: unknown, limit: number): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) throw invalid(`文字参数不能超过 ${limit} 字符。`);
  return value.trim() || undefined;
}

function reply(res: ServerResponse, code: number, data: object) {
  if (res.destroyed) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const statusFor = (error: TtsError) => {
  if (error.code === 'not_found') return 404;
  if (error.code === 'rate_limited') return 429;
  if (error.code === 'ffmpeg_unavailable') return 503;
  if (error.code === 'synthesis_failed') return 502;
  if (error.code === 'cancelled' || error.code === 'tts_disabled' || error.code === 'not_configured') return 409;
  return 400;
};

export class VoiceIpcServer {
  private readonly server: http.Server;
  private readonly paths;
  private readonly drafts: VoiceDrafts;
  private readonly shutdown = new AbortController();
  private readonly turnCalls = new WeakMap<AbortSignal, { generate: number; send: number }>();
  private readonly sessionCalls = new Map<string, number[]>();
  private transport?: 'socket' | 'token';
  private bearer?: Buffer;

  constructor(private readonly opts: VoiceIpcOptions) {
    this.paths = voiceIpcPaths(opts.config.dataDir);
    this.drafts = new VoiceDrafts(opts.config.dataDir, opts.config.attachmentsDir);
    this.server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
      void this.handle(req, res).catch((error) => {
        const failure = error instanceof TtsError ? error : new TtsError('synthesis_failed', '语音操作失败，请重试。');
        if (!req.complete) res.setHeader('Connection', 'close');
        reply(res, statusFor(failure), { ok: false, code: failure.code, error: failure.message });
      });
    });
  }

  private async listen(options: { path: string } | { host: string; port: number }) {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      const onListening = () => {
        this.server.on('error', (error) => console.warn('[ngpa:voice-ipc] server error:', error));
        this.server.off('error', reject);
        resolve();
      };
      if ('path' in options) {
        // Bind the Unix socket without granting access before the final chmod.
        const previous = process.umask(0o177);
        try { this.server.listen(options, onListening); }
        finally { process.umask(previous); }
      } else this.server.listen(options, onListening);
    });
  }

  async start() {
    // The daemon holds its instance lock before doing any stale endpoint cleanup.
    const stale = fs.lstatSync(this.paths.socket, { throwIfNoEntry: false });
    if (stale && !stale.isSocket()) throw new Error('voice.sock is not a Unix socket');
    if (stale) fs.unlinkSync(this.paths.socket);
    const oldToken = fs.lstatSync(this.paths.token, { throwIfNoEntry: false });
    if (oldToken && (!oldToken.isFile() || oldToken.nlink !== 1)) throw new Error('voice.token is not a regular file');
    if (oldToken) fs.unlinkSync(this.paths.token);
    if (process.platform !== 'win32' && Buffer.byteLength(this.paths.socket) <= 103) {
      try {
        await this.listen({ path: this.paths.socket });
      } catch (error) {
        if (!['ENOTSUP', 'EOPNOTSUPP', 'EAFNOSUPPORT', 'EPROTONOSUPPORT', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      if (this.server.listening) {
        this.transport = 'socket';
        try { fs.chmodSync(this.paths.socket, 0o600); }
        catch (error) { await this.stop(); throw error; }
        return;
      }
    }
    const token = randomBytes(32).toString('hex');
    this.bearer = Buffer.from('Bearer ' + token);
    await this.listen({ host: '127.0.0.1', port: 0 });
    this.transport = 'token';
    const { port } = this.server.address() as { port: number };
    try {
      const fd = fs.openSync(this.paths.token, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ port, token }));
        if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      } finally { fs.closeSync(fd); }
    } catch (error) { await this.stop(); throw error; }
  }

  async stop() {
    this.shutdown.abort(new TtsError('cancelled', '服务正在停止。'));
    if (this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections();
      });
    }
    if (this.transport) fs.rmSync(this.paths[this.transport], { force: true });
    this.transport = undefined;
  }

  forgetSession(sessionId: string) {
    this.drafts.forgetSession(sessionId);
    this.sessionCalls.delete(sessionId);
  }

  prune() {
    this.drafts.prune();
    const cutoff = Date.now() - SESSION_WINDOW_MS;
    for (const [id, calls] of this.sessionCalls) if ((calls.at(-1) ?? 0) <= cutoff) this.sessionCalls.delete(id);
  }

  private reserve(sessionId: string, action: 'generate' | 'send', turn: ReturnType<TurnCoordinator['getActiveTurnDeliveryContext']>) {
    const limits = this.opts.tts.getVoiceSettings();
    const now = Date.now();
    const calls = (this.sessionCalls.get(sessionId) ?? []).filter((time) => time > now - SESSION_WINDOW_MS);
    if (calls.length >= SESSION_LIMIT) throw new TtsError('rate_limited', '本会话 5 分钟内的语音操作已达上限，请稍后重试。');
    if (turn) {
      const count = this.turnCalls.get(turn.signal) ?? { generate: 0, send: 0 };
      const limit = action === 'generate' ? limits.maxCliGeneratesPerTurn : limits.maxCliSendsPerTurn;
      if (count[action] >= limit) throw new TtsError('rate_limited', `本轮 ${action} 已达 ${limit} 次上限，可改用文字回复。`);
      count[action]++;
      this.turnCalls.set(turn.signal, count);
    }
    calls.push(now);
    this.sessionCalls.set(sessionId, calls);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (!this.transport) throw new TtsError('cancelled', '语音代理尚未就绪。');
    if (this.bearer) {
      const authorization = Buffer.from(req.headers.authorization ?? '');
      if (authorization.length !== this.bearer.length || !timingSafeEqual(authorization, this.bearer)) {
        reply(res, 401, { ok: false, code: 'unauthorized', error: '语音代理鉴权失败。' });
        return;
      }
    }
    if (!req.url?.startsWith('/')) throw invalid('无效的语音请求。');
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const route = req.method + ' ' + pathname;
    if (!['GET /v1/status', 'GET /v1/voices', 'POST /v1/generate', 'POST /v1/send', 'POST /v1/turn/silent'].includes(route)) {
      reply(res, 404, { ok: false, code: 'not_found', error: '找不到语音接口。' });
      return;
    }
    const { store, tts, coordinator } = this.opts;
    const body = req.method === 'POST' ? await bodyOf(req) : undefined;
    const sessionId = body ? body.sessionId : searchParams.get('sessionId') ?? undefined;
    const session = typeof sessionId === 'string' ? store.getSessionRow(sessionId) : null;
    if ((sessionId !== undefined || body) && !session) throw notFound();
    if (route === 'POST /v1/turn/silent' && session) {
      const note = body?.note;
      if (note !== undefined && (typeof note !== 'string' || note.includes('\0'))) throw invalid('备注必须是文本。');
      const decision = coordinator.declareSilent(session.id, note);
      if (!decision.ok) reply(res, 409, { ok: false, code: 'cannot_silence', error: decision.error });
      else {
        reply(res, 200, { ok: true });
        setTimeout(decision.abort, 50).unref();
      }
      return;
    }
    const dto = session ? store.toSessionDto(session, { linkedChannels: [] }) : undefined;
    const settings = tts.getVoiceSettings(dto?.voiceOverride);
    if (route === 'GET /v1/status') {
      const summary = await tts.getSummary();
      reply(res, 200, { ok: true, ...summary, ...settings, voiceMode: dto?.voiceMode ?? settings.defaultMode, presets: TTS_VOICE_PRESETS });
      return;
    }
    if (route === 'GET /v1/voices') {
      const lang = searchParams.get('languageCode') ?? undefined;
      const voices = settings.configured ? await tts.listVoices(lang) : [];
      reply(res, 200, { ok: true, voices, presets: TTS_VOICE_PRESETS });
      return;
    }
    if (!settings.enabled) throw new TtsError('tts_disabled', '请先在语音合成设置中启用朗读。');
    if (!session || !body) throw notFound();
    const currentTurn = coordinator.getActiveTurnDeliveryContext(session.id);
    const disconnected = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) disconnected.abort(new TtsError('cancelled', '语音请求已断开。'));
    });
    const signal = AbortSignal.any([this.shutdown.signal, disconnected.signal, ...(currentTurn ? [currentTurn.signal] : [])]);
    const ensureCurrent = () => {
      signal.throwIfAborted();
      const live = coordinator.getActiveTurnDeliveryContext(session.id);
      if (live?.turnId !== currentTurn?.turnId || (currentTurn && !live?.acceptingVoice)) {
        throw new TtsError('cancelled', '该轮对话已结束，请重新执行语音操作。');
      }
    };
    const ensureWorkspace = () => {
      if (store.getSessionRow(session.id)?.cwd !== session.cwd) throw new TtsError('cancelled', '会话工作目录已改变，请重试。');
    };
    ensureCurrent();
    if (route === 'POST /v1/generate') {
      const override = body.override === undefined ? null : parseVoiceOverride(body.override);
      const output = this.drafts.output(session, body.out);
      this.reserve(session.id, 'generate', currentTurn);
      const result = await tts.runSessionOperation(session.id, signal, async (jobSignal) => {
        const { mp3, audio } = await tts.renderDraft(body.text, dto?.voiceOverride, override, jobSignal);
        jobSignal.throwIfAborted();
        ensureCurrent();
        ensureWorkspace();
        this.drafts.write(session, output, body.out, mp3, audio);
        return { ok: true, ...output, durationSec: audio.durationMs / 1000, sizeBytes: mp3.length,
          model: audio.tts?.model, voice: audio.tts?.voice, languageCode: audio.tts?.languageCode, cached: false };
      });
      reply(res, 200, result);
      return;
    }

    const caption = optionalText(body.caption, 4096);
    const transcript = optionalText(body.transcript, 16_000);
    const channel = body.channel ?? 'all';
    if (channel !== 'all' && channel !== 'webui' && channel !== 'im') throw invalid('channel 须为 all、webui 或 im。');
    if (channel === 'im' && !coordinator.hasVoiceDelivery()) throw invalid('IM 语音尚不可用；可先发到 WebUI。');
    this.reserve(session.id, 'send', currentTurn);
    const result = await tts.runSessionOperation(session.id, signal, async (jobSignal) => {
      const { bytes, draft } = this.drafts.read(session, body.file);
      if (!draft && !sniffAudioMagic(bytes, path.extname(String(body.file)).toLowerCase())) {
        throw new TtsError('invalid_audio', '请选择有效的 MP3、WAV、Ogg、M4A、FLAC 或 AMR 音频。');
      }
      const { mp3, audio } = draft
        ? { mp3: bytes, audio: { ...draft.audio, transcript: transcript ?? draft.audio.transcript } }
        : await tts.importAudio(bytes, transcript, jobSignal);
      jobSignal.throwIfAborted();
      ensureCurrent();
      ensureWorkspace();
      const attachment = this.opts.saveAttachmentBuffer(session.id, 'voice.mp3', mp3, 'audio/mpeg', audio);
      const message = coordinator.publishVoiceMessage(session.id, attachment, caption, currentTurn);
      const destinations = channel === 'webui' ? [] : await coordinator.enqueueVoice({
        sessionId: session.id, messageId: message.id, attachment, caption,
        sourceChannel: currentTurn?.sourceChannel ?? 'web', replyTarget: currentTurn?.replyTarget,
        notifyBindingKey: currentTurn?.notifyBindingKey,
      });
      return { ok: true, messageId: message.id, attachmentId: attachment.id, durationSec: audio.durationMs / 1000,
        deliveredTo: ['webui', ...destinations] };
    });
    reply(res, 200, result);
  }
}
