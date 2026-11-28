import { describe, expect, it } from 'vitest';
import type {
  ActiveTurnSnapshot,
  AgentsMdDto,
  MessageDto,
  SequencedLiveEvent,
  SessionDto,
} from '../../src/shared/protocol';
import {
  appReducer,
  createInitialState,
  mergeEarlierMessages,
  sortSessionIds,
  upsertToolStep,
} from '../../src/web/state/reducer';

function makeSession(overrides: Partial<SessionDto> = {}): SessionDto {
  return {
    id: 'sess_1',
    title: 'Main Session',
    cwd: '/home/desktop/dev',
    runner: 'claude',
    model: 'sonnet',
    transcriptRelPath: 'sessions/2026-11/2026-11-20_sess_1.md',
    pinned: false,
    archived: false,
    turnCount: 1,
    isRunning: false,
    linkedChannels: [],
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageDto> = {}): MessageDto {
  return {
    seq: 1,
    id: 'msg_1',
    sessionId: 'sess_1',
    role: 'user',
    status: 'done',
    sourceChannel: 'web',
    content: 'hello',
    attachments: [],
    createdAt: 1500,
    ...overrides,
  };
}

function makeTurn(overrides: Partial<ActiveTurnSnapshot> = {}): ActiveTurnSnapshot {
  return {
    turnId: 'turn_1',
    sessionId: 'sess_1',
    runner: 'claude',
    model: 'sonnet',
    sourceChannel: 'web',
    startedAt: 2000,
    status: 'running',
    thinkingText: 'initial thinking ',
    partialText: 'Hello ',
    tools: [],
    eventSeq: 10,
    ...overrides,
  };
}

describe('WebUI pure state reducer & SSE overlap-dedup', () => {
  it('sorts sessions by pinned DESC then updatedAt DESC', () => {
    const sessions: Record<string, SessionDto> = {
      a: makeSession({ id: 'a', updatedAt: 1000, pinned: false }),
      b: makeSession({ id: 'b', updatedAt: 5000, pinned: false }),
      c: makeSession({ id: 'c', updatedAt: 500, pinned: true }),
      d: makeSession({ id: 'd', updatedAt: 2000, pinned: true }),
    };
    expect(sortSessionIds(sessions)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('hydrates mid-turn ActiveTurnSnapshot and ignores overlapping SSE deltas <= eventSeq', () => {
    let state = createInitialState();
    const session = makeSession({ isRunning: true, activeTurnId: 'turn_1' });
    const snapshot = makeTurn({ eventSeq: 10, partialText: 'Hello ', thinkingText: 'Plan: ' });

    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_1',
      data: {
        session,
        messages: [makeMessage({ id: 'u1', seq: 1, content: 'Hi' })],
        hasMore: false,
        activeTurn: snapshot,
        queuedMessages: [],
        eventSeq: 10,
      },
    });

    expect(state.histories['sess_1']?.hydratedEventSeq).toBe(10);
    expect(state.histories['sess_1']?.activeTurn?.partialText).toBe('Hello ');

    // Overlap event (seq 9 <= 10) MUST be ignored
    const overlapEvent: SequencedLiveEvent = {
      seq: 9,
      timestamp: 2001,
      event: {
        type: 'turn_delta',
        sessionId: 'sess_1',
        turnId: 'turn_1',
        textDelta: 'Hello ',
      },
    };
    state = appReducer(state, { type: 'LIVE_EVENT', envelope: overlapEvent });
    expect(state.histories['sess_1']?.activeTurn?.partialText).toBe('Hello ');

    // Exact boundary event (seq 10 <= 10) MUST also be ignored
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: { ...overlapEvent, seq: 10 },
    });
    expect(state.histories['sess_1']?.activeTurn?.partialText).toBe('Hello ');

    // Fresh event (seq 11 > 10) appends cleanly
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 11,
        timestamp: 2010,
        event: {
          type: 'turn_delta',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          textDelta: 'world!',
          thinkingDelta: 'done.',
        },
      },
    });
    expect(state.histories['sess_1']?.activeTurn?.partialText).toBe('Hello world!');
    expect(state.histories['sess_1']?.activeTurn?.thinkingText).toBe('Plan: done.');
    expect(state.lastEventSeq).toBe(11);
  });

  it('upserts live tool steps and performs atomic turn_completed swap without flicker or duplicates', () => {
    let state = createInitialState();
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_1',
      data: {
        session: makeSession({ isRunning: true, activeTurnId: 'turn_1' }),
        messages: [makeMessage({ id: 'u1', seq: 1 })],
        hasMore: false,
        activeTurn: makeTurn({ eventSeq: 5, partialText: 'Checking…' }),
        queuedMessages: [],
        eventSeq: 5,
      },
    });

    // Tool start
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 6,
        timestamp: 2100,
        event: {
          type: 'turn_tool',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          step: {
            toolUseId: 'tu_1',
            toolName: 'Bash',
            inputSummary: 'git status',
            input: { command: 'git status' },
            startedAt: 2100,
          },
        },
      },
    });

    // Tool end preserves original input while adding output & duration
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 7,
        timestamp: 2300,
        event: {
          type: 'turn_tool',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          step: {
            toolUseId: 'tu_1',
            toolName: 'Bash',
            outputSummary: 'nothing to commit',
            startedAt: 2100,
            endedAt: 2300,
            durationMs: 200,
            isError: false,
          },
        },
      },
    });

    const tools = state.histories['sess_1']?.activeTurn?.tools ?? [];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.input).toEqual({ command: 'git status' });
    expect(tools[0]?.outputSummary).toBe('nothing to commit');

    // Atomic turn_completed replaces activeTurn with persisted MessageDto
    const finalMsg = makeMessage({
      id: 'a1',
      seq: 2,
      role: 'assistant',
      content: 'All clean.',
      createdAt: 2400,
      trace: {
        runner: 'claude',
        model: 'sonnet',
        tools,
      },
    });

    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 8,
        timestamp: 2400,
        event: {
          type: 'turn_completed',
          sessionId: 'sess_1',
          turnId: 'turn_1',
          status: 'done',
          message: finalMsg,
        },
      },
    });

    expect(state.histories['sess_1']?.activeTurn).toBeNull();
    expect(state.sessions['sess_1']?.isRunning).toBe(false);
    expect(state.sessions['sess_1']?.lastMessagePreview).toBe('All clean.');
    expect(state.histories['sess_1']?.messages.map((m) => m.id)).toEqual(['u1', 'a1']);

    // Duplicate message_created for same message ID does not duplicate
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 9,
        timestamp: 2401,
        event: { type: 'message_created', sessionId: 'sess_1', message: finalMsg },
      },
    });
    expect(state.histories['sess_1']?.messages).toHaveLength(2);
  });

  it('tracks queued messages separately and promotes them on message_updated', () => {
    let state = createInitialState();
    const qm = makeMessage({ id: 'q1', seq: 10, status: 'queued', content: 'next step' });

    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 1,
        timestamp: 3000,
        event: { type: 'message_created', sessionId: 'sess_1', message: qm },
      },
    });
    expect(state.histories['sess_1']?.queuedMessages.map((m) => m.id)).toEqual(['q1']);
    expect(state.histories['sess_1']?.messages).toHaveLength(0);

    // Promoted to running
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 2,
        timestamp: 3100,
        event: {
          type: 'message_updated',
          sessionId: 'sess_1',
          message: { ...qm, status: 'running' },
        },
      },
    });
    expect(state.histories['sess_1']?.queuedMessages).toHaveLength(0);
    expect(state.histories['sess_1']?.messages.map((m) => m.id)).toEqual(['q1']);
  });

  it('detects serverEpoch changes on hello and resync_required events', () => {
    let state = createInitialState();
    state = appReducer(state, {
      type: 'SESSIONS_LOADED',
      sessions: [makeSession({ id: 'sess_1', isRunning: false })],
    });

    // First hello establishes epoch and reconciles runningSessionIds
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 1,
        timestamp: 1000,
        event: {
          type: 'hello',
          serverEpoch: 'epoch_A',
          latestSeq: 12,
          runningSessionIds: ['sess_1'],
          channels: [],
          authRequired: false,
        },
      },
    });
    expect(state.serverEpoch).toBe('epoch_A');
    expect(state.resyncNeeded).toBe(false);
    expect(state.sessions['sess_1']?.isRunning).toBe(true);

    // Daemon restart produces new serverEpoch -> flags resyncNeeded
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 1,
        timestamp: 5000,
        event: {
          type: 'hello',
          serverEpoch: 'epoch_B',
          latestSeq: 1,
          runningSessionIds: [],
          channels: [],
          authRequired: false,
        },
      },
    });
    expect(state.serverEpoch).toBe('epoch_B');
    expect(state.resyncNeeded).toBe(true);
    expect(state.sessions['sess_1']?.isRunning).toBe(false);

    state = appReducer(state, { type: 'RESYNC_CLEARED' });
    expect(state.resyncNeeded).toBe(false);

    // Explicit resync_required also triggers resync
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 99,
        timestamp: 6000,
        event: { type: 'resync_required', serverEpoch: 'epoch_B', latestSeq: 2500 },
      },
    });
    expect(state.resyncNeeded).toBe(true);
    expect(state.lastEventSeq).toBe(2500);
  });

  it('merges earlier paginated messages cleanly and cleans up drafts on session delete', () => {
    const merged = mergeEarlierMessages(
      [makeMessage({ id: 'm3', seq: 3 }), makeMessage({ id: 'm4', seq: 4 })],
      [makeMessage({ id: 'm1', seq: 1 }), makeMessage({ id: 'm3', seq: 3 })],
    );
    expect(merged.map((m) => m.id)).toEqual(['m1', 'm3', 'm4']);

    let state = createInitialState();
    state = appReducer(state, { type: 'SESSIONS_LOADED', sessions: [makeSession({ id: 'sess_1' })] });
    state = appReducer(state, { type: 'DRAFT_SET', sessionId: 'sess_1', text: 'unsent note' });
    expect(state.drafts['sess_1']).toBe('unsent note');

    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 2,
        timestamp: 4000,
        event: { type: 'session_deleted', sessionId: 'sess_1' },
      },
    });
    expect(state.sessions['sess_1']).toBeUndefined();
    expect(state.drafts['sess_1']).toBeUndefined();
  });

  it('handles wechat_qr, pairing_updated, outbox_updated and tool step upsert helper', () => {
    let state = createInitialState();
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 3,
        timestamp: 4000,
        event: {
          type: 'wechat_qr',
          state: 'scanned',
          message: '请在手机端确认',
        },
      },
    });
    expect(state.wechatQr.state).toBe('scanned');

    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 4,
        timestamp: 4001,
        event: { type: 'outbox_updated', pending: 2, failed: 1 },
      },
    });
    expect(state.outboxCounts).toEqual({ pending: 2, failed: 1 });

    const steps = upsertToolStep(
      [{ toolUseId: 'a', toolName: 'Read', inputSummary: 'foo.ts', startedAt: 10 }],
      { toolUseId: 'a', toolName: 'Read', startedAt: 10, endedAt: 30, durationMs: 20 },
    );
    expect(steps[0]?.inputSummary).toBe('foo.ts');
    expect(steps[0]?.durationMs).toBe(20);
  });

  it('replays in-flight SSE deltas and turn_completed that arrived while GET /messages hydration was pending', () => {
    let state = createInitialState();
    const sessA = makeSession({ id: 'sess_a', isRunning: true, activeTurnId: 'turn_a' });
    const sessB = makeSession({ id: 'sess_b', isRunning: true, activeTurnId: 'turn_b' });
    state = appReducer(state, { type: 'SESSIONS_LOADED', sessions: [sessA, sessB] });

    // Background SSE events arrive for sess_a (seq 101 & 102) BEFORE GET /messages (captured at seq 100) resolves!
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 101,
        timestamp: 5010,
        event: {
          type: 'turn_delta',
          sessionId: 'sess_a',
          turnId: 'turn_a',
          textDelta: ' world!',
        },
      },
    });
    const finalMsg = makeMessage({
      id: 'msg_final_a',
      sessionId: 'sess_a',
      seq: 20,
      role: 'assistant',
      status: 'done',
      content: 'Hello world!',
      createdAt: 5020,
    });
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 102,
        timestamp: 5020,
        event: {
          type: 'turn_completed',
          sessionId: 'sess_a',
          turnId: 'turn_a',
          status: 'done',
          message: finalMsg,
        },
      },
    });

    // Now the stale REST hydration captured at eventSeq = 100 arrives!
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_a',
      data: {
        session: sessA,
        messages: [makeMessage({ id: 'u_a', sessionId: 'sess_a', seq: 19, content: 'hi' })],
        hasMore: false,
        activeTurn: makeTurn({
          turnId: 'turn_a',
          sessionId: 'sess_a',
          partialText: 'Hello',
          eventSeq: 100,
        }),
        queuedMessages: [],
        eventSeq: 100,
      },
    });

    // Must NOT revert to frozen activeTurn — seq 101 & 102 were replayed cleanly!
    expect(state.histories['sess_a']?.activeTurn).toBeNull();
    expect(state.sessions['sess_a']?.isRunning).toBe(false);
    expect(state.histories['sess_a']?.messages.map((m) => m.id)).toEqual(['u_a', 'msg_final_a']);

    // Also test mid-stream delta replay (turn still running on sess_b)
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 105,
        timestamp: 5050,
        event: {
          type: 'turn_delta',
          sessionId: 'sess_b',
          turnId: 'turn_b',
          textDelta: ' streamed chunk',
        },
      },
    });
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_b',
      data: {
        session: sessB,
        messages: [makeMessage({ id: 'u_b', sessionId: 'sess_b', seq: 1, content: 'go' })],
        hasMore: false,
        activeTurn: makeTurn({
          turnId: 'turn_b',
          sessionId: 'sess_b',
          partialText: 'Prefix',
          eventSeq: 104,
        }),
        queuedMessages: [],
        eventSeq: 104,
      },
    });
    expect(state.histories['sess_b']?.activeTurn?.partialText).toBe('Prefix streamed chunk');
    expect(state.histories['sess_b']?.activeTurn?.status).toBe('Writing…');
  });

  it('resets lastEventSeq and cached hydratedEventSeq watermarks on daemon restart (new serverEpoch)', () => {
    let state = createInitialState();
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 500,
        timestamp: 1000,
        event: {
          type: 'hello',
          serverEpoch: 'epoch_old',
          latestSeq: 500,
          runningSessionIds: [],
          channels: [],
          authRequired: false,
        },
      },
    });
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_1',
      data: {
        session: makeSession({ id: 'sess_1' }),
        messages: [],
        hasMore: false,
        activeTurn: null,
        queuedMessages: [],
        eventSeq: 500,
      },
    });
    expect(state.lastEventSeq).toBe(500);
    expect(state.histories['sess_1']?.hydratedEventSeq).toBe(500);

    // Daemon restarts with low event sequence in a brand-new epoch
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 3,
        timestamp: 9000,
        event: {
          type: 'hello',
          serverEpoch: 'epoch_new',
          latestSeq: 3,
          runningSessionIds: [],
          channels: [],
          authRequired: false,
        },
      },
    });
    expect(state.serverEpoch).toBe('epoch_new');
    expect(state.lastEventSeq).toBe(3);
    expect(state.resyncNeeded).toBe(true);
    expect(state.histories['sess_1']?.hydratedEventSeq).toBe(0);

    // Subsequent low-seq live turn in new epoch is NOT dropped!
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 4,
        timestamp: 9010,
        event: {
          type: 'turn_started',
          sessionId: 'sess_1',
          turn: makeTurn({ turnId: 'turn_new', eventSeq: 4, partialText: '' }),
        },
      },
    });
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 5,
        timestamp: 9020,
        event: {
          type: 'turn_delta',
          sessionId: 'sess_1',
          turnId: 'turn_new',
          textDelta: 'Fresh output',
        },
      },
    });
    expect(state.histories['sess_1']?.activeTurn?.partialText).toBe('Fresh output');
  });

  it('prevents stale replayed queued message_created from regressing promoted messages and preserves active/archived partitions', () => {
    let state = createInitialState();
    const active = makeSession({ id: 's_active', archived: false });
    const archived = makeSession({ id: 's_arch', archived: true });

    state = appReducer(state, { type: 'SESSIONS_LOADED', sessions: [active], archived: false });
    state = appReducer(state, { type: 'SESSIONS_LOADED', sessions: [archived], archived: true });
    expect(Object.keys(state.sessions).sort()).toEqual(['s_active', 's_arch']);

    const runningMsg = makeMessage({ id: 'm1', sessionId: 's_active', seq: 10, status: 'running' });
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 's_active',
      data: {
        session: active,
        messages: [runningMsg],
        hasMore: false,
        activeTurn: null,
        queuedMessages: [],
        eventSeq: 20,
      },
    });

    // Stale queued message_created at seq 15 <= watermark 20 must NOT regress m1 back to queued!
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 15,
        timestamp: 1000,
        event: {
          type: 'message_created',
          sessionId: 's_active',
          message: { ...runningMsg, status: 'queued' },
        },
      },
    });
    expect(state.histories['s_active']?.queuedMessages).toHaveLength(0);
    expect(state.histories['s_active']?.messages[0]?.status).toBe('running');

    // Command output persists across hydration and clears when a new turn starts
    state = appReducer(state, {
      type: 'COMMAND_OUTPUT_SET',
      sessionId: 's_active',
      output: { id: 'cmd_1', command: '/status', reply: 'State: idle', createdAt: 2000 },
    });
    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 's_active',
      data: {
        session: active,
        messages: [runningMsg],
        hasMore: false,
        activeTurn: null,
        queuedMessages: [],
        eventSeq: 21,
      },
    });
    expect(state.histories['s_active']?.commandOutput?.reply).toBe('State: idle');

    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 22,
        timestamp: 2100,
        event: {
          type: 'turn_started',
          sessionId: 's_active',
          turn: makeTurn({ sessionId: 's_active', turnId: 't2', eventSeq: 22 }),
        },
      },
    });
    expect(state.histories['s_active']?.commandOutput).toBeNull();
  });

  it('applies optimistic INTERRUPT_REQUESTED and heals stale isRunning on ACTIVE_TURN_CLEARED', () => {
    let state = createInitialState();
    const runningSession = makeSession({
      id: 'sess_int',
      isRunning: true,
      activeTurnId: 'turn_int',
    });

    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_int',
      data: {
        session: runningSession,
        messages: [makeMessage({ id: 'u1', sessionId: 'sess_int', seq: 1 })],
        hasMore: false,
        activeTurn: makeTurn({
          sessionId: 'sess_int',
          turnId: 'turn_int',
          status: 'Writing…',
          eventSeq: 10,
        }),
        queuedMessages: [],
        eventSeq: 10,
      },
    });

    // 0ms optimistic feedback when user clicks Stop
    state = appReducer(state, { type: 'INTERRUPT_REQUESTED', sessionId: 'sess_int' });
    expect(state.histories['sess_int']?.activeTurn?.status).toBe('Interrupting…');

    // In-flight text delta arriving right after Stop must NOT overwrite Interrupting… alert status
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 11,
        timestamp: 2500,
        event: {
          type: 'turn_delta',
          sessionId: 'sess_int',
          turnId: 'turn_int',
          textDelta: 'trailing chunk',
        },
      },
    });
    expect(state.histories['sess_int']?.activeTurn?.status).toBe('Interrupting…');

    // Server returns interrupted: false or activeTurn: null -> ACTIVE_TURN_CLEARED heals stuck running state
    state = appReducer(state, { type: 'ACTIVE_TURN_CLEARED', sessionId: 'sess_int' });
    expect(state.histories['sess_int']?.activeTurn).toBeNull();
    expect(state.sessions['sess_int']?.isRunning).toBe(false);
    expect(state.sessions['sess_int']?.activeTurnId).toBeUndefined();
    expect(state.histories['sess_int']?.lastCompletedTurnId).toBe('turn_int');

    // Also heals stale session.isRunning === true even when activeTurn was already null
    state = appReducer(state, {
      type: 'SESSION_UPSERT',
      session: makeSession({ id: 'sess_stale', isRunning: true, activeTurnId: 'turn_ghost' }),
    });
    state = appReducer(state, { type: 'INTERRUPT_REQUESTED', sessionId: 'sess_stale' });
    state = appReducer(state, { type: 'ACTIVE_TURN_CLEARED', sessionId: 'sess_stale' });
    expect(state.sessions['sess_stale']?.isRunning).toBe(false);
    expect(state.sessions['sess_stale']?.activeTurnId).toBeUndefined();
  });

  it('guards SESSIONS_LOADED against resurrecting stale isRunning: true after a turn finishes', () => {
    let state = createInitialState();
    const runningSnap = makeSession({
      id: 'sess_guard',
      isRunning: true,
      activeTurnId: 'turn_old',
      updatedAt: 3000,
      lastMessagePreview: 'Working…',
    });

    state = appReducer(state, {
      type: 'HISTORY_HYDRATED',
      sessionId: 'sess_guard',
      data: {
        session: runningSnap,
        messages: [makeMessage({ id: 'u1', sessionId: 'sess_guard', seq: 1 })],
        hasMore: false,
        activeTurn: makeTurn({
          sessionId: 'sess_guard',
          turnId: 'turn_old',
          eventSeq: 30,
        }),
        queuedMessages: [],
        eventSeq: 30,
      },
    });

    // Turn completes via SSE -> session is now idle (isRunning: false, activeTurn: null)
    const doneMsg = makeMessage({
      id: 'a1',
      sessionId: 'sess_guard',
      turnId: 'turn_old',
      seq: 2,
      role: 'assistant',
      status: 'done',
      content: 'Finished answer',
      createdAt: 4000,
    });
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 31,
        timestamp: 4000,
        event: {
          type: 'turn_completed',
          sessionId: 'sess_guard',
          turnId: 'turn_old',
          status: 'done',
          message: doneMsg,
        },
      },
    });
    expect(state.sessions['sess_guard']?.isRunning).toBe(false);
    expect(state.histories['sess_guard']?.activeTurn).toBeNull();

    // Case 1: Out-of-order SESSIONS_LOADED with empty activeTurnId must NOT flip isRunning back to true
    state = appReducer(state, {
      type: 'SESSIONS_LOADED',
      sessions: [
        makeSession({
          id: 'sess_guard',
          isRunning: true,
          activeTurnId: undefined,
          updatedAt: 5000,
        }),
      ],
      archived: false,
    });
    expect(state.sessions['sess_guard']?.isRunning).toBe(false);

    // Case 2: Out-of-order SESSIONS_LOADED carrying already-completed turn_old must NOT resurrect running
    state = appReducer(state, {
      type: 'SESSIONS_LOADED',
      sessions: [
        makeSession({
          id: 'sess_guard',
          isRunning: true,
          activeTurnId: 'turn_old',
          updatedAt: 5500,
        }),
      ],
      archived: false,
    });
    expect(state.sessions['sess_guard']?.isRunning).toBe(false);

    // Case 3: Out-of-order SESSIONS_LOADED with older/equal updatedAt must NOT resurrect running
    state = appReducer(state, {
      type: 'SESSIONS_LOADED',
      sessions: [
        makeSession({
          id: 'sess_guard',
          isRunning: true,
          activeTurnId: 'turn_mystery',
          updatedAt: 4000,
        }),
      ],
      archived: false,
    });
    expect(state.sessions['sess_guard']?.isRunning).toBe(false);

    // Case 4: Genuinely newer non-empty activeTurnId with strictly newer updatedAt IS accepted
    state = appReducer(state, {
      type: 'SESSIONS_LOADED',
      sessions: [
        makeSession({
          id: 'sess_guard',
          isRunning: true,
          activeTurnId: 'turn_brand_new',
          updatedAt: 6000,
        }),
      ],
      archived: false,
    });
    expect(state.sessions['sess_guard']?.isRunning).toBe(true);
    expect(state.sessions['sess_guard']?.activeTurnId).toBe('turn_brand_new');
  });

  it('removes a cancelled queued message from queuedMessages immediately on MESSAGE_UPSERT', () => {
    let state = createInitialState();
    const qm = makeMessage({
      id: 'q_cancel_1',
      sessionId: 'sess_1',
      seq: 12,
      status: 'queued',
      content: 'please wait',
    });

    state = appReducer(state, { type: 'MESSAGE_UPSERT', sessionId: 'sess_1', message: qm });
    expect(state.histories['sess_1']?.queuedMessages.map((m) => m.id)).toEqual(['q_cancel_1']);

    state = appReducer(state, {
      type: 'MESSAGE_UPSERT',
      sessionId: 'sess_1',
      message: { ...qm, status: 'interrupted' },
    });
    expect(state.histories['sess_1']?.queuedMessages).toHaveLength(0);
    expect(state.histories['sess_1']?.messages[0]?.status).toBe('interrupted');
  });

  it('stores AGENTS.md via AGENTS_MD_SET and updates live on agents_md_updated SSE event', () => {
    let state = createInitialState();
    expect(state.agentsMd).toBeNull();

    const initialDoc: AgentsMdDto = {
      path: '/home/desktop/.ng-personal-agents/AGENTS.md',
      content: '# Rules\n\n- Use Chinese',
      hash: 'sha256_aaa',
      sizeBytes: 23,
      updatedAt: 1000,
    };
    state = appReducer(state, { type: 'AGENTS_MD_SET', agentsMd: initialDoc });
    expect(state.agentsMd).toEqual(initialDoc);

    const updatedDoc: AgentsMdDto = {
      path: '/home/desktop/.ng-personal-agents/AGENTS.md',
      content: '# Rules\n\n- Use Chinese\n- Run tests before commit',
      hash: 'sha256_bbb',
      sizeBytes: 49,
      updatedAt: 2500,
    };
    state = appReducer(state, {
      type: 'LIVE_EVENT',
      envelope: {
        seq: 42,
        timestamp: 2500,
        event: { type: 'agents_md_updated', agentsMd: updatedDoc },
      },
    });
    expect(state.agentsMd).toEqual(updatedDoc);
    expect(state.lastEventSeq).toBe(42);
  });
});

describe('Voice synthesis SSE and history hydration', () => {
  it('carries active IDs on reload and replays in-flight failure and retry transitions after the watermark', () => {
    const session = makeSession();
    const voice = (state: ReturnType<typeof createInitialState>, seq: number, event: SequencedLiveEvent['event']) =>
      appReducer(state, { type: 'LIVE_EVENT', envelope: { seq, timestamp: seq, event } });
    const data = {
      session, messages: [makeMessage({ id: 'm1', role: 'assistant' })], hasMore: false, activeTurn: null,
      queuedMessages: [], eventSeq: 10, synthesizingMessageIds: ['m1'],
    };
    const failed = voice(createInitialState(), 11, {
      type: 'message_voice_state', sessionId: session.id, messageId: 'm1', status: 'error', error: '稍后重试',
    });
    const hydrated = appReducer(failed, { type: 'HISTORY_HYDRATED', sessionId: session.id, data });
    expect(hydrated.histories[session.id]?.voiceStates?.m1).toEqual({ status: 'error', error: '稍后重试' });
    const active = voice(hydrated, 12, { type: 'message_voice_state', sessionId: session.id, messageId: 'm1', status: 'synthesizing' });
    expect(active.histories[session.id]?.voiceStates?.m1).toEqual({ status: 'synthesizing' });
    const ready = voice(active, 13, { type: 'message_voice_state', sessionId: session.id, messageId: 'm1', status: 'ready' });
    expect(ready.histories[session.id]?.voiceStates?.m1).toBeUndefined();
    const overlap = voice(ready, 9, { type: 'message_voice_state', sessionId: session.id, messageId: 'm1', status: 'synthesizing' });
    expect(overlap.histories[session.id]?.voiceStates?.m1).toBeUndefined();
  });

  it('does not overwrite a newer live TTS configuration with a stale bootstrap snapshot', () => {
    const summary = { enabled: true, configured: true, provider: 'google-gemini', model: 'gemini-3.8-flash-tts', voice: 'Leda', defaultMode: 'auto', ffmpegAvailable: true } as const;
    const live = appReducer(createInitialState(), { type: 'LIVE_EVENT', envelope: {
      seq: 17, timestamp: 17, event: { type: 'tts_config_updated', summary },
    } });
    const stale = appReducer(live, { type: 'TTS_SUMMARY_SET', startedAtSeq: 16, summary: { ...summary, enabled: false } });
    expect(stale.ttsSummary).toEqual(summary);
    const fresh = appReducer(stale, { type: 'TTS_SUMMARY_SET', startedAtSeq: 17, summary: { ...summary, enabled: false } });
    expect(fresh.ttsSummary?.enabled).toBe(false);
  });
});
