// Pure immutable WebUI state & SSE reducer (zero DOM imports — fast Node Vitest coverage).
// Guarantees:
// 1. ActiveTurnSnapshot hydration + eventSeq overlap dedup (no duplicate streaming deltas).
// 2. Atomic turn_completed handover (replaces activeTurn with final MessageDto in 1 step, zero flicker).
// 3. Sorted session order (`pinned DESC, updatedAt DESC`) and live isRunning sync.
// 4. Queued messages stay separated cleanly until promoted to running/steered/done.

import type {
  ActiveTurnSnapshot,
  AllowlistEntryDto,
  ChannelStatusDto,
  MessageDto,
  PairingRequestDto,
  RunnerInfoDto,
  SequencedLiveEvent,
  SessionDto,
  SessionHistoryResponse,
  SystemPreferencesDto,
  ToolTraceStep,
} from '../../shared/protocol';

export interface SessionHistoryState {
  loaded: boolean;
  messages: MessageDto[];
  hasMore: boolean;
  activeTurn: ActiveTurnSnapshot | null;
  queuedMessages: MessageDto[];
  /** Watermark EventBus seq from REST hydration; SSE streaming events <= this seq are skipped. */
  hydratedEventSeq: number;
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
  sessions: Record<string, SessionDto>;
  sessionOrder: string[];
  histories: Record<string, SessionHistoryState>;
  runners: RunnerInfoDto[];
  channels: ChannelStatusDto[];
  pairing: {
    pending: PairingRequestDto[];
    allowlist: AllowlistEntryDto[];
  };
  outboxCounts: { pending: number; failed: number };
  wechatQr: WechatQrState;
  preferences: SystemPreferencesDto | null;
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
    sessions: {},
    sessionOrder: [],
    histories: {},
    runners: [],
    channels: [],
    pairing: { pending: [], allowlist: [] },
    outboxCounts: { pending: 0, failed: 0 },
    wechatQr: { state: 'idle' },
    preferences: null,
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
  };
}

export type AppAction =
  | { type: 'AUTH_SET'; authRequired: boolean; authenticated: boolean }
  | { type: 'CONNECTION_SET'; state: AppState['connectionState'] }
  | { type: 'RESYNC_CLEARED' }
  | { type: 'SESSIONS_LOADED'; sessions: SessionDto[] }
  | { type: 'SESSION_UPSERT'; session: SessionDto }
  | { type: 'SESSION_REMOVED'; sessionId: string }
  | { type: 'HISTORY_HYDRATED'; sessionId: string; data: SessionHistoryResponse }
  | { type: 'HISTORY_PREPENDED'; sessionId: string; messages: MessageDto[]; hasMore: boolean }
  | { type: 'MESSAGE_UPSERT'; sessionId: string; message: MessageDto }
  | { type: 'RUNNERS_SET'; runners: RunnerInfoDto[] }
  | { type: 'RUNNER_UPDATED'; runner: RunnerInfoDto }
  | { type: 'CHANNELS_SET'; channels: ChannelStatusDto[] }
  | { type: 'CHANNEL_UPDATED'; channel: ChannelStatusDto }
  | { type: 'PAIRING_SET'; pending: PairingRequestDto[]; allowlist: AllowlistEntryDto[] }
  | { type: 'OUTBOX_COUNTS_SET'; pending: number; failed: number }
  | { type: 'WECHAT_QR_SET'; qr: WechatQrState }
  | { type: 'PREFERENCES_SET'; preferences: SystemPreferencesDto }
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

export function applyLiveEvent(state: AppState, envelope: SequencedLiveEvent): AppState {
  const { seq, event } = envelope;
  const nextSeq = Math.max(state.lastEventSeq, seq);

  switch (event.type) {
    case 'hello': {
      const epochChanged =
        state.serverEpoch !== null && state.serverEpoch !== event.serverEpoch;
      const runningSet = new Set(event.runningSessionIds);
      const nextSessions: Record<string, SessionDto> = {};
      for (const [id, sess] of Object.entries(state.sessions)) {
        const isRunning = runningSet.has(id);
        nextSessions[id] =
          sess.isRunning === isRunning ? sess : { ...sess, isRunning };
      }
      return {
        ...state,
        lastEventSeq: Math.max(nextSeq, event.latestSeq),
        serverEpoch: event.serverEpoch,
        authRequired: event.authRequired,
        channels: event.channels.length > 0 ? event.channels : state.channels,
        sessions: nextSessions,
        resyncNeeded: state.resyncNeeded || epochChanged,
      };
    }

    case 'resync_required': {
      return {
        ...state,
        serverEpoch: event.serverEpoch,
        lastEventSeq: Math.max(nextSeq, event.latestSeq),
        resyncNeeded: true,
      };
    }

    case 'session_upsert': {
      const sessions = { ...state.sessions, [event.session.id]: event.session };
      return {
        ...state,
        lastEventSeq: nextSeq,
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
        sessions,
        sessionOrder: sortSessionIds(sessions),
        histories,
        drafts,
      };
    }

    case 'message_created':
    case 'message_updated': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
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
        sessions,
        sessionOrder,
        histories: { ...state.histories, [event.sessionId]: updatedHistory },
      };
    }

    case 'turn_started': {
      const history = state.histories[event.sessionId] ?? emptyHistory();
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

      if (seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq, sessions };
      }

      return {
        ...state,
        lastEventSeq: nextSeq,
        sessions,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: event.turn,
          },
        },
      };
    }

    case 'turn_delta': {
      const history = state.histories[event.sessionId];
      if (!history || seq <= history.hydratedEventSeq) {
        return { ...state, lastEventSeq: nextSeq };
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

      const updatedTurn: ActiveTurnSnapshot = {
        ...baseTurn,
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
        return { ...state, lastEventSeq: nextSeq };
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

      return {
        ...state,
        lastEventSeq: nextSeq,
        histories: {
          ...state.histories,
          [event.sessionId]: {
            ...history,
            activeTurn: {
              ...baseTurn,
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
        return { ...state, lastEventSeq: nextSeq };
      }
      if (history.activeTurn.turnId !== event.turnId) {
        return { ...state, lastEventSeq: nextSeq };
      }
      return {
        ...state,
        lastEventSeq: nextSeq,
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
      const shouldClearActive =
        !history.activeTurn || history.activeTurn.turnId === event.turnId;

      let nextHistory: SessionHistoryState = {
        ...history,
        activeTurn: shouldClearActive ? null : history.activeTurn,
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
              ? event.message.content.slice(0, 140)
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
      return { ...state, lastEventSeq: nextSeq, channels };
    }

    case 'wechat_qr': {
      return {
        ...state,
        lastEventSeq: nextSeq,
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
        pairing: { pending: event.pending, allowlist: event.allowlist },
      };
    }

    case 'outbox_updated': {
      return {
        ...state,
        lastEventSeq: nextSeq,
        outboxCounts: { pending: event.pending, failed: event.failed },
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
      for (const s of action.sessions) {
        sessions[s.id] = s;
      }
      return {
        ...state,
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
      };
    }

    case 'HISTORY_HYDRATED': {
      const { data, sessionId } = action;
      const sessions = { ...state.sessions, [sessionId]: data.session };
      const watermark = Math.max(data.eventSeq, data.activeTurn?.eventSeq ?? 0);
      return {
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
          },
        },
      };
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

    case 'PREFERENCES_SET':
      return { ...state, preferences: action.preferences };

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
