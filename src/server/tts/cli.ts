import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import { isSensitiveFilePath } from '../security.js';
import { voiceIpcPaths } from './ipc-address.js';
import { FLASH_TTS, LITE_TTS } from './presets.js';
import { TtsError } from './types.js';

const MAX_TEXT_BYTES = 32 * 1024;
const IMPLICIT_STDIN_TIMEOUT_MS = 2500;
const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const invalid = (message: string) => new TtsError('invalid_request', message);
const unreachable = () => new TtsError('daemon_unreachable', '无法连接 ngpa 守护进程；请确认 ngpa 已启动且 --data-dir 正确。');

type CliInput = Readable & { isTTY?: boolean };
type CliResult = { ok: boolean; code?: string; error?: string } & Record<string, unknown>;
const common = { session: { type: 'string', short: 's' }, json: { type: 'boolean' } } as const;
const generateFlags = {
  ...common,
  text: { type: 'string', short: 't' }, stdin: { type: 'boolean' },
  'text-file': { type: 'string' }, voice: { type: 'string' }, style: { type: 'string' },
  lang: { type: 'string' }, model: { type: 'string' }, seed: { type: 'string' }, out: { type: 'string' },
} as const;
const sendFlags = {
  ...common, file: { type: 'string' }, caption: { type: 'string' }, transcript: { type: 'string' }, channel: { type: 'string' },
} as const;

function textFile(file: string): string {
  try {
    const resolved = fs.realpathSync(file);
    if (isSensitiveFilePath(path.resolve(file)) || isSensitiveFilePath(resolved)) throw new Error();
    const st = fs.lstatSync(resolved);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_TEXT_BYTES) throw new Error();
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1 || current.ino !== st.ino || current.dev !== st.dev ||
          current.size > MAX_TEXT_BYTES || fs.realpathSync(file) !== resolved) throw new Error();
      const bytes = Buffer.alloc(MAX_TEXT_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = fs.readSync(fd, bytes, size, bytes.length - size, null);
        if (!read) break;
        size += read;
      }
      if (size > MAX_TEXT_BYTES) throw new Error();
      return bytes.toString('utf8', 0, size);
    } finally { fs.closeSync(fd); }
  } catch {
    throw invalid('--text-file 须为不超过 32 KiB 的普通 UTF-8 文本文件，不能指向凭据或其他敏感文件。');
  }
}

async function readStdin(stdin: CliInput, explicit: boolean): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  const timer = explicit ? undefined : setTimeout(() => {
    stdin.destroy(invalid('stdin 未收到口播稿，请传入 --text 或 --text-file。'));
  }, IMPLICIT_STDIN_TIMEOUT_MS);
  try {
    for await (const chunk of stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!buf.length) continue;
      clearTimeout(timer);
      if ((size += buf.length) > MAX_TEXT_BYTES) throw invalid('stdin 文稿不能超过 32 KiB。');
      parts.push(buf);
    }
    return Buffer.concat(parts, size).toString('utf8');
  } finally { clearTimeout(timer); }
}

function callProxy(dataDir: string, route: string, body?: object): Promise<CliResult> {
  const files = voiceIpcPaths(dataDir);
  let address: http.RequestOptions = { socketPath: files.socket };
  let authorization: string | undefined;
  try {
    const socket = fs.lstatSync(files.socket, { throwIfNoEntry: false });
    if (socket && (!socket.isSocket() || (socket.mode & 0o777) !== 0o600)) throw unreachable();
    if (!socket) {
      const tokenFile = fs.lstatSync(files.token);
      if (!tokenFile.isFile() || tokenFile.nlink !== 1 || tokenFile.size > 1024 ||
          (process.platform !== 'win32' && (tokenFile.mode & 0o777) !== 0o600)) throw unreachable();
      const { port, token } = JSON.parse(fs.readFileSync(files.token, 'utf8')) as { port: number; token: string };
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(token)) throw unreachable();
      address = { hostname: '127.0.0.1', port };
      authorization = 'Bearer ' + token;
    }
  } catch { throw unreachable(); }

  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request({
      ...address, method: body ? 'POST' : 'GET', path: route, agent: false, signal: AbortSignal.timeout(190_000),
      headers: {
        ...(authorization ? { Authorization: authorization } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        if ((size += chunk.length) > MAX_REPLY_BYTES) res.destroy(unreachable());
        else chunks.push(chunk);
      });
      res.on('error', () => reject(unreachable()));
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CliResult;
          if (typeof result?.ok !== 'boolean') throw unreachable();
          resolve(result);
        } catch { reject(unreachable()); }
      });
    });
    req.on('error', () => reject(unreachable()));
    req.end(payload);
  });
}

export async function executeVoiceCli(
  dataDir: string, args: string[], stdin: CliInput = process.stdin, inheritedSession = process.env.NGPA_SESSION_ID,
): Promise<{ result: CliResult; exitCode: number }> {
  try {
    const [command, ...argv] = args;
    if (command === 'help' || command === '--help' || command === '-h') {
      return { result: { ok: true, usage: 'ngpa voice <generate|send|status|voices> [--session <id>] [--data-dir <path>]' }, exitCode: 0 };
    }
    let response: CliResult;
    if (command === 'generate' || command === 'gen' || command === 'synth') {
      const { values } = parseArgs({ args: argv, options: generateFlags });
      const sessionId = values.session ?? inheritedSession;
      if (!sessionId) throw invalid('请设置 NGPA_SESSION_ID 或传入 --session。');
      const { text, 'text-file': file } = values;
      if ([text !== undefined, file !== undefined, Boolean(values.stdin)].filter(Boolean).length > 1) {
        throw invalid('--text、--text-file 与 --stdin 只能选一个。');
      }
      const content = text ?? (file !== undefined ? textFile(file) : values.stdin || !stdin.isTTY ? await readStdin(stdin, Boolean(values.stdin)) : '');
      if (!content.trim() || Buffer.byteLength(content) > MAX_TEXT_BYTES) throw invalid('请输入非空口播稿，文本不能超过 32 KiB。');
      const model = values.model === 'flash' ? FLASH_TTS : values.model === 'lite' ? LITE_TTS : values.model;
      const seed = values.seed === undefined ? undefined : Number(values.seed);
      if (values.seed !== undefined && (!/^[+-]?\d+$/.test(values.seed) || !Number.isSafeInteger(seed))) {
        throw invalid('--seed 须为整数。');
      }
      response = await callProxy(dataDir, '/v1/generate', { sessionId, text: content,
        out: values.out === undefined ? undefined : path.resolve(values.out),
        override: { voice: values.voice, style: values.style, model, seed,
          languageCode: values.lang === 'auto' ? null : values.lang } });
    } else if (command === 'send') {
      const { values, positionals } = parseArgs({ args: argv, options: sendFlags, allowPositionals: true });
      const sessionId = values.session ?? inheritedSession;
      if (!sessionId) throw invalid('请设置 NGPA_SESSION_ID 或传入 --session。');
      if (positionals.length + (values.file === undefined ? 0 : 1) !== 1) throw invalid('请提供一个音频路径：ngpa voice send <filePath>。');
      response = await callProxy(dataDir, '/v1/send', { sessionId, file: path.resolve(values.file ?? positionals[0]!),
        caption: values.caption, transcript: values.transcript, channel: values.channel });
    } else if (command === 'status' || command === 'voices') {
      const { values } = parseArgs({ args: argv,
        options: { ...common, ...(command === 'voices' ? { lang: { type: 'string' as const } } : {}) } });
      const query = new URLSearchParams();
      const sessionId = values.session ?? inheritedSession;
      if (sessionId) query.set('sessionId', sessionId);
      if (typeof values.lang === 'string') query.set('languageCode', values.lang);
      response = await callProxy(dataDir, `/v1/${command}?${query}`);
    } else {
      throw invalid('用法：ngpa voice <generate|send|status|voices>。');
    }
    return { result: response, exitCode: response.ok ? 0 : 1 };
  } catch (error) {
    const failure = error instanceof TtsError ? error : invalid('语音命令参数无效，请检查选项。');
    return { result: { ok: false, code: failure.code, error: failure.message }, exitCode: 1 };
  }
}

export async function executeSilentCli(
  dataDir: string, args: string[], inheritedSession = process.env.NGPA_SESSION_ID,
): Promise<{ result: CliResult; exitCode: number }> {
  const usage = 'ngpa silent [--note|-n <text>] [--session <id>] [--json]';
  try {
    if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
      return { result: { ok: true, usage }, exitCode: 0 };
    }
    const { values } = parseArgs({ args, options: {
      ...common, note: { type: 'string', short: 'n' },
    } });
    const sessionId = (values.session ?? inheritedSession)?.trim();
    if (!sessionId) throw invalid('请设置 NGPA_SESSION_ID 或传入 --session。');
    const result = await callProxy(dataDir, '/v1/turn/silent', { sessionId, note: values.note?.slice(0, 200) });
    return { result, exitCode: result.ok ? 0 : 1 };
  } catch (error) {
    const failure = error instanceof TtsError ? error : invalid(`用法：${usage}`);
    return { result: { ok: false, code: failure.code, error: failure.message }, exitCode: 1 };
  }
}
