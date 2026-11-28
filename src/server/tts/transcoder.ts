import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { TtsError, type ChannelAudioProfile } from './types.js';

export interface AudioToolCapabilities {
  ffmpeg: boolean;
  ffprobe: boolean;
  libmp3lame: boolean;
  libopus: boolean;
}

export const canEncodeMp3 = (tools: AudioToolCapabilities) => tools.ffmpeg && tools.libmp3lame;

const EXTERNAL_FORMATS = 'mp3,ogg,wav,mov,mp4,m4a,flac,aac,amr,matroska,webm,aiff,asf';
const MAX_EXTERNAL_SECONDS = 600;
const QQ_PCM_SAMPLE_RATE = 24_000;
const PCM_FRAME_BYTES = QQ_PCM_SAMPLE_RATE * 2 / 50; // 20 ms per SILK frame
const QQ_SEGMENT_BYTES = 58 * QQ_PCM_SAMPLE_RATE * 2;
const SILK_V3 = Buffer.from('#!SILK_V3');
const TENCENT_SILK_V3 = Buffer.concat([Buffer.from([0x02]), SILK_V3]);
export const QQ_VOICE_UPLOAD_MAX_BYTES = 5_000_000;

export function hasTencentSilkHeader(data: Buffer): boolean {
  return data.subarray(0, TENCENT_SILK_V3.length).equals(TENCENT_SILK_V3);
}

/** Split near a quiet 20 ms frame in the last two seconds, preserving every sample. */
function splitQQVoicePcm(pcm: Buffer): Buffer[] {
  const segments: Buffer[] = [];
  let start = 0;
  while (pcm.length - start > QQ_SEGMENT_BYTES) {
    const limit = start + QQ_SEGMENT_BYTES;
    let split = limit;
    let quietest = Infinity;
    for (let end = limit; end > limit - 100 * PCM_FRAME_BYTES; end -= PCM_FRAME_BYTES) {
      let energy = 0;
      for (let i = end - PCM_FRAME_BYTES; i < end; i += 2) {
        const sample = pcm.readInt16LE(i);
        energy += sample * sample;
      }
      if (energy < quietest) {
        split = end;
        quietest = energy;
      }
    }
    segments.push(pcm.subarray(start, split));
    start = split;
  }
  segments.push(pcm.subarray(start));
  return segments;
}

// One worker per clip; the inline script runs unchanged under Vitest, tsx and dist ESM.
const SILK_WORKER = `
  const { parentPort, workerData } = require('node:worker_threads');
  const { encode } = require(workerData.module);
  (async () => {
    const output = [];
    for (const pcm of workerData.segments) {
      const { data } = await encode(pcm, workerData.sampleRate);
      output.push(data);
    }
    parentPort.postMessage(output);
  })().catch(() => parentPort.postMessage(null));
`;

async function encodeSilkSegments(segments: readonly Buffer[], signal?: AbortSignal): Promise<Buffer[]> {
  signal?.throwIfAborted();
  const worker = new Worker(SILK_WORKER, {
    eval: true, execArgv: [], env: {},
    workerData: { module: createRequire(import.meta.url).resolve('silk-wasm'), segments, sampleRate: QQ_PCM_SAMPLE_RATE },
  });
  let onAbort: (() => void) | undefined;
  try {
    const output = await new Promise<Uint8Array[]>((resolve, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      const failure = () => reject(new TtsError('synthesis_failed', 'SILK 编码失败。'));
      worker.once('error', failure);
      worker.once('exit', failure);
      worker.once('message', (data: Uint8Array[] | null) => data ? resolve(data) : failure());
    });
    return output.map((data) => {
      const buffer = Buffer.from(data);
      if (hasTencentSilkHeader(buffer)) return buffer;
      if (buffer.subarray(0, SILK_V3.length).equals(SILK_V3)) {
        return Buffer.concat([Buffer.from([0x02]), buffer]);
      }
      throw new TtsError('synthesis_failed', '无法生成腾讯兼容的 SILK v3 音频。');
    });
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

export async function encodeSilkV3(pcm24kMono: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const [silk] = await encodeSilkSegments([pcm24kMono], signal);
  return silk!;
}

function ffprobeFor(ffmpegPath: string): string {
  return path.dirname(ffmpegPath) === '.' ? 'ffprobe' : path.join(path.dirname(ffmpegPath), 'ffprobe');
}

function run(file: string, args: string[], options: { input?: Buffer; signal?: AbortSignal; timeout?: number } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: options.timeout ?? 60_000, signal: options.signal,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.on('error', () => {
      // If the child exits early (EPIPE), execFile's callback reports the actual failure.
    });
    child.stdin?.end(options.input);
  });
}

export async function probeAudioTools(ffmpegPath = 'ffmpeg'): Promise<AudioToolCapabilities> {
  const ffprobePath = ffprobeFor(ffmpegPath);
  const [encoders, ffprobe] = await Promise.all([
    run(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 5000 }).then((output) => output.toString(), () => null),
    run(ffprobePath, ['-version'], { timeout: 5000 }).then(() => true, () => false),
  ]);
  return {
    ffmpeg: encoders !== null,
    ffprobe,
    libmp3lame: /\blibmp3lame\b/.test(encoders ?? ''),
    libopus: /\blibopus\b/.test(encoders ?? ''),
  };
}

function encodeArgs(profile: ChannelAudioProfile): string[] {
  return profile === 'mp3'
    ? ['-c:a', 'libmp3lame', '-ar', '24000', '-ac', '1', '-b:a', '96k', '-f', 'mp3']
    : ['-af', 'volume=-1.5dB', '-c:a', 'libopus', '-ar', profile === 'telegram-opus' ? '48000' : '16000',
      '-ac', '1', '-b:a', profile === 'telegram-opus' ? '48k' : '32k', '-vbr', 'on', '-application', 'voip', '-f', 'ogg'];
}

export class AudioTranscoder {
  private probeCache?: { executable: string; expires: number; result: Promise<AudioToolCapabilities> };

  constructor(private readonly tempDir: string) {}

  capabilities(ffmpegPath = 'ffmpeg'): Promise<AudioToolCapabilities> {
    if (this.probeCache?.executable === ffmpegPath && this.probeCache.expires > Date.now()) return this.probeCache.result;
    const result = probeAudioTools(ffmpegPath);
    this.probeCache = { executable: ffmpegPath, expires: Date.now() + 60_000, result };
    return result;
  }

  private async encode(inputArgs: string[], profile: ChannelAudioProfile, options: {
    ffmpegPath?: string; signal?: AbortSignal; input?: Buffer; externalAudio?: Buffer; probe?: boolean;
  }): Promise<Buffer> {
    const file = options.ffmpegPath ?? 'ffmpeg';
    const caps = await this.capabilities(file);
    options.signal?.throwIfAborted();
    if (!caps.ffmpeg || !(profile === 'mp3' ? caps.libmp3lame : caps.libopus)) {
      throw new TtsError('ffmpeg_unavailable', `语音转码需要 FFmpeg 与 ${profile === 'mp3' ? 'libmp3lame' : 'libopus'}。请安装或在语音设置中配置 FFmpeg 路径。`);
    }
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    const outputArgs = ['-map', '0:a:0', '-map_metadata', '-1', ...encodeArgs(profile)];
    let scratch: string | undefined;
    try {
      if (profile !== 'mp3') return await run(file, [...args, ...inputArgs, ...outputArgs, 'pipe:1'], options);
      // Seekable output lets FFmpeg finalize its Xing/Info header. PCM still comes from stdin.
      await fs.mkdir(this.tempDir, { recursive: true, mode: 0o700 });
      scratch = await fs.mkdtemp(path.join(this.tempDir, 'encode-'));
      if (options.externalAudio) {
        // Some M4A files put the MOOV metadata at EOF and cannot be decoded from a pipe.
        const input = path.join(scratch, 'input');
        await fs.writeFile(input, options.externalAudio, { signal: options.signal });
        const restrictions = ['-protocol_whitelist', 'file', '-format_whitelist', EXTERNAL_FORMATS];
        if (options.probe) {
          if (!caps.ffprobe) throw new TtsError('ffmpeg_unavailable', '导入音频需要与 FFmpeg 配套的 FFprobe。');
          const info = await run(ffprobeFor(file), ['-v', 'error', ...restrictions, '-select_streams', 'a:0',
            '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', input], { signal: options.signal, timeout: 10_000 });
          const parsed = JSON.parse(info.toString()) as { streams?: { codec_type?: string }[]; format?: { duration?: string } };
          const duration = Number(parsed.format?.duration);
          if (parsed.streams?.[0]?.codec_type !== 'audio' || duration > MAX_EXTERNAL_SECONDS) {
            throw new TtsError('invalid_audio', '请选择有效的音频文件，长度不能超过 10 分钟。');
          }
        }
        inputArgs = [...restrictions, '-i', input, '-t', String(MAX_EXTERNAL_SECONDS + 1)];
      }
      const output = path.join(scratch, 'voice.mp3');
      await run(file, [...args, ...inputArgs, ...outputArgs, output], options);
      return await fs.readFile(output, { signal: options.signal });
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof TtsError) throw error;
      if (options.probe) throw new TtsError('invalid_audio', '无法读取该音频，请检查文件格式。');
      throw new TtsError('synthesis_failed', 'FFmpeg 无法转码此音频，请检查输入格式与磁盘空间。');
    } finally {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  encodePcm24k(pcm: Buffer, profile: ChannelAudioProfile, options: { ffmpegPath?: string; signal?: AbortSignal } = {}) {
    return this.encode(['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0'], profile, { ...options, input: pcm });
  }

  transcodeMp3ToOpus(mp3: Buffer, profile: Exclude<ChannelAudioProfile, 'mp3'>, options: { ffmpegPath?: string; signal?: AbortSignal } = {}) {
    return this.encode(['-f', 'mp3', '-i', 'pipe:0'], profile, { ...options, input: mp3 });
  }

  transcodeToMp3(audio: Buffer, options: { ffmpegPath?: string; signal?: AbortSignal; probe?: boolean } = {}) {
    return this.encode([], 'mp3', { ...options, externalAudio: audio });
  }

  async transcodeMp3ToSilkSegments(mp3: Buffer, options: { ffmpegPath?: string; signal?: AbortSignal } = {}): Promise<Buffer[]> {
    const pcm = await this.decodeMp3ToPcm24k(mp3, options);
    const output = await encodeSilkSegments(splitQQVoicePcm(pcm), options.signal);
    for (const silk of output) {
      if (Math.ceil(silk.length / 3) * 4 > QQ_VOICE_UPLOAD_MAX_BYTES) {
        throw new TtsError('invalid_audio', 'QQ 单条语音的上传数据不能超过 5 MB。');
      }
    }
    return output;
  }

  async decodeMp3ToPcm24k(mp3: Buffer, options: { ffmpegPath?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
    const pcm = await run(options.ffmpegPath ?? 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ar', '24000', '-ac', '1', 'pipe:1'], { ...options, input: mp3 });
    if (!pcm.length || pcm.length > MAX_EXTERNAL_SECONDS * 48_000) {
      throw new TtsError('invalid_audio', '请选择有效的音频文件，长度不能超过 10 分钟。');
    }
    return pcm;
  }

}
