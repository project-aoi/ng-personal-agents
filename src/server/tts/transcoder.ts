import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TtsError, type ChannelAudioProfile } from './types.js';

export interface AudioToolCapabilities {
  ffmpeg: boolean;
  ffprobe: boolean;
  libmp3lame: boolean;
  libopus: boolean;
}

export const canEncodeMp3 = (tools: AudioToolCapabilities) => tools.ffmpeg && tools.libmp3lame;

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
  const ffprobePath = path.dirname(ffmpegPath) === '.' ? 'ffprobe' : path.join(path.dirname(ffmpegPath), 'ffprobe');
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
    ffmpegPath?: string; signal?: AbortSignal; input?: Buffer; externalAudio?: Buffer;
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
        inputArgs = [
          '-protocol_whitelist', 'file', '-format_whitelist', 'mp3,ogg,wav,mov,mp4,m4a,flac,aac,amr,matroska,webm,aiff,asf',
          '-i', input,
        ];
      }
      const output = path.join(scratch, 'voice.mp3');
      await run(file, [...args, ...inputArgs, ...outputArgs, output], options);
      return await fs.readFile(output, { signal: options.signal });
    } catch {
      options.signal?.throwIfAborted();
      throw new TtsError('synthesis_failed', 'FFmpeg 无法转码此音频，请检查输入格式与磁盘空间。');
    } finally {
      if (scratch) await fs.rm(scratch, { recursive: true, force: true });
    }
  }

  encodePcm24k(pcm: Buffer, profile: ChannelAudioProfile, options: { ffmpegPath?: string; signal?: AbortSignal } = {}) {
    return this.encode(['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', 'pipe:0'], profile, { ...options, input: pcm });
  }

  /** For M2's local-audio path after its containment and size checks. */
  transcodeToMp3(audio: Buffer, options: { ffmpegPath?: string; signal?: AbortSignal } = {}) {
    return this.encode([], 'mp3', { ...options, externalAudio: audio });
  }
}
