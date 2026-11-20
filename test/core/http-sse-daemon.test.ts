import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AllowlistEntryDto,
  ChannelId,
  ChannelStatusDto,
  PairingRequestDto,
  RunnerId,
  RunnerInfoDto,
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
