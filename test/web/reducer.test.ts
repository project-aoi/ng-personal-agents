import { describe, expect, it } from 'vitest';
import type {
  ActiveTurnSnapshot,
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
});
