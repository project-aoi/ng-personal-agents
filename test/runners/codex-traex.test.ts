import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StreamEvent } from '../../src/shared/protocol.js';
import type { PendingRollback, TurnResult } from '../../src/server/runners/types.js';
import { CodexRunner, parseCodexModelsCacheFiles } from '../../src/server/runners/codex.js';
import {
  TraexRunner,
  normalizeTraexCliModels,
  readTraexAuthContext,
  readTraexCachedModels,
  resolveTraexModelSelection,
} from '../../src/server/runners/traex.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_APP_SERVER = path.join(__dirname, 'fixtures', 'mock-app-server.mjs');

async function collectTurn(
  gen: AsyncGenerator<StreamEvent, TurnResult, void>,
  onEvent?: (event: StreamEvent) => Promise<void> | void,
): Promise<{ events: StreamEvent[]; result: TurnResult }> {
  const events: StreamEvent[] = [];
  while (true) {
    const next = await gen.next();
    if (next.done) return { events, result: next.value };
    events.push(next.value);
    if (onEvent) await onEvent(next.value);
  }
}

function readRpcLog(recordFile: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('CodexRunner & AppServerHandle (mock app-server)', () => {
  let tmpDir: string;
  let recordFile: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-codex-test-'));
    recordFile = path.join(tmpDir, 'rpc.jsonl');
    prevEnv = {
      MOCK_APP_SERVER_MODE: process.env.MOCK_APP_SERVER_MODE,
      MOCK_APP_SERVER_RECORD_FILE: process.env.MOCK_APP_SERVER_RECORD_FILE,
      MOCK_CODEX_LOGGED_OUT: process.env.MOCK_CODEX_LOGGED_OUT,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    process.env.MOCK_APP_SERVER_MODE = 'codex';
    process.env.MOCK_APP_SERVER_RECORD_FILE = recordFile;
    delete process.env.MOCK_CODEX_LOGGED_OUT;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('does not reserve rollback on a fresh candidate, and waits out a late interrupt before warm revert', async () => {
    const runner = new CodexRunner({ runtimeDir: tmpDir, commandOverrides: { codex: MOCK_APP_SERVER } });
    const handle = runner.createHandle('sess');
    const input = { cwd: tmpDir, addDirs: [], env: {} };
    const records: PendingRollback[] = [];
    const isolated = { ...input, isolated: true, setPendingRollback: (pending: PendingRollback) => records.push(pending) };
    try {
      const { result: abandoned } = await collectTurn(handle.runTurn({
        ...isolated, prompt: '[COMMENTARY_ONLY]',
      }, new AbortController().signal));
      expect(abandoned.providerSessionId).toBeTruthy();
      expect(records).toEqual([]);

      const { result: main } = await collectTurn(handle.runTurn({
        ...input, prompt: 'Main turn after the abandoned fresh candidate',
      }, new AbortController().signal));
      expect(main.providerSessionId).not.toBe(abandoned.providerSessionId);
      const controller = new AbortController();
      const { result: completed } = await collectTurn(handle.runTurn({
        ...isolated, providerSessionId: main.providerSessionId, prompt: '[LATE_INTERRUPT_ERROR]',
      }, controller.signal), (event) => {
        if (event.type === 'tool_start') controller.abort();
      });
      expect(completed.aborted).toBe(true);
      expect(records).toHaveLength(1);
      // The fixture first sends a terminal notification, then rejects the interrupt.
      // Generator completion must not let the coordinator issue revert in between.
      expect(readRpcLog(recordFile).some((entry) => entry.kind === 'late_interrupt_rejection')).toBe(true);
      await handle.rollbackIsolatedTurn!(records[0]!, input);
      const { result: followup } = await collectTurn(handle.runTurn({
        ...input, providerSessionId: main.providerSessionId, prompt: 'Follow-up',
      }, new AbortController().signal));
      expect(followup.providerSessionId).toBe(main.providerSessionId);
      expect(readRpcLog(recordFile).filter((entry) => entry.kind === 'spawn')).toHaveLength(1);
    } finally { await handle.dispose(); }
  });

  it('records the native turn, reverts the same warm thread after interrupt and resumes before cold recovery', async () => {
    const runner = new CodexRunner({ runtimeDir: tmpDir, commandOverrides: { codex: MOCK_APP_SERVER } });
    const input = { cwd: tmpDir, addDirs: [], systemPrompt: 'static', env: {} };
    const warm = runner.createHandle('sess');
    const stopped = new AbortController();
    let pending!: PendingRollback;
    let records = 0;
    try {
      const { result: base } = await collectTurn(warm.runTurn({ ...input, prompt: 'Baseline' }, stopped.signal));
      const { result: candidate } = await collectTurn(warm.runTurn({
        ...input, providerSessionId: base.providerSessionId, prompt: '[WAIT_INTERRUPT]', isolated: true,
        setPendingRollback(value) { pending = value; records++; },
      }, stopped.signal), (event) => {
        if (event.type !== 'tool_start') return;
        expect(pending).toMatchObject({ runner: 'codex', threadId: base.providerSessionId, beforeTurnId: 'turn-2' });
        stopped.abort();
      });
      expect(candidate.aborted).toBe(true);
      expect(records).toBe(1);
      await warm.rollbackIsolatedTurn!(pending, input);
      const { result: empty } = await collectTurn(warm.runTurn({
        ...input, providerSessionId: base.providerSessionId, prompt: '[COMMENTARY_ONLY]', isolated: true,
        setPendingRollback(value) { pending = value; },
      }, new AbortController().signal));
      expect(empty.finalText).toBe('');
    } finally { await warm.dispose(); }

    const cold = runner.createHandle('sess');
    try {
      await cold.rollbackIsolatedTurn!(pending, input);
      if (pending.runner !== 'codex') throw new Error('expected Codex rollback');
      await cold.rollbackIsolatedTurn!({ ...pending, beforeTurnId: 'unsupported' }, input);
      await cold.rollbackIsolatedTurn!({ ...pending, beforeTurnId: 'method-not-found' }, input);
      await expect(cold.rollbackIsolatedTurn!({ ...pending, beforeTurnId: 'temporarily-busy' }, input))
        .rejects.toThrow('thread writer lock is busy');
      // An expired thread is already gone; nothing to revert, and the next turn is free to rebuild.
      await cold.rollbackIsolatedTurn!({ ...pending, threadId: 'missing-thread-id' }, input);
      const rpc = readRpcLog(recordFile).filter((entry) => entry.kind === 'rpc_in')
        .map((entry) => entry.msg as { method: string; params: Record<string, unknown> });
      expect(rpc.filter((entry) => entry.method === 'thread/revert').map((entry) => entry.params)).toEqual([
        { threadId: pending.threadId, beforeTurnId: 'turn-2' },
        { threadId: pending.threadId, beforeTurnId: 'turn-3' },
        { threadId: pending.threadId, beforeTurnId: 'unsupported' },
        { threadId: pending.threadId, beforeTurnId: 'method-not-found' },
        { threadId: pending.threadId, beforeTurnId: 'temporarily-busy' },
      ]);
      expect(rpc.map((entry) => entry.method)).toContain('turn/interrupt');
      const threadId = pending.threadId;
      const index = rpc.findIndex((entry) => entry.method === 'thread/resume' && entry.params.threadId === threadId);
      expect(rpc[index + 1]?.method).toBe('thread/revert');
      expect(rpc.at(-1)).toMatchObject({ method: 'thread/resume', params: { threadId: 'missing-thread-id' } });
    } finally { await cold.dispose(); }
  });

  it('writes static codex-instructions.md, deduplicates delta+completed text, auto-declines server approvals, and supports turn/steer with clientUserMessageId', async () => {
    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('codex-sess-1');

    try {
      let steered = false;
      const { events, result } = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Run test [ASK_APPROVAL] [WAIT_STEER] [RETRY_THEN_OK]',
            systemPrompt: 'Static codex transcript hint',
            cwd: tmpDir,
            addDirs: [],
            model: 'gpt-6.1-terra',
            effort: 'high',
            attachments: [
              {
                id: 'img1',
                name: 'ui.png',
                path: path.join(tmpDir, 'ui.png'),
                url: '/api/attachments/ui.png',
                mimeType: 'image/png',
                sizeBytes: 100,
                isImage: true,
              },
            ],
          },
          new AbortController().signal,
        ),
        async (event) => {
          if (!steered && event.type === 'tool_start') {
            steered = true;
            const res = await handle.steer!('Focus on auth module');
            expect(res).toEqual({ accepted: true });
          }
        },
      );

      expect(steered).toBe(true);
      expect(result.aborted).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.providerSessionId).toMatch(/^codex-thread-1-/);
      // Must NOT duplicate text between item/agentMessage/delta and item/completed!
      expect(result.finalText).toBe('Reply (codex) with steer: Focus on auth module');
      const streamedText = events
        .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.text)
        .join('');
      expect(streamedText).toBe(result.finalText);

      // Must prefer `.last` usage (200/30/50/12), NOT cumulative `.total` (9999)
      expect(result.usage).toEqual({
        inputTokens: 200,
        outputTokens: 30,
        cacheReadTokens: 50,
        cacheCreationTokens: 0,
        thinkingTokens: 12,
      });

      // Retry status surfaced cleanly
      expect(events.some((e) => e.type === 'status' && e.phase === 'retrying' && e.willRetry)).toBe(true);

      // Verify persistent instructions file written
      const instrFile = path.join(tmpDir, 'codex-instructions.md');
      expect(fs.readFileSync(instrFile, 'utf8')).toBe('Static codex transcript hint');

      // Inspect recorded JSON-RPC traffic
      const logs = readRpcLog(recordFile);
      const rpcMsgs = logs
        .filter((l) => l.kind === 'rpc_in')
        .map((l) => l.msg as { method?: string; params?: Record<string, unknown> });

      const threadStart = rpcMsgs.find((m) => m.method === 'thread/start');
      expect(threadStart?.params?.config).toMatchObject({
        model_instructions_file: instrFile,
        model_reasoning_effort: 'high',
        web_search_mode: 'live',
      });
      expect(threadStart?.params?.developerInstructions).toBeUndefined();

      const turnStart = rpcMsgs.find((m) => m.method === 'turn/start');
      expect(turnStart?.params?.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'localImage', path: path.join(tmpDir, 'ui.png') }),
        ]),
      );

      const steerReq = rpcMsgs.find((m) => m.method === 'turn/steer');
      expect(typeof steerReq?.params?.clientUserMessageId).toBe('string');

      // Auto-declined approval & elicitation requests
      const approvalReply = logs.find((l) => l.kind === 'approval_reply') as
        | { decision?: { result?: { decision?: string } } }
        | undefined;
      expect(approvalReply?.decision?.result).toEqual({ decision: 'decline' });
      const elicitationReply = logs.find((l) => l.kind === 'elicitation_reply') as
        | { elicitation?: { result?: { action?: string } } }
        | undefined;
      expect(elicitationReply?.elicitation?.result).toMatchObject({ action: 'decline' });

      // Warm handle stays alive after turn and reuses same process on turn 2
      expect(handle.isAlive?.()).toBe(true);
      const turn2 = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Follow-up turn',
            providerSessionId: result.providerSessionId,
            cwd: tmpDir,
            addDirs: [],
          },
          new AbortController().signal,
        ),
      );
      expect(turn2.result.providerSessionId).toBe(result.providerSessionId);
      const spawns = readRpcLog(recordFile).filter((l) => l.kind === 'spawn');
      expect(spawns).toHaveLength(1);
    } finally {
      await runner.disposeAll();
    }
  });

  it('auto-respawns after idle crash and resumes thread, and invalidates warm handle when cwd changes', async () => {
    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('codex-crash');
    const cwd2 = path.join(tmpDir, 'other-dir');
    fs.mkdirSync(cwd2, { recursive: true });

    try {
      const t1 = await collectTurn(
        handle.runTurn(
          { prompt: 'Turn 1 [CRASH_AFTER_TURN]', cwd: tmpDir, addDirs: [] },
          new AbortController().signal,
        ),
      );
      const thread1 = t1.result.providerSessionId;
      expect(thread1).toBeTruthy();

      // Wait for mock crash
      await new Promise((r) => setTimeout(r, 80));
      expect(handle.isAlive?.()).toBe(false);

      // Turn 2 transparently respawns and calls thread/resume
      const t2 = await collectTurn(
        handle.runTurn(
          { prompt: 'Turn 2 after crash', providerSessionId: thread1, cwd: tmpDir, addDirs: [] },
          new AbortController().signal,
        ),
      );
      expect(t2.result.error).toBeUndefined();
      expect(t2.result.providerSessionId).toBe(thread1);

      // Changing cwd invalidates warm handle and respawns fresh process
      const t3 = await collectTurn(
        handle.runTurn(
          { prompt: 'Turn 3 in new cwd', cwd: cwd2, addDirs: [] },
          new AbortController().signal,
        ),
      );
      expect(t3.result.error).toBeUndefined();
      expect(handle.fingerprint.cwd).toBe(cwd2);

      const spawns = readRpcLog(recordFile).filter((l) => l.kind === 'spawn');
      expect(spawns).toHaveLength(3);
    } finally {
      await runner.disposeAll();
    }
  });

  it('supports graceful turn/interrupt and escalates to process kill when turn/interrupt hangs', async () => {
    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
    });

    // 1. Graceful turn/interrupt keeps warm handle alive
    const h1 = runner.createHandle('codex-int');
    const ac1 = new AbortController();
    const r1 = await collectTurn(
      h1.runTurn({ prompt: '[WAIT_INTERRUPT]', cwd: tmpDir, addDirs: [] }, ac1.signal),
      (event) => {
        if (event.type === 'tool_start') ac1.abort();
      },
    );
    expect(r1.result.aborted).toBe(true);
    expect(h1.isAlive?.()).toBe(true);
    await h1.dispose();

    // 2. Wedged turn/interrupt escalates after timeout and kills process cleanly
    const { AppServerHandle } = await import('../../src/server/runners/app-server.js');
    const h2 = new AppServerHandle(
      {
        runnerId: 'codex',
        label: 'Codex',
        command: MOCK_APP_SERVER,
        serviceName: 'test',
        instructionsMode: 'model_instructions_file',
        includeWebSearchMode: true,
        mcpServersMode: 'default',
        includeSteerClientUserMessageId: true,
        interruptTimeoutMs: 250,
      },
      () => {},
    );
    const ac2 = new AbortController();
    const r2 = await collectTurn(
      h2.runTurn({ prompt: '[HANG_INTERRUPT]', cwd: tmpDir, addDirs: [] }, ac2.signal),
      (event) => {
        if (event.type === 'tool_start') ac2.abort();
      },
    );
    expect(r2.result.aborted).toBe(true);
    expect(h2.isAlive?.()).toBe(false);
  });

  it('reaps idle warm app-server after idleTimeoutMs and parses models_cache.json', async () => {
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          { slug: 'hidden-m', display_name: 'Hidden', visibility: 'hide', priority: 0 },
          {
            slug: 'gpt-6.2-sol',
            display_name: 'GPT-6.2-Sol',
            visibility: 'list',
            priority: 1,
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'ultra' }],
          },
          { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini', visibility: 'list', priority: 5 },
        ],
      }),
    );
    process.env.CODEX_HOME = codexHome;

    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
      idleTimeoutMs: 120,
    });

    const models = await runner.listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-5.4-mini']);
    expect(models[0]?.supportedEfforts).toEqual(['low', 'xhigh', 'ultra']);

    const handle = runner.createHandle('codex-idle');
    await collectTurn(
      handle.runTurn({ prompt: 'Quick hello', cwd: tmpDir, addDirs: [] }, new AbortController().signal),
    );
    expect(handle.isAlive?.()).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(handle.isAlive?.()).toBe(false);

    // Direct cache parser check
    expect(parseCodexModelsCacheFiles([path.join(codexHome, 'models_cache.json')])).toHaveLength(2);
  });

  it('waits for turn/started before sending singleflight turn/interrupt so warm app-server survives pre-turn/started aborts', async () => {
    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('codex-pre-started');

    try {
      const ac = new AbortController();
      let triggered = false;
      const { events, result } = await collectTurn(
        handle.runTurn(
          { prompt: '[DELAY_TURN_STARTED]', cwd: tmpDir, addDirs: [] },
          ac.signal,
        ),
        (event) => {
          if (!triggered && event.type === 'init') {
            triggered = true;
            // Fire abort right after `init` (which is BEFORE `turn/started` arrives 120ms later!)
            setTimeout(() => {
              ac.abort();
              void handle.abort();
            }, 25);
          }
        },
      );

      expect(triggered).toBe(true);
      expect(result.aborted).toBe(true);
      expect(result.error).toBeUndefined();
      // Warm process MUST stay alive instead of getting killed by `-32600 expected active turn id`!
      expect(handle.isAlive?.()).toBe(true);

      const rpcMsgs = readRpcLog(recordFile)
        .filter((l) => l.kind === 'rpc_in')
        .map((l) => l.msg as { method?: string });
      expect(rpcMsgs.filter((m) => m.method === 'turn/interrupt')).toHaveLength(1);
      // Any open tool that started before interrupt gets closed cleanly
      const starts = events.filter((e) => e.type === 'tool_start').map((e) => e.toolUseId);
      const ends = events.filter((e) => e.type === 'tool_end').map((e) => e.toolUseId);
      for (const id of starts) {
        expect(ends).toContain(id);
      }
    } finally {
      await runner.disposeAll();
    }
  });

  it('synthesizes tool_end for open tools on turn/completed, drains stale notifications before next turn, and refreshes dynamic systemPrompt on warm handles', async () => {
    const runner = new CodexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { codex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('codex-tools-prompt');

    try {
      // Turn 1: completes while cmd-unclosed is still running, then emits a delayed item/completed 25ms later
      const t1 = await collectTurn(
        handle.runTurn(
          {
            prompt: '[EARLY_COMPLETE_OPEN_TOOL]',
            systemPrompt: 'Rules version 1',
            cwd: tmpDir,
            addDirs: [],
          },
          new AbortController().signal,
        ),
      );
      expect(t1.result.error).toBeUndefined();
      expect(t1.result.finalText).toBe('Early complete text');
      expect(
        t1.events.some((e) => e.type === 'tool_start' && e.toolUseId === 'cmd-unclosed'),
      ).toBe(true);
      expect(
        t1.events.some((e) => e.type === 'tool_end' && e.toolUseId === 'cmd-unclosed'),
      ).toBe(true);

      // Let delayed item/completed arrive into the idle handle's notification queue
      await new Promise((r) => setTimeout(r, 60));

      // Turn 2: updated systemPrompt on SAME warm handle -> updates instructionsFile + thread/resume, drains stale notifications, stays warm (spawns === 1)
      const t2 = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Follow-up turn',
            systemPrompt: 'Rules version 2 (updated AGENTS.md)',
            providerSessionId: t1.result.providerSessionId,
            cwd: tmpDir,
            addDirs: [],
          },
          new AbortController().signal,
        ),
      );
      expect(t2.result.error).toBeUndefined();
      expect(
        t2.events.some((e) => e.type === 'tool_end' && e.toolUseId === 'cmd-unclosed'),
      ).toBe(false);

      const instrFile = path.join(tmpDir, 'codex-instructions.md');
      expect(fs.readFileSync(instrFile, 'utf8')).toBe('Rules version 2 (updated AGENTS.md)');

      const logs = readRpcLog(recordFile);
      expect(logs.filter((l) => l.kind === 'spawn')).toHaveLength(1);
      const rpcMsgs = logs
        .filter((l) => l.kind === 'rpc_in')
        .map((l) => l.msg as { method?: string; params?: Record<string, unknown> });
      expect(rpcMsgs.filter((m) => m.method === 'thread/resume')).toHaveLength(1);
    } finally {
      await runner.disposeAll();
    }
  });
});

describe('TraexRunner (100% happyclaw fidelity via mock app-server & fixtures)', () => {
  let tmpDir: string;
  let traeHome: string;
  let recordFile: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-traex-test-'));
    traeHome = path.join(tmpDir, 'trae-home');
    recordFile = path.join(tmpDir, 'traex-rpc.jsonl');
    fs.mkdirSync(path.join(traeHome, 'cli'), { recursive: true });
    fs.mkdirSync(path.join(traeHome, 'model-provider', 'seed'), { recursive: true });

    fs.writeFileSync(
      path.join(traeHome, 'cli', 'auth.json'),
      JSON.stringify({
        auth_mode: 'trae',
        OPENAI_API_KEY: null,
        trae: { user_id: 'user-1234567890' },
      }),
    );

    fs.writeFileSync(
      path.join(traeHome, 'cli', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'c_seed_2_1',
            display_name: 'Seed 2.1',
            visibility: 'list',
            priority: 1,
            supported_reasoning_levels: [{ effort: 'low' }],
          },
          {
            slug: 'GPT-5.6-Sol',
            display_name: 'GPT-5.6-Sol',
            visibility: 'list',
            priority: 2,
            model_provider_id: 'trae',
          },
          {
            slug: 'gpt-5.6-sol',
            display_name: 'gpt-5.6-sol',
            visibility: 'list',
            priority: 3,
            model_provider_id: 'openai',
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(traeHome, 'model-provider', 'seed', 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'c_seed_2_1',
            display_name: 'Seed 2.1 Provider',
            visibility: 'list',
            priority: 9,
            supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'xhigh' }],
            business_metadata: {
              variants: {
                standard_key: 'standard',
                standard_context_window: 196_608,
                max_key: 'max',
                max_context_window: 1_000_000,
              },
            },
          },
        ],
      }),
    );

    prevEnv = {
      MOCK_APP_SERVER_MODE: process.env.MOCK_APP_SERVER_MODE,
      MOCK_APP_SERVER_RECORD_FILE: process.env.MOCK_APP_SERVER_RECORD_FILE,
      TRAE_HOME: process.env.TRAE_HOME,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      TRAEX_COMMAND: process.env.TRAEX_COMMAND,
    };
    process.env.MOCK_APP_SERVER_MODE = 'traex';
    process.env.MOCK_APP_SERVER_RECORD_FILE = recordFile;
    process.env.TRAE_HOME = traeHome;
    delete process.env.OPENAI_API_KEY;
    delete process.env.TRAEX_COMMAND;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces all 6 TraeX app-server deltas vs Codex (developerInstructions, no web_search_mode, no mcp_servers, no clientUserMessageId on steer, modelProvider, model_backend_variant)', async () => {
    const runner = new TraexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { traex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('traex-sess-1');

    try {
      let steered = false;
      const { result } = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Hello TraeX [WAIT_STEER] [NO_DELTA]',
            systemPrompt: 'Static TraeX developer instructions',
            cwd: tmpDir,
            addDirs: [],
            model: 'c_seed_2_1',
            modelProvider: 'seed',
            effort: 'xhigh',
            backendVariant: 'max',
          },
          new AbortController().signal,
        ),
        async (event) => {
          if (!steered && event.type === 'tool_start') {
            steered = true;
            // Mock server explicitly REJECTS if clientUserMessageId is present!
            const steerRes = await handle.steer!('补充说明');
            expect(steerRes).toEqual({ accepted: true });
          }
        },
      );

      expect(steered).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.finalText).toBe('Reply (traex) with steer: 补充说明');

      const rpcMsgs = readRpcLog(recordFile)
        .filter((l) => l.kind === 'rpc_in')
        .map((l) => l.msg as { method?: string; params?: Record<string, unknown> });

      const threadStart = rpcMsgs.find((m) => m.method === 'thread/start');
      // Delta 1: top-level developerInstructions, NO config.model_instructions_file
      expect(threadStart?.params?.developerInstructions).toBe(
        'Static TraeX developer instructions',
      );
      const threadConfig = (threadStart?.params?.config ?? {}) as Record<string, unknown>;
      expect(threadConfig.model_instructions_file).toBeUndefined();
      // Delta 2: NO web_search_mode
      expect(threadConfig.web_search_mode).toBeUndefined();
      // Delta 3: NO mcp_servers
      expect(threadConfig.mcp_servers).toBeUndefined();
      // Delta 5 & 6: modelProvider + model_backend_variant
      expect(threadStart?.params?.modelProvider).toBe('seed');
      expect(threadConfig.model_backend_variant).toBe('max');
      expect(threadConfig.model_reasoning_effort).toBe('xhigh');

      const turnStart = rpcMsgs.find((m) => m.method === 'turn/start');
      expect(turnStart?.params?.modelProvider).toBe('seed');
      expect(turnStart?.params?.effort).toBe('xhigh');

      // Delta 4: turn/steer MUST NOT include clientUserMessageId
      const steerReq = rpcMsgs.find((m) => m.method === 'turn/steer');
      expect(steerReq?.params).toBeDefined();
      expect('clientUserMessageId' in (steerReq?.params ?? {})).toBe(false);
    } finally {
      await runner.disposeAll();
    }
  });

  it('classifies TraeX bespoke context-overflow error and session_resume_failed as recoverable', async () => {
    const runner = new TraexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { traex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('traex-errors');

    try {
      const overflow = await collectTurn(
        handle.runTurn(
          { prompt: '[TRAEX_OVERFLOW]', cwd: tmpDir, addDirs: [] },
          new AbortController().signal,
        ),
      );
      expect(overflow.result.error).toMatchObject({
        code: 'context_overflow',
        recoverable: true,
      });

      const resumeFail = await collectTurn(
        handle.runTurn(
          {
            prompt: 'continue',
            providerSessionId: 'missing-thread-id',
            cwd: tmpDir,
            addDirs: [],
          },
          new AbortController().signal,
        ),
      );
      expect(resumeFail.result.error).toMatchObject({
        code: 'session_resume_failed',
        recoverable: true,
      });
    } finally {
      await runner.disposeAll();
    }
  });

  it('reads multi-provider TRAE_HOME cache, enriches `traex models --json`, probes auth.json, and repairs legacy openai->trae selection', async () => {
    // 1. Multi-provider cache merging with strength precedence (model-provider/seed beats default trae)
    const cached = readTraexCachedModels({ TRAE_HOME: traeHome });
    const seedModel = cached.find((m) => m.id === 'c_seed_2_1');
    expect(seedModel).toEqual({
      id: 'c_seed_2_1',
      label: 'Seed 2.1',
      modelProvider: 'seed',
      supportedEfforts: ['medium', 'xhigh'],
      backendVariants: [
        { id: 'standard', label: 'Standard', contextWindow: 196_608 },
        { id: 'max', label: 'Max', contextWindow: 1_000_000 },
      ],
    });

    // 2. Live CLI `traex models --json` enriched with cached efforts & backendVariants
    const runner = new TraexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { traex: MOCK_APP_SERVER },
    });
    const models = await runner.listModels({ force: true });
    const enrichedSeed = models.find((m) => m.id === 'c_seed_2_1');
    expect(enrichedSeed).toMatchObject({
      id: 'c_seed_2_1',
      label: 'Seed 2.1',
      modelProvider: 'seed',
      supportedEfforts: ['medium', 'xhigh'],
      backendVariants: [
        { id: 'standard', label: 'Standard', contextWindow: 196_608 },
        { id: 'max', label: 'Max', contextWindow: 1_000_000 },
      ],
    });

    // 3. Health check reads $TRAE_HOME/cli/auth.json
    const health = await runner.checkHealth({ force: true });
    expect(health.available).toBe(true);
    expect(health.authenticated).toBe(true);
    expect(health.version).toContain('traex-cli');
    expect(health.authSummary).toContain('mode:trae');
    expect(health.authSummary).toContain('user:user...7890');

    // 4. Legacy selection disambiguation: gpt-5.6-sol (openai) -> GPT-5.6-Sol (trae) + dropProviderSession: true
    const repaired = await runner.resolveModelSelection({
      model: 'gpt-5.6-sol',
      providerSessionId: 'old-openai-thread',
    });
    expect(repaired).toEqual({
      model: 'GPT-5.6-Sol',
      modelProvider: 'trae',
      dropProviderSession: true,
    });

    // Negative cases for resolveTraexModelSelection (parity with happyclaw/src/traex-model-selection.test.ts)
    const sampleModels = [
      { id: 'gpt-5.6-sol', label: 'gpt-5.6-sol', modelProvider: 'openai' },
      { id: 'GPT-5.6-Sol', label: 'GPT-5.6-Sol', modelProvider: 'trae' },
    ];
    expect(
      resolveTraexModelSelection('gpt-5.6-sol', sampleModels, {
        authMode: 'trae',
        hasOpenAiApiKey: true,
      }),
    ).toEqual({
      model: 'gpt-5.6-sol',
      modelProvider: 'openai',
      correctedLegacySelection: false,
    });
    expect(
      resolveTraexModelSelection(
        'gpt-5.6-sol',
        [...sampleModels, { id: 'Gpt-5.6-Sol', label: 'Gpt-5.6-Sol', modelProvider: 'trae' }],
        { authMode: 'trae', hasOpenAiApiKey: false },
      ).correctedLegacySelection,
    ).toBe(false);

    // normalizeTraexCliModels deduplication & filtering
    const normalized = normalizeTraexCliModels(
      JSON.stringify([
        { name: 'Doubao-Seed-2.1-Pro', provider: 'trae', description: '184K' },
        { name: 'Doubao-Seed-2.1-Pro', description: 'dup' },
        { name: 'c_gpt_5_4', real_name: 'GPT-5.4' },
        { name: '' },
        null,
      ]),
    );
    expect(normalized).toEqual([
      {
        id: 'Doubao-Seed-2.1-Pro',
        label: 'Doubao-Seed-2.1-Pro',
        description: '184K',
        modelProvider: 'trae',
      },
      { id: 'c_gpt_5_4', label: 'GPT-5.4' },
    ]);

    // readTraexAuthContext direct check
    expect(readTraexAuthContext(path.join(traeHome, 'cli', 'auth.json'), {})).toEqual({
      authMode: 'trae',
      hasOpenAiApiKey: false,
      userId: 'user-1234567890',
    });
  });

  it('refreshes TraeX developerInstructions via thread/resume when systemPrompt changes on warm handle', async () => {
    const runner = new TraexRunner({
      runtimeDir: tmpDir,
      commandOverrides: { traex: MOCK_APP_SERVER },
    });
    const handle = runner.createHandle('traex-prompt-refresh');

    try {
      const t1 = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Turn 1 [NO_DELTA]',
            systemPrompt: 'TraeX rules v1',
            cwd: tmpDir,
            addDirs: [],
            model: 'c_seed_2_1',
            modelProvider: 'seed',
          },
          new AbortController().signal,
        ),
      );
      expect(t1.result.error).toBeUndefined();

      const t2 = await collectTurn(
        handle.runTurn(
          {
            prompt: 'Turn 2 [NO_DELTA]',
            systemPrompt: 'TraeX rules v2',
            providerSessionId: t1.result.providerSessionId,
            cwd: tmpDir,
            addDirs: [],
            model: 'c_seed_2_1',
            modelProvider: 'seed',
          },
          new AbortController().signal,
        ),
      );
      expect(t2.result.error).toBeUndefined();

      const logs = readRpcLog(recordFile);
      expect(logs.filter((l) => l.kind === 'spawn')).toHaveLength(1);
      const resumes = logs
        .filter((l) => l.kind === 'rpc_in')
        .map((l) => l.msg as { method?: string; params?: Record<string, unknown> })
        .filter((m) => m.method === 'thread/resume');
      expect(resumes).toHaveLength(1);
      expect(resumes[0]?.params?.developerInstructions).toBe('TraeX rules v2');
    } finally {
      await runner.disposeAll();
    }
  });
});
