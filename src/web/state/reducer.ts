// Pure immutable WebUI state & SSE reducer (zero DOM imports — fast Node Vitest coverage).
// Guarantees:
// 1. ActiveTurnSnapshot hydration + eventSeq overlap dedup + in-flight SSE replay (zero dropped tokens).
// 2. Atomic turn_completed handover (replaces activeTurn with final MessageDto in 1 step, zero flicker).
// 3. Server epoch restart resets watermarks & lastEventSeq cleanly (zero frozen sessions / resync loops).
// 4. Sorted session order (`pinned DESC, updatedAt DESC`), archived/active partitioning, and live isRunning sync.
// 5. Queued messages stay separated cleanly until promoted to running/steered/done.

import type {
  ActiveTurnSnapshot,
  AgentsMdDto,
  AllowlistEntryDto,
  ChannelStatusDto,
  LiveEvent,
  MessageDto,
  MessageVoiceState,
  PairingRequestDto,
  RunnerInfoDto,
  SequencedLiveEvent,
  SessionDto,
  SessionHistoryResponse,
  SystemPreferencesDto,
  ToolTraceStep,
  TtsSummaryDto,
} from '../../shared/protocol';

const RECENT_LIVE_EVENTS_LIMIT = 160;

export interface CommandOutputState {
  id: string;
  command: string;
  reply: string;
  createdAt: number;
}

export interface SessionHistoryState {
  loaded: boolean;
  messages: MessageDto[];
  hasMore: boolean;
  activeTurn: ActiveTurnSnapshot | null;
  queuedMessages: MessageDto[];
  /** Watermark EventBus seq from REST hydration; SSE streaming events <= this seq are skipped. */
  hydratedEventSeq: number;
  voiceStates?: Record<string, MessageVoiceState>;
  /** Most recently completed/cleared turnId so stale SESSIONS_LOADED cannot resurrect it. */
  lastCompletedTurnId?: string;
  /** Ephemeral inline reply from Web slash commands like `/help` or `/status`. */
  commandOutput?: CommandOutputState | null;
}

export interface WechatQrState {
  state: 'idle' | 'qrcode' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrDataUrl?: string;
  qrUrl?: string;
  message?: string;
}

export interface ToastItem {
  id: string;
  tone: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

export interface AppState {
  authChecked: boolean;
  authRequired: boolean;
  authenticated: boolean;
  connectionState: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  serverEpoch: string | null;
  lastEventSeq: number;
  resyncNeeded: boolean;
  sessionsLoaded: boolean;
  sessions: Record<string, SessionDto>;
  sessionOrder: string[];
  histories: Record<string, SessionHistoryState>;
  /** Bounded ring of recent session-scoped SSE envelopes to replay over in-flight REST hydrations. */
  recentLiveEvents: SequencedLiveEvent[];
  runners: RunnerInfoDto[];
  channels: ChannelStatusDto[];
  pairing: {
    pending: PairingRequestDto[];
    allowlist: AllowlistEntryDto[];
  };
  outboxCounts: { pending: number; failed: number };
  wechatQr: WechatQrState;
  preferences: SystemPreferencesDto | null;
  ttsSummary: TtsSummaryDto | null;
  ttsEventSeq: number;
  agentsMd: AgentsMdDto | null;
  drafts: Record<string, string>;
  toasts: ToastItem[];
}

export function createInitialState(): AppState {
  return {
    authChecked: false,
    authRequired: false,
    authenticated: true,
    connectionState: 'disconnected',
    serverEpoch: null,
    lastEventSeq: 0,
    resyncNeeded: false,
    sessionsLoaded: false,
    sessions: {},
    sessionOrder: [],
    histories: {},
    recentLiveEvents: [],
    runners: [],
    channels: [],
    pairing: { pending: [], allowlist: [] },
    outboxCounts: { pending: 0, failed: 0 },
    wechatQr: { state: 'idle' },
    preferences: null,
    ttsSummary: null,
    ttsEventSeq: 0,
    agentsMd: null,
    drafts: {},
    toasts: [],
  };
}

export function sortSessionIds(sessions: Record<string, SessionDto>): string[] {
  return Object.values(sessions)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.id.localeCompare(b.id);
    })
    .map((s) => s.id);
}

export function upsertMessageSorted(existing: MessageDto[], incoming: MessageDto): MessageDto[] {
  const idx = existing.findIndex((m) => m.id === incoming.id);
  let next: MessageDto[];
  if (idx >= 0) {
    next = existing.slice();
    next[idx] = incoming;
  } else {
    next = [...existing, incoming];
  }
  next.sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.createdAt - b.createdAt;
  });
  return next;
}

export function mergeEarlierMessages(
  existing: MessageDto[],
  earlier: MessageDto[],
): MessageDto[] {
  const byId = new Map<string, MessageDto>();
  for (const m of earlier) byId.set(m.id, m);
  for (const m of existing) byId.set(m.id, m);
  return Array.from(byId.values()).sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.createdAt - b.createdAt;
  });
}

export function upsertToolStep(tools: ToolTraceStep[], step: ToolTraceStep): ToolTraceStep[] {
  const idx = tools.findIndex((t) => t.toolUseId === step.toolUseId);
  if (idx < 0) return [...tools, step];
  const next = tools.slice();
  const prev = next[idx]!;
  next[idx] = {
    ...prev,
    ...step,
    input: step.input ?? prev.input,
    inputSummary: step.inputSummary ?? prev.inputSummary,
  };
  return next;
}

function emptyHistory(): SessionHistoryState {
  return {
    loaded: false,
    messages: [],
    hasMore: false,
    activeTurn: null,
    queuedMessages: [],
    hydratedEventSeq: 0,
    commandOutput: null,
  };
}

function isAlertTurnStatus(status?: string): boolean {
  return /^(?:interrupting|recovering|retrying|compacting)/i.test((status ?? '').trim());
}

function getReplayableSessionId(event: LiveEvent): string | null {
  switch (event.type) {
    case 'message_created':
    case 'message_updated':
    case 'message_voice_state':
    case 'turn_started':
    case 'turn_delta':
    case 'turn_tool':
    case 'turn_status':
    case 'turn_completed':
      return event.sessionId;
    default:
      return null;
  }
}

function appendRecentLiveEvent(
  recent: SequencedLiveEvent[],
  envelope: SequencedLiveEvent,
): SequencedLiveEvent[] {
  if (!getReplayableSessionId(envelope.event)) return recent;
  if (recent.some((e) => e.seq === envelope.seq)) return recent;
  const next = [...recent, envelope];
  return next.length > RECENT_LIVE_EVENTS_LIMIT
    ? next.slice(next.length - RECENT_LIVE_EVENTS_LIMIT)
    : next;
}

function resetHistoriesForEpoch(
  histories: Record<string, SessionHistoryState>,
  runningSet?: Set<string>,
): Record<string, SessionHistoryState> {
  const next: Record<string, SessionHistoryState> = {};
  for (const [sid, hist] of Object.entries(histories)) {
    next[sid] = {
      ...hist,
      loaded: false,
      hydratedEventSeq: 0,
      voiceStates: undefined,
      activeTurn: runningSet && runningSet.has(sid) ? hist.activeTurn : null,
    };
  }
  return next;
}

function isStaleRunningSessionSnapshot(
  incoming: SessionDto,
  existing: SessionDto | undefined,
  history: SessionHistoryState | undefined,
): boolean {
  if (!incoming.isRunning) return false;
  if (!existing || existing.isRunning !== false) return false;
  if (!history?.loaded || history.activeTurn !== null) return false;

  const turnId = incoming.activeTurnId?.trim();
  if (!turnId) return true;
  if (history.lastCompletedTurnId === turnId) return true;
  if (history.messages.some((m) => m.turnId === turnId)) return true;
  if (incoming.updatedAt <= existing.updatedAt) return true;
  return false;
}

export type AppAction =
  | { type: 'AUTH_SET'; authRequired: boolean; authenticated: boolean }
  | { type: 'CONNECTION_SET'; state: AppState['connectionState'] }
  | { type: 'RESYNC_CLEARED' }
  | { type: 'SESSIONS_LOADED'; sessions: SessionDto[]; archived?: boolean }
  | { type: 'SESSION_UPSERT'; session: SessionDto }
  | { type: 'SESSION_REMOVED'; sessionId: string }
  | { type: 'HISTORY_HYDRATED'; sessionId: string; data: SessionHistoryResponse }
  | { type: 'HISTORY_PREPENDED'; sessionId: string; messages: MessageDto[]; hasMore: boolean }
  | { type: 'MESSAGE_UPSERT'; sessionId: string; message: MessageDto }
  | { type: 'INTERRUPT_REQUESTED'; sessionId: string }
  | { type: 'ACTIVE_TURN_CLEARED'; sessionId: string }
  | { type: 'COMMAND_OUTPUT_SET'; sessionId: string; output: CommandOutputState | null }
  | { type: 'RUNNERS_SET'; runners: RunnerInfoDto[] }
  | { type: 'RUNNER_UPDATED'; runner: RunnerInfoDto }
  | { type: 'CHANNELS_SET'; channels: ChannelStatusDto[] }
  | { type: 'CHANNEL_UPDATED'; channel: ChannelStatusDto }
  | { type: 'PAIRING_SET'; pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] }
  | { type: 'OUTBOX_COUNTS_SET'; pending: number; failed: number }
  | { type: 'WECHAT_QR_SET'; qr: WechatQrState }
  | { type: 'TTS_SUMMARY_SET'; summary: TtsSummaryDto | null; startedAtSeq: number }
  | { type: 'PREFERENCES_SET'; preferences: SystemPreferencesDto }
  | { type: 'AGENTS_MD_SET'; agentsMd: AgentsMdDto }
  | { type: 'DRAFT_SET'; sessionId: string; text: string }
  | { type: 'TOAST_PUSH'; toast: ToastItem }
  | { type: 'TOAST_DISMISS'; id: string }
  | { type: 'LIVE_EVENT'; envelope: SequencedLiveEvent };

function applyMessageToHistory(
  history: SessionHistoryState,
  message: MessageDto,
): SessionHistoryState {
  if (message.status === 'queued') {
    return {
      ...history,
      queuedMessages: upsertMessageSorted(history.queuedMessages, message),
      messages: history.messages.filter((m) => m.id !== message.id),
    };
  }
  return {
    ...history,
    queuedMessages: history.queuedMessages.filter((m) => m.id !== message.id),
    messages: upsertMessageSorted(history.messages, message),
  };
}

export function applyLiveEvent(
  state: AppState,
  envelope: SequencedLiveEvent,
  opts: { record?: boolean } = {},
): AppState {
  const { seq, event } = envelope;
  const nextSeq = Math.max(state.lastEventSeq, seq);
  const recentLiveEvents =
    opts.record === false ? state.recentLiveEvents : appendRecentLiveEvent(state.recentLiveEvents, envelope);

  switch (event.type) {
    case 'hello': {
      const epochChanged =
        state.serverEpoch !== null && state.serverEpoch !== event.serverEpoch;
      const runningSet = new Set(event.runningSessionIds);
      const nextSessions: Record<string, SessionDto> = {};
      for (const [id, sess] of Object.entries(state.sessions)) {
        const isRunning = runningSet.has(id);
        nextSessions[id] =
          sess.isRunning === isRunning
            ? sess
            : {
                ...sess,
                isRunning,
                activeTurnId: isRunning ? sess.activeTurnId : undefined,
              };
      }
      return {
        ...state,
        // On daemon restart (new epoch), reset seq counter & cached hydration watermarks
        // so new low-numbered events aren't dropped and reconnects don't loop `resync_required`.
        lastEventSeq: epochChanged ? event.latestSeq : Math.max(nextSeq, event.latestSeq),
        serverEpoch: event.serverEpoch,
        authRequired: event.authRequired,
        channels: event.channels.length > 0 ? event.channels : state.channels,
        sessions: nextSessions,
        histories: epochChanged
          ? resetHistoriesForEpoch(state.histories, runningSet)
          : state.histories,
        recentLiveEvents: epochChanged ? [] : recentLiveEvents,
        ttsEventSeq: epochChanged ? 0 : state.ttsEventSeq,
        ttsSummary: epochChanged ? null : state.ttsSummary,
        resyncNeeded: state.resyncNeeded || epochChanged,
      };
    }

    case 'resync_required': {
      const epochChanged =
        state.serverEpoch !== null && state.serverEpoch !== event.serverEpoch;
      return {
        ...state,
        serverEpoch: event.serverEpoch,
        lastEventSeq: epochChanged ? event.latestSeq : Math.max(nextSeq, event.latestSeq),
        histories: epochChanged ? resetHistoriesForEpoch(state.histories) : state.histories,
        recentLiveEvents: epochChanged ? [] : recentLiveEvents,
        ttsEventSeq: epochChanged ? 0 : state.ttsEventSeq,
        ttsSummary: epochChanged ? null : state.ttsSummary,
        resyncNeeded: true,
      };
    }

    case 'session_upsert': {
      const sessions = { ...state.sessions, [event.session.id]: event.session };
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        sessions,
        sessionOrder: sortSessionIds(sessions),
      };
    }

    case 'session_deleted': {
      const sessions = { ...state.sessions };
      delete sessions[event.sessionId];
      const histories = { ...state.histories };
      delete histories[event.sessionId];
      const drafts = { ...state.drafts };
      delete drafts[event.sessionId];
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents: recentLiveEvents.filter(
          (e) => getReplayableSessionId(e.event) !== event.sessionId,
        ),
        sessions,
        sessionOrder: sortSessionIds(sessions),
        histories,
        drafts,
      };
    }

    case 'message_created':
    case 'message_updated': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
      if (history.loaded && seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      const updatedHistory = applyMessageToHistory(history, event.message);
      const existingSession = state.sessions[event.sessionId];
      let sessions = state.sessions;
      let sessionOrder = state.sessionOrder;
      if (existingSession && event.message.role !== 'system') {
        const preview = event.message.content.slice(0, 140);
        sessions = {
          ...state.sessions,
          [event.sessionId]: {
            ...existingSession,
            lastMessagePreview: preview || existingSession.lastMessagePreview,
            updatedAt: Math.max(existingSession.updatedAt, event.message.createdAt),
          },
        };
        sessionOrder = sortSessionIds(sessions);
      }
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        sessions,
        sessionOrder,
        histories: { ...state.histories, [event.sessionId]: updatedHistory },
      };
    }

    case 'message_voice_state': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
      if (seq <= history.hydratedEventSeq) return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      const voiceStates = { ...history.voiceStates };
      if (event.status === 'ready') delete voiceStates[event.messageId];
      else voiceStates[event.messageId] = event.status === 'error'
        ? { status: 'error', error: event.error }
        : { status: 'synthesizing' };
      return {
        ...state, lastEventSeq: nextSeq, recentLiveEvents,
        histories: { ...state.histories, [event.sessionId]: { ...history, voiceStates } },
      };
    }

    case 'tts_config_updated':
      if (seq < state.ttsEventSeq) return state;
      return { ...state, lastEventSeq: nextSeq, ttsEventSeq: seq, ttsSummary: event.summary };

    case 'turn_started': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
      if (seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      const existingSession = state.sessions[event.sessionId];
      const sessions = existingSession
        ? {
            ...state.sessions,
            [event.sessionId]: {
              ...existingSession,
              isRunning: true,
              activeTurnId: event.turn.turnId,
            },
          }
        : state.sessions;

      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        sessions,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: event.turn,
            commandOutput: null,
          },
        },
      };
    }

    case 'turn_delta': {
      const history = state.histories[event.sessionId];
      if (!history || seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      const sess = state.sessions[event.sessionId];
      const baseTurn: ActiveTurnSnapshot =
        history.activeTurn && history.activeTurn.turnId === event.turnId
          ? history.activeTurn
          : {
              turnId: event.turnId,
              sessionId: event.sessionId,
              runner: sess?.runner ?? 'claude',
              model: sess?.model,
              modelProvider: sess?.modelProvider,
              effort: sess?.effort,
              sourceChannel: 'web',
              startedAt: envelope.timestamp,
              status: 'running',
              thinkingText: '',
              partialText: '',
              tools: [],
              eventSeq: seq,
            };

      const nextStatus = isAlertTurnStatus(baseTurn.status)
        ? baseTurn.status
        : event.textDelta
          ? 'Writing…'
          : event.thinkingDelta
            ? 'Thinking…'
            : baseTurn.status;

      const updatedTurn: ActiveTurnSnapshot = {
        ...baseTurn,
        status: nextStatus,
        partialText: event.textDelta
          ? baseTurn.partialText + event.textDelta
          : baseTurn.partialText,
        thinkingText: event.thinkingDelta
          ? baseTurn.thinkingText + event.thinkingDelta
          : baseTurn.thinkingText,
        eventSeq: seq,
      };

      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: updatedTurn,
          },
        },
      };
    }

    case 'turn_tool': {
      const history = state.histories[event.sessionId];
      if (!history || seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      const sess = state.sessions[event.sessionId];
      const baseTurn: ActiveTurnSnapshot =
        history.activeTurn && history.activeTurn.turnId === event.turnId
          ? history.activeTurn
          : {
              turnId: event.turnId,
              sessionId: event.sessionId,
              runner: sess?.runner ?? 'claude',
              model: sess?.model,
              modelProvider: sess?.modelProvider,
              effort: sess?.effort,
              sourceChannel: 'web',
              startedAt: envelope.timestamp,
              status: 'running',
              thinkingText: '',
              partialText: '',
              tools: [],
              eventSeq: seq,
            };

      const isStartingTool =
        event.step.endedAt === undefined && event.step.durationMs === undefined;
      const nextStatus =
        isStartingTool && !isAlertTurnStatus(baseTurn.status)
          ? `Running ${event.step.toolName}…`
          : baseTurn.status;

      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: {
              ...baseTurn,
              status: nextStatus,
              tools: upsertToolStep(baseTurn.tools, event.step),
              eventSeq: seq,
            },
          },
        },
      };
    }

    case 'turn_status': {
      const history = state.histories[event.sessionId];
      if (!history || seq <= history.hydratedEventSeq || !history.activeTurn) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      if (history.activeTurn.turnId !== event.turnId) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: {
              ...history.activeTurn,
              status: event.status,
              usage: event.usage ?? history.activeTurn.usage,
              eventSeq: seq,
            },
          },
        },
      };
    }

    case 'turn_completed': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
      if (history.loaded && seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, recentLiveEvents };
      }
      const shouldClearActive =
        !history.activeTurn || history.activeTurn.turnId === event.turnId;

      let nextHistory: SessionHistoryState = {
        ...history,
        activeTurn: shouldClearActive ? null : history.activeTurn,
        lastCompletedTurnId: event.turnId,
      };
      if (event.message) {
        nextHistory = applyMessageToHistory(nextHistory, event.message);
      }

      const existingSession = state.sessions[event.sessionId];
      let sessions = state.sessions;
      let sessionOrder = state.sessionOrder;
      if (existingSession) {
        sessions = {
          ...state.sessions,
          [event.sessionId]: {
            ...existingSession,
            isRunning: !shouldClearActive,
            activeTurnId: shouldClearActive ? undefined : existingSession.activeTurnId,
            lastMessagePreview: event.message
              ? event.message.content.slice(0, 140) ||
                (event.message.attachments.some((attachment) => attachment.audio) ? '🎙 语音消息' : '')
              : existingSession.lastMessagePreview,
            updatedAt: Math.max(
              existingSession.updatedAt,
              event.message?.createdAt ?? envelope.timestamp,
            ),
          },
        };
        sessionOrder = sortSessionIds(sessions);
      }

      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        sessions,
        sessionOrder,
        histories: {
          ...state.histories,
          [event.sessionId]: nextHistory,
        },
      };
    }

    case 'channel_status': {
      const idx = state.channels.findIndex((c) => c.channel === event.status.channel);
      const channels =
        idx >= 0
          ? state.channels.map((c, i) => (i === idx ? event.status : c))
          : [...state.channels, event.status];
      return { ...state, lastEventSeq: nextSeq, recentLiveEvents, channels };
    }

    case 'wechat_qr': {
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        wechatQr: {
          state: event.state,
          qrDataUrl: event.qrDataUrl,
          qrUrl: event.qrUrl,
          message: event.message,
        },
      };
    }

    case 'pairing_updated': {
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        pairing: { pending: event.pending, allowlist: event.allowlist },
      };
    }

    case 'outbox_updated': {
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        outboxCounts: { pending: event.pending, failed: event.failed },
      };
    }

    case 'agents_md_updated': {
      return {
        ...state,
        lastEventSeq: nextSeq,
        recentLiveEvents,
        agentsMd: event.agentsMd,
      };
    }
  }
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'AUTH_SET':
      return {
        ...state,
        authChecked: true,
        authRequired: action.authRequired,
        authenticated: action.authenticated,
      };

    case 'CONNECTION_SET':
      return { ...state, connectionState: action.state };

    case 'RESYNC_CLEARED':
      return { ...state, resyncNeeded: false };

    case 'SESSIONS_LOADED': {
      const sessions: Record<string, SessionDto> = {};
      if (action.archived !== undefined) {
        for (const [id, existing] of Object.entries(state.sessions)) {
          if (existing.archived !== action.archived) {
            sessions[id] = existing;
          }
        }
      }
      for (const s of action.sessions) {
        const existing = state.sessions[s.id];
        const history = state.histories[s.id];
        if (isStaleRunningSessionSnapshot(s, existing, history) && existing) {
          sessions[s.id] = {
            ...s,
            isRunning: false,
            activeTurnId: undefined,
            updatedAt: Math.max(s.updatedAt, existing.updatedAt),
            lastMessagePreview:
              existing.updatedAt >= s.updatedAt
                ? (existing.lastMessagePreview ?? s.lastMessagePreview)
                : (s.lastMessagePreview ?? existing.lastMessagePreview),
          };
        } else {
          sessions[s.id] = s;
        }
      }
      return {
        ...state,
        sessionsLoaded: true,
        sessions,
        sessionOrder: sortSessionIds(sessions),
      };
    }

    case 'SESSION_UPSERT': {
      const sessions = { ...state.sessions, [action.session.id]: action.session };
      return {
        ...state,
        sessions,
        sessionOrder: sortSessionIds(sessions),
      };
    }

    case 'SESSION_REMOVED': {
      const sessions = { ...state.sessions };
      delete sessions[action.sessionId];
      const histories = { ...state.histories };
      delete histories[action.sessionId];
      const drafts = { ...state.drafts };
      delete drafts[action.sessionId];
      return {
        ...state,
        sessions,
        sessionOrder: sortSessionIds(sessions),
        histories,
        drafts,
        recentLiveEvents: state.recentLiveEvents.filter(
          (e) => getReplayableSessionId(e.event) !== action.sessionId,
        ),
      };
    }

    case 'HISTORY_HYDRATED': {
      const { data, sessionId } = action;
      const sessions = { ...state.sessions, [sessionId]: data.session };
      const watermark = Math.max(data.eventSeq, data.activeTurn?.eventSeq ?? 0);
      const prevCommandOutput = state.histories[sessionId]?.commandOutput ?? null;
      const prevLastCompletedTurnId = state.histories[sessionId]?.lastCompletedTurnId;

      let nextState: AppState = {
        ...state,
        sessions,
        sessionOrder: sortSessionIds(sessions),
        lastEventSeq: Math.max(state.lastEventSeq, watermark),
        histories: {
          ...state.histories,
          [sessionId]: {
            loaded: true,
            messages: data.messages.filter((m) => m.status !== 'queued'),
            hasMore: data.hasMore,
            activeTurn: data.activeTurn,
            queuedMessages: data.queuedMessages,
            hydratedEventSeq: watermark,
            voiceStates: Object.fromEntries(
              (data.synthesizingMessageIds ?? []).map((id) => [id, { status: 'synthesizing' as const }]),
            ),
            lastCompletedTurnId: prevLastCompletedTurnId,
            commandOutput: prevCommandOutput,
          },
        },
      };

      // Replay any SSE events for this session that arrived while GET /messages was in flight.
      const pendingEvents = state.recentLiveEvents
        .filter((ev) => getReplayableSessionId(ev.event) === sessionId && ev.seq > watermark)
        .sort((a, b) => a.seq - b.seq);
      for (const ev of pendingEvents) {
        nextState = applyLiveEvent(nextState, ev, { record: false });
      }
      return nextState;
    }

    case 'HISTORY_PREPENDED': {
      const current = state.histories[action.sessionId] ?? emptyHistory();
      return {
        ...state,
        histories: {
          ...state.histories,
          [action.sessionId]: {
            ...current,
            messages: mergeEarlierMessages(current.messages, action.messages),
            hasMore: action.hasMore,
          },
        },
      };
    }

    case 'MESSAGE_UPSERT': {
      const current = state.histories[action.sessionId] ?? emptyHistory();
      return {
        ...state,
        histories: {
          ...state.histories,
          [action.sessionId]: applyMessageToHistory(current, action.message),
        },
      };
    }

    case 'INTERRUPT_REQUESTED': {
      const current = state.histories[action.sessionId];
      if (!current?.activeTurn) return state;
      return {
        ...state,
        histories: {
          ...state.histories,
          [action.sessionId]: {
            ...current,
            activeTurn: {
              ...current.activeTurn,
              status: 'Interrupting…',
            },
          },
        },
      };
    }

    case 'ACTIVE_TURN_CLEARED': {
      const current = state.histories[action.sessionId];
      const existingSession = state.sessions[action.sessionId];
      const clearedTurnId =
        current?.activeTurn?.turnId ??
        existingSession?.activeTurnId ??
        current?.lastCompletedTurnId;

      const nextSessions =
        existingSession && (existingSession.isRunning || existingSession.activeTurnId)
          ? {
              ...state.sessions,
              [action.sessionId]: {
                ...existingSession,
                isRunning: false,
                activeTurnId: undefined,
              },
            }
          : state.sessions;

      const nextHistories = current
        ? {
            ...state.histories,
            [action.sessionId]: {
              ...current,
              activeTurn: null,
              lastCompletedTurnId: clearedTurnId,
            },
          }
        : state.histories;

      return {
        ...state,
        sessions: nextSessions,
        histories: nextHistories,
      };
    }

    case 'COMMAND_OUTPUT_SET': {
      const current = state.histories[action.sessionId] ?? emptyHistory();
      return {
        ...state,
        histories: {
          ...state.histories,
          [action.sessionId]: {
            ...current,
            commandOutput: action.output,
          },
        },
      };
    }

    case 'RUNNERS_SET':
      return { ...state, runners: action.runners };

    case 'RUNNER_UPDATED': {
      const idx = state.runners.findIndex((r) => r.id === action.runner.id);
      const runners =
        idx >= 0
          ? state.runners.map((r, i) => (i === idx ? action.runner : r))
          : [...state.runners, action.runner];
      return { ...state, runners };
    }

    case 'CHANNELS_SET':
      return { ...state, channels: action.channels };

    case 'CHANNEL_UPDATED': {
      const idx = state.channels.findIndex((c) => c.channel === action.channel.channel);
      const channels =
        idx >= 0
          ? state.channels.map((c, i) => (i === idx ? action.channel : c))
          : [...state.channels, action.channel];
      return { ...state, channels };
    }

    case 'PAIRING_SET':
      return {
        ...state,
        pairing: { pending: action.pending, allowlist: action.allowlist },
      };

    case 'OUTBOX_COUNTS_SET':
      return {
        ...state,
        outboxCounts: { pending: action.pending, failed: action.failed },
      };

    case 'WECHAT_QR_SET':
      return { ...state, wechatQr: action.qr };

    case 'TTS_SUMMARY_SET':
      return action.startedAtSeq < state.ttsEventSeq ? state : { ...state, ttsSummary: action.summary };

    case 'PREFERENCES_SET':
      return { ...state, preferences: action.preferences };

    case 'AGENTS_MD_SET':
      return { ...state, agentsMd: action.agentsMd };

    case 'DRAFT_SET': {
      const drafts = { ...state.drafts };
      if (action.text) {
        drafts[action.sessionId] = action.text;
      } else {
        delete drafts[action.sessionId];
      }
      return { ...state, drafts };
    }

    case 'TOAST_PUSH':
      return {
        ...state,
        toasts: [...state.toasts.slice(-3), action.toast],
      };

    case 'TOAST_DISMISS':
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.id),
      };

    case 'LIVE_EVENT':
      return applyLiveEvent(state, action.envelope);
  }
}
