#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('1.5.13\n');
  process.exit(0);
}

if (args.includes('models')) {
  process.stderr.write('\r⠋ Fetching available models...\r⠙ Fetching available models...\n');
  if (args.includes('--output-format') && args.includes('json')) {
    process.stdout.write(
      JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        response: 'gemini-4-neon-high\tGemini 4 Neon (High)\n',
        command: {
          name: 'models',
          data: {
            models: [
              { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
              { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
              { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
            ],
          },
        },
      }) + '\n',
    );
  } else {
    process.stdout.write('gemini-4-neon-high\tGemini 4 Neon (High)\n');
  }
  process.exit(0);
}

const recordFile = process.env.MOCK_AGY_RECORD_FILE;
const record = (entry) => {
  if (!recordFile) return;
  fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
};

const emit = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

const printArg = args.find((a) => a.startsWith('--print='));
const convIdx = args.indexOf('--conversation');
const requestedConv = convIdx >= 0 ? args[convIdx + 1] : undefined;
const useStdin = args.includes('--input-format') && args.includes('stream-json');

async function readPrompt() {
  if (printArg !== undefined) {
    return printArg.slice('--print='.length);
  }
  if (useStdin) {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (line) => {
        rl.close();
        try {
          const parsed = JSON.parse(line);
          resolve(String(parsed?.message?.content ?? ''));
        } catch {
          resolve(line);
        }
      });
    });
  }
  return '';
}

const prompt = await readPrompt();
record({
  kind: 'run',
  args,
  promptLength: prompt.length,
  promptPreview: prompt.slice(0, 200),
  prompt: prompt.slice(0, 4000),
  useStdin,
  env: {
    NGPA_DATA_DIR: process.env.NGPA_DATA_DIR,
    NGPA_SESSION_ID: process.env.NGPA_SESSION_ID,
    NGPA_NOTIFY_BINDING_KEY: process.env.NGPA_NOTIFY_BINDING_KEY,
    NGPA_CLI_PATH: process.env.NGPA_CLI_PATH,
  },
});

if (prompt.includes('[STALL_WITH_INTERRUPTED_RESULT]')) {
  const convId = requestedConv || 'agy-conv-stall-int';
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    emit({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        response: '',
        error: 'interrupted',
        finished_reason: 'interrupted',
        duration_seconds: 180,
        num_turns: 1,
      },
    });
    process.exit(1);
  });
  emit({ event: 'init', init: { conversation_id: convId, model: 'gemini-4-neon-xhigh' } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'sleep 999' },
      },
    },
  });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[SCHEDULE_BLOCK]')) {
  const convId = requestedConv || 'agy-conv-sched-291';
  const brainDir = process.env.AGY_BRAIN_DIR;
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    emit({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        response: '',
        error: 'interrupted',
        finished_reason: 'interrupted',
        duration_seconds: 1.1,
        num_turns: 1,
        usage: {
          input_tokens: 300,
          output_tokens: 45,
          thinking_tokens: 10,
          cache_read_tokens: 120,
          total_tokens: 345,
        },
      },
    });
    process.exit(1);
  });

  emit({ event: 'init', init: { conversation_id: convId, model: 'gemini-4-neon-xhigh' } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 290,
      state: 'DONE',
      step_type: 'user_input',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 291,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'schedule',
      tool_info: {
        name: 'schedule',
        parameters: {
          DurationSeconds: 1965,
          Prompt: '现在是 21:30！催用户强制下班！',
        },
      },
    },
  });

  if (brainDir) {
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 287,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Earlier turn reply that must NOT be replayed',
        }),
        JSON.stringify({
          step_index: 291,
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Tool is running as a background task',
        }),
        JSON.stringify({
          step_index: 293,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: '搞定！21:30 强制下班倒计时已经定好啦！',
        }),
      ].join('\n') + '\n',
      'utf8',
    );
  }

  // Real agy --print holds step 293 back and prints this stderr line while waiting on the timer.
  process.stderr.write('root agent idle; waiting up to 30m0s for 1 background task(s)\n');
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[BACKGROUND_CMD_WAIT]')) {
  const convId = requestedConv || 'agy-conv-bg-cmd';
  emit({ event: 'init', init: { conversation_id: convId, model: 'gemini-4-neon-xhigh' } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
    },
  });
  process.stderr.write('root agent idle; waiting up to 30m0s for 1 background task(s)\n');
  await new Promise((r) => setTimeout(r, 120));
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', output: 'all tests green' },
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 3,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: 'Background command finished cleanly!',
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: 'Background command finished cleanly!',
      duration_seconds: 0.3,
      num_turns: 1,
    },
  });
  process.exit(0);
}

if (prompt.includes('[STALL_ONCE]')) {
  const counterFile = process.env.MOCK_AGY_STALL_COUNTER;
  const count = counterFile && fs.existsSync(counterFile)
    ? Number(fs.readFileSync(counterFile, 'utf8'))
    : 0;
  if (counterFile) fs.writeFileSync(counterFile, String(count + 1));
  if (count === 0) {
    // Stall silently with zero output until killed by watchdog!
    setInterval(() => {}, 10_000);
    await new Promise(() => {});
  }
}

if (
  prompt.includes('[STEER_BEFORE_INIT]') &&
  !prompt.includes('[Steering update from user]')
) {
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    process.exit(1);
  });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

// Real agy emits `init` before it saves the prompt: a run killed in between loses the prompt.
if (prompt.includes('[HANG_AFTER_INIT]') && !prompt.includes('[RELEASE]')) {
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    process.exit(1);
  });
  emit({ event: 'init', init: { conversation_id: requestedConv || 'agy-conv-after-init' } });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[WAIT_SOFT_STEER]')) {
  const convId = requestedConv || 'agy-conv-steer-1';
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    emit({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'interrupted',
        finished_reason: 'interrupted',
        duration_seconds: 0.4,
        num_turns: 1,
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          thinking_tokens: 0,
          cache_read_tokens: 5,
          total_tokens: 110,
        },
      },
    });
    process.exit(1);
  });
  emit({ event: 'init', init: { conversation_id: convId, model: 'gemini-4-neon-high' } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Step 1 partial',
    },
  });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_info: {
        id: 'agy-tool-1',
        name: 'run_command',
        parameters: { CommandLine: 'sleep 20' },
      },
    },
  });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[OPEN_TOOL_HANG]')) {
  const convId = requestedConv || 'agy-conv-open-tool';
  process.on('SIGINT', () => {
    process.stderr.write('error: interrupted\n');
    emit({
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'ERROR',
        error: 'interrupted',
        finished_reason: 'interrupted',
        duration_seconds: 0.2,
        num_turns: 1,
      },
    });
    process.exit(1);
  });
  emit({ event: 'init', init: { conversation_id: convId, model: 'gemini-4-neon-high' } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_info: {
        id: 'agy-open-tool',
        name: 'run_command',
        parameters: { CommandLine: 'sleep 30' },
      },
    },
  });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[HANG]')) {
  emit({ event: 'init', init: { conversation_id: 'agy-conv-hang', model: 'gemini-4-neon-high' } });
  setInterval(() => {}, 10_000);
  await new Promise(() => {});
}

if (prompt.includes('[EXIT3_TIMEOUT]')) {
  const convId = requestedConv || 'agy-conv-timeout';
  emit({ event: 'init', init: { conversation_id: convId } });
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'ACTIVE',
      step_type: 'agent_response',
      text_delta: 'Partial output before timeout',
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'ERROR',
      response: 'Partial output before timeout',
      finished_reason: 'print_timeout',
      duration_seconds: 1800,
      num_turns: 1,
    },
  });
  process.stderr.write('[agy] print timeout after 30m\n');
  process.exit(3);
}

const convId = prompt.includes('[SILENT_RESET]')
  ? 'agy-conv-brand-new-uuid'
  : requestedConv || 'agy-conv-001';

emit({
  event: 'init',
  init: {
    conversation_id: convId,
    model: 'gemini-4-neon-high',
  },
});

if (prompt.includes('[RESULT_ONLY]')) {
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: 'Only in result.response',
      duration_seconds: 0.8,
      num_turns: 1,
      usage: {
        input_tokens: 50,
        output_tokens: 12,
        thinking_tokens: 0,
        cache_read_tokens: 10,
        total_tokens: 62,
      },
    },
  });
  process.exit(0);
}

if (
  prompt.includes('Previous turn was interrupted by a steering update') ||
  prompt.includes('[Steering update from user]')
) {
  const steeredLine = prompt.split('\n').filter((l) => l.trim()).at(-1) || 'steered';
  const replyText = `Steered AGY reply: ${steeredLine}`;
  emit({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: 1,
      state: 'DONE',
      step_type: 'agent_response',
      text_delta: replyText,
    },
  });
  emit({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: replyText,
      duration_seconds: 0.6,
      num_turns: 2,
      usage: {
        input_tokens: 120,
        output_tokens: 20,
        thinking_tokens: 5,
        cache_read_tokens: 15,
        total_tokens: 140,
      },
    },
  });
  process.exit(0);
}

emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 1,
    state: 'ACTIVE',
    step_type: 'thinking',
    thinking_delta: 'Inspecting project...',
  },
});

emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 2,
    state: 'ACTIVE',
    step_type: 'tool',
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'ls -la' },
    },
  },
});

emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 2,
    state: 'DONE',
    step_type: 'tool',
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'ls -la' },
      output: 'package.json\nsrc\n',
    },
  },
});

const replyText = `AGY reply (len=${prompt.length})`;
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 3,
    state: 'ACTIVE',
    step_type: 'agent_response',
    text_delta: replyText.slice(0, 10),
  },
});
emit({
  event: 'step_update',
  step_update: {
    conversation_id: convId,
    step_index: 3,
    state: 'DONE',
    step_type: 'agent_response',
    text_delta: replyText.slice(10),
  },
});

emit({
  event: 'result',
  result: {
    conversation_id: convId,
    status: 'SUCCESS',
    response: replyText,
    duration_seconds: 1.5,
    num_turns: 1,
    usage: {
      input_tokens: 180,
      output_tokens: 24,
      thinking_tokens: 15,
      cache_read_tokens: 40,
      total_tokens: 219,
    },
  },
});
process.exit(0);
