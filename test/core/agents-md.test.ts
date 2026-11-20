import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ActiveTurnSnapshot,
  AgentsMdDto,
  ChannelId,
  IMChannelCapabilities,
  MessageDto,
  RunnerId,
  RunnerInfoDto,
  SequencedLiveEvent,
  SessionDto,
  SystemStatusDto,
} from '../../src/shared/protocol.js';
import {
  AgentsMdManager,
  appendAgentsMdRule,
  formatAgentsMdRuleEntry,
  formatLocalDate,
  MAX_AGENTS_MD_WRITE_BYTES,
} from '../../src/server/agents-md/manager.js';
import type {
  IMChannelAdapter,
  InboundEvent,
  OutboundTarget,
} from '../../src/server/im/types.js';
import { createDaemon, type DaemonInstance } from '../../src/server/main.js';
import type {
  AgentRunner,
  RunnerHandle,
  RunnerRegistryLike,
  TurnInput,
  TurnResult,
} from '../../src/server/runners/types.js';

const tempDirs: string[] = [];
const daemons: DaemonInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function createSpyIMAdapter(id: ChannelId) {
  let onEvent: ((ev: InboundEvent) => Promise<void>) | null = null;
  let connected = false;
  const sentTexts: Array<{ target: OutboundTarget; text: string }> = [];

  const capabilities: IMChannelCapabilities = {
    markdown: 'plain',
    maxTextLength: 4000,
    typing: false,
    threads: false,
    images: false,
    files: false,
    cards: false,
    liveStream: false,
    liveProgress: false,
    requiresPairing: false,
  };

  const adapter: IMChannelAdapter = {
    id,
    label: id.toUpperCase(),
    capabilities,
    async start(cb) {
      onEvent = cb;
      connected = true;
    },
    async stop() {
      connected = false;
      onEvent = null;
    },
    isConnected: () => connected,
    async sendText(target, text) {
      sentTexts.push({ target, text });
      return `m_${sentTexts.length}`;
    },
  };

  return {
    adapter,
    sentTexts,
    async emit(ev: InboundEvent) {
      if (!onEvent) throw new Error('adapter not started');
      await onEvent(ev);
    },
  };
}

function createRecordingRegistry(opts?: {
  onTurn?: (runner: RunnerId, input: TurnInput, signal: AbortSignal) => Promise<TurnResult> | TurnResult;
}) {
  const calls: Array<{ runner: RunnerId; input: TurnInput }> = [];

  const makeRunner = (id: RunnerId): AgentRunner => ({
    id,
    label: id.toUpperCase(),
    capabilities: {
      midTurnSteer: true,
      toolStreaming: 'fine',
      thinkingStreaming: true,
      usage: 'exact',
      supportedEfforts: ['low', 'medium', 'high'],
      supportsBackendVariant: id === 'traex',
    },
    async checkHealth() {
      return { available: true, authenticated: true, version: '1.0.0', checkedAt: Date.now() };
    },
    async listModels() {
      return [{ id: `${id}-default`, label: `${id} Default` }];
    },
    createHandle(): RunnerHandle {
      const fp = { runner: id, cwd: '' };
      return {
        get fingerprint() {
          return fp;
        },
        async *runTurn(input, signal) {
          fp.cwd = input.cwd;
          calls.push({ runner: id, input });
          if (opts?.onTurn) {
            const res = await opts.onTurn(id, input, signal);
            if (res.finalText) {
              yield { type: 'text_delta', text: res.finalText };
            }
            return res;
          }
          const reply = `ok(${id})`;
          yield { type: 'text_delta', text: reply };
          return {
            finalText: reply,
            providerSessionId: `${id}-psid-1`,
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

  const registry: RunnerRegistryLike = {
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

  return { registry, calls };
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

describe('AgentsMdManager & Cross-Runner AGENTS.md Integration', () => {
  it('ensures default template, writes atomically with validation, and bridges project-local AGENTS.md safely', () => {
    const root = makeTempDir('ngpa-agents-unit-');
    const agentsMdPath = path.join(root, 'agents', 'AGENTS.md');
    const projectDir = path.join(root, 'project');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const mgr = new AgentsMdManager(agentsMdPath);
    const initial = mgr.read();
    expect(fs.existsSync(agentsMdPath)).toBe(true);
    expect(initial.path).toBe(agentsMdPath);
    expect(initial.content).toContain('# 随身记忆与全局规则 (AGENTS.md)');
    expect(initial.content).toContain('## 关于用户与长期规则 (~30)');
    expect(initial.content).toContain('## 活跃项目与话题 (~50)');
    expect(initial.content).toContain('## 重要提醒 (~20)');
    expect(initial.content).toContain('## 近期上下文 (~50)');
    expect(initial.content).toContain('## 备用 (~50)');
    expect(initial.content).toContain('[2026-11-20|∞]');
    expect(initial.sizeBytes).toBeGreaterThan(0);
    expect(initial.hash).toMatch(/^[0-9a-f]{64}$/);

    // Prompt section embeds all 5 self-maintenance rules + deterministic local date
    const fixedDate = new Date(2026, 10, 20, 14, 30, 0); // 2026-11-20 local
    const nextDate = new Date(2026, 10, 21, 9, 0, 0); // 2026-11-21 local
    const promptWithRules = mgr.buildSystemPromptSection({
      runner: 'claude',
      cwd: projectDir,
      now: fixedDate,
    });
    expect(promptWithRules.text).toContain('随身记忆与全局规则');
    expect(promptWithRules.text).toContain(agentsMdPath);
    expect(promptWithRules.text).toContain('`2026-11-20`');
    expect(promptWithRules.text).toContain('回忆自愈');
    expect(promptWithRules.text).toContain('- [YYYY-MM-DD|⚑]');
    expect(promptWithRules.text).toContain('- [YYYY-MM-DD|∞]');
    expect(promptWithRules.text).toContain('时间绝对化');
    expect(promptWithRules.text).toContain('严禁丢失限定词');
    expect(promptWithRules.text).toContain('PostgreSQL');
    expect(promptWithRules.text).toContain('自述优先与原地更新');
    expect(promptWithRules.text).toContain('< 150');
    expect(promptWithRules.text).toContain('150~200');
    expect(promptWithRules.text).toContain('> 200');
    // effectiveHash depends strictly on global+project file contents, not current date
    const promptNextDay = mgr.buildSystemPromptSection({
      runner: 'claude',
      cwd: projectDir,
      now: nextDate,
    });
    expect(promptNextDay.effectiveHash).toBe(promptWithRules.effectiveHash);

    // `/agents add` formatting helper: auto-prefixes [YYYY-MM-DD] unless already dated,
    // and inserts cleanly under `## 关于用户与长期规则` when present.
    expect(formatAgentsMdRuleEntry('Prefer Rust & TS', fixedDate)).toBe(
      '- [2026-11-20] Prefer Rust & TS',
    );
    expect(formatAgentsMdRuleEntry('- Prefer Rust & TS', fixedDate)).toBe(
      '- [2026-11-20] Prefer Rust & TS',
    );
    expect(formatAgentsMdRuleEntry('[2026-11-18|∞] Always use pnpm', fixedDate)).toBe(
      '- [2026-11-18|∞] Always use pnpm',
    );
    expect(formatAgentsMdRuleEntry('- [2026-11-19|⚑] Key architecture choice', fixedDate)).toBe(
      '- [2026-11-19|⚑] Key architecture choice',
    );
    const insertedIntoTemplate = appendAgentsMdRule(initial.content, 'Always run pnpm test', fixedDate);
    const rulesHeadingPos = insertedIntoTemplate.indexOf('## 关于用户与长期规则 (~30)');
    const insertedLinePos = insertedIntoTemplate.indexOf('- [2026-11-20] Always run pnpm test');
    const projectsHeadingPos = insertedIntoTemplate.indexOf('## 活跃项目与话题 (~50)');
    expect(rulesHeadingPos).toBeGreaterThan(-1);
    expect(insertedLinePos).toBeGreaterThan(rulesHeadingPos);
    expect(insertedLinePos).toBeLessThan(projectsHeadingPos);

    // Atomic write updates hash & content
    const updated = mgr.write('# 随身记忆与全局规则 (AGENTS.md)\n\n- Always use pnpm.\n');
    expect(updated.hash).not.toBe(initial.hash);
    expect(updated.content).toContain('Always use pnpm.');

    // Validation guards: NUL byte & >256KB rejected
    expect(() => mgr.write('bad\0content')).toThrow(/NUL/);
    expect(() => mgr.write('a'.repeat(MAX_AGENTS_MD_WRITE_BYTES + 1))).toThrow(/exceeds maximum/);

    // Project-local <cwd>/AGENTS.md bridge: included for claude/agy/traex, skipped for codex
    fs.writeFileSync(path.join(projectDir, 'AGENTS.md'), '# Project Rule\n- Prefer Vitest.\n');
    const forClaude = mgr.buildSystemPromptSection({ runner: 'claude', cwd: projectDir });
    const forAgy = mgr.buildSystemPromptSection({ runner: 'agy', cwd: projectDir });
    const forTraex = mgr.buildSystemPromptSection({ runner: 'traex', cwd: projectDir });
    const forCodex = mgr.buildSystemPromptSection({ runner: 'codex', cwd: projectDir });

    expect(forClaude.text).toContain('Always use pnpm.');
    expect(forClaude.text).toContain('Prefer Vitest.');
    expect(forAgy.text).toContain('Prefer Vitest.');
    expect(forTraex.text).toContain('Prefer Vitest.');
    expect(forCodex.text).toContain('Always use pnpm.');
    expect(forCodex.text).not.toContain('Prefer Vitest.');

    // Symlink escape outside cwd MUST be ignored!
    const secretFile = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE');
    const symlinkProject = path.join(root, 'symlink-project');
    fs.mkdirSync(symlinkProject, { recursive: true });
    fs.symlinkSync(secretFile, path.join(symlinkProject, 'AGENTS.md'));

    const escaped = mgr.buildSystemPromptSection({ runner: 'claude', cwd: symlinkProject });
    expect(escaped.text).not.toContain('TOP_SECRET_OUTSIDE');
  });

  it('serves GET/PUT /api/agents-md, Web & IM /agents commands, cross-runner injection, mid-session hash update notice, self-edit SSE broadcast, and HTTP interrupt/delete-queued contracts', async () => {
    const dataDir = makeTempDir('ngpa-agents-data-');
    const cwd = makeTempDir('ngpa-agents-cwd-');
    fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# Local Repo\n- Use strict TS.\n');

    const feishuSpy = createSpyIMAdapter('feishu');
    let holdSlowTurn: (() => void) | null = null;

    const mock = createRecordingRegistry({
      onTurn: async (runner, input, signal) => {
        if (input.prompt.includes('[SELF_EDIT_AGENTS]')) {
          const globalPath = path.join(dataDir, 'agents', 'AGENTS.md');
          const cur = fs.readFileSync(globalPath, 'utf-8');
          fs.writeFileSync(globalPath, `${cur.trimEnd()}\n- Agent remembered: always run typecheck.\n`);
          return {
            finalText: 'Saved rule to AGENTS.md.',
            providerSessionId: `${runner}-psid-1`,
            aborted: false,
          };
        }
        if (input.prompt.includes('[HOLD_FOR_HTTP_STOP]')) {
          await new Promise<void>((resolve) => {
            holdSlowTurn = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            finalText: 'stopped',
            providerSessionId: `${runner}-psid-1`,
            aborted: signal.aborted,
          };
        }
        return {
          finalText: `ok(${runner})`,
          providerSessionId: `${runner}-psid-1`,
          aborted: false,
        };
      },
    });

    const daemon = await createDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      defaultCwd: cwd,
      runnerRegistry: mock.registry,
      imGatewayOptions: {
        adapters: { feishu: feishuSpy.adapter },
        outboxPollIntervalMs: 50,
      },
      skipSignals: true,
      skipLockfile: true,
    });
    daemons.push(daemon);

    const { url } = await daemon.start();
    const events: SequencedLiveEvent[] = [];
    const unsubscribe = daemon.bus.subscribe((ev) => events.push(ev));

    try {
      // 1. GET /api/system/status exposes agentsMdPath
      const status = (await (await fetch(`${url}/api/system/status`)).json()) as SystemStatusDto;
      expect(status.agentsMdPath).toBe(path.join(dataDir, 'agents', 'AGENTS.md'));

      // 2. GET /api/agents-md & PUT /api/agents-md (broadcasts SSE agents_md_updated)
      const getRes = (await (await fetch(`${url}/api/agents-md`)).json()) as {
        agentsMd: AgentsMdDto;
      };
      expect(getRes.agentsMd.path).toBe(daemon.config.agentsMdPath);
      expect(getRes.agentsMd.content).toContain('# 随身记忆与全局规则 (AGENTS.md)');
      expect(getRes.agentsMd.content).toContain('## 关于用户与长期规则 (~30)');

      const putRes = await fetch(`${url}/api/agents-md`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: '# 随身记忆与全局规则 (AGENTS.md)\n\n- Rule Alpha: reply in Chinese.\n',
        }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { agentsMd: AgentsMdDto };
      expect(putJson.agentsMd.content).toContain('Rule Alpha');
      expect(
        events.some(
          (e) =>
            e.event.type === 'agents_md_updated' &&
            e.event.agentsMd.hash === putJson.agentsMd.hash,
        ),
      ).toBe(true);

      // 3. Create session -> Turn 1 receives global + project AGENTS.md and addDirs includes agentsDir
      const sessRes = await fetch(`${url}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Rules Test', cwd, runner: 'claude' }),
      });
      const { session } = (await sessRes.json()) as { session: SessionDto };

      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'turn 1' }),
      });
      await waitUntil(() => mock.calls.length === 1 && daemon.coordinator.getActiveTurnCount() === 0);

      expect(mock.calls[0]!.input.addDirs).toContain(daemon.config.agentsDir);
      expect(mock.calls[0]!.input.systemPrompt).toContain('Rule Alpha: reply in Chinese.');
      expect(mock.calls[0]!.input.systemPrompt).toContain('严禁丢失限定词');
      expect(mock.calls[0]!.input.systemPrompt).toContain('Use strict TS.');
      expect(mock.calls[0]!.input.prompt).toBe('turn 1'); // No mid-session notice on Turn 1!

      // 4. Turn 2 with UNCHANGED AGENTS.md -> ZERO mid-session notice (100% prompt-cache hit!)
      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'turn 2 unchanged' }),
      });
      await waitUntil(() => mock.calls.length === 2 && daemon.coordinator.getActiveTurnCount() === 0);
      expect(mock.calls[1]!.input.prompt).toBe('turn 2 unchanged');
      expect(mock.calls[1]!.input.prompt).not.toContain('Persistent AGENTS.md rules');

      // 5. Web `/agents add <rule>` auto-prefixes [YYYY-MM-DD], preserves explicit [YYYY-MM-DD|∞],
      //    broadcasts SSE, and triggers mid-session notice on Turn 3!
      const todayTag = formatLocalDate();
      const webAdd = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '/agents add Rule Beta: prefer concise diffs.' }),
        })
      ).json()) as { action: string; commandReply: string };
      expect(webAdd.action).toBe('command');
      expect(webAdd.commandReply).toContain('Added rule to AGENTS.md');

      const webAddDated = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: '/agents add [2026-11-18|∞] Rule PreDated: keep explicit tag.',
          }),
        })
      ).json()) as { action: string; commandReply: string };
      expect(webAddDated.action).toBe('command');

      const webShow = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '/agents show' }),
        })
      ).json()) as { action: string; commandReply: string };
      expect(webShow.commandReply).toContain(
        `- [${todayTag}] Rule Beta: prefer concise diffs.`,
      );
      expect(webShow.commandReply).toContain(
        '- [2026-11-18|∞] Rule PreDated: keep explicit tag.',
      );
      expect(webShow.commandReply).not.toContain(`[${todayTag}] [2026-11-18|∞]`);

      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'turn 3 after update' }),
      });
      await waitUntil(() => mock.calls.length === 3 && daemon.coordinator.getActiveTurnCount() === 0);
      expect(mock.calls[2]!.input.prompt).toContain('[System notice: Persistent AGENTS.md rules');
      expect(mock.calls[2]!.input.prompt).toContain('Rule Beta: prefer concise diffs.');

      // 6. Turn 4 with no new change -> ZERO mid-session notice again!
      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'turn 4 stable again' }),
      });
      await waitUntil(() => mock.calls.length === 4 && daemon.coordinator.getActiveTurnCount() === 0);
      expect(mock.calls[3]!.input.prompt).toBe('turn 4 stable again');

      // 7. Post-turn self-edit SSE broadcast when agent edits AGENTS.md during a turn!
      const agentsUpdatesBeforeSelfEdit = events.filter(
        (e) => e.event.type === 'agents_md_updated',
      ).length;
      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '[SELF_EDIT_AGENTS] remember to run typecheck' }),
      });
      await waitUntil(() => mock.calls.length === 5 && daemon.coordinator.getActiveTurnCount() === 0);
      const agentsUpdatesAfterSelfEdit = events.filter(
        (e) => e.event.type === 'agents_md_updated',
      );
      expect(agentsUpdatesAfterSelfEdit.length).toBe(agentsUpdatesBeforeSelfEdit + 1);
      expect(
        (
          agentsUpdatesAfterSelfEdit.at(-1)!.event as Extract<
            SequencedLiveEvent['event'],
            { type: 'agents_md_updated' }
          >
        ).agentsMd.content,
      ).toContain('Agent remembered: always run typecheck.');

      // 8. IM `/agents add` & `/agents show` via real IMGateway wired in main.ts!
      await feishuSpy.emit({
        kind: 'message',
        channel: 'feishu',
        chatId: 'oc_agents_test',
        chatType: 'dm',
        externalMessageId: 'fs_ag_1',
        text: '/agents add Rule Gamma from Feishu',
        timestampMs: Date.now(),
      });
      await waitUntil(() => feishuSpy.sentTexts.length >= 1);
      expect(feishuSpy.sentTexts.at(-1)?.text).toContain('Added rule to AGENTS.md');
      expect(daemon.agentsMd.read().content).toContain(
        `- [${todayTag}] Rule Gamma from Feishu`,
      );

      // 9. Web `/agents clear` resets AGENTS.md cleanly
      const webClear = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: '/agents clear' }),
        })
      ).json()) as { action: string; commandReply: string };
      expect(webClear.action).toBe('command');
      expect(daemon.agentsMd.read().content).not.toContain('Rule Gamma');

      // 10. HTTP `DELETE /api/sessions/:id/messages/:msgId` & `POST /api/sessions/:id/interrupt` rich contract
      await fetch(`${url}/api/sessions/${session.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: '[HOLD_FOR_HTTP_STOP]' }),
      });
      await waitUntil(() => holdSlowTurn !== null);

      const q1Res = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'queued item A', mode: 'queue' }),
        })
      ).json()) as { action: string; message: MessageDto };
      const q2Res = (await (
        await fetch(`${url}/api/sessions/${session.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: 'queued item B', mode: 'queue' }),
        })
      ).json()) as { action: string; message: MessageDto };
      expect(q1Res.action).toBe('queued');
      expect(q2Res.action).toBe('queued');

      // Delete q1 (200), re-delete q1 (409 not queued), delete missing (404)
      const delOk = await fetch(
        `${url}/api/sessions/${session.id}/messages/${encodeURIComponent(q1Res.message.id)}`,
        { method: 'DELETE' },
      );
      expect(delOk.status).toBe(200);
      const delOkJson = (await delOk.json()) as { ok: true; message: MessageDto };
      expect(delOkJson.message.status).toBe('interrupted');

      const delAgain = await fetch(
        `${url}/api/sessions/${session.id}/messages/${encodeURIComponent(q1Res.message.id)}`,
        { method: 'DELETE' },
      );
      expect(delAgain.status).toBe(409);

      const delMissing = await fetch(
        `${url}/api/sessions/${session.id}/messages/nonexistent_msg`,
        { method: 'DELETE' },
      );
      expect(delMissing.status).toBe(404);

      // POST /api/sessions/:id/interrupt stops active turn + cancels remaining queued item B + returns settled session & activeTurn: null
      const intRes = await fetch(`${url}/api/sessions/${session.id}/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cancelQueued: true }),
      });
      expect(intRes.status).toBe(200);
      const intJson = (await intRes.json()) as {
        ok: true;
        interrupted: boolean;
        cancelledQueuedCount: number;
        session: SessionDto;
        activeTurn: ActiveTurnSnapshot | null;
      };
      expect(intJson.ok).toBe(true);
      expect(intJson.interrupted).toBe(true);
      expect(intJson.cancelledQueuedCount).toBe(1);
      expect(intJson.session.isRunning).toBe(false);
      expect(intJson.activeTurn).toBeNull();
    } finally {
      unsubscribe();
    }
  });
});
