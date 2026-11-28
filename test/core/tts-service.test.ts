import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { HttpsProxyAgent } from 'https-proxy-agent';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAttachmentHelpers, sniffMimeFromBuffer } from '../../src/server/app.js';
import { ensureDataDirs, resolveConfig, SecretStore } from '../../src/server/config.js';
import { AppStore } from '../../src/server/db/store.js';
import { EventBus } from '../../src/server/events/bus.js';
import { GoogleGeminiTtsProvider, parseRetryDelayMs } from '../../src/server/tts/google-gemini-tts.js';
import { defaultTtsConfig, FLASH_TTS, LITE_TTS } from '../../src/server/tts/presets.js';
import { sanitizeTextForSpeech, splitSpeechText } from '../../src/server/tts/sanitize.js';
import { readTtsConfig, TtsService } from '../../src/server/tts/service.js';
import { AudioTranscoder, encodeSilkV3 } from '../../src/server/tts/transcoder.js';
import { TtsError, type TtsProvider } from '../../src/server/tts/types.js';
import { analyzePcm24k, extractRiffPcm, opusDurationMs } from '../../src/server/tts/waveform.js';

const disposals: Array<() => Promise<void>> = [];
const key = 'placeholder-tts-key';
const google = () => ({ ...defaultTtsConfig().google, apiKey: key });
const signal = () => new AbortController().signal;
const pcm = Buffer.alloc(24_000 * 2);
for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(12_000 * Math.sin(i * Math.PI * 440 / 12_000)), i * 2);

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});

function chunk(name: string, data: Buffer) {
  const header = Buffer.alloc(8);
  header.write(name);
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function wavWithC2pa(pcmBytes = pcm) {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(24_000, 4);
  fmt.writeUInt32LE(48_000, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
  const riff = Buffer.concat([
    Buffer.from('WAVE'), chunk('JUNK', Buffer.from([1])), chunk('fmt ', fmt),
    chunk('data', pcmBytes), chunk('C2PA', Buffer.alloc(7656, 0xa5)),
  ]);
  return chunk('RIFF', riff);
}

function content(bytes: Buffer, mime: string) {
  return { candidates: [{ content: { parts: [{ inlineData: { mimeType: mime, data: bytes.toString('base64') } }] } }] };
}
function sse(...pieces: Buffer[]) {
  const events = pieces.map((bytes) => `data: ${JSON.stringify(content(bytes, 'audio/l16; rate=24000; channels=1'))}\r\n\r\n`);
  const data = Buffer.from(': keepalive\r\n\r\n' + events.join('') + 'data: [DONE]\n\n');
  return new Response(new ReadableStream({ start(controller) {
    // Includes partial JSON, multiple events in a chunk, and a boundary inside CRLF framing.
    for (let start = 0; start < data.length; start += 37) controller.enqueue(data.subarray(start, start + 37));
    controller.close();
  } }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}
function busy(delay = '1.25s') {
  return Response.json({ error: {
    code: 429, status: 'RESOURCE_EXHAUSTED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }],
  } }, { status: 429 });
}

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ngpa-tts-'));
  disposals.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(provider = {
  synthesize: vi.fn<TtsProvider['synthesize']>(async (_text, cfg) => ({ pcm, model: cfg.model })),
  listVoices: vi.fn<TtsProvider['listVoices']>(async () => [{ name: 'Leda' }]),
}) {
  const dataDir = await tempDir();
  const config = resolveConfig({ dataDir });
  ensureDataDirs(config);
  const secrets = new SecretStore(config.secretsFile, config.secretsKeyFile);
  const store = new AppStore(config.dbPath);
  const bus = new EventBus();
  const service = new TtsService({ dataDir, secrets, store, bus, provider, ...createAttachmentHelpers(config, store) });
  disposals.push(async () => { await service.abortAll(); bus.closeAll(); store.checkpointAndClose(); });
  const message = (content: string, sessionId = store.createSession({ title: 'Voice test', cwd: dataDir, runner: 'claude' }).id) =>
    store.insertMessage({ sessionId, role: 'assistant', sourceChannel: 'web', content });
  return { service, store, secrets, config, provider, bus, message };
}

describe('Gemini TTS wire contract', () => {
  it('joins SSE PCM across network boundaries and sends the v1beta style, language, seed and API header', async () => {
    const first = pcm.subarray(0, 63), last = pcm.subarray(63);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => sse(first, last));
    const provider = new GoogleGeminiTtsProvider(fetch);
    expect(await provider.synthesize('朗读这里', google(), signal())).toEqual({ pcm, model: FLASH_TTS });
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:streamGenerateContent?alt=sse');
    expect(options?.headers).toMatchObject({ 'x-goog-api-key': key });
    expect(options?.redirect).toBe('error');
    expect(JSON.parse(options!.body as string)).toEqual({
      contents: [{ role: 'user', parts: [{ text: '朗读这里', speechMetadata: { style: google().style } }] }],
      generationConfig: { responseModalities: ['AUDIO'], seed: 202, speechConfig: { voiceConfig: { voice: 'Leda' }, languageCode: 'cmn-CN' } },
    });
  });

  it('uses node:https and a CONNECT agent when a proxy is configured', async () => {
    const directFetch = vi.fn<typeof globalThis.fetch>();
    const proxyRequest = vi.spyOn(https, 'request').mockImplementation(((
      target: string, options: https.RequestOptions, deliver: (response: unknown) => void,
    ) => {
      expect(target).toContain(':streamGenerateContent?alt=sse');
      expect(options.agent).toBeInstanceOf(HttpsProxyAgent);
      expect(options.headers).toMatchObject({ 'x-goog-api-key': key });
      const body = new PassThrough();
      Object.assign(body, { statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
      const request = new PassThrough();
      request.on('finish', () => {
        deliver(body);
        body.end(`data: ${JSON.stringify(content(pcm, 'audio/l16; rate=24000; channels=1'))}\n\n`);
      });
      return request;
    }) as unknown as typeof https.request);
    const provider = new GoogleGeminiTtsProvider(directFetch);
    expect((await provider.synthesize('通过代理', { ...google(), proxyUrl: 'http://127.0.0.1:7890' }, signal())).pcm).toEqual(pcm);
    expect(proxyRequest).toHaveBeenCalledTimes(1);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it('falls back to the single response, extracting only RIFF data after variable-length chunks', async () => {
    const wav = wavWithC2pa();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(Response.json(content(wav, 'audio/wav')));
    expect(await new GoogleGeminiTtsProvider(fetch).synthesize('你好', google(), signal())).toEqual({ pcm, model: FLASH_TTS });
    expect(fetch.mock.calls[1]?.[0]).toMatch(/:generateContent$/);
    expect(extractRiffPcm(wav)).toEqual(pcm);
    expect(() => extractRiffPcm(wav.subarray(0, -1))).toThrow();
  });

  it('diagnoses a blocked Vertex key in Chinese without sending a second request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      error: { code: 403, details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }], message: key },
    }, { status: 403 }));
    const provider = new GoogleGeminiTtsProvider(fetch);
    await expect(provider.synthesize('你好', { ...google(), endpointMode: 'vertex-ai', baseUrl: 'https://example.test/custom/' }, signal()))
      .rejects.toThrow('AI Studio 的 Key 请使用 Gemini API');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(`https://example.test/custom/models/${FLASH_TTS}:streamGenerateContent?alt=sse`);
  });

  it('respects a fractional 429 retryDelay with Lite fallback off', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(busy())
      .mockImplementation(async () => sse(pcm));
    const provider = new GoogleGeminiTtsProvider(fetch);
    const pending = provider.synthesize('再试一次', { ...google(), fallbackToLiteOn429: false }, signal());
    await vi.advanceTimersByTimeAsync(1249);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).model).toBe(FLASH_TTS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(parseRetryDelayMs('0.0001s')).toBe(1);
    expect(parseRetryDelayMs('untrusted')).toBeUndefined();
  });

  it('uses the separate Lite quota immediately and keeps Flash in cooldown for other jobs', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(busy('5s')).mockImplementation(async () => sse(pcm));
    const provider = new GoogleGeminiTtsProvider(fetch);
    expect((await provider.synthesize('使用 Lite', google(), signal())).model).toBe(LITE_TTS);
    expect(fetch.mock.calls[1]?.[0]).toContain(LITE_TTS);
    expect((await provider.synthesize('Flash 冷却期间继续用 Lite', google(), signal())).model).toBe(LITE_TTS);
    const waiting = provider.synthesize('Flash 恢复后再试', { ...google(), fallbackToLiteOn429: false }, signal());
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await waiting).model).toBe(FLASH_TTS);
  });

  it('routes the next request directly to Lite during a 900 s cooldown and fails fast without fallback', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) =>
      String(url).includes(FLASH_TTS) ? busy('900s') : sse(pcm));
    const provider = new GoogleGeminiTtsProvider(fetch);
    expect((await provider.synthesize('第一条', google(), signal())).model).toBe(LITE_TTS);
    expect((await provider.synthesize('第二条', google(), signal())).model).toBe(LITE_TTS);
    const flashOnly = { ...google(), fallbackToLiteOn429: false };
    await expect(provider.synthesize('禁止降级', flashOnly, signal())).rejects.toMatchObject({ code: 'rate_limited' });
    expect(fetch.mock.calls.map(([url]) => String(url).includes(FLASH_TTS))).toEqual([true, false, false]);
    await expect(new GoogleGeminiTtsProvider(fetch).synthesize('首次请求也要快速失败', flashOnly, signal()))
      .rejects.toMatchObject({ code: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start an eleventh request within a rolling minute', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => sse(Buffer.from([1, 0])));
    const provider = new GoogleGeminiTtsProvider(fetch);
    for (let i = 0; i < 10; i++) await provider.synthesize('请求', google(), signal());
    const pending = provider.synthesize('排队', google(), signal());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetch).toHaveBeenCalledTimes(10);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it('maps the live v1beta catalog and normalizes only the query; protobuf empty catalogs succeed', async () => {
    const row = { id: 'zh-cn-techagent-1', type: 'STOCK', display_name: 'Tech Agent', language_code: 'zh-CN',
      region_code: 'CN', accent: 'Mandarin', gender: 'FEMALE', description: '清晰普通话' };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ voices: [null, { display_name: 'Missing ID' }, row] }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ voices: null }))
      .mockResolvedValueOnce(Response.json({ voices: 'wrong shape' }));
    const service = new GoogleGeminiTtsProvider(fetch);
    expect(await service.listVoices(google(), 'CMN-cn', signal())).toEqual([{
      name: row.id, displayName: row.display_name, languageCodes: ['zh-CN'],
      regionCode: 'CN', accent: 'Mandarin', gender: 'FEMALE', description: '清晰普通话',
    }]);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://generativelanguage.googleapis.com/v1beta/voices?languageCode=zh-CN');
    expect(await service.listVoices(google(), 'xx-XX', signal())).toEqual([]);
    expect(await service.listVoices(google(), undefined, signal())).toEqual([]);
    await expect(service.listVoices(google(), 'en-US', signal())).rejects.toMatchObject({ code: 'synthesis_failed' });
  });

  it('lists voices with languageCode and caches only briefly per filter', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      Response.json({ voices: [{ name: 'zh-cn-techagent-1', languageCodes: ['zh-CN'] }] }));
    const provider = new GoogleGeminiTtsProvider(fetch);
    expect(await provider.listVoices(google(), 'zh-CN', signal())).toEqual([{ name: 'zh-cn-techagent-1', languageCodes: ['zh-CN'] }]);
    await provider.listVoices(google(), 'zh-CN', signal());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://generativelanguage.googleapis.com/v1beta/voices?languageCode=zh-CN');
    await provider.listVoices(google(), 'ja-JP', signal());
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300_001);
    await provider.listVoices(google(), 'zh-CN', signal());
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('Audio tools and spoken text', () => {
  it('normalizes 48 RMS bars and computes PCM duration to sample precision', () => {
    const half = Buffer.alloc(pcm.length / 2);
    const sample = Buffer.concat([half, pcm.subarray(0, pcm.length / 2), Buffer.from([0, 0])]);
    const stats = analyzePcm24k(sample);
    expect(stats.durationMs).toBe(1000);
    expect(analyzePcm24k(Buffer.alloc(24_000 * 2 + 26)).durationMs).toBe(1001);
    expect(stats.waveform).toHaveLength(48);
    expect(stats.waveform.slice(0, 24)).toEqual(Array(24).fill(0));
    expect(Math.max(...stats.waveform)).toBe(100);
    expect(analyzePcm24k(Buffer.alloc(48)).waveform).toEqual(Array(48).fill(0));
  });

  it('removes code blocks and URLs, preserves visible prose and cleans numbered references', () => {
    const text = '# 上线\n\n**PR #142**、#314 与 [更多说明](https://example.test)。\n\n```js\nsecret()\n```\n\n`pnpm` 运行完了。<short pause> https://example.test';
    const spoken = sanitizeTextForSpeech(text);
    expect(spoken).toContain('PR 142');
    expect(spoken).toContain('314 与 更多说明');
    expect(spoken).toContain('pnpm 运行完了。<short pause>');
    expect(spoken).not.toMatch(/#|https|secret|\*|`/);
    expect(sanitizeTextForSpeech('```ts\nnope')).toBe('');
    expect(splitSpeechText('第一句。第二句。', 5)).toEqual(['第一句。', '第二句。']);
    const segments = splitSpeechText('界'.repeat(449) + '🙂'.repeat(451));
    expect(segments.map((part) => Array.from(part).length)).toEqual([450, 450]);
    expect(segments.join('')).toBe('界'.repeat(449) + '🙂'.repeat(451));
  });

  it.each([
    ['ID3', 'audio/mpeg'],
    ['OggS\0', 'audio/ogg'],
    ['RIFF\0\0\0\0WAVE', 'audio/wav'],
    ['\0\0\0\x18ftypM4A ', 'audio/mp4'],
    ['fLaC', 'audio/flac'],
    ['\x02#!SILK_V3', 'audio/silk'],
    ['#!AMR\n', 'audio/amr'],
    ['#!AMR-WB\n', 'audio/amr-wb'],
  ])('recognizes %j magic as %s', (bytes, mime) => {
    expect(sniffMimeFromBuffer(Buffer.from(bytes), 'upload.bin')).toBe(mime);
  });

  it('encodes a seekable 24 kHz mono MP3 and 48/16 kHz Opus with the real system encoders', async () => {
    const dir = await tempDir();
    const tools = new AudioTranscoder(dir);
    expect(await tools.capabilities()).toEqual({ ffmpeg: true, ffprobe: true, libmp3lame: true, libopus: true });
    const mp3 = await tools.encodePcm24k(pcm, 'mp3');
    expect(sniffMimeFromBuffer(mp3, 'file')).toBe('audio/mpeg');
    expect(mp3.includes(Buffer.from('Info'))).toBe(true);
    const file = path.join(dir, 'sound.mp3');
    await fs.writeFile(file, mp3);
    const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })).streams[0];
    expect(info).toMatchObject({ codec_name: 'mp3', channels: 1, sample_rate: '24000', bit_rate: '96000' });
    expect(Number(info.duration)).toBeCloseTo(1, 1);
    for (const [profile, sampleRate] of [['telegram-opus', 48_000], ['feishu-opus', 16_000]] as const) {
      const opus = await tools.encodePcm24k(pcm, profile);
      const head = opus.indexOf('OpusHead');
      expect(head).toBeGreaterThan(0);
      expect(opus.readUInt32LE(head + 12)).toBe(sampleRate);
      expect(opusDurationMs(opus)).toBe(1000); // remove the encoder pre-skip, using the 48 kHz granule clock
      expect(opusDurationMs(opus.subarray(0, 25))).toBeNull();
    }
    const converted = await tools.transcodeToMp3(wavWithC2pa());
    expect(sniffMimeFromBuffer(converted, 'file')).toBe('audio/mpeg');
    const m4a = path.join(dir, 'tail-moov.m4a');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:a', 'aac', m4a]);
    const external = await fs.readFile(m4a);
    expect(external.indexOf('moov')).toBeGreaterThan(external.indexOf('mdat'));
    expect(sniffMimeFromBuffer(await tools.transcodeToMp3(external), 'file')).toBe('audio/mpeg');
  });
  it('loads real silk-wasm, encodes Tencent SILK and splits a 61 s MP3 into sequential segments under 58 s', async () => {
    const { encode, getDuration } = await import('silk-wasm');
    const tencentHeader = Buffer.from('02232153494c4b5f5633', 'hex');
    const raw = await encode(pcm, 24_000);
    expect(raw.duration).toBe(1000);
    expect(Buffer.from(raw.data).subarray(0, 10)).toEqual(tencentHeader);
    const controller = new AbortController();
    const cancelled = encodeSilkV3(pcm, controller.signal);
    controller.abort(new Error('cancelled by test'));
    await expect(cancelled).rejects.toThrow('cancelled by test');

    const encoded = encodeSilkV3(pcm);
    expect(await Promise.race([encoded, new Promise<string>((resolve) => setImmediate(() => resolve('main thread responsive')))]))
      .toBe('main thread responsive');
    const wrapped = await encoded;
    expect(wrapped).toEqual(Buffer.from(raw.data));
    expect(getDuration(wrapped)).toBe(1000);

    const tools = new AudioTranscoder(await tempDir());
    const longPcm = Buffer.concat(Array.from({ length: 61 }, () => pcm));
    // Give the encoder a natural split point near, but not at, the hard 58 s bound.
    longPcm.fill(0, 57 * 48_000, 57.5 * 48_000);
    const mp3 = await tools.encodePcm24k(longPcm, 'mp3');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 15);
    let segments: Buffer[];
    try { segments = await tools.transcodeMp3ToSilkSegments(mp3); }
    finally { clearInterval(timer); }
    expect(ticks).toBeGreaterThan(2);
    expect(segments).toHaveLength(2);
    for (const part of segments) {
      expect(part.subarray(0, 10)).toEqual(tencentHeader);
      expect(part.toString('base64').length).toBeLessThan(5_000_000);
    }
    const durations = segments.map((part) => getDuration(part));
    expect(durations[0]).toBeGreaterThanOrEqual(57_000);
    expect(durations[0]).toBeLessThanOrEqual(57_500);
    expect(durations[1]).toBeGreaterThan(3000);
    expect(Math.abs(durations.reduce((sum, duration) => sum + duration, 0) - 61_000)).toBeLessThanOrEqual(60);
  });
});

describe('TtsService orchestration', () => {
  it('merges masked/blank keys without overwriting encrypted config and only clears explicitly', async () => {
    const { service, secrets, config } = await setup();
    expect((await service.getConfig()).google).toMatchObject({ voice: 'Leda', seed: 202, languageCode: 'cmn-CN' });
    const saved = await service.updateConfig({ enabled: true, google: { apiKey: key, proxyUrl: 'https://sample-user:sample-password@example.test:444' } });
    expect(saved.google.apiKeyMasked).toBe('plac***-key');
    expect(JSON.stringify(saved)).not.toContain(key);
    expect(JSON.stringify(saved)).not.toContain('sample-password');
    expect(await fs.readFile(config.secretsFile, 'utf8')).not.toContain(key);
    await service.updateConfig({ google: { apiKey: saved.google.apiKeyMasked, proxyUrl: saved.google.proxyUrl, voice: 'Kore' } });
    await service.updateConfig({ google: { apiKey: '  ' } });
    expect(readTtsConfig(secrets).google).toMatchObject({ apiKey: key, voice: 'Kore', proxyUrl: 'https://sample-user:sample-password@example.test:444' });
    await service.updateConfig({ google: { clearApiKey: true } });
    expect((await service.getConfig()).google.hasApiKey).toBe(false);
  });

  it('auditions unsaved form settings, adds 200 ms between segments and avoids charging when ffmpeg is missing', async () => {
    const { service, provider, config } = await setup();
    const sample = await service.testSynthesize('第一句。第二句。', { segmentTargetChars: 5, google: { apiKey: key, voice: 'Puck' } });
    expect(sample.audio.durationMs).toBe(2200);
    expect(sample.audio.waveform).toHaveLength(48);
    expect(provider.synthesize.mock.calls.map(([text]) => text)).toEqual(['第一句。', '第二句。']);
    expect(sample.audio.tts?.voice).toBe('Puck');
    expect((await service.getConfig()).google.hasApiKey).toBe(false);
    const missing = await service.updateConfig({ ffmpegPath: path.join(config.dataDir, 'no-ffmpeg'), google: { apiKey: key } });
    expect(missing.ffmpegAvailable).toBe(false);
    await expect(service.testSynthesize('再试')).rejects.toMatchObject({ code: 'ffmpeg_unavailable' });
    expect(provider.synthesize).toHaveBeenCalledTimes(2);
  });

  it('deduplicates in-flight and finished reads for the same session and tracks every message', async () => {
    const { service, provider, message, bus } = await setup();
    await service.updateConfig({ enabled: true, google: { apiKey: key } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    provider.synthesize.mockImplementationOnce(async () => { await gate; return { pcm, model: FLASH_TTS }; });
    const a = message('读同一段文字');
    const b = message('读同一段文字', a.session_id);
    const events: string[] = [];
    bus.subscribe(({ event }) => { if (event.type === 'message_voice_state') events.push(event.status); });
    const pending = [a, b, a].map((row) => service.synthesizeMessage(row.session_id, row.id));
    expect(service.getSynthesizingMessageIds(a.session_id)).toEqual([a.id, b.id]);
    release();
    const [one, two, duplicate] = await Promise.all(pending);
    expect(two?.attachment.id).toBe(one?.attachment.id);
    expect(duplicate).toEqual(one);
    expect(two?.cached).toBe(true);
    expect(events).toEqual(['synthesizing', 'synthesizing', 'ready', 'ready']);
    expect(service.getSynthesizingMessageIds(a.session_id)).toEqual([]);
    expect(await service.synthesizeMessage(a.session_id, a.id)).toMatchObject({ cached: true, message: { attachments: [one?.attachment] } });
    expect(provider.synthesize).toHaveBeenCalledTimes(1);
    const other = message('读同一段文字');
    expect((await service.synthesizeMessage(other.session_id, other.id)).attachment.id).not.toBe(one?.attachment.id);
    expect(provider.synthesize).toHaveBeenCalledTimes(2);
  });

  it('cleans only expired scratch directories created by the transcoder', async () => {
    const { service, config } = await setup();
    const root = path.join(config.dataDir, 'tts-tmp');
    const expired = path.join(root, 'encode-Expire');
    const fresh = path.join(root, 'encode-Fresh');
    const unrelated = path.join(root, 'not-an-encode-job');
    for (const dir of [expired, fresh, unrelated]) await fs.mkdir(dir, { recursive: true });
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(expired, past, past);
    await fs.utimes(unrelated, past, past);
    await service.pruneTemp();
    expect((await fs.readdir(root)).sort()).toEqual(['encode-Fresh', 'not-an-encode-job']);
  });

  it('caps active work, waits for cancellation and emits a recoverable error state', async () => {
    const { service, provider, message, bus } = await setup();
    await service.updateConfig({ enabled: true, maxConcurrentJobs: 1, google: { apiKey: key } });
    let rejectFirst!: (reason: unknown) => void;
    provider.synthesize.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
    provider.synthesize.mockImplementationOnce((_text, _cfg, abort) => new Promise((_, reject) => {
      abort.addEventListener('abort', () => reject(abort.reason), { once: true });
    }));
    const events: string[] = [];
    bus.subscribe(({ event }) => { if (event.type === 'message_voice_state') events.push(event.status); });
    const a = message('第一条');
    const b = message('第二条', a.session_id);
    const settled = Promise.allSettled([a, b].map((row) => service.synthesizeMessage(row.session_id, row.id)));
    await vi.waitFor(() => expect(provider.synthesize).toHaveBeenCalledTimes(1));
    rejectFirst(new TtsError('synthesis_failed', '模拟失败'));
    await vi.waitFor(() => expect(provider.synthesize).toHaveBeenCalledTimes(2));
    await service.abortAll();
    expect(await settled).toMatchObject([
      { status: 'rejected', reason: { code: 'synthesis_failed' } },
      { status: 'rejected', reason: { code: 'cancelled' } },
    ]);
    expect(events).toEqual(['synthesizing', 'synthesizing', 'error', 'error']);
    expect(service.getSynthesizingMessageIds(a.session_id)).toEqual([]);
  });
});
