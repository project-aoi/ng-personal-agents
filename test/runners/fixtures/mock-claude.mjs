#!/usr/bin/env node
import fs from 'node:fs';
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
const sessionId = resumeId || 'claude-sess-001';

const rl = readline.createInterface({ input: process.stdin });
let initialHandled = false;
let steeredMessages = [];
let resolveSteer = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg?.message?.content ?? '';
  record({ kind: 'stdin', msg });

  if (!initialHandled) {
    initialHandled = true;
    void handleInitialPrompt(String(content));
    return;
  }

  steeredMessages.push(String(content));
  // Echo replayed user message (--replay-user-messages)
  emit({
    type: 'user',
    session_id: sessionId,
    uuid: `user-steer-${steeredMessages.length}`,
    message: { role: 'user', content },
  });
  if (resolveSteer) {
    resolveSteer(String(content));
    resolveSteer = null;
  }
});

async function handleInitialPrompt(prompt) {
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
