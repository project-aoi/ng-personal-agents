import https from 'node:https';
import { Readable } from 'node:stream';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { TtsModel, TtsVoiceDto } from '../../shared/protocol.js';
import { FLASH_TTS, LITE_TTS } from './presets.js';
import { TtsError, type TtsGoogleConfig, type TtsProvider } from './types.js';
import { extractRiffPcm } from './waveform.js';

export const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_API_URL = 'https://aiplatform.googleapis.com/v1beta1/publishers/google';
const RPM = 10;
const WINDOW_MS = 60_000;
const MAX_REMOTE_QUOTA_WAIT_MS = 8_000;
const VOICES_TTL_MS = 5 * 60_000;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;

function waitForQuota(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type GoogleReply = {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }>;
  error?: { code?: number; status?: string; details?: Array<{ reason?: string; retryDelay?: string }> };
};

class GoogleResponseError extends Error {
  constructor(readonly status: number, readonly retryMs: number, readonly localCooldown = false) { super(`Gemini HTTP ${status}`); }
}

export function parseRetryDelayMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/.test(value)) return undefined;
  const ms = Math.ceil(Number(value.slice(0, -1)) * 1000);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

function checkGoogleError(status: number, body?: GoogleReply, retryAfter?: string | null): void {
  const error = body?.error;
  const details = Array.isArray(error?.details) ? error.details : [];
  if ((status === 403 || error?.code === 403) && details.some((item) => item?.reason === 'API_KEY_SERVICE_BLOCKED')) {
    throw new TtsError('synthesis_failed', '此 API Key 未获当前端点授权（API_KEY_SERVICE_BLOCKED）。AI Studio 的 Key 请使用 Gemini API（v1beta），不要选 Vertex AI。');
  }
  if (status === 429 || error?.status === 'RESOURCE_EXHAUSTED' || error?.code === 429) {
    const delay = details.map((item) => parseRetryDelayMs(item?.retryDelay)).find((ms) => ms !== undefined);
    const headerMs = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()) : NaN;
    throw new GoogleResponseError(429, delay ?? (Number.isFinite(headerMs) ? Math.max(0, headerMs) : 1000));
  }
  if (error || status >= 300) throw new GoogleResponseError(error?.code ?? status, 0);
}

function baseUrl(config: TtsGoogleConfig): string {
  return (config.baseUrl ?? (config.endpointMode === 'vertex-ai' ? VERTEX_API_URL : GEMINI_API_URL)).replace(/\/+$/, '');
}

function requestBody(text: string, config: TtsGoogleConfig) {
  return {
    contents: [{ role: 'user', parts: [{ text, ...(config.style ? { speechMetadata: { style: config.style } } : {}) }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      seed: config.seed,
      speechConfig: { voiceConfig: { voice: config.voice }, languageCode: config.languageCode },
    },
  };
}

function pcmChunks(reply: GoogleReply, format: 'sse' | 'wav'): Buffer[] {
  checkGoogleError(200, reply);
  const result: Buffer[] = [];
  // Alternatives are independent responses, not adjacent audio chunks.
  for (const part of reply.candidates?.[0]?.content?.parts ?? []) {
    const inline = part.inlineData;
    if (typeof inline?.data !== 'string' || !inline.data) continue;
    const mime = inline.mimeType?.toLowerCase() ?? '';
    if (format === 'sse' && !/^audio\/l16\b/.test(mime)) continue;
    if (format === 'sse' && (!/;\s*rate\s*=\s*24000(?:\s*;|\s*$)/.test(mime) ||
        !/;\s*channels\s*=\s*1(?:\s*;|\s*$)/.test(mime))) throw new Error('Gemini PCM 规格不符');
    if (format === 'wav' && !/^audio\/(?:wav|x-wav)\b/.test(mime)) continue;
    const bytes = Buffer.from(inline.data, 'base64');
    result.push(format === 'wav' ? extractRiffPcm(bytes) : bytes);
  }
  return result;
}

async function readSsePcm(response: Response): Promise<Buffer> {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel();
    throw new Error('Gemini 未返回 SSE 音频流');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let data: string[] = [];
  const parts: Buffer[] = [];
  let bytes = 0;
  function dispatch() {
    const payload = data.join('\n');
    data = [];
    if (!payload || payload === '[DONE]') return;
    for (const pcm of pcmChunks(JSON.parse(payload) as GoogleReply, 'sse')) {
      bytes += pcm.length;
      if (bytes > MAX_AUDIO_BYTES) throw new Error('Gemini 音频过大');
      parts.push(pcm);
    }
  }
  function line(raw: string) {
    const value = raw.replace(/\r$/, '');
    if (value === '') dispatch();
    else if (value.startsWith('data:') || value === 'data') data.push(value.slice(5).replace(/^ /, ''));
    if (data.length > 64) throw new Error('Gemini SSE 事件过大');
  }
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      let start = 0;
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n', start)) {
        line(pending.slice(start, end));
        start = end + 1;
      }
      pending = pending.slice(start);
      if (pending.length > MAX_AUDIO_BYTES) throw new Error('Gemini SSE 行过大');
    }
    line(pending + decoder.decode());
    dispatch();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!bytes || bytes % 2) throw new Error('Gemini 未返回完整 PCM 音频');
  return Buffer.concat(parts, bytes);
}

interface Quota { starts: number[]; blockedUntil: number }

export class GoogleGeminiTtsProvider implements TtsProvider {
  private readonly quota = new Map<TtsModel, Quota>();
  private readonly voices = new Map<string, { expires: number; voices: TtsVoiceDto[] }>();

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async getPermit(model: TtsModel, signal: AbortSignal) {
    const quota = this.quota.get(model) ?? { starts: [], blockedUntil: 0 };
    this.quota.set(model, quota);
    while (true) {
      signal.throwIfAborted();
      const now = Date.now();
      quota.starts = quota.starts.filter((start) => now - start < WINDOW_MS);
      const allowed = Math.max(quota.blockedUntil, quota.starts.length >= RPM ? quota.starts[0]! + WINDOW_MS : 0);
      const cooldown = quota.blockedUntil - now;
      if (cooldown > MAX_REMOTE_QUOTA_WAIT_MS) throw new GoogleResponseError(429, cooldown, true);
      if (allowed <= now) {
        quota.starts.push(now);
        return;
      }
      // Recheck after waking; multiple requests may be waiting for the same permit.
      await waitForQuota(Math.min(allowed - now, MAX_REMOTE_QUOTA_WAIT_MS), signal);
    }
  }

  private async request(url: string, cfg: TtsGoogleConfig, signal: AbortSignal, body?: string): Promise<Response> {
    signal.throwIfAborted();
    const headers = { 'x-goog-api-key': cfg.apiKey, ...(body ? { 'content-type': 'application/json' } : {}) };
    const method = body ? 'POST' : 'GET';
    if (!cfg.proxyUrl) return this.fetchImpl(url, { method, headers, body, signal, redirect: 'error' });

    // Undici's dispatcher API is not compatible with Node HTTP agents.
    const agent = new HttpsProxyAgent(cfg.proxyUrl);
    try {
      return await new Promise<Response>((resolve, reject) => {
        const req = https.request(url, { method, headers, agent, signal }, (res) => {
          const status = res.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value);
          }
          res.once('close', () => agent.destroy());
          const noBody = [204, 205, 304].includes(status);
          if (noBody) res.resume();
          resolve(new Response(noBody ? null : Readable.toWeb(res) as ReadableStream, { status, headers: responseHeaders }));
        });
        req.once('error', reject);
        req.end(body);
      });
    } catch (error) {
      agent.destroy();
      throw error;
    }
  }

  private async generate(text: string, cfg: TtsGoogleConfig, model: TtsModel, stream: boolean, signal: AbortSignal): Promise<Buffer> {
    await this.getPermit(model, signal);
    const url = `${baseUrl(cfg)}/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    const response = await this.request(url, cfg, signal, JSON.stringify(requestBody(text, cfg)));
    if (!response.ok) checkGoogleError(response.status, await response.json().catch(() => undefined) as GoogleReply | undefined, response.headers.get('retry-after'));
    if (stream) return readSsePcm(response);
    const wav = pcmChunks(await response.json() as GoogleReply, 'wav');
    const pcm = Buffer.concat(wav);
    if (!pcm.length || pcm.length > MAX_AUDIO_BYTES) throw new Error('Gemini 未返回有效 WAV 音频');
    return pcm;
  }

  async synthesize(text: string, cfg: TtsGoogleConfig, signal: AbortSignal): Promise<{ pcm: Buffer; model: TtsModel }> {
    let model = cfg.model === FLASH_TTS && cfg.fallbackToLiteOn429 &&
      (this.quota.get(FLASH_TTS)?.blockedUntil ?? 0) > Date.now() ? LITE_TTS : cfg.model;
    for (let attempt = 0; ; attempt++) {
      try {
        let pcm: Buffer;
        try {
          pcm = await this.generate(text, cfg, model, true, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof TtsError || (error instanceof GoogleResponseError &&
              ![404, 405, 500, 501, 502, 503, 504].includes(error.status))) throw error;
          pcm = await this.generate(text, cfg, model, false, signal);
        }
        return { pcm, model };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TtsError) throw error;
        if (!(error instanceof GoogleResponseError && error.status === 429)) {
          const status = error instanceof GoogleResponseError ? `（HTTP ${error.status}）` : '';
          throw new TtsError('synthesis_failed', `Gemini 合成失败${status}。请检查端点、API Key、音色及网络设置。`);
        }
        if (!error.localCooldown) {
          const quota = this.quota.get(model)!;
          const now = Date.now();
          quota.blockedUntil = Math.max(quota.blockedUntil, now + Math.min(error.retryMs, Number.MAX_SAFE_INTEGER - now));
        }
        const useLite = model === FLASH_TTS && cfg.fallbackToLiteOn429;
        if (attempt >= 2 || (!useLite && error.retryMs > MAX_REMOTE_QUOTA_WAIT_MS)) {
          throw new TtsError('rate_limited', 'Gemini 合成已达配额，请稍后重试。');
        }
        if (useLite) model = LITE_TTS;
      }
    }
  }

  async listVoices(config: TtsGoogleConfig, languageCode: string | undefined, signal: AbortSignal): Promise<TtsVoiceDto[]> {
    const url = new URL(`${baseUrl(config)}/voices`);
    if (languageCode) url.searchParams.set('languageCode', languageCode.toLowerCase() === 'cmn-cn' ? 'zh-CN' : languageCode);
    const key = JSON.stringify([url.href, config.proxyUrl, config.apiKey]);
    const cached = this.voices.get(key);
    if (cached && cached.expires > Date.now()) return cached.voices;
    try {
      const response = await this.request(url.href, config, signal);
      const body = await response.json().catch(() => undefined) as (GoogleReply & { voices?: unknown }) | undefined;
      checkGoogleError(response.status, body, response.headers.get('retry-after'));
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          (body.voices != null && !Array.isArray(body.voices))) throw new Error('无效的音色列表');
      const voices = (body.voices ?? []).flatMap((item: unknown): TtsVoiceDto[] => {
        if (!item || typeof item !== 'object') return [];
        const row = item as Record<string, unknown>;
        const field = (key: string) => typeof row[key] === 'string' && row[key] ? row[key] : undefined;
        const name = field('id') ?? field('name');
        if (!name) return [];
        const language = field('language_code');
        return [{
          name,
          displayName: field('display_name'),
          languageCodes: language ? [language] : Array.isArray(row.languageCodes)
            ? row.languageCodes.filter((code): code is string => typeof code === 'string') : undefined,
          regionCode: field('region_code'),
          gender: field('gender'),
          accent: field('accent'),
          description: field('description'),
        }];
      });
      for (const [id, entry] of this.voices) if (entry.expires <= Date.now()) this.voices.delete(id);
      if (this.voices.size >= 32) this.voices.delete(this.voices.keys().next().value!);
      this.voices.set(key, { expires: Date.now() + VOICES_TTL_MS, voices });
      return voices;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TtsError) throw error;
      if (error instanceof GoogleResponseError && error.status === 429) throw new TtsError('rate_limited', 'Gemini 音色查询已达配额，请稍后重试。');
      throw new TtsError('synthesis_failed', '无法查询 Gemini 音色，请检查端点及 API Key。');
    }
  }
}
