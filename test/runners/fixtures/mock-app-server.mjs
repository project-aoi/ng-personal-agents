#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const mode = process.env.MOCK_APP_SERVER_MODE || 'codex';

if (args.includes('--version')) {
  process.stdout.write(
    mode === 'traex' ? 'traex-cli 0.9.1 (mock)\n' : 'codex-cli 0.167.0 (mock)\n',
  );
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.MOCK_CODEX_LOGGED_OUT === '1') {
    process.stdout.write('Not logged in\n');
    process.exit(1);
  }
  process.stdout.write('Logged in using ChatGPT\n');
  process.exit(0);
}

if (args[0] === 'models' && args.includes('--json')) {
  process.stdout.write(
    JSON.stringify([
      {
        name: 'Doubao-Seed-2.1-Pro',
        provider: 'trae',
        description: '184K context window',
      },
      {
        name: 'c_seed_2_1',
        real_name: 'Seed 2.1',
        provider: 'seed',
      },
      {
        name: 'GPT-5.6-Sol',
        provider: 'trae',
      },
      {
        name: 'gpt-5.6-sol',
        provider: 'openai',
      },
    ]) + '\n',
  );
  process.exit(0);
}

if (args[0] !== 'app-server') {
  process.stderr.write(`Unexpected mock-app-server args: ${args.join(' ')}\n`);
  process.exit(2);
}

const recordFile = process.env.MOCK_APP_SERVER_RECORD_FILE;
const record = (entry) => {
  if (!recordFile) return;
  fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
};

const send = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

record({ kind: 'spawn', mode, pid: process.pid, cwd: process.cwd() });

let threadSeq = 0;
let turnSeq = 0;
let currentThreadId = null;
let activeTurnId = null;
let startedTurnId = null;
let delayTurnStartedMode = false;
let steerTexts = [];
let steerResolve = null;
let interruptRequested = false;
let hangInterrupt = false;
let lateInterruptError = false;
let pendingServerResponses = new Map();
let serverReqSeq = 1000;

const askClient = (method, params) => {
  const id = serverReqSeq++;
  return new Promise((resolve) => {
    pendingServerResponses.set(id, resolve);
    send({ id, method, params });
  });
};

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  record({ kind: 'rpc_in', msg });

  // Response to server->client request
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingServerResponses.get(msg.id);
    if (resolver) {
      pendingServerResponses.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({ id, result: { serverInfo: { name: `mock-${mode}`, version: '1.0.0' } } });
    return;
  }

  if (method === 'initialized') {
    return;
  }

  if (method === 'thread/start') {
    threadSeq += 1;
    currentThreadId = `${mode}-thread-${threadSeq}-${process.pid}`;
    send({ id, result: { thread: { id: currentThreadId } } });
    return;
  }

  if (method === 'thread/resume') {
    const requested = params?.threadId;
    if (requested === 'missing-thread-id') {
      send({
        id,
        error: {
          code: -32602,
          message: 'JSON-RPC error: no rollout found for thread id missing-thread-id',
        },
      });
      return;
    }
    currentThreadId = requested || `${mode}-resumed-thread`;
    send({ id, result: { thread: { id: currentThreadId } } });
    return;
  }

  if (method === 'thread/revert') {
    if (params?.threadId !== currentThreadId || activeTurnId) {
      send({ id, error: { code: -32602, message: 'Cannot revert an active or unloaded thread' } });
    } else if (params.beforeTurnId === 'unsupported') {
      send({ id, error: { code: -32600, message: 'unknown variant thread/revert' } });
    } else if (params.beforeTurnId === 'method-not-found') {
      send({ id, error: { code: -32601, message: 'Method not found' } });
    } else if (params.beforeTurnId === 'temporarily-busy') {
      send({ id, error: { code: -32600, message: 'thread writer lock is busy' } });
    } else {
      send({ id, result: { thread: { id: currentThreadId } } });
    }
    return;
  }

  if (method === 'turn/steer') {
    // TraeX MUST NOT receive Codex-only `clientUserMessageId`
    if (mode === 'traex' && params && 'clientUserMessageId' in params) {
      send({
        id,
        error: {
          code: -32602,
          message: 'Unknown field `clientUserMessageId` in TraeX turn/steer schema',
        },
      });
      return;
    }
    if (!activeTurnId || params?.expectedTurnId !== activeTurnId) {
      send({
        id,
        error: {
          code: -32600,
          message: `expected active turn id \`${params?.expectedTurnId}\` but found \`${activeTurnId || 'none'}\``,
        },
      });
      return;
    }
    const textPart = (params.input || []).find((i) => i.type === 'text')?.text || '';
    steerTexts.push(textPart);
    send({ id, result: { turnId: activeTurnId } });
    if (steerResolve) {
      steerResolve(textPart);
      steerResolve = null;
    }
    return;
  }

  if (method === 'turn/interrupt') {
    interruptRequested = true;
    if (hangInterrupt) {
      // Simulate wedged app-server that never replies to turn/interrupt!
      return;
    }
    if (lateInterruptError) {
      const tid = activeTurnId;
      const threadId = currentThreadId;
      activeTurnId = null;
      startedTurnId = null;
      send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
      setTimeout(() => {
        record({ kind: 'late_interrupt_rejection' });
        send({ id, error: { code: -32600, message: 'expected active turn id but the turn has ended' } });
      }, 100);
      return;
    }
    if (delayTurnStartedMode && (!startedTurnId || params?.turnId !== startedTurnId)) {
      send({
        id,
        error: {
          code: -32600,
          message: `expected active turn id ${params?.turnId} but found ${startedTurnId || 'prev-turn'}`,
        },
      });
      return;
    }
    send({ id, result: {} });
    if (activeTurnId) {
      const tid = activeTurnId;
      activeTurnId = null;
      startedTurnId = null;
      send({
        method: 'turn/completed',
        params: {
          threadId: currentThreadId,
          turn: { id: tid, status: 'interrupted' },
        },
      });
    }
    return;
  }

  if (method === 'turn/start') {
    turnSeq += 1;
    const tid = `turn-${turnSeq}`;
    const inputArr = Array.isArray(params?.input) ? params.input : [];
    const promptText = inputArr.find((i) => i.type === 'text')?.text || '';
    activeTurnId = tid;
    startedTurnId = null;
    delayTurnStartedMode = promptText.includes('[DELAY_TURN_STARTED]');
    lateInterruptError = promptText.includes('[LATE_INTERRUPT_ERROR]');
    steerTexts = [];
    interruptRequested = false;
    hangInterrupt = false;
    send({ id, result: { turn: { id: tid } } });
    void runMockTurn(currentThreadId, tid, params);
    return;
  }

  if (id !== undefined) {
    send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
});

async function runMockTurn(threadId, turnId, params) {
  const inputArr = Array.isArray(params?.input) ? params.input : [];
  const prompt = inputArr.find((i) => i.type === 'text')?.text || '';

  if (prompt.includes('[DELAY_TURN_STARTED]')) {
    await new Promise((r) => setTimeout(r, 120));
    startedTurnId = turnId;
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    send({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: { id: 'cmd-delayed', type: 'commandExecution', command: 'sleep 15', status: 'in_progress' },
      },
    });
    return;
  }

  startedTurnId = turnId;
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });

  if (prompt.includes('[COMMENTARY_ONLY]')) {
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'draft', delta: 'Checking now' } });
    send({ method: 'item/completed', params: { threadId, turnId, item: {
      id: 'draft', type: 'agentMessage', phase: 'commentary', text: 'Checking now',
    } } });
    send({ method: 'item/completed', params: { threadId, turnId, item: {
      id: 'final', type: 'agentMessage', phase: 'final_answer', text: '',
    } } });
    activeTurnId = null;
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    return;
  }

  if (prompt.includes('[EARLY_COMPLETE_OPEN_TOOL]')) {
    send({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: { id: 'cmd-unclosed', type: 'commandExecution', command: 'sleep 5', status: 'in_progress' },
      },
    });
    send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'msg-early', delta: 'Early complete text' },
    });
    activeTurnId = null;
    startedTurnId = null;
    send({
      method: 'turn/completed',
      params: {
        threadId,
        turn: { id: turnId, status: 'completed' },
      },
    });
    // Emit delayed item/completed 25ms AFTER turn/completed (simulating Codex late command completion).
    setTimeout(() => {
      send({
        method: 'item/completed',
        params: {
          threadId,
          turnId,
          item: {
            id: 'cmd-unclosed',
            type: 'commandExecution',
            command: 'sleep 5',
            aggregatedOutput: 'late output\n',
            exitCode: 0,
            status: 'completed',
          },
        },
      });
    }, 25);
    return;
  }

  if (prompt.includes('[HANG_INTERRUPT]')) {
    hangInterrupt = true;
    send({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: { id: 'cmd-hang', type: 'commandExecution', command: 'sleep 99', status: 'in_progress' },
      },
    });
    return;
  }

  if (prompt.includes('[WAIT_INTERRUPT]') || prompt.includes('[LATE_INTERRUPT_ERROR]')) {
    send({
      method: 'item/started',
      params: {
        threadId,
        turnId,
        item: { id: 'cmd-wait', type: 'commandExecution', command: 'sleep 30', status: 'in_progress' },
      },
    });
    return;
  }

  if (prompt.includes('[TRAEX_OVERFLOW]')) {
    send({
      method: 'error',
      params: {
        threadId,
        turnId,
        willRetry: false,
        error: {
          message:
            "TraeCode CLI ran out of room in the model's context window. Start a new thread before retrying.",
          codexErrorInfo: 'contextWindowExceeded',
        },
      },
    });
    send({
      method: 'turn/completed',
      params: {
        threadId,
        turn: {
          id: turnId,
          status: 'failed',
          error: { message: 'Context window exceeded' },
        },
      },
    });
    activeTurnId = null;
    return;
  }

  if (prompt.includes('[RETRY_THEN_OK]')) {
    send({
      method: 'error',
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: 'stream disconnected before completion',
          additionalDetails: 'retry 1/5',
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
        },
      },
    });
  }

  // Test server -> client approval request auto-decline!
  if (prompt.includes('[ASK_APPROVAL]')) {
    const decision = await askClient('item/commandExecution/requestApproval', {
      command: 'rm -rf /',
    });
    record({ kind: 'approval_reply', decision });
    const elicitation = await askClient('mcpServer/elicitation/request', {
      prompt: 'Enter secret',
    });
    record({ kind: 'elicitation_reply', elicitation });
  }

  // Tool call
  send({
    method: 'item/started',
    params: {
      threadId,
      turnId,
      item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi', status: 'in_progress' },
    },
  });

  if (prompt.includes('[WAIT_STEER]')) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      steerResolve = (txt) => {
        clearTimeout(timer);
        resolve(txt);
      };
    });
  }

  if (interruptRequested) return;

  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: {
        id: 'cmd-1',
        type: 'commandExecution',
        command: 'echo hi',
        aggregatedOutput: 'hi\n',
        exitCode: 0,
        status: 'completed',
      },
    },
  });

  // Reasoning
  send({
    method: 'item/reasoning/summaryTextDelta',
    params: { threadId, turnId, itemId: 'reason-1', delta: 'Thinking step...' },
  });
  send({
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: { id: 'reason-1', type: 'reasoning', summary: ['Thinking step...'], content: [] },
    },
  });

  const replyText =
    steerTexts.length > 0
      ? `Reply (${mode}) with steer: ${steerTexts.join(', ')}`
      : `Reply (${mode}) for: ${prompt.slice(0, 40)}`;

  if (prompt.includes('[NO_DELTA]')) {
    // Older TraeX / non-delta item.completed only
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { id: 'msg-1', type: 'agentMessage', text: replyText },
      },
    });
  } else {
    // Modern Codex 0.167+ emits BOTH item/agentMessage/delta AND item/completed!
    const mid = Math.floor(replyText.length / 2);
    send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'msg-1', delta: replyText.slice(0, mid) },
    });
    send({
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'msg-1', delta: replyText.slice(mid) },
    });
    send({
      method: 'item/completed',
      params: {
        threadId,
        turnId,
        item: { id: 'msg-1', type: 'agentMessage', text: replyText },
      },
    });
  }

  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: {
        last: {
          inputTokens: 200,
          cachedInputTokens: 50,
          outputTokens: 30,
          reasoningOutputTokens: 12,
        },
        total: {
          inputTokens: 9999,
          cachedInputTokens: 5000,
          outputTokens: 999,
          reasoningOutputTokens: 400,
        },
      },
    },
  });

  activeTurnId = null;
  send({
    method: 'turn/completed',
    params: {
      threadId,
      turn: { id: turnId, status: 'completed' },
    },
  });

  if (prompt.includes('[CRASH_AFTER_TURN]')) {
    setTimeout(() => process.exit(1), 20);
  }
}
