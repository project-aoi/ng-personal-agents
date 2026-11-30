#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('2.1.328 (Mock Claude Code)\n');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.MOCK_CLAUDE_LOGGED_OUT === '1') {
    process.stdout.write(JSON.stringify({ loggedIn: false }) + '\n');
  } else {
    process.stdout.write(
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        subscriptionType: 'max',
        email: 'mock@example.com',
      }) + '\n',
    );
  }
  process.exit(0);
}

const emit = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const recordFile = process.env.MOCK_CLAUDE_RECORD_FILE;
const record = (entry) => {
  if (!recordFile) return;
  fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
};

record({
  kind: 'spawn',
  args,
  cwd: process.cwd(),
  enableClaudeAiMcp: process.env.ENABLE_CLAUDEAI_MCP_SERVERS,
  isSandbox: process.env.IS_SANDBOX,
});

const resumeIdx = args.indexOf('--resume');
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined;
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'opus';
const sessionId = args.includes('--fork-session') ? `claude-fork-${process.pid}` : resumeId || 'claude-sess-001';
if (args.includes('--fork-session') && process.env.CLAUDE_CONFIG_DIR) {
  const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'mock-project-slug');
  fs.mkdirSync(path.join(project, sessionId), { recursive: true });
  fs.writeFileSync(path.join(project, sessionId + '.jsonl'), 'candidate only');
  fs.writeFileSync(path.join(project, sessionId, 'tool.txt'), 'data');
}

const rl = readline.createInterface({ input: process.stdin });
let initialHandled = false;
let multiSteerMode = false;
let steeredMessages = [];
let resolveSteer = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg?.message?.content ?? '';
  record({ kind: 'stdin', msg });

  if (!initialHandled) {
    initialHandled = true;
    multiSteerMode = String(content).includes('[MULTI_STEER_TEXT]');
    void handleInitialPrompt(String(content));
    return;
  }

  steeredMessages.push(String(content));
  // Echo replayed user message (--replay-user-messages)
  if (!multiSteerMode) {
    emit({
      type: 'user',
      isReplay: true,
      session_id: sessionId,
      uuid: `user-steer-${steeredMessages.length}`,
      message: { role: 'user', content },
    });
  }
  if (resolveSteer) {
    const fn = resolveSteer;
    resolveSteer = null;
    fn(String(content));
  }
});

async function handleInitialPrompt(prompt) {
  if (prompt.includes('[PIPE_HANG]')) {
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      detached: true,
      stdio: ['ignore', 1, 2],
    });
    record({ kind: 'pipe_grandchild', pid: grand.pid });
    grand.unref();
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'user',
      isReplay: true,
      session_id: sessionId,
      message: { role: 'user', content: prompt },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Pipe hang ok' },
      },
    });
    emit({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      is_error: false,
      result: 'Pipe hang ok',
    });
    process.exit(0);
  }

  if (prompt.includes('[EXIT_143]')) {
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    process.exit(143);
  }

  if (prompt.includes('[ABORT_ERROR_RESULT]')) {
    let sigintCount = 0;
    process.on('SIGINT', () => {
      sigintCount += 1;
      record({ kind: 'sigint', count: sigintCount });
      if (sigintCount === 1) {
        emit({
          type: 'result',
          session_id: sessionId,
          subtype: 'error_during_execution',
          is_error: true,
          result: '',
        });
        setTimeout(() => process.exit(0), 40);
      }
    });
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'user',
      isReplay: true,
      session_id: sessionId,
      message: { role: 'user', content: prompt },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_abort', name: 'Bash', input: { command: 'sleep 20' } },
      },
    });
    setInterval(() => {}, 10_000);
    return;
  }

  if (prompt.includes('[MULTI_STEER_TEXT]')) {
    let stdinClosed = false;
    rl.once('close', () => {
      stdinClosed = true;
      record({ kind: 'stdin_eof' });
    });

    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'user',
      isReplay: true,
      session_id: sessionId,
      message: { role: 'user', content: prompt },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'First answer' },
      },
    });

    // Wait briefly for steer #1 to arrive during text streaming BEFORE emitting RESULT #1.
    if (steeredMessages.length < 1) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        resolveSteer = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
      });
    }

    // Emit RESULT #1 while steer #1 has NOT been replayed yet (written=2, replayed=1) -> stdin MUST stay open!
    emit({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      is_error: false,
      result: 'First answer',
      duration_ms: 300,
      num_turns: 1,
      total_cost_usd: 0.01,
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 5,
      },
    });

    // Yield a short tick to prove runner did NOT close stdin after RESULT #1.
    await new Promise((r) => setTimeout(r, 30));
    record({ kind: 'after_result_1', stdinClosed });

    // Sub-turn 2: replay steer #1, start a tool, and wait for steer #2 while stdin is STILL open!
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'user',
      isReplay: true,
      session_id: sessionId,
      message: { role: 'user', content: steeredMessages[0] ?? '' },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_steer_1', name: 'Bash', input: { command: 'sleep 2' } },
      },
    });

    if (steeredMessages.length < 2) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        resolveSteer = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
      });
    }

    emit({
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_steer_1', content: 'done' }],
      },
    });
    if (steeredMessages.length >= 2) {
      emit({
        type: 'user',
        isReplay: true,
        session_id: sessionId,
        message: { role: 'user', content: steeredMessages[1] },
      });
    }

    const secondText = `Steered answer: ${steeredMessages.join(' + ')}`;
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    });
    emit({
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: secondText },
      },
    });
    emit({
      type: 'result',
      session_id: sessionId,
      subtype: 'success',
      is_error: false,
      result: secondText,
      duration_ms: 450,
      num_turns: 2,
      total_cost_usd: 0.025,
      usage: {
        input_tokens: 150,
        output_tokens: 80,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 10,
      },
    });

    // Exit only after stdin EOF (proving endStdin() fired once replayedUserMessages >= writtenUserMessages).
    if (stdinClosed) {
      process.exit(0);
    }
    rl.once('close', () => process.exit(0));
    setTimeout(() => process.exit(2), 3_000);
    return;
  }

  if (prompt.includes('[HANG]')) {
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    // Stay alive until SIGINT/SIGTERM
    setInterval(() => {}, 10_000);
    return;
  }

  if (prompt.includes('[RESUME_FAIL]')) {
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'result',
      session_id: sessionId,
      subtype: 'error_during_execution',
      is_error: true,
      result: `No conversation found with session ID: ${resumeId || 'missing'}`,
    });
    process.exit(0);
  }

  if (prompt.includes('[OVERFLOW]')) {
    emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
    emit({
      type: 'result',
      session_id: sessionId,
      subtype: 'error_during_execution',
      is_error: true,
      result: 'Prompt is too long: maximum context length exceeded',
    });
    process.exit(0);
  }

  if (prompt.includes('[STDERR_CRASH]')) {
    process.stderr.write('authentication failed: invalid api key\n');
    process.exit(1);
  }

  if (prompt.includes('[INVALID_JSON_NOISE]')) {
    process.stdout.write('stray diagnostic line not json\n');
  }

  emit({ type: 'system', subtype: 'init', session_id: sessionId, model });
  emit({
    type: 'user',
    isReplay: true,
    session_id: sessionId,
    message: { role: 'user', content: prompt },
  });
  emit({
    type: 'system',
    subtype: 'api_retry',
    session_id: sessionId,
    attempt: 1,
    max_retries: 3,
  });

  // Thinking block
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Checking workspace...' },
    },
  });

  // First text block (with multi-byte CJK!)
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: '第一段：开始分析。' },
    },
  });

  // Tool use block
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
    },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"file_path":' },
    },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '"src/index.ts"}' },
    },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: { type: 'content_block_stop', index: 2 },
  });
  emit({
    type: 'tool_progress',
    session_id: sessionId,
    tool_use_id: 'toolu_1',
    tool_name: 'Read',
    elapsed_time_seconds: 1.2,
  });

  // TodoWrite tool block
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_start',
      index: 3,
      content_block: { type: 'tool_use', id: 'toolu_todo', name: 'TodoWrite', input: {} },
    },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 3,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify({
          todos: [{ id: 't1', content: 'Inspect files', status: 'completed' }],
        }),
      },
    },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: { type: 'content_block_stop', index: 3 },
  });

  // Tool result
  emit({
    type: 'user',
    session_id: sessionId,
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: 'export const ok = true;' },
      ],
    },
  });

  if (prompt.includes('[WAIT_STEER]')) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      resolveSteer = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
    });
  }

  // Complete assistant message (MUST NOT duplicate text_delta!)
  const secondBlockText =
    steeredMessages.length > 0
      ? `第二段：收到插话「${steeredMessages.join('; ')}」。`
      : '第二段：分析完成。';

  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: { type: 'content_block_start', index: 4, content_block: { type: 'text', text: '' } },
  });
  emit({
    type: 'stream_event',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 4,
      delta: { type: 'text_delta', text: secondBlockText },
    },
  });
  emit({
    type: 'assistant',
    session_id: sessionId,
    uuid: 'asst-1',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: secondBlockText }],
    },
  });

  // NOTE: Claude's `result.result` only contains the LAST text block!
  emit({
    type: 'result',
    session_id: sessionId,
    subtype: 'success',
    is_error: false,
    result: secondBlockText,
    duration_ms: 420,
    num_turns: 2,
    total_cost_usd: 0.012,
    usage: {
      input_tokens: 120,
      output_tokens: 45,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
    },
  });

  // Wait briefly for stdin EOF (sent by runner on result) before exiting cleanly.
  setTimeout(() => process.exit(0), 50);
}
