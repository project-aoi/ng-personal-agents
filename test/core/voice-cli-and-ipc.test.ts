import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNNER_IDS, type RunnerId, type SequencedLiveEvent } from '../../src/shared/protocol.js';
import { createDaemon, parseCliArgs, type DaemonInstance } from '../../src/server/main.js';
import type { AgentRunner, RunnerRegistryLike, TurnInput, TurnResult } from '../../src/server/runners/types.js';
import { buildStaticSchedulingPromptHint } from '../../src/server/runtime/cron.js';
import { executeVoiceCli } from '../../src/server/tts/cli.js';
import { voiceIpcPaths } from '../../src/server/tts/ipc-address.js';
import { FLASH_TTS, LITE_TTS } from '../../src/server/tts/presets.js';

const dirs: string[] = [];
const daemons: DaemonInstance[] = [];
const MOCK_KEY = 'fixture-key-should-not-appear-anywhere';
const main = fileURLToPath(new URL('../../src/server/main.ts', import.meta.url));

function temp(prefix = 'ngpa-vipc-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length) await daemons.pop()!.stop();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function toneWav(): Buffer {
  const count = 4800;
  const wav = Buffer.alloc(44 + count * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) wav.writeInt16LE(Math.round(Math.sin(i * 0.2) * 8000), 44 + i * 2);
  return wav;
}

type OnRun = (input: TurnInput, runner: RunnerId, signal: AbortSignal) => Promise<TurnResult>;

async function setup(opts: { dataDir?: string; configured?: boolean; onRun?: OnRun; start?: boolean } = {}) {
  const dataDir = opts.dataDir ?? temp();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-vwork-'));
  dirs.push(cwd);
  const onRun = opts.onRun;
  const inputs: Array<{ input: TurnInput; runner: RunnerId }> = [];
  const runnerRegistry: RunnerRegistryLike = {
    get(runner): AgentRunner {
      return {
        id: runner, label: runner,
        capabilities: { midTurnSteer: false, toolStreaming: 'coarse', thinkingStreaming: false, usage: 'approx', supportedEfforts: [] },
        async checkHealth() { return { available: true, authenticated: true, checkedAt: Date.now() }; },
        async listModels() { return []; },
        createHandle() {
          return {
            fingerprint: { runner, cwd },
            async *runTurn(input, signal) {
              inputs.push({ input, runner });
              yield { type: 'init', providerSessionId: runner + '-fixture-thread' };
              yield { type: 'thinking_delta', text: 'Prepared voice response.' };
              return onRun ? await onRun(input, runner, signal) : { finalText: '普通回复', aborted: false, providerSessionId: runner + '-fixture-thread' };
            },
            async abort() {}, async dispose() {},
          };
        },
      };
    },
    async listAll() { return []; },
    async refresh() { throw new Error('Fixture does not refresh runners'); },
    async disposeAll() {},
  };
  const provider = {
    synthesize: vi.fn(async (_text: string, config: { model: typeof FLASH_TTS | typeof LITE_TTS; apiKey: string; voice: string }, signal: AbortSignal) => {
      signal.throwIfAborted();
      return { pcm: toneWav().subarray(44), model: config.model };
    }),
    listVoices: vi.fn(async (_config, language?: string) => [{ name: 'Leda', languageCodes: language ? [language] : [] }]),
  };
  const daemon = await createDaemon({ dataDir, defaultCwd: cwd, runnerRegistry, ttsProvider: provider, skipSignals: true,
    disableAutoIM: true, requireAuthEnv: false, host: '127.0.0.1', port: 0 });
  daemons.push(daemon);
  if (opts.configured !== false) await daemon.tts.updateConfig({ enabled: true, google: { apiKey: MOCK_KEY } });
  const session = daemon.store.createSession({ title: 'Voice fixture', cwd, runner: 'claude' });
  const events: SequencedLiveEvent[] = [];
  daemon.bus.subscribe((event) => events.push(event));
  const run = (args: string[], sessionId = session.id) => executeVoiceCli(dataDir, args, process.stdin, sessionId);
  const messages = (sessionId = session.id) => daemon.store.listMessages(sessionId).messages;
  const url = opts.start === false ? '' : (await daemon.start()).url;
  return { daemon, dataDir, cwd, session, provider, events, inputs, run, messages, url };
}

function fromShell(dataDir: string, sessionId: string, args: string[], stdin = '', cwd?: string) {
  return new Promise<{ exit: number | null; stdout: string; result: Record<string, unknown> }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', createRequire(import.meta.url).resolve('tsx'), main, ...args], {
      cwd, env: { ...process.env, NGPA_DATA_DIR: dataDir, NGPA_SESSION_ID: sessionId },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exit) => {
      try { resolve({ exit, stdout, result: JSON.parse(stdout) }); }
      catch { reject(new Error('No CLI JSON: ' + stderr)); }
    });
    child.stdin.end(stdin);
  });
}

function request(endpoint: http.RequestOptions, route: string, payload?: object) {
  return new Promise<{ status: number; data: Record<string, unknown> }>((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : undefined;
    const req = http.request({ ...endpoint, path: route, method: payload ? 'POST' : 'GET', agent: false,
      ...(body ? { headers: { ...endpoint.headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } } : {}),
    }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, data: JSON.parse(text) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('ngpa voice daemon proxy and CLI', () => {
  it('parses aliases and explicit data directory without stealing text option values', () => {
    expect(parseCliArgs(['--data-dir', '/one', 'voice', 'generate', '--text', '--data-dir', '--out', 'voice.mp3']))
      .toMatchObject({ command: 'voice', overrides: { dataDir: '/one' }, subArgs: ['generate', '--text', '--data-dir', '--out', 'voice.mp3'] });
    expect(parseCliArgs(['tts', 'voices', '--data-dir=/two', '--lang', 'zh-CN']))
      .toMatchObject({ command: 'voice', overrides: { dataDir: '/two' }, subArgs: ['voices', '--lang', 'zh-CN'] });
  });

  it('rejects silent outside a candidate or after voice, and acknowledges the real CLI before early abort', async () => {
    let handled = false;
    let release: () => void = () => {};
    let abortedAt = 0;
    const { daemon, session, dataDir, messages, events } = await setup({
      configured: false,
      async onRun(input, _runner, signal) {
        handled = true;
        await new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => { abortedAt = Date.now(); resolve(); }, { once: true });
        });
        return { finalText: input.isolated ? 'candidate text' : 'normal', aborted: signal.aborted };
      },
    });
    const waitFor = async (test: () => boolean) => {
      for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(test()).toBe(true);
    };
    const endpoint = { socketPath: voiceIpcPaths(dataDir).socket };
    const silent = () => request(endpoint, '/v1/turn/silent', { sessionId: session.id });
    expect((await silent()).status).toBe(409);
    await daemon.coordinator.submitMessage({ sessionId: session.id, sourceChannel: 'web', content: 'hello' });
    await waitFor(() => handled);
    expect(await silent()).toMatchObject({ status: 409, data: { error: expect.stringContaining('允许静默') } });
    release();
    await waitFor(() => daemon.coordinator.getActiveTurnCount() === 0);

    const job = daemon.store.createCronJob({
      name: 'check', sessionId: session.id, scheduleType: 'cron', scheduleExpr: '* * * * *', prompt: 'check',
    });
    handled = false;
    await daemon.cron.runNow(job.id);
    await waitFor(() => handled);
    daemon.coordinator.recordVoiceSent(session.id, 'fixture-voice', daemon.coordinator.getActiveTurnDeliveryContext(session.id)!.turnId);
    expect(await silent()).toMatchObject({ status: 409, data: { error: expect.stringContaining('已向用户发送') } });
    release();
    await waitFor(() => daemon.coordinator.getActiveTurnCount() === 0);
    const count = messages().length;
    events.length = 0;

    handled = false;
    await daemon.cron.runNow(job.id);
    await waitFor(() => handled);
    const cli = await fromShell(dataDir, session.id, ['noop', '--json', '-n', 'x'.repeat(220)]);
    expect(cli).toMatchObject({ exit: 0, result: { ok: true } });
    await waitFor(() => abortedAt > 0 && daemon.coordinator.getActiveTurnCount() === 0);
    expect(messages()).toHaveLength(count);
    expect(events.map((e) => e.event.type)).not.toContain('turn_started');
    expect(daemon.store.listPendingCronRuns(session.id)).toMatchObject([
      { outcome: 'noop', signal_source: 'cli', summary: 'x'.repeat(200) },
    ]);
  });

  it('rejects an open implicit stdin with no first byte without timing out an explicit stdin stream', async () => {
    vi.useFakeTimers();
    try {
      const stdin = new PassThrough();
      const result = executeVoiceCli('/nonexistent', ['generate'], stdin, 'session');
      await vi.advanceTimersByTimeAsync(2500);
      expect(await result).toMatchObject({ exitCode: 1, result: { code: 'invalid_request', error: expect.stringContaining('--text') } });
      expect(stdin.destroyed).toBe(true);

      const explicit = new PassThrough();
      const waiting = executeVoiceCli('/nonexistent', ['generate', '--stdin'], explicit, 'session');
      await vi.advanceTimersByTimeAsync(3000);
      expect(explicit.destroyed).toBe(false);
      explicit.end('explicit input');
      expect(await waiting).toMatchObject({ result: { code: 'daemon_unreachable' } });
    } finally { vi.useRealTimers(); }
  });

  it('keeps the voice listener alive after a post-listen server error', async () => {
    const createServer = vi.spyOn(http, 'createServer');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const f = await setup();
      const index = createServer.mock.calls.findIndex(([options]) => typeof options === 'object' && options.requestTimeout === 15_000);
      expect(index).toBeGreaterThanOrEqual(0);
      const voice = createServer.mock.results[index]?.value as http.Server;
      const error = Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' });
      expect(() => voice.emit('error', error)).not.toThrow();
      expect(warn).toHaveBeenCalledWith('[ngpa:voice-ipc] server error:', error);
      expect((await f.run(['voices'])).result).toMatchObject({ ok: true, voices: [{ name: 'Leda' }] });
    } finally { createServer.mockRestore(); warn.mockRestore(); }
  });

  it('cleans a stale Unix socket, exposes only four routes at 0600, and closes/unlinks on stop', async () => {
    const fixture = await setup({ start: false });
    const { socket, token } = voiceIpcPaths(fixture.dataDir);
    const stale = spawnSync(process.execPath, ['-e', "require('net').createServer().listen(process.argv[1], () => process.exit(0))", socket]);
    expect(stale.status).toBe(0);
    expect(fs.lstatSync(socket).isSocket()).toBe(true);
    await fixture.daemon.start();
    expect(fs.lstatSync(socket).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(token)).toBe(false);
    const status = await fixture.run(['status']);
    expect(status.result).toMatchObject({ enabled: true, configured: true, voice: 'Leda', voiceMode: 'auto', ffmpegAvailable: true });
    expect(JSON.stringify(status)).not.toMatch(new RegExp(MOCK_KEY + '|apiKey|secret|proxyUrl|baseUrl'));
    const voices = await fixture.run(['voices', '--lang', 'zh-CN']);
    expect(voices.result.voices).toEqual([{ name: 'Leda', languageCodes: ['zh-CN'] }]);
    expect(voices.result.presets).toHaveLength(6);
    expect((await request({ socketPath: socket }, '/api/tts/config')).status).toBe(404);
    expect((await request({ socketPath: socket }, '/v1/generate')).status).toBe(404);
    await fixture.daemon.stop();
    expect(fs.existsSync(socket)).toBe(false);
    expect(await fixture.run(['status'])).toMatchObject({ exitCode: 1, result: { ok: false, code: 'daemon_unreachable' } });
  });

  it('uses a 0600 token on loopback when the Unix socket path is unsupported', async () => {
    const dataDir = path.join(temp(), 'a'.repeat(105));
    const { daemon, run } = await setup({ dataDir });
    const locator = voiceIpcPaths(dataDir);
    expect(fs.existsSync(locator.socket)).toBe(false);
    expect(fs.lstatSync(locator.token).mode & 0o777).toBe(0o600);
    const { port, token } = JSON.parse(fs.readFileSync(locator.token, 'utf8')) as { port: number; token: string };
    expect((await request({ hostname: '127.0.0.1', port }, '/v1/status')).status).toBe(401);
    expect((await request({ hostname: '127.0.0.1', port, headers: { Authorization: 'Bearer wrong' } }, '/v1/status')).status).toBe(401);
    const { result } = await run(['status']);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
    await daemon.stop();
    expect(fs.existsSync(locator.token)).toBe(false);
  });

  it('generates isolated drafts via --text, stdin/heredoc and --text-file without creating any message, SSE or outbox row', async () => {
    const f = await setup();
    const args = ['voice', 'generate', '--data-dir', f.dataDir, '--session', f.session.id];
    const script = path.join(f.cwd, '口播.txt');
    fs.writeFileSync(script, '文稿中的 PR #142 已合并。');
    const file = path.join(f.cwd, 'custom.mp3');
    const since = f.events.length;
    const first = await f.run(['generate', '--text', '引号“不会打断这句话”', '--model', 'lite', '--voice', 'Kore', '--seed', '42', '--lang', 'auto']);
    expect(first).toMatchObject({ exitCode: 0, result: { ok: true, model: LITE_TTS, voice: 'Kore', durationSec: 0.2 } });
    expect(f.provider.synthesize.mock.calls[0]![1]).toMatchObject({ voice: 'Kore', seed: 42, languageCode: undefined });
    const draft = String(first.result.filePath);
    expect(draft).toMatch(new RegExp('/attachments/' + f.session.id + '/\\.voice-drafts/vd_.+\\.mp3$'));
    expect(fs.statSync(draft).mode & 0o777).toBe(0o600);
    const viaStdin = await fromShell('/unusable-path', 'not-the-session', args, '第一句「你好」。\n第二句包含 `反引号` 和 $文字。');
    expect(viaStdin).toMatchObject({ exit: 0, result: { ok: true, voice: 'Leda' } });
    expect(f.provider.synthesize.mock.calls[1]?.[0]).toContain('第二句包含');
    const viaFile = await fromShell(f.dataDir, f.session.id, ['voice', 'generate', '--text-file', './口播.txt', '--out', './custom.mp3'], '', f.cwd);
    expect(viaFile).toMatchObject({ exit: 0, result: { ok: true, filePath: file } });
    expect(f.provider.synthesize.mock.calls[2]?.[0]).toContain('PR 142');
    expect(f.messages()).toEqual([]);
    expect(f.events.slice(since)).toEqual([]);
    expect(f.daemon.store.outbox.counts().pending).toBe(0);
    expect(f.daemon.coordinator.getActiveTurnDeliveryContext(f.session.id)).toBeUndefined();
    expect((await fetch(f.url + '/api/attachments/' + f.session.id + '/.voice-drafts/' + path.basename(draft))).status).toBe(400);
    const blockedText = await fromShell(f.dataDir, f.session.id, ['voice', 'generate', '--text-file', f.daemon.config.secretsFile]);
    expect(blockedText).toMatchObject({ exit: 1, result: { ok: false, code: 'invalid_request' } });
    expect(blockedText.stdout).not.toContain(MOCK_KEY);
    expect(f.provider.synthesize).toHaveBeenCalledTimes(3);
  });

  it('archives a verified draft unchanged and imports real WAV as playable MP3, rejecting unsafe paths and forged formats', async () => {
    const f = await setup();
    const gen = await f.run(['generate', '-t', '纯语音先生成再发送。', '--voice', 'Kore']);
    const original = String(gen.result.filePath);
    const sent = await f.run(['send', original, '--caption', '会议摘要']);
    expect(sent).toMatchObject({ exitCode: 0, result: { ok: true, durationSec: 0.2, deliveredTo: ['webui'] } });
    const [message] = f.messages();
    expect(message).toMatchObject({ id: sent.result.messageId, content: '会议摘要', role: 'assistant' });
    const [attachment] = message!.attachments;
    expect(attachment).toMatchObject({ id: sent.result.attachmentId, mimeType: 'audio/mpeg',
      audio: { durationMs: 200, origin: 'tts', transcript: '纯语音先生成再发送。', tts: { voice: 'Kore' } } });
    expect(attachment!.audio!.waveform).toHaveLength(48);
    expect(fs.readFileSync(attachment!.path)).toEqual(fs.readFileSync(original));
    expect(f.events.some((e) => e.event.type === 'message_created' && e.event.message.id === message!.id)).toBe(true);
    expect(f.daemon.transcripts.readDetail(f.session.id)?.content).toContain('纯语音先生成再发送。');
    expect(f.provider.synthesize).toHaveBeenCalledTimes(1);

    const wav = path.join(f.cwd, 'processed.wav');
    fs.writeFileSync(wav, toneWav());
    const imported = await f.run(['send', '--file', wav, '--transcript', '原声备注']);
    expect(imported.result.ok).toBe(true);
    const external = f.messages()[1]!.attachments[0]!;
    expect(external.audio).toMatchObject({ origin: 'upload', transcript: '原声备注' });
    expect(external.audio?.durationMs).toBeCloseTo(200, -2);
    expect(external.audio?.waveform).toHaveLength(48);
    expect((await fetch(f.url + external.url, { headers: { Range: 'bytes=0-7' } })).status).toBe(206);

    const fake = path.join(f.cwd, 'fake.mp3');
    fs.writeFileSync(fake, 'ID3 is not valid MP3 audio');
    const escape = path.join(f.cwd, 'secret.mp3');
    fs.symlinkSync(f.daemon.config.secretsFile, escape);
    const outside = path.join(f.cwd, 'another-workspace.wav');
    fs.symlinkSync(path.join(f.dataDir, '..', 'outside-voice.wav'), outside);
    const other = f.daemon.store.createSession({ title: 'Other voice fixture', cwd: f.cwd, runner: 'claude' });
    expect((await f.run(['send', escape])).result.code).toBe('invalid_path');
    expect((await f.run(['send', outside])).result.code).toBe('invalid_path');
    expect((await f.run(['send', original], other.id)).result.code).toBe('invalid_path');
    expect((await f.run(['send', fake])).result.code).toBe('invalid_audio');
    expect((await f.run(['generate', '--text', '不允许写入', '--out', escape])).result.code).toBe('invalid_path');
    expect((await f.run(['generate', '--text', '不能覆盖', '--out', original])).result.code).toBe('invalid_path');
    expect((await f.run(['generate', '--text', '不能改端点'])).result.ok).toBe(true);
    const { socket } = voiceIpcPaths(f.dataDir);
    expect((await request({ socketPath: socket }, '/v1/generate', {
      sessionId: f.session.id, text: '不能传入凭据', override: { apiKey: 'placeholder' },
    })).data).toMatchObject({ code: 'invalid_request' });
    expect(f.messages()).toHaveLength(2);

    fs.writeFileSync(original, toneWav());
    const processed = await f.run(['send', original]);
    expect(processed.result.ok).toBe(true);
    expect(f.messages().at(-1)?.attachments[0]?.audio?.origin).toBe('upload');
    expect((await fetch(f.url + '/api/sessions/' + f.session.id, { method: 'DELETE' })).status).toBe(200);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.existsSync(wav)).toBe(true);
  });

  it('sends the canonical path returned for a draft under a symlinked data directory', async () => {
    const realData = temp();
    const dataDir = path.join(temp(), 'data-alias');
    fs.symlinkSync(realData, dataDir);
    const f = await setup({ dataDir });
    // Emulate a temp root with a symlinked prefix, rather than relying on a broad /tmp alias.
    const originalTmp = process.env.TMPDIR;
    process.env.TMPDIR = dataDir;
    try {
      const draft = await f.run(['generate', '-t', '使用标准化的草稿路径。']);
      expect(draft.result.filePath).toEqual(expect.stringContaining(fs.realpathSync(realData) + '/attachments/'));
      expect((await f.run(['send', String(draft.result.filePath)])).result.ok).toBe(true);
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmp;
    }
  });

  it('caps session CLI writes across calls outside a turn', async () => {
    const f = await setup();
    const file = path.join(f.cwd, 'missing.wav');
    for (let call = 0; call < 15; call++) {
      expect((await f.run(['send', file])).result.code).toBe('invalid_audio');
    }
    expect((await f.run(['generate', '-t', '保护会话预算。'])).result.code).toBe('rate_limited');
    expect(f.provider.synthesize).not.toHaveBeenCalled();
    expect(f.messages()).toEqual([]);
  });

  it('prunes old managed drafts at startup without deleting custom workspace files', async () => {
    const f = await setup({ start: false });
    const root = path.join(f.daemon.config.attachmentsDir, f.session.id, '.voice-drafts');
    const old = path.join(root, 'vd_22b723a0-9a2b-49f2-91da-beea2501638a.mp3');
    const recent = path.join(root, 'vd_8cb07413-c7fe-4e4a-99bc-8f24723447f8.mp3');
    const custom = path.join(f.cwd, 'edited.mp3');
    fs.mkdirSync(root, { recursive: true });
    for (const file of [old, recent, custom]) fs.writeFileSync(file, 'test fixture');
    const yesterday = Date.now() / 1000 - 25 * 3600;
    for (const file of [old, custom]) fs.utimesSync(file, yesterday, yesterday);
    await f.daemon.start();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(custom)).toBe(true);
  });

  it('counts successful sends only, attaches trace to pure voice, and does not repeat synthesis in always mode', async () => {
    let f: Awaited<ReturnType<typeof setup>>;
    f = await setup({ onRun: async () => {
      const id = f.session.id;
      const getTurn = () => f.daemon.coordinator.getActiveTurnDeliveryContext(id)!;
      expect(getTurn().voiceSentCount).toBe(0);
      const g = await f.run(['generate', '-t', '只发送这条语音。']);
      expect(g.result.ok).toBe(true);
      expect(getTurn().voiceSentCount).toBe(0);
      expect(f.messages().map((m) => m.role)).toEqual(['user']);
      expect((await f.run(['generate', '-t', '本轮生成上限'])).result.code).toBe('rate_limited');
      const s = await f.run(['send', String(g.result.filePath)]);
      expect(s.result.ok).toBe(true);
      expect(getTurn().voiceSentCount).toBe(1);
      expect((await f.run(['send', String(g.result.filePath)])).result.code).toBe('rate_limited');
      return { finalText: '  \n', aborted: false, providerSessionId: 'claude-fixture-thread', usage: { inputTokens: 30, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0 } };
    } });
    await f.daemon.tts.updateConfig({ maxCliGeneratesPerTurn: 1, maxCliSendsPerTurn: 1 });
    f.daemon.store.updateSession(f.session.id, { voiceMode: 'always' });
    await f.daemon.coordinator.submitMessage({ sessionId: f.session.id, content: '请语音回复', sourceChannel: 'web' });
    await vi.waitFor(() => expect(f.daemon.coordinator.getActiveTurnCount()).toBe(0));
    const messages = f.messages();
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1]).toMatchObject({ content: '', trace: { usage: { outputTokens: 20 } }, attachments: [{ kind: 'audio' }] });
    expect(f.provider.synthesize).toHaveBeenCalledTimes(1);
    expect(f.daemon.transcripts.readDetail(f.session.id)?.content).toContain('只发送这条语音。');
  });

  it.each(['interrupted', 'error'] as const)('keeps %s status on the last voice-only assistant message', async (status) => {
    let f: Awaited<ReturnType<typeof setup>>;
    f = await setup({ onRun: async () => {
      const g = await f.run(['generate', '-t', '先发送语音。']);
      expect(g.result.ok).toBe(true);
      expect((await f.run(['send', String(g.result.filePath)])).result.ok).toBe(true);
      return {
        finalText: '', aborted: status === 'interrupted', providerSessionId: 'claude-fixture-thread',
        ...(status === 'error' ? { error: { code: 'process_error' as const, message: 'Runner failed', recoverable: false } } : {}),
      };
    } });
    await f.daemon.coordinator.submitMessage({ sessionId: f.session.id, content: '语音测试', sourceChannel: 'web' });
    await vi.waitFor(() => expect(f.daemon.coordinator.getActiveTurnCount()).toBe(0));
    const assistants = f.messages().filter((m) => m.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ status, content: '', attachments: [{ kind: 'audio' }] });
    if (status === 'error') expect(assistants[0]?.trace?.error).toBe('Runner failed');
  });

  it('backs up text in always mode after generate-only, while off mode keeps the ordinary text path', async () => {
    let f: Awaited<ReturnType<typeof setup>>;
    f = await setup({ onRun: async () => {
      expect((await f.run(['generate', '-t', '没有发送的草稿。'])).result.ok).toBe(true);
      return { finalText: '仍需自动朗读的正文。', aborted: false, providerSessionId: 'claude-fixture-thread' };
    } });
    f.daemon.store.updateSession(f.session.id, { voiceMode: 'always' });
    await f.daemon.coordinator.submitMessage({ sessionId: f.session.id, content: '试试', sourceChannel: 'web' });
    await vi.waitFor(() => expect(f.messages().at(-1)?.attachments).toHaveLength(1));
    expect(f.provider.synthesize).toHaveBeenCalledTimes(2);
    expect(f.messages()).toHaveLength(2);
    expect(f.daemon.transcripts.readDetail(f.session.id)?.content).toContain('语音附件');
    const done = f.events.findIndex((x) => x.event.type === 'turn_completed');
    expect(f.events.slice(done + 1).some((x) => x.event.type === 'message_updated' && x.event.message.attachments.length > 0)).toBe(true);
    f.daemon.store.updateSession(f.session.id, { voiceMode: 'off' });
    await f.daemon.coordinator.submitMessage({ sessionId: f.session.id, content: '不用自动朗读', sourceChannel: 'web' });
    await vi.waitFor(() => expect(f.daemon.coordinator.getActiveTurnCount()).toBe(0));
    expect(f.messages().at(-1)?.attachments).toEqual([]);
    expect(f.provider.synthesize).toHaveBeenCalledTimes(3);
  });

  it('does not auto-read companion text after an explicit send', async () => {
    let f: Awaited<ReturnType<typeof setup>>;
    f = await setup({ onRun: async () => {
      const g = await f.run(['generate', '-t', '已经发送的口播。']);
      expect((await f.run(['send', String(g.result.filePath)])).result.ok).toBe(true);
      return { finalText: '这是正文补充。', aborted: false };
    } });
    f.daemon.store.updateSession(f.session.id, { voiceMode: 'always' });
    await f.daemon.coordinator.submitMessage({ sessionId: f.session.id, content: '语音和文字', sourceChannel: 'web' });
    await vi.waitFor(() => expect(f.daemon.coordinator.getActiveTurnCount()).toBe(0));
    expect(f.messages().map((m) => m.attachments.length)).toEqual([0, 1, 0]);
    expect(f.messages().at(-1)?.content).toBe('这是正文补充。');
    expect(f.provider.synthesize).toHaveBeenCalledTimes(1);
  });

  it('cancels a generate in flight when the session is deleted, without recreating the draft directory', async () => {
    const f = await setup();
    f.provider.synthesize.mockImplementationOnce(async (_text, _config, signal) => {
      signal.throwIfAborted();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const generate = f.run(['generate', '-t', '删除前还没完成的生成。']);
    await vi.waitFor(() => expect(f.provider.synthesize).toHaveBeenCalledTimes(1));
    expect((await fetch(f.url + '/api/sessions/' + f.session.id, { method: 'DELETE' })).status).toBe(200);
    expect(await generate).toMatchObject({ exitCode: 1, result: { ok: false, code: 'cancelled' } });
    expect(fs.existsSync(path.join(f.daemon.config.attachmentsDir, f.session.id))).toBe(false);
  });

  it('keeps the old disabled hash, adds one mid-session notice on enable, and passes only stable hints to all four runners', async () => {
    const f = await setup({ configured: false });
    const submit = async (id: string) => {
      await f.daemon.coordinator.submitMessage({ sessionId: id, content: '继续', sourceChannel: 'web' });
      await vi.waitFor(() => expect(f.daemon.coordinator.getActiveTurnCount()).toBe(0));
    };
    const baseHash = buildStaticSchedulingPromptHint(f.daemon.config.cliPath).hash;
    await submit(f.session.id);
    const getHash = () => f.daemon.store.getRunnerSessions(f.session.id).claude?.systemHintHash;
    expect(getHash()).toBe(baseHash);
    expect(f.inputs[0]?.input.systemPrompt).not.toContain('Voice Generation');
    expect((await f.run(['generate', '-t', '全局关闭'])).result.code).toBe('tts_disabled');

    await f.daemon.tts.updateConfig({ enabled: true, google: { apiKey: MOCK_KEY } });
    await submit(f.session.id);
    const enabledHash = getHash();
    expect(enabledHash).not.toBe(baseHash);
    expect(f.inputs[1]?.input.prompt).toContain('[Host update: speech tools');
    await submit(f.session.id);
    expect(getHash()).toBe(enabledHash);
    expect(f.inputs[2]?.input.prompt).not.toContain('[Host update: speech tools');
    for (const runner of RUNNER_IDS.filter((id) => id !== 'claude')) {
      const s = f.daemon.store.createSession({ title: runner, cwd: f.cwd, runner });
      await submit(s.id);
    }
    expect(f.inputs.map((x) => x.runner)).toEqual(['claude', 'claude', 'claude', 'codex', 'agy', 'traex']);
    for (const turn of f.inputs.slice(1)) {
      expect(turn.input.systemPrompt).toContain('Generate a local MP3 draft');
      expect(turn.input.systemPrompt).toContain('voice send "<filePath>"');
      expect(Object.keys(turn.input.env ?? {}).sort()).toEqual(['NGPA_CLI_PATH', 'NGPA_DATA_DIR', 'NGPA_SESSION_ID']);
      expect(JSON.stringify(turn.input)).not.toContain(MOCK_KEY);
    }
  });
});
