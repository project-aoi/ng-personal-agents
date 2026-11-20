import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StreamEvent } from '../../src/shared/protocol.js';
import type { TurnResult } from '../../src/server/runners/types.js';
import { ClaudeCliRunner } from '../../src/server/runners/claude.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLAUDE = path.join(__dirname, 'fixtures', 'mock-claude.mjs');

async function collectTurn(
  gen: AsyncGenerator<StreamEvent, TurnResult, void>,
  onEvent?: (event: StreamEvent) => Promise<void> | void,
): Promise<{ events: StreamEvent[]; result: TurnResult }> {
  const events: StreamEvent[] = [];
  while (true) {
    const next = await gen.next();
    if (next.done) {
      return { events, result: next.value };
    }
    events.push(next.value);
    if (onEvent) await onEvent(next.value);
  }
}

describe('ClaudeCliRunner (mock CLI)', () => {
  let tmpDir: string;
  let recordFile: string;
  let prevRecordEnv: string | undefined;
  let prevLoggedOutEnv: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngpa-claude-test-'));
    recordFile = path.join(tmpDir, 'records.jsonl');
    prevRecordEnv = process.env.MOCK_CLAUDE_RECORD_FILE;
    prevLoggedOutEnv = process.env.MOCK_CLAUDE_LOGGED_OUT;
    process.env.MOCK_CLAUDE_RECORD_FILE = recordFile;
    delete process.env.MOCK_CLAUDE_LOGGED_OUT;
  });

  afterEach(() => {
    if (prevRecordEnv === undefined) delete process.env.MOCK_CLAUDE_RECORD_FILE;
    else process.env.MOCK_CLAUDE_RECORD_FILE = prevRecordEnv;
    if (prevLoggedOutEnv === undefined) delete process.env.MOCK_CLAUDE_LOGGED_OUT;
    else process.env.MOCK_CLAUDE_LOGGED_OUT = prevLoggedOutEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes native CLI flags, accumulates multi-block text without assistant duplication, and parses tools/todos/usage', async () => {
    const runner = new ClaudeCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { claude: MOCK_CLAUDE },
    });
    const handle = runner.createHandle('sess-1');
    const transcriptsDir = path.join(tmpDir, 'transcripts');
    fs.mkdirSync(transcriptsDir, { recursive: true });

    const { events, result } = await collectTurn(
      handle.runTurn(
        {
          prompt: 'Analyze repo [INVALID_JSON_NOISE]',
          systemPrompt: 'Static transcript hint',
          providerSessionId: 'prev-claude-id',
          cwd: tmpDir,
          addDirs: [transcriptsDir, transcriptsDir],
          model: 'sonnet',
          effort: 'high',
        },
        new AbortController().signal,
      ),
    );

    expect(result.aborted).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.providerSessionId).toBe('prev-claude-id');
    // Must accumulate BOTH text blocks separated by \n\n (not just `result.result`!)
    // and MUST NOT duplicate text from the complete `assistant` message.
    expect(result.finalText).toBe('第一段：开始分析。\n\n第二段：分析完成。');

    const textDeltas = events
      .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    expect(textDeltas).toBe('第一段：开始分析。\n\n第二段：分析完成。');

    expect(events.some((e) => e.type === 'thinking_delta' && e.text.includes('Checking'))).toBe(true);
    expect(events.some((e) => e.type === 'tool_start' && e.toolName === 'Read')).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'tool_end' && e.toolUseId === 'toolu_1' && e.outputSummary?.includes('ok = true'),
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'todo_update' && e.todos[0]?.content === 'Inspect files',
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === 'status' && e.phase === 'retrying')).toBe(true);

    expect(result.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 80,
      cacheCreationTokens: 10,
      costUsd: 0.012,
      durationMs: 420,
    });

    const records = fs
      .readFileSync(recordFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { kind: string; args?: string[] });
    const spawnRec = records.find((r) => r.kind === 'spawn');
    expect(spawnRec?.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--verbose',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--replay-user-messages',
        '--permission-mode',
        'bypassPermissions',
        '--allow-dangerously-skip-permissions',
        '--disable-slash-commands',
        '--append-system-prompt',
        'Static transcript hint',
        '--resume',
        'prev-claude-id',
        '--model',
        'sonnet',
        '--effort',
        'high',
        '--add-dir',
        transcriptsDir,
      ]),
    );
    // Deduplicated `--add-dir`
    expect(spawnRec?.args?.filter((a) => a === '--add-dir')).toHaveLength(1);
  });

  it('supports live mid-turn steering over open stdin and rejects steer after turn finishes', async () => {
    const runner = new ClaudeCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { claude: MOCK_CLAUDE },
    });
    const handle = runner.createHandle('sess-steer');

    let steered = false;
    const { result } = await collectTurn(
      handle.runTurn(
        {
          prompt: 'Start long analysis [WAIT_STEER]',
          cwd: tmpDir,
          addDirs: [],
        },
        new AbortController().signal,
      ),
      async (event) => {
        if (!steered && event.type === 'tool_start') {
          steered = true;
          const steerRes = await handle.steer!('请跳过第三步');
          expect(steerRes).toEqual({ accepted: true });
        }
      },
    );

    expect(steered).toBe(true);
    expect(result.finalText).toContain('请跳过第三步');

    // After turn closes, steer cleanly returns accepted: false (never throws ERR_STREAM_WRITE_AFTER_END)
    const lateSteer = await handle.steer!('too late');
    expect(lateSteer.accepted).toBe(false);
  });

  it('classifies session_resume_failed, context_overflow, and auth_failed errors cleanly', async () => {
    const runner = new ClaudeCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { claude: MOCK_CLAUDE },
    });

    const h1 = runner.createHandle('s-resume');
    const r1 = await collectTurn(
      h1.runTurn(
        { prompt: '[RESUME_FAIL]', providerSessionId: 'stale-id', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      ),
    );
    expect(r1.result.error).toMatchObject({
      code: 'session_resume_failed',
      recoverable: true,
    });

    const h2 = runner.createHandle('s-overflow');
    const r2 = await collectTurn(
      h2.runTurn(
        { prompt: '[OVERFLOW]', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      ),
    );
    expect(r2.result.error).toMatchObject({
      code: 'context_overflow',
      recoverable: true,
    });

    const h3 = runner.createHandle('s-auth');
    const r3 = await collectTurn(
      h3.runTurn(
        { prompt: '[STDERR_CRASH]', cwd: tmpDir, addDirs: [] },
        new AbortController().signal,
      ),
    );
    expect(r3.result.error).toMatchObject({
      code: 'auth_failed',
      recoverable: false,
    });
  });

  it('aborts hung Claude subprocess cleanly via AbortSignal', async () => {
    const runner = new ClaudeCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { claude: MOCK_CLAUDE },
    });
    const handle = runner.createHandle('s-hang');
    const ac = new AbortController();

    const { result } = await collectTurn(
      handle.runTurn({ prompt: '[HANG]', cwd: tmpDir, addDirs: [] }, ac.signal),
      (event) => {
        if (event.type === 'init') {
          ac.abort();
        }
      },
    );

    expect(result.aborted).toBe(true);
    expect(result.error).toBeUndefined();
    expect(handle.isAlive?.()).toBe(false);
  });

  it('checks health via `claude auth status` JSON and caches version probe', async () => {
    const runner = new ClaudeCliRunner({
      runtimeDir: tmpDir,
      commandOverrides: { claude: MOCK_CLAUDE },
    });

    const health = await runner.checkHealth();
    expect(health.available).toBe(true);
    expect(health.authenticated).toBe(true);
    expect(health.version).toContain('2.1.328');
    expect(health.authSummary).toContain('claude.ai');

    process.env.MOCK_CLAUDE_LOGGED_OUT = '1';
    const loggedOut = await runner.checkHealth({ force: true });
    expect(loggedOut.available).toBe(false);
    expect(loggedOut.authenticated).toBe(false);
  });
});
