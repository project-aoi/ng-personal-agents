import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AllowlistEntryDto,
  ChannelId,
  ChannelStatusDto,
  PairingRequestDto,
  RunnerId,
  RunnerInfoDto,
  SessionHistoryResponse,
  SystemStatusDto,
  TtsConfigDto,
  TtsMessageResultDto,
} from '../../src/shared/protocol.js';
import type { IMGatewayLike } from '../../src/server/im/types.js';
import { createDaemon, parseCliArgs, type DaemonInstance } from '../../src/server/main.js';
import type { AgentRunner, RunnerHandle, RunnerRegistryLike } from '../../src/server/runners/types.js';

const tempDirs: string[] = [];
const daemons: DaemonInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockRegistry(): RunnerRegistryLike {
  const makeRunner = (id: RunnerId): AgentRunner => ({
    id,
    label: id.toUpperCase(),
    capabilities: {
      midTurnSteer: id !== 'agy',
      toolStreaming: 'fine',
      thinkingStreaming: true,
      usage: 'exact',
      supportedEfforts: ['low', 'medium', 'high'],
    },
    async checkHealth() {
      return { available: true, authenticated: true, version: '2.0.0', checkedAt: Date.now() };
    },
    async listModels() {
      return [{ id: `${id}-pro`, label: `${id} Pro` }];
    },
    createHandle(): RunnerHandle {
      return {
        fingerprint: { runner: id, cwd: '' },
        async *runTurn(input) {
          yield { type: 'text_delta', text: `Echo(${id}): ${input.prompt}` };
          return {
            finalText: `Echo(${id}): ${input.prompt}`,
            providerSessionId: `${id}-psid`,
            aborted: false,
          };
        },
        async abort() {},
        async dispose() {},
      };
    },
  });
  const map = new Map<RunnerId, AgentRunner>([
    ['claude', makeRunner('claude')],
    ['codex', makeRunner('codex')],
    ['agy', makeRunner('agy')],
    ['traex', makeRunner('traex')],
  ]);
  return {
    get: (id) => map.get(id)!,
    async listAll(): Promise<RunnerInfoDto[]> {
      return Promise.all(
        [...map.values()].map(async (r) => ({
          id: r.id,
          label: r.label,
          capabilities: r.capabilities,
          health: await r.checkHealth(),
          models: await r.listModels(),
        })),
      );
    },
    async refresh(id) {
      const r = map.get(id)!;
      return {
        id: r.id,
        label: r.label,
        capabilities: r.capabilities,
        health: await r.checkHealth(),
        models: await r.listModels(),
      };
    },
    async disposeAll() {},
  };
}

function makeMockIMGateway(): IMGatewayLike {
  const configs: Record<ChannelId, Record<string, unknown>> = {
    feishu: { enabled: false },
    telegram: { enabled: false },
    qq: { enabled: false },
    wechat: { enabled: false },
  };
  const pending: PairingRequestDto[] = [
    {
      code: 'ABC123',
      channel: 'telegram',
      chatId: 'tg_999',
      chatType: 'dm',
      senderName: 'Owner',
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
  ];
  const allowlist: AllowlistEntryDto[] = [];

  const statusFor = (ch: ChannelId): ChannelStatusDto => ({
    channel: ch,
    label: ch.toUpperCase(),
    enabled: Boolean(configs[ch].enabled),
    state: configs[ch].enabled ? 'connected' : 'disabled',
    hasCredentials: Boolean(configs[ch].appId || configs[ch].botToken),
    maskedConfig: configs[ch],
    capabilities: {
      markdown: ch === 'feishu' ? 'card2' : ch === 'telegram' ? 'html' : 'plain',
      maxTextLength: 4000,
      typing: true,
      threads: ch === 'feishu',
      images: true,
      files: true,
      cards: ch === 'feishu',
      liveStream: ch === 'feishu' || ch === 'telegram',
      liveProgress: ch === 'feishu',
      requiresPairing: ch === 'telegram' || ch === 'qq',
    },
  });

  return {
    async start() {},
    async stop() {},
    getChannelStatuses: () => (['feishu', 'telegram', 'qq', 'wechat'] as const).map(statusFor),
    getChannelConfig: (ch) => configs[ch],
    async updateChannelConfig(ch, cfg) {
      configs[ch] = { ...configs[ch], ...cfg };
      return statusFor(ch);
    },
    async testChannel(ch) {
      return { ok: true, detail: `${ch} ok` };
    },
    async startWechatQrLogin() {
      return { qrUrl: 'https://example.test/qr', message: 'Scan QR' };
    },
    getPairingState: () => ({ pending: [...pending], allowlist: [...allowlist] }),
    async approvePairing(code) {
      const idx = pending.findIndex((p) => p.code === code);
      if (idx === -1) return null;
      const item = pending.splice(idx, 1)[0]!;
      const entry: AllowlistEntryDto = {
        channel: item.channel,
        chatId: item.chatId,
        chatType: item.chatType,
        label: item.senderName,
        approvedAt: Date.now(),
      };
      allowlist.push(entry);
      return entry;
    },
    async generateOwnerPairingCode() {
      return { code: 'OWN999', expiresAt: Date.now() + 600_000 };
    },
    revokeAllowlist(ch, chatId) {
      const idx = allowlist.findIndex((a) => a.channel === ch && a.chatId === chatId);
      if (idx === -1) return false;
      allowlist.splice(idx, 1);
      return true;
    },
    createTurnObserver: () => null,
    enqueueText: () => {
      throw new Error('not needed');
    },
    async flushOutboxNow() {},
  };
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Full Daemon HTTP, Auth, Attachments, SSE & CLI', () => {
  it('enforces auth on requireAuthEnv, issues cookie, streams SSE hello + live events, and shuts down cleanly while SSE is open', async () => {
    const dataDir = makeTempDir('ngpa-daemon-');
    const workspaceDir = makeTempDir('ngpa-cwd-');
    fs.writeFileSync(path.join(workspaceDir, 'keep-me.txt'), 'safe');

    const daemon = await createDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      defaultCwd: workspaceDir,
      requireAuthEnv: true,
      authTokenEnv: 'super-secret-owner-token',
      runnerRegistry: makeMockRegistry(),
      imGateway: makeMockIMGateway(),
      skipSignals: true,
    });
    daemons.push(daemon);

    const { url } = await daemon.start();
    expect(fs.existsSync(daemon.config.lockPath)).toBe(true);

    // 1. Public health works without auth
    const health = await fetch(`${url}/api/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

    // 2. Protected route rejected without auth
    const unauth = await fetch(`${url}/api/sessions`);
    expect(unauth.status).toBe(401);

    // 3. Login sets HttpOnly cookie
    const badLogin = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);

    const loginRes = await fetch(`${url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'super-secret-owner-token' }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('ngpa_session=');
    expect(setCookie).toContain('HttpOnly');
    const cookieHeader = setCookie.split(';')[0]!;

    // 4. Open live SSE stream with cookie and read initial hello frame
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${url}/api/events`, {
      headers: { cookie: cookieHeader },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    expect(firstText).toContain('"type":"hello"');
    expect(firstText).toContain(daemon.bus.serverEpoch);

    // 5. Create session, send slash commands, upload & fetch attachments (PNG inline, SVG forced download!)
    const createRes = await fetch(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ title: 'API Integration', cwd: workspaceDir, runner: 'claude' }),
    });
    expect(createRes.status).toBe(201);
    const { session } = (await createRes.json()) as { session: { id: string } };

    // Slash command /status
    const cmdRes = await fetch(`${url}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ content: '/status' }),
    });
    const cmdJson = (await cmdRes.json()) as { action: string; commandReply: string };
    expect(cmdJson.action).toBe('command');
    expect(cmdJson.commandReply).toContain('API Integration');

    // Upload PNG and SVG attachments
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const form = new FormData();
    form.append('files', new Blob([pngBytes], { type: 'image/png' }), 'pic.png');
    form.append('files', new Blob([svgBytes], { type: 'image/svg+xml' }), 'xss.svg');

    const upRes = await fetch(`${url}/api/sessions/${session.id}/attachments`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { attachments } = (await upRes.json()) as {
      attachments: Array<{ id: string; url: string; isImage: boolean }>;
    };
    expect(attachments).toHaveLength(2);
    expect(attachments[0]?.isImage).toBe(true);
    expect(attachments[1]?.isImage).toBe(false);

    const pngServe = await fetch(`${url}${attachments[0]!.url}`, {
      headers: { cookie: cookieHeader },
    });
    expect(pngServe.status).toBe(200);
    expect(pngServe.headers.get('content-type')).toBe('image/png');
    expect(pngServe.headers.get('content-disposition')).toBeNull();

    const svgServe = await fetch(`${url}${attachments[1]!.url}`, {
      headers: { cookie: cookieHeader },
    });
    expect(svgServe.status).toBe(200);
    expect(svgServe.headers.get('x-content-type-options')).toBe('nosniff');
    expect(svgServe.headers.get('content-disposition')).toContain('attachment');

    // Send prompt with attachment -> executes mock runner -> flushes transcript
    const sendRes = await fetch(`${url}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ content: 'hello world', attachmentIds: [attachments[0]!.id] }),
    });
    expect(sendRes.status).toBe(200);

    // Wait briefly for mock turn completion
    await new Promise((r) => setTimeout(r, 80));

    const histRes = await fetch(`${url}/api/sessions/${session.id}/messages`, {
      headers: { cookie: cookieHeader },
    });
    const hist = (await histRes.json()) as { messages: Array<{ role: string; content: string }> };
    expect(hist.messages.some((m) => m.role === 'assistant' && m.content.includes('Echo(claude)'))).toBe(true);

    // 6. Transcripts, FS dirs, Runners, IM Channels/Pairing/Bindings/Outbox, Cron, System Status
    const trList = (await (
      await fetch(`${url}/api/transcripts?q=hello`, { headers: { cookie: cookieHeader } })
    ).json()) as { entries: Array<{ sessionId: string }> };
    expect(trList.entries).toHaveLength(1);

    const trDetail = (await (
      await fetch(`${url}/api/transcripts/${session.id}`, { headers: { cookie: cookieHeader } })
    ).json()) as { transcript: { content: string } };
    expect(trDetail.transcript.content).toContain('Echo(claude)');

    const fsDirs = (await (
      await fetch(`${url}/api/fs/dirs?path=${encodeURIComponent(workspaceDir)}`, {
        headers: { cookie: cookieHeader },
      })
    ).json()) as { currentPath: string };
    expect(fsDirs.currentPath).toBe(workspaceDir);

    const runners = (await (
      await fetch(`${url}/api/runners`, { headers: { cookie: cookieHeader } })
    ).json()) as { runners: RunnerInfoDto[] };
    expect(runners.runners).toHaveLength(4);

    const refreshed = (await (
      await fetch(`${url}/api/runners/claude/refresh`, {
        method: 'POST',
        headers: { cookie: cookieHeader },
      })
    ).json()) as { runner: RunnerInfoDto };
    expect(refreshed.runner.id).toBe('claude');

    // SSE resync_required check on mismatched epoch
    const resyncAbort = new AbortController();
    const resyncRes = await fetch(`${url}/api/events?since=1&epoch=old-epoch`, {
      headers: { cookie: cookieHeader },
      signal: resyncAbort.signal,
    });
    const resyncReader = resyncRes.body!.getReader();
    let resyncText = '';
    for (let i = 0; i < 3 && !resyncText.includes('resync_required'); i++) {
      const chunk = await resyncReader.read();
      if (chunk.done) break;
      resyncText += decoder.decode(chunk.value);
    }
    expect(resyncText).toContain('"type":"resync_required"');
    resyncAbort.abort();

    // IM channels config + test + wechat qr
    const putCh = await fetch(`${url}/api/im/channels/feishu`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ enabled: true, appId: 'cli_a' }),
    });
    expect(putCh.status).toBe(200);
    const qrRes = (await (
      await fetch(`${url}/api/im/channels/wechat/qr`, {
        method: 'POST',
        headers: { cookie: cookieHeader },
      })
    ).json()) as { qrUrl?: string };
    expect(qrRes.qrUrl).toBe('https://example.test/qr');

    // Pairing approve + allowlist revoke
    const approveRes = await fetch(`${url}/api/im/pairing/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({ code: 'ABC123' }),
    });
    expect(approveRes.status).toBe(200);
    const revokeRes = await fetch(`${url}/api/im/pairing/allowlist/telegram/tg_999`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    expect(revokeRes.status).toBe(200);

    // Outbox list + retry + delete
    const obRec = daemon.store.outbox.enqueue({
      channel: 'feishu',
      targetKey: 'feishu:oc_abc',
      payload: { target: { channel: 'feishu', chatId: 'oc_abc' }, kind: 'text', text: 'hi' },
    });
    daemon.store.outbox.markFailed(obRec.id, 'err');
    const obRetry = await fetch(`${url}/api/im/outbox/${obRec.id}/retry`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    expect(obRetry.status).toBe(200);
    const obDel = await fetch(`${url}/api/im/outbox/${obRec.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    expect(obDel.status).toBe(200);

    // Bindings CRUD
    const bindRes = await fetch(`${url}/api/im/bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({
        channel: 'feishu',
        chatId: 'oc_abc',
        chatType: 'group',
        sessionId: session.id,
      }),
    });
    expect(bindRes.status).toBe(201);
    const { binding } = (await bindRes.json()) as { binding: { bindingKey: string } };
    const patchBind = await fetch(
      `${url}/api/im/bindings/${encodeURIComponent(binding.bindingKey)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
        body: JSON.stringify({ requireMention: false }),
      },
    );
    expect(
      ((await patchBind.json()) as { binding: { requireMention: boolean } }).binding
        .requireMention,
    ).toBe(false);

    // Cron CRUD + runNow
    const cronRes = await fetch(`${url}/api/cron`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
      body: JSON.stringify({
        name: 'Daily',
        sessionId: session.id,
        scheduleType: 'cron',
        scheduleExpr: '0 9 * * *',
        prompt: 'morning summary',
      }),
    });
    expect(cronRes.status).toBe(201);
    const { job } = (await cronRes.json()) as { job: { id: string } };
    const runCron = await fetch(`${url}/api/cron/${job.id}/run`, {
      method: 'POST',
      headers: { cookie: cookieHeader },
    });
    expect(runCron.status).toBe(200);

    // System status & preferences
    const prefRes = (await (
      await fetch(`${url}/api/system/preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie: cookieHeader },
        body: JSON.stringify({ maxConcurrentTurns: 6 }),
      })
    ).json()) as { preferences: { maxConcurrentTurns: number } };
    expect(prefRes.preferences.maxConcurrentTurns).toBe(6);

    const statusJson = (await (
      await fetch(`${url}/api/system/status`, { headers: { cookie: cookieHeader } })
    ).json()) as { authRequired: boolean; runners: RunnerInfoDto[] };
    expect(statusJson.authRequired).toBe(true);
    expect(statusJson.runners).toHaveLength(4);

    // 7. Delete session preserves user cwd (`P-SAFE-1`)!
    const delRes = await fetch(`${url}/api/sessions/${session.id}`, {
      method: 'DELETE',
      headers: { cookie: cookieHeader },
    });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(workspaceDir, 'keep-me.txt'))).toBe(true);

    // 8. Graceful stop completes quickly even with open SSE stream!
    const stopStart = Date.now();
    await daemon.stop();
    daemons.pop();
    expect(Date.now() - stopStart).toBeLessThan(2500);
    expect(fs.existsSync(daemon.config.lockPath)).toBe(false);
    sseAbort.abort();
  });

  it('parses CLI arguments and runs bin/ngpa.mjs --help cleanly', () => {
    const parsed = parseCliArgs(['start', '--host', '0.0.0.0', '--port=4040', '--data-dir', '/tmp/x']);
    expect(parsed.command).toBe('start');
    expect(parsed.overrides).toEqual({ host: '0.0.0.0', port: 4040, dataDir: '/tmp/x' });

    const out = execFileSync(process.execPath, [path.resolve('bin/ngpa.mjs'), '--help'], {
      encoding: 'utf-8',
    });
    expect(out).toContain('ng-personal-agents (ngpa)');
  });
});

describe('Voice settings, manual reads and byte-range delivery', () => {
  it('streams authenticated audio, exposes job state, reuses the attachment and removes it with the session', async () => {
    const dataDir = makeTempDir('ngpa-voice-daemon-');
    const cwd = makeTempDir('ngpa-voice-workspace-');
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'not a daemon attachment');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let called = 0;
    const daemon = await createDaemon({
      host: '127.0.0.1', port: 0, dataDir, defaultCwd: cwd, requireAuthEnv: true,
      authTokenEnv: 'mock-owner-token-for-voice',
      runnerRegistry: makeMockRegistry(), disableAutoIM: true, skipSignals: true,
      ttsProvider: {
        async synthesize(_text, config, signal) {
          // Only the message request (not Settings audition) waits so history can be observed.
          if (++called === 2) await new Promise<void>((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            void gate.then(() => { signal.removeEventListener('abort', abort); resolve(); });
          });
          return { pcm: Buffer.alloc(48_000), model: config.model };
        },
        async listVoices(_config, language) { return [{ name: 'Leda', languageCodes: [language!] }]; },
      },
    });
    daemons.push(daemon);
    const { url } = await daemon.start();
    const login = await fetch(`${url}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'mock-owner-token-for-voice' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const api = (route: string, options: RequestInit = {}) => fetch(url + route, {
      ...options, headers: { cookie, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    });
    expect((await fetch(url + '/api/tts/config')).status).toBe(401);
    const defaults = await (await api('/api/tts/config')).json() as TtsConfigDto;
    expect(defaults).toMatchObject({ enabled: false, configured: false, voice: 'Leda', ffmpegAvailable: true, defaultMode: 'auto' });
    expect(defaults.presets).toHaveLength(6);
    expect((await api('/api/tts/config', { method: 'PUT', body: '{"maxCharsPerTurn":4001}' })).status).toBe(400);
    const settings = { enabled: true, google: { apiKey: 'mock-gemini-key-for-http' } };
    const saved = await api('/api/tts/config', { method: 'PUT', body: JSON.stringify(settings) });
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain(settings.google.apiKey);
    const system = await (await api('/api/system/status')).json() as SystemStatusDto;
    expect(system.tts).toMatchObject({ enabled: true, configured: true, voice: 'Leda' });
    expect(await (await api('/api/tts/voices?languageCode=zh-CN')).json()).toEqual({ voices: [{ name: 'Leda', languageCodes: ['zh-CN'] }] });
    const sample = await api('/api/tts/test', { method: 'POST', body: '{"text":"试听"}' });
    expect(await sample.json()).toMatchObject({ mimeType: 'audio/mpeg', audio: { durationMs: 1000, transcript: '试听' } });

    const session = daemon.store.createSession({ title: 'Voice test', cwd, runner: 'claude' });
    const other = daemon.store.createSession({ title: 'Voice test', cwd, runner: 'claude' });
    const message = daemon.store.insertMessage({ sessionId: session.id, role: 'assistant', content: '已经合并 PR #142。', sourceChannel: 'web' });
    const history = `/api/sessions/${session.id}/messages`;
    const getHistory = async () => await (await api(history)).json() as SessionHistoryResponse;
    const route = `${history}/${message.id}/tts`;
    expect((await api(`/api/sessions/${other.id}/messages/${message.id}/tts`, { method: 'POST' })).status).toBe(404);
    let started!: () => void;
    const startEvent = new Promise<void>((resolve) => { started = resolve; });
    const states: string[] = [];
    const unsub = daemon.bus.subscribe(({ event }) => {
      if (event.type === 'message_voice_state') {
        states.push(event.status);
        if (event.status === 'synthesizing') started();
      }
    });
    const request = api(route, { method: 'POST' });
    try {
      await startEvent;
      expect((await getHistory()).synthesizingMessageIds).toEqual([message.id]);
    } finally { release(); }
    const response = await request;
    expect(response.status).toBe(200);
    const read = await response.json() as TtsMessageResultDto;
    expect(read).toMatchObject({ cached: false, attachment: { kind: 'audio', audio: { durationMs: 1000, transcript: '已经合并 PR 142。' } } });
    expect(states).toEqual(['synthesizing', 'ready']);
    unsub();
    expect((await getHistory()).synthesizingMessageIds).toEqual([]);
    expect(await (await api(route, { method: 'POST' })).json()).toEqual({ ...read, cached: true });
    expect(called).toBe(2);

    const file = read.attachment.url;
    const size = read.attachment.sizeBytes;
    const data = fs.readFileSync(read.attachment.path);
    expect((await fetch(url + file, { method: 'HEAD' })).status).toBe(401);
    expect((await fetch(url + file, { headers: { Range: 'bytes=0-1' } })).status).toBe(401);
    const head = await api(file, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect(head.headers.get('content-length')).toBe(String(size));
    expect(head.headers.get('content-disposition')).toBeNull();
    expect(head.headers.get('content-type')).toBe('audio/mpeg');
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    for (const [range, expected, bytes] of [
      ['bytes=0-1', `bytes 0-1/${size}`, data.subarray(0, 2)],
      ['bytes=5-9', `bytes 5-9/${size}`, data.subarray(5, 10)],
      ['bytes=2-', `bytes 2-${size - 1}/${size}`, data.subarray(2)],
      ['bytes=-7', `bytes ${size - 7}-${size - 1}/${size}`, data.subarray(-7)],
      ['bytes=3-9999999', `bytes 3-${size - 1}/${size}`, data.subarray(3)],
    ] as const) {
      const partial = await api(file, { headers: { Range: range } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-range')).toBe(expected);
      expect(partial.headers.get('content-length')).toBe(String(bytes.length));
      expect(Buffer.from(await partial.arrayBuffer())).toEqual(bytes);
    }
    const headRange = await api(file, { method: 'HEAD', headers: { Range: 'bytes=0-1' } });
    expect(headRange.status).toBe(206);
    expect(headRange.headers.get('content-length')).toBe('2');
    expect(await headRange.text()).toBe('');
    for (const range of [`bytes=${size}-`, 'bytes=3-2', 'bytes=-0', 'bytes=0-1,4-7']) {
      const invalid = await api(file, { headers: { Range: range } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get('content-range')).toBe(`bytes */${size}`);
    }
    const download = await api(file + '?download=1');
    expect(download.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(data);

    const sessionDir = path.join(daemon.config.attachmentsDir, session.id);
    fs.mkdirSync(path.join(sessionDir, '.voice-drafts'));
    fs.writeFileSync(path.join(sessionDir, '.voice-drafts', 'future.mp3'), 'draft');
    expect((await api(`/api/sessions/${session.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(fs.existsSync(sessionDir)).toBe(false);
    expect(fs.readFileSync(path.join(cwd, 'keep.txt'), 'utf8')).toBe('not a daemon attachment');
    expect((await api(file)).status).toBe(404);
  });

  it('validates session voice overrides and applies /voice without starting a runner turn', async () => {
    const cwd = makeTempDir('ngpa-voice-mode-');
    const daemon = await createDaemon({ dataDir: cwd, defaultCwd: cwd, runnerRegistry: makeMockRegistry(),
      disableAutoIM: true, skipSignals: true, requireAuthEnv: false, host: '127.0.0.1', port: 0 });
    daemons.push(daemon);
    const { url } = await daemon.start();
    const session = daemon.store.createSession({ title: 'Voice modes', cwd, runner: 'claude' });
    await daemon.tts.updateConfig({ defaultMode: 'off' });
    const method = (route: string, verb: string, body: object) => fetch(url + route, {
      method: verb, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    });
    const events: string[] = [];
    const off = daemon.bus.subscribe(({ event }) => {
      if (event.type === 'session_upsert' && event.session.id === session.id) events.push(event.session.voiceMode ?? 'inherit');
    });
    try {
      const route = '/api/sessions/' + session.id;
      const patch = (body: object) => method(route, 'PATCH', body);
      const command = async (content: string) => (await method(route + '/messages', 'POST', { content })).json();
      expect((await patch({ voiceMode: 'sometimes' })).status).toBe(400);
      expect((await patch({ voiceOverride: { apiKey: 'not-a-valid-field', voice: 'Puck' } })).status).toBe(400);
      const updated = await patch({ voiceMode: 'always', voiceOverride: { voice: 'Kore', languageCode: null, seed: 102 } });
      expect(await updated.json()).toMatchObject({ session: { voiceMode: 'always', voiceOverride: { voice: 'Kore', languageCode: null, seed: 102 } } });
      expect(await command('/voice status')).toMatchObject({ action: 'command', commandReply: expect.stringContaining('Kore') });
      expect(await command('/voice auto')).toMatchObject({ action: 'command', commandReply: expect.stringContaining('auto') });
      expect(await command('/voice preset 04-leda-sunny-smile')).toMatchObject({ action: 'command', commandReply: expect.stringContaining('Leda') });
      expect(await command('/voice voice Zephyr')).toMatchObject({ action: 'command', commandReply: expect.stringContaining('Zephyr') });
      const dto = daemon.store.toSessionDto(daemon.store.getSessionRow(session.id)!);
      expect(dto.voiceOverride).toMatchObject({ voice: 'Zephyr', model: 'gemini-3.8-flash-tts', seed: 202 });
      expect((await patch({ voiceMode: null, voiceOverride: null })).status).toBe(200);
      expect(await command('/voice')).toMatchObject({ action: 'command', commandReply: expect.stringContaining('off') });
      expect(events).toEqual(['always', 'auto', 'auto', 'auto', 'inherit']);
      expect(daemon.store.listMessages(session.id).messages).toEqual([]);
    } finally { off(); }
  });

  it('keeps SILK and AMR as downloads without changing their recognized MIME', async () => {
    const dataDir = makeTempDir('ngpa-voice-downloads-');
    const daemon = await createDaemon({ dataDir, disableAutoIM: true, runnerRegistry: makeMockRegistry(), skipSignals: true });
    daemons.push(daemon);
    const { id } = daemon.store.createSession({ title: 'Voice downloads', cwd: dataDir, runner: 'claude' });
    for (const [name, magic, mime] of [
      ['voice.silk', '\x02#!SILK_V3', 'audio/silk'], ['voice.amr', '#!AMR\n', 'audio/amr'], ['voice.awb', '#!AMR-WB\n', 'audio/amr-wb'],
    ] as const) {
      const form = new FormData();
      form.set('file', new File([magic], name));
      const res = await daemon.app.request(`/api/sessions/${id}/attachments`, { method: 'POST', body: form });
      expect(res.status).toBe(201);
      const { attachments: [attachment] } = await res.json() as { attachments: Array<{ url: string; kind: string; mimeType: string }> };
      expect(attachment).toMatchObject({ kind: 'file', mimeType: mime });
      const head = await daemon.app.request(attachment!.url, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(head.headers.get('content-type')).toBe(mime);
    }
  });

  it('rechecks all workspaces after draining and rejects attachment writes during deletion', async () => {
    const dataDir = makeTempDir('ngpa-delete-workspace-');
    const daemon = await createDaemon({ dataDir, disableAutoIM: true, runnerRegistry: makeMockRegistry(), skipSignals: true });
    daemons.push(daemon);
    const a = daemon.store.createSession({ title: 'Owner', cwd: dataDir, runner: 'claude' });
    const root = path.join(daemon.config.attachmentsDir, a.id);
    const workspace = path.join(root, 'nested');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'keep.txt'), 'another session cwd');
    const alias = path.join(dataDir, 'work-alias');
    fs.symlinkSync(workspace, alias);
    const original = daemon.coordinator.abortAndDisposeSession.bind(daemon.coordinator);
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    const dispose = vi.spyOn(daemon.coordinator, 'abortAndDisposeSession').mockImplementation(async (...args) => {
      await pause;
      await original(...args);
    });
    const route = `/api/sessions/${a.id}`;
    const deleting = daemon.app.request(route, { method: 'DELETE' });
    try {
      await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
      const form = new FormData();
      form.set('file', new File(['blocked'], 'blocked.txt'));
      expect((await daemon.app.request(route + '/attachments', { method: 'POST', body: form })).status).toBe(404);
      const b = daemon.store.createSession({ title: 'Archived workspace', cwd: alias, runner: 'claude' });
      daemon.store.updateSession(b.id, { archived: true });
      resume();
      expect((await deleting).status).toBe(409);
      expect(daemon.store.getSessionRow(a.id)).not.toBeNull();
      expect(fs.readFileSync(path.join(workspace, 'keep.txt'), 'utf8')).toBe('another session cwd');
      expect((await daemon.app.request(route, { method: 'DELETE' })).status).toBe(409);
      expect(dispose).toHaveBeenCalledTimes(1); // the second request fails even before draining
    } finally { resume(); await deleting; dispose.mockRestore(); }
  });

  it('refuses to delete another session through an attachment-directory alias', async () => {
    const dataDir = makeTempDir('ngpa-delete-alias-');
    const daemon = await createDaemon({ dataDir, disableAutoIM: true, runnerRegistry: makeMockRegistry(), skipSignals: true });
    daemons.push(daemon);
    const a = daemon.store.createSession({ title: 'Voice test', cwd: dataDir, runner: 'claude' });
    const b = daemon.store.createSession({ title: 'Voice test', cwd: dataDir, runner: 'claude' });
    const link = path.join(daemon.config.attachmentsDir, a.id);
    const target = path.join(daemon.config.attachmentsDir, b.id);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'another session');
    fs.symlinkSync(target, link);
    const denied = await daemon.app.request(`/api/sessions/${a.id}`, { method: 'DELETE' });
    expect(denied.status).toBe(409);
    expect(daemon.store.getSessionRow(a.id)).not.toBeNull();
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('another session');
  });
});
