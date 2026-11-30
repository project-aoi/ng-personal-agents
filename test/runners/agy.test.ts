import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AttachmentMeta, StreamEvent } from '../../src/shared/protocol.js';
import type { PendingRollback, TurnResult } from '../../src/server/runners/types.js';
import {
  AgyCliRunner,
  extractBridgedSchedule,
  modelHasEffortSuffix,
  parseAgyModelsOutput,
  readAgyHeldBackReply,
} from '../../src/server/runners/agy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGY = path.join(__dirname, 'fixtures', 'mock-agy.mjs');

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

function readRecords(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('AgyCliRunner (mock CLI)', () => {
  let tmpDir: string;
  let recordFile: string;
  let stallCounterFile: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-agy-test-'));
    recordFile = path.join(tmpDir, 'agy-records.jsonl');
    stallCounterFile = path.join(tmpDir, 'stall-count.txt');
    prevEnv = {
      MOCK_AGY_RECORD_FILE: process.env.MOCK_AGY_RECORD_FILE,
      MOCK_AGY_STALL_COUNTER: process.env.MOCK_AGY_STALL_COUNTER,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      HOME: process.env.HOME,
    };
    process.env.MOCK_AGY_RECORD_FILE = recordFile;
    process.env.MOCK_AGY_STALL_COUNTER = stallCounterFile;
    process.env.GEMINI_API_KEY = 'test-gemini-key';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('restores one conversation from a read-only WAL-consistent snapshot without touching other sessions', async () => {
    process.env.HOME = tmpDir;
    const base = path.join(tmpDir, '.gemini', 'antigravity-cli');
    const conversations = path.join(base, 'conversations');
    const brain = path.join(base, 'brain', 'agy-conv-001');
    const database = path.join(conversations, 'agy-conv-001.db');
    fs.mkdirSync(conversations, { recursive: true });
    fs.mkdirSync(brain, { recursive: true });
    fs.writeFileSync(path.join(brain, 'context'), 'baseline brain');
    fs.writeFileSync(path.join(conversations, 'other.db'), 'other session');
    fs.writeFileSync(path.join(base, 'conversation_summaries.db'), 'shared index');
    const db = new DatabaseSync(database);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE history(text); INSERT INTO history VALUES ('baseline in WAL')");
    const runner = new AgyCliRunner({ runtimeDir: path.join(tmpDir, 'runtime'), commandOverrides: { agy: MOCK_AGY } });
    const handle = runner.createHandle('agy-test');
    let pending!: PendingRollback;
    try {
      const input = {
        prompt: 'candidate', providerSessionId: 'agy-conv-001', cwd: tmpDir, addDirs: [], isolated: true,
        setPendingRollback(value: PendingRollback) { pending = value; },
      };
      await collectTurn(handle.runTurn(input, new AbortController().signal), (event) => {
        if (event.type !== 'init') return;
        expect(pending).toMatchObject({ runner: 'agy', conversationId: 'agy-conv-001', writerPid: expect.any(Number) });
        db.exec("INSERT INTO history VALUES ('discard me')");
        fs.writeFileSync(path.join(brain, 'context'), 'discard me');
        fs.writeFileSync(path.join(brain, 'new'), 'discard me too');
      });
      db.close();
      fs.writeFileSync(database + '-wal', 'stale');
      fs.writeFileSync(database + '-shm', 'stale');
      const cold = runner.createHandle('agy-test');
      try {
        await cold.rollbackIsolatedTurn!(pending, {});
        expect(fs.existsSync(database + '-wal')).toBe(false);
        expect(fs.existsSync(database + '-shm')).toBe(false);
        const restored = new DatabaseSync(database, { readOnly: true });
        try { expect(restored.prepare('SELECT text FROM history').all()).toMatchObject([{ text: 'baseline in WAL' }]); }
        finally { restored.close(); }
        expect(fs.readdirSync(brain)).toEqual(['context']);
        expect(fs.readFileSync(path.join(brain, 'context'), 'utf8')).toBe('baseline brain');
        expect(fs.readFileSync(path.join(conversations, 'other.db'), 'utf8')).toBe('other session');
        expect(fs.readFileSync(path.join(base, 'conversation_summaries.db'), 'utf8')).toBe('shared index');
        cold.cleanupRollback!(pending);
      } finally { await cold.dispose(); }

      await collectTurn(handle.runTurn(input, new AbortController().signal));
      handle.cleanupRollback!(pending);
      if (pending.runner !== 'agy') throw new Error('expected AGY snapshot');
      expect(fs.existsSync(pending.snapshotDir)).toBe(false);
    } finally {
      if (db.isOpen) db.close();
      await handle.dispose();
    }
  });

  it('detects model effort suffixes accurately', () => {
    expect(modelHasEffortSuffix('gemini-4-neon-high')).toBe(true);
    expect(modelHasEffortSuffix('gemini-4-neon-xhigh')).toBe(true);
    expect(modelHasEffortSuffix('Gemini 4 Neon (High)')).toBe(true);
    expect(modelHasEffortSuffix('Claude Opus 5.5 (Low)')).toBe(true);
    expect(modelHasEffortSuffix('gemini-4-neon')).toBe(false);
    expect(modelHasEffortSuffix(undefined)).toBe(false);
  });

  it('handles leading-dash prompts safely, injects Turn-1 system hint, omits conflicting --effort, and parses stream-json without duplicating result.response', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });
    const handle = runner.createHandle('agy-sess-1');
    const transcriptsDir = path.join(tmpDir, 'transcripts');
    fs.mkdirSync(transcriptsDir, { recursive: true });

    // Turn 1: prompt starts with `-` AND model already includes `-high`
    const t1 = await collectTurn(
      handle.runTurn(
        {
          prompt: '- list files starting with dash',
          systemPrompt: 'Static transcript search hint',
          cwd: tmpDir,
          addDirs: [transcriptsDir],
          model: 'gemini-4-neon-high',
          effort: 'medium', // MUST be omitted because model has `-high`!
        },
        new AbortController().signal,
      ),
    );

    expect(t1.result.error).toBeUndefined();
    expect(t1.result.providerSessionId).toBe('agy-conv-001');
    expect(t1.result.sessionReset).toBeUndefined();
    // Streamed deltas must NOT be duplicated by result.response
    const deltaText = t1.events
      .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(deltaText).toBe(t1.result.finalText);
    expect(t1.events.some((e) => e.type === 'thinking_delta' && e.text.includes('Inspecting'))).toBe(true);
    expect(t1.events.some((e) => e.type === 'tool_start' && e.toolName === 'run_command')).toBe(true);
    expect(
      t1.events.some((e) => e.type === 'tool_end' && e.outputSummary?.includes('package.json')),
    ).toBe(true);
    expect(t1.result.usage).toEqual({
      inputTokens: 180,
      outputTokens: 24,
      cacheReadTokens: 40,
      cacheCreationTokens: 0,
      thinkingTokens: 15,
      durationMs: 1500,
    });

    // Turn 2: resumed with base model `gemini-4-neon` (no effort suffix) -> MUST pass `--effort` AND omit Turn-1 `<system-context>`
    const t2 = await collectTurn(
      handle.runTurn(
        {
          prompt: 'Follow-up turn',
          systemPrompt: 'Static transcript search hint',
          providerSessionId: 'agy-conv-001',
          cwd: tmpDir,
          addDirs: [transcriptsDir],
          model: 'gemini-4-neon',
          effort: 'xhigh',
        },
        new AbortController().signal,
      ),
    );
    expect(t2.result.error).toBeUndefined();

    const recs = readRecords(recordFile) as Array<{ args: string[]; promptPreview: string }>;
    expect(recs).toHaveLength(2);
    // Turn 1 assertions
    expect(recs[0]!.args.some((a) => a.startsWith('--print=<system-context>'))).toBe(true);
    expect(recs[0]!.args).not.toContain('--effort');
    expect(recs[0]!.args).toEqual(
      expect.arrayContaining([
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
        '--disable-slash-commands',
        '--add-dir',
        transcriptsDir,
      ]),
    );
    // Turn 2 assertions
    expect(recs[1]!.promptPreview).not.toContain('<system-context>');
    expect(recs[1]!.args).toEqual(
      expect.arrayContaining(['--conversation', 'agy-conv-001', '--effort', 'xhigh']),
    );
  });

  it('switches to `--input-format stream-json` stdin for prompts > 64KB to avoid ARG_MAX', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });
    const handle = runner.createHandle('agy-huge');
    const hugePrompt = 'x'.repeat(70 * 1024);

    const { result } = await collectTurn(
      handle.runTurn({ prompt: hugePrompt, cwd: tmpDir, addDirs: [] }, new AbortController().signal),
    );
    expect(result.error).toBeUndefined();
    expect(result.finalText).toBe(`AGY reply (len=${hugePrompt.length})`);

    const recs = readRecords(recordFile) as Array<{ args: string[]; useStdin: boolean }>;
    expect(recs[0]!.useStdin).toBe(true);
    expect(recs[0]!.args).toEqual(
      expect.arrayContaining(['--input-format', 'stream-json', '--output-format', 'stream-json']),
    );
  });

  it('detects silent --conversation reset, sets sessionReset: true, and re-injects system hint on next turn', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });
    const handle = runner.createHandle('agy-reset');

    const t1 = await collectTurn(
      handle.runTurn(
        {
          prompt: '[SILENT_RESET] please continue',
          systemPrompt: 'Static hint',
          providerSessionId: 'agy-conv-missing',
          cwd: tmpDir,
          addDirs: [],
        },
        new AbortController().signal,
      ),
    );
    expect(t1.result.sessionReset).toBe(true);
    expect(t1.result.providerSessionId).toBe('agy-conv-brand-new-uuid');
    expect(t1.events.some((e) => e.type === 'status' && e.phase === 'session_reset')).toBe(true);

    // Next turn re-injects <system-context> even though providerSessionId is provided
    await collectTurn(
      handle.runTurn(
        {
          prompt: 'next message after reset',
          systemPrompt: 'Static hint',
          providerSessionId: 'agy-conv-brand-new-uuid',
          cwd: tmpDir,
          addDirs: [],
        },
        new AbortController().signal,
      ),
    );
    const recs = readRecords(recordFile) as Array<{ promptPreview: string }>;
    expect(recs[1]!.promptPreview).toContain('<system-context>');
  });

  it('handles exit code 3 + finished_reason=print_timeout, result-only responses, startup-stall auto-retry, and AbortSignal', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
      stallTimeoutMs: 180,
    });

    // 1. Exit code 3 + print_timeout
    const h1 = runner.createHandle('agy-timeout');
    const r1 = await collectTurn(
      h1.runTurn({ prompt: '[EXIT3_TIMEOUT]', cwd: tmpDir, addDirs: [] }, new AbortController().signal),
    );
    expect(r1.result.error).toMatchObject({ code: 'timeout', recoverable: false });
    expect(r1.result.finalText).toBe('Partial output before timeout');

    // 2. Result-only response (no step_update deltas)
    const h2 = runner.createHandle('agy-res-only');
    const r2 = await collectTurn(
      h2.runTurn({ prompt: '[RESULT_ONLY]', cwd: tmpDir, addDirs: [] }, new AbortController().signal),
    );
    expect(r2.result.finalText).toBe('Only in result.response');
    expect(r2.events.some((e) => e.type === 'text_delta' && e.text === 'Only in result.response')).toBe(true);

    // 3. Startup-stall watchdog retries once and succeeds
    const h3 = runner.createHandle('agy-stall');
    const r3 = await collectTurn(
      h3.runTurn({ prompt: '[STALL_ONCE]', cwd: tmpDir, addDirs: [] }, new AbortController().signal),
    );
    expect(r3.result.aborted).toBe(false);
    expect(r3.result.error).toBeUndefined();
    expect(r3.events.some((e) => e.type === 'status' && e.phase === 'retrying')).toBe(true);
    expect(r3.result.finalText).toContain('AGY reply');

    // 4. AbortSignal kills hung agy process cleanly
    const h4 = runner.createHandle('agy-abort');
    const ac = new AbortController();
    const r4 = await collectTurn(
      h4.runTurn({ prompt: '[HANG]', cwd: tmpDir, addDirs: [] }, ac.signal),
      (event) => {
        if (event.type === 'init') ac.abort();
      },
    );
    expect(r4.result.aborted).toBe(true);
    expect(h4.isAlive?.()).toBe(false);
  });

  it('parses `agy --output-format json models` and legacy tab/text formats cleanly', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });

    const models = await runner.listModels({ force: true });
    expect(models).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ]);

    const legacy = parseAgyModelsOutput(
      [
        'Fetching available models...',
        'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
        'GPT-OSS 120B (Medium)',
        'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
      ].join('\n'),
    );
    expect(legacy).toEqual([
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
      { id: 'GPT-OSS 120B (Medium)', label: 'GPT-OSS 120B (Medium)' },
    ]);
  });

  it('exposes midTurnSteer: true and executes Native Soft-Steer preserving conversation_id, separating partial text, synthesizing tool_end, and summing usage', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });
    expect(runner.capabilities.midTurnSteer).toBe(true);

    const handle = runner.createHandle('agy-soft-steer');
    let steered = false;
    const { events, result } = await collectTurn(
      handle.runTurn(
        {
          prompt: 'Long running task [WAIT_SOFT_STEER]',
          systemPrompt: 'Static hint',
          cwd: tmpDir,
          addDirs: [],
        },
        new AbortController().signal,
      ),
      async (event) => {
        if (!steered && event.type === 'tool_start' && event.toolUseId === 'agy-tool-1') {
          steered = true;
          const steerRes = await handle.steer!('Switch to plan B');
          expect(steerRes).toEqual({ accepted: true });
        }
      },
    );

    expect(steered).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.providerSessionId).toBe('agy-conv-steer-1');
    expect(result.finalText).toBe('Step 1 partial\n\nSteered AGY reply: Switch to plan B');

    const deltaConcat = events
      .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(deltaConcat).toBe(result.finalText);

    // Open tool from interrupted attempt #1 received synthetic tool_end
    expect(events.some((e) => e.type === 'tool_end' && e.toolUseId === 'agy-tool-1')).toBe(true);
    expect(
      events.some((e) => e.type === 'status' && e.phase === 'info' && e.message.includes('steering')),
    ).toBe(true);

    // Summed usage across interrupted attempt #1 and steered attempt #2
    expect(result.usage).toEqual({
      inputTokens: 220,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheCreationTokens: 0,
      thinkingTokens: 5,
      durationMs: 1000,
    });

    // Attempt 2 resumed `--conversation agy-conv-steer-1`
    const recs = readRecords(recordFile) as Array<{ args: string[]; promptPreview: string }>;
    expect(recs).toHaveLength(2);
    expect(recs[1]!.args).toEqual(
      expect.arrayContaining(['--conversation', 'agy-conv-steer-1']),
    );
    expect(recs[1]!.promptPreview).toContain('Previous turn was interrupted by a steering update');
    // Attempt 1 reached its first step, so its prompt is in the conversation and is not resent.
    expect(recs[1]!.promptPreview).not.toContain('Long running task');

    // After turn finishes, steer returns accepted: false cleanly
    expect((await handle.steer!('too late')).accepted).toBe(false);
  });

  it('keeps every prompt and attachment when rapid steers kill runs before agy saved them', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });
    const handle = runner.createHandle('agy-rapid-steer');
    const photo = (n: number): AttachmentMeta => ({
      id: `att_${n}`,
      name: `p${n}.jpg`,
      path: `/tmp/photos/p${n}.jpg`,
      url: `/api/attachments/s/p${n}.jpg`,
      mimeType: 'image/jpeg',
      sizeBytes: 1,
      isImage: true,
    });
    const steers: Array<[string, AttachmentMeta]> = [
      ['second message', photo(2)],
      ['third message [RELEASE]', photo(3)],
    ];

    const { result } = await collectTurn(
      handle.runTurn(
        {
          prompt: 'First caption [HANG_AFTER_INIT]',
          systemPrompt: 'Static hint',
          providerSessionId: 'agy-conv-existing',
          attachments: [photo(1)],
          cwd: tmpDir,
          addDirs: [],
        },
        new AbortController().signal,
      ),
      async (event) => {
        const next = event.type === 'init' ? steers.shift() : undefined;
        if (next) {
          expect(await handle.steer!(next[0], [next[1]])).toEqual({ accepted: true });
        }
      },
    );

    expect(result.aborted).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.providerSessionId).toBe('agy-conv-existing');

    const recs = readRecords(recordFile) as Array<{ args: string[]; prompt: string }>;
    expect(recs).toHaveLength(3);
    const last = recs[2]!;
    expect(last.args).toEqual(expect.arrayContaining(['--conversation', 'agy-conv-existing']));
    const positions = [
      'First caption',
      '/tmp/photos/p1.jpg',
      'second message',
      '/tmp/photos/p2.jpg',
      'third message',
      '/tmp/photos/p3.jpg',
    ].map((needle) => last.prompt.indexOf(needle));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('handles Soft-Steer before init emits conversation_id and synthesizes tool_end on user abort', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
    });

    // 1. Steer before init arrives -> combines original prompt + steering update on a fresh attempt
    const h1 = runner.createHandle('agy-steer-pre-init');
    const turnPromise = collectTurn(
      h1.runTurn(
        { prompt: 'Original pre-init [STEER_BEFORE_INIT]', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    const steerRes = await h1.steer!('Follow updated goal');
    expect(steerRes).toEqual({ accepted: true });
    const r1 = await turnPromise;
    expect(r1.result.aborted).toBe(false);
    expect(r1.result.error).toBeUndefined();
    expect(r1.result.finalText).toBe('Steered AGY reply: Follow updated goal');

    // 2. User abort mid-tool synthesizes tool_end cleanly with zero error
    const h2 = runner.createHandle('agy-open-tool-abort');
    const ac = new AbortController();
    const r2 = await collectTurn(
      h2.runTurn({ prompt: '[OPEN_TOOL_HANG]', cwd: tmpDir, addDirs: [] }, ac.signal),
      (event) => {
        if (event.type === 'tool_start' && event.toolUseId === 'agy-open-tool') {
          ac.abort();
        }
      },
    );
    expect(r2.result.aborted).toBe(true);
    expect(r2.result.error).toBeUndefined();
    expect(
      r2.events.some((e) => e.type === 'tool_end' && e.toolUseId === 'agy-open-tool'),
    ).toBe(true);
  });

  it('reports stall timeout as error instead of silent abort even when agy emits finished_reason=interrupted on SIGINT', async () => {
    const runner = new AgyCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { agy: MOCK_AGY },
      stallTimeoutMs: 180,
    });
    const handle = runner.createHandle('agy-stall-int');

    const { events, result } = await collectTurn(
      handle.runTurn(
        { prompt: '[STALL_WITH_INTERRUPTED_RESULT]', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      ),
    );

    expect(result.aborted).toBe(false);
    expect(result.error).toMatchObject({ code: 'timeout', recoverable: false });
    expect(events.some((e) => e.type === 'error' && e.code === 'timeout')).toBe(true);
  });

  it('detaches immediately when agy --print blocks on built-in schedule, recovers held-back reply from transcript, bridges schedule request, and never detaches normal background commands', async () => {
    const brainDir = path.join(tmpDir, 'agy-brain');
    process.env.AGY_BRAIN_DIR = brainDir;
    try {
      const runner = new AgyCliRunner({
        runtimeDir: tmpDir,
        commandOverrides: { agy: MOCK_AGY },
        stallTimeoutMs: 5_000,
        scheduleDetachGraceMs: 40,
        brainDir,
      });

      // 1. Built-in `schedule` background wait -> detaches quickly, recovers held-back reply, emits bridgedSchedules
      const h1 = runner.createHandle('agy-sched-block');
      const t0 = Date.now();
      const r1 = await collectTurn(
        h1.runTurn(
          {
            prompt: '好呀 [SCHEDULE_BLOCK]',
            cwd: tmpDir,
            addDirs: [],
            env: {
              NGPA_DATA_DIR: tmpDir,
              NGPA_SESSION_ID: 'sess_demo',
              NGPA_NOTIFY_BINDING_KEY: 'telegram:5305215993',
            },
          },
          new AbortController().signal,
        ),
      );
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(r1.result.aborted).toBe(false);
      expect(r1.result.error).toBeUndefined();
      expect(r1.result.finalText).toBe('搞定！21:30 强制下班倒计时已经定好啦！');
      expect(
        r1.events.some(
          (e) => e.type === 'text_delta' && e.text.includes('21:30 强制下班倒计时已经定好啦'),
        ),
      ).toBe(true);
      expect(r1.result.finalText).not.toContain('Earlier turn reply');
      expect(r1.result.bridgedSchedules).toHaveLength(1);
      expect(r1.result.bridgedSchedules?.[0]).toMatchObject({
        durationSeconds: 1965,
        prompt: '现在是 21:30！催用户强制下班！',
      });

      // Verify TurnInput.env was forwarded cleanly to the agy subprocess
      const recs = readRecords(recordFile) as Array<{ env?: Record<string, string> }>;
      expect(recs[0]?.env).toMatchObject({
        NGPA_DATA_DIR: tmpDir,
        NGPA_SESSION_ID: 'sess_demo',
        NGPA_NOTIFY_BINDING_KEY: 'telegram:5305215993',
      });

      // 2. Normal background `run_command` waiting -> MUST NOT detach prematurely!
      const h2 = runner.createHandle('agy-bg-cmd');
      const r2 = await collectTurn(
        h2.runTurn(
          { prompt: '[BACKGROUND_CMD_WAIT]', cwd: tmpDir, addDirs: [] },
          new AbortController().signal,
        ),
      );
      expect(r2.result.aborted).toBe(false);
      expect(r2.result.error).toBeUndefined();
      expect(r2.result.finalText).toBe('Background command finished cleanly!');
      expect(r2.result.bridgedSchedules).toBeUndefined();

      // 3. Helper unit assertions (safe conversationId validation + schedule extraction)
      expect(readAgyHeldBackReply('../etc/passwd', 0, brainDir)).toBe('');
      expect(
        extractBridgedSchedule({ CronExpression: '0 9 * * *', Prompt: 'Morning' }, 1000),
      ).toEqual({
        cronExpression: '0 9 * * *',
        prompt: 'Morning',
        calledAtMs: 1000,
      });
      expect(extractBridgedSchedule({ DurationSeconds: '30', Prompt: 'Ping' }, 2000)).toEqual({
        durationSeconds: 30,
        prompt: 'Ping',
        calledAtMs: 2000,
      });
    } finally {
      delete process.env.AGY_BRAIN_DIR;
    }
  });
});
