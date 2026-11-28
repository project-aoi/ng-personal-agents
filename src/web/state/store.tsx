// React Context provider connecting pure AppState reducer, typed REST client, and SSE LiveStream.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from 'react';
import type {
  AgentsMdDto,
  BackendVariant,
  MessageDto,
  RunnerId,
  SessionDto,
  SystemPreferencesDto,
  TtsConfigDto,
  TtsConfigUpdateDto,
} from '../../shared/protocol';
import {
  api,
  setUnauthorizedHandler,
  type SendMessageResponse,
  type SystemPreferencesPatch,
} from '../api/client';
import { connectLiveStream } from '../api/live';
import { makeClientId } from '../utils/format';
import {
  appReducer,
  createInitialState,
  type AppState,
  type ToastItem,
  type WechatQrState,
} from './reducer';

export interface StoreActions {
  pushToast: (text: string, tone?: ToastItem['tone']) => void;
  dismissToast: (id: string) => void;
  checkAuth: () => Promise<void>;
  login: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  loadBootstrap: () => Promise<void>;
  loadSessions: (opts?: { q?: string; channel?: string; archived?: boolean }) => Promise<void>;
  createSession: (body: {
    title?: string;
    cwd?: string;
    runner?: RunnerId;
    model?: string;
    modelProvider?: string;
    effort?: string;
    backendVariant?: BackendVariant;
  }) => Promise<SessionDto>;
  updateSession: (
    id: string,
    patch: Parameters<typeof api.updateSession>[1],
  ) => Promise<SessionDto>;
  deleteSession: (id: string) => Promise<void>;
  clearSession: (id: string) => Promise<SessionDto>;
  hydrateSession: (id: string) => Promise<void>;
  requestMessageVoice: typeof api.synthesizeMessage;
  saveTtsConfig: (patch: TtsConfigUpdateDto) => Promise<TtsConfigDto>;
  loadEarlierMessages: (id: string) => Promise<boolean>;
  sendMessage: (
    id: string,
    body: { content: string; attachmentIds?: string[]; mode?: 'auto' | 'steer' | 'queue' },
  ) => Promise<SendMessageResponse>;
  cancelQueuedMessage: (sessionId: string, messageId: string) => Promise<MessageDto>;
  clearCommandOutput: (sessionId: string) => void;
  interruptSession: (
    id: string,
    opts?: { cancelQueued?: boolean },
  ) => Promise<{ interrupted: boolean; cancelledQueuedCount: number }>;
  loadAgentsMd: () => Promise<AgentsMdDto>;
  saveAgentsMd: (content: string) => Promise<AgentsMdDto>;
  refreshRunner: (id: RunnerId) => Promise<void>;
  loadRunners: () => Promise<void>;
  loadChannels: () => Promise<void>;
  loadPairing: () => Promise<void>;
  setWechatQr: (qr: WechatQrState) => void;
  updatePreferences: (patch: SystemPreferencesPatch) => Promise<SystemPreferencesDto>;
  setDraft: (sessionId: string, text: string) => void;
}

interface StoreContextValue {
  state: AppState;
  actions: StoreActions;
}

const StoreContext = createContext<StoreContextValue | null>(null);

export function StoreProvider({
  activeSessionId,
  children,
}: {
  activeSessionId: string | null;
  children: ReactNode;
}) {
  const [state, dispatch] = useReducer(appReducer, undefined, createInitialState);
  const lastSeqRef = useRef(0);
  lastSeqRef.current = state.lastEventSeq;

  const serverEpochRef = useRef<string | null>(null);
  serverEpochRef.current = state.serverEpoch;

  const activeSessionRef = useRef(activeSessionId);
  activeSessionRef.current = activeSessionId;

  const stateRef = useRef(state);
  stateRef.current = state;

  const pushToast = useCallback((text: string, tone: ToastItem['tone'] = 'info') => {
    const id = makeClientId();
    dispatch({ type: 'TOAST_PUSH', toast: { id, tone, text } });
    const duration = tone === 'err' || text.includes('\n') || text.length > 60 ? 6000 : 4200;
    setTimeout(() => {
      dispatch({ type: 'TOAST_DISMISS', id });
    }, duration);
  }, []);

  const dismissToast = useCallback((id: string) => {
    dispatch({ type: 'TOAST_DISMISS', id });
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const res = await api.getAuthStatus();
      dispatch({
        type: 'AUTH_SET',
        authRequired: res.authRequired,
        authenticated: res.authenticated,
      });
    } catch {
      dispatch({ type: 'AUTH_SET', authRequired: false, authenticated: true });
    }
  }, []);

  const loadSessions = useCallback(
    async (opts?: { q?: string; channel?: string; archived?: boolean }) => {
      const res = await api.listSessions(opts);
      dispatch({
        type: 'SESSIONS_LOADED',
        sessions: res.sessions,
        archived: opts?.archived,
      });
    },
    [],
  );

  const loadRunners = useCallback(async () => {
    const res = await api.listRunners();
    dispatch({ type: 'RUNNERS_SET', runners: res.runners });
  }, []);

  const loadChannels = useCallback(async () => {
    const res = await api.listImChannels();
    dispatch({ type: 'CHANNELS_SET', channels: res.channels });
  }, []);

  const loadPairing = useCallback(async () => {
    const res = await api.getImPairing();
    dispatch({ type: 'PAIRING_SET', pending: res.pending, allowlist: res.allowlist });
  }, []);

  const hydrateSession = useCallback(async (id: string) => {
    const data = await api.getSessionMessages(id, { limit: 50 });
    dispatch({ type: 'HISTORY_HYDRATED', sessionId: id, data });
  }, []);

  const loadBootstrap = useCallback(async () => {
    const startedAtSeq = lastSeqRef.current;
    const [sessionsRes, statusRes, pairingRes, agentsMdRes] = await Promise.all([
      api.listSessions({ archived: false }),
      api.getSystemStatus(),
      api.getImPairing().catch(() => null),
      api.getAgentsMd().catch(() => null),
    ]);
    dispatch({ type: 'SESSIONS_LOADED', sessions: sessionsRes.sessions, archived: false });
    dispatch({ type: 'RUNNERS_SET', runners: statusRes.runners });
    dispatch({ type: 'CHANNELS_SET', channels: statusRes.channels });
    dispatch({ type: 'PREFERENCES_SET', preferences: statusRes.preferences });
    dispatch({ type: 'TTS_SUMMARY_SET', summary: statusRes.tts ?? null, startedAtSeq });
    dispatch({
      type: 'OUTBOX_COUNTS_SET',
      pending: statusRes.outboxPending,
      failed: statusRes.outboxFailed,
    });
    if (pairingRes) {
      dispatch({
        type: 'PAIRING_SET',
        pending: pairingRes.pending,
        allowlist: pairingRes.allowlist,
      });
    }
    if (agentsMdRes) {
      dispatch({ type: 'AGENTS_MD_SET', agentsMd: agentsMdRes.agentsMd });
    }
  }, []);

  const login = useCallback(
    async (token: string) => {
      await api.login(token);
      dispatch({ type: 'AUTH_SET', authRequired: true, authenticated: true });
      await loadBootstrap();
    },
    [loadBootstrap],
  );

  const logout = useCallback(async () => {
    await api.logout();
    dispatch({ type: 'AUTH_SET', authRequired: true, authenticated: false });
  }, []);

  // Global 401 handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      dispatch({ type: 'AUTH_SET', authRequired: true, authenticated: false });
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  // Initial auth check
  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  // Bootstrap data once authenticated
  useEffect(() => {
    if (!state.authChecked) return;
    if (state.authRequired && !state.authenticated) return;
    loadBootstrap().catch((err: unknown) => {
      pushToast(err instanceof Error ? err.message : '初始化加载失败', 'err');
    });
  }, [state.authChecked, state.authRequired, state.authenticated, loadBootstrap, pushToast]);

  // Live SSE connection (zero polling!)
  useEffect(() => {
    const canConnect = state.authChecked && (!state.authRequired || state.authenticated);
    return connectLiveStream({
      enabled: canConnect,
      getLastSeq: () => lastSeqRef.current,
      getServerEpoch: () => serverEpochRef.current,
      onEvent: (envelope) => {
        dispatch({ type: 'LIVE_EVENT', envelope });
      },
      onStateChange: (connectionState) => {
        dispatch({ type: 'CONNECTION_SET', state: connectionState });
      },
      onAuthError: () => {
        dispatch({ type: 'AUTH_SET', authRequired: true, authenticated: false });
      },
    });
  }, [state.authChecked, state.authRequired, state.authenticated]);

  // Resync active session & sessions list when daemon restarted or ring buffer overflowed
  useEffect(() => {
    if (!state.resyncNeeded) return;
    dispatch({ type: 'RESYNC_CLEARED' });
    void loadBootstrap().catch(() => undefined);
    const activeId = activeSessionRef.current;
    if (activeId) {
      void hydrateSession(activeId).catch(() => undefined);
    }
  }, [state.resyncNeeded, loadBootstrap, hydrateSession]);

  const createSession = useCallback(
    async (body: Parameters<typeof api.createSession>[0]) => {
      const res = await api.createSession(body);
      dispatch({ type: 'SESSION_UPSERT', session: res.session });
      return res.session;
    },
    [],
  );

  const updateSession = useCallback(
    async (id: string, patch: Parameters<typeof api.updateSession>[1]) => {
      const res = await api.updateSession(id, patch);
      dispatch({ type: 'SESSION_UPSERT', session: res.session });
      return res.session;
    },
    [],
  );

  const deleteSession = useCallback(async (id: string) => {
    await api.deleteSession(id);
    dispatch({ type: 'SESSION_REMOVED', sessionId: id });
  }, []);

  const clearSession = useCallback(
    async (id: string) => {
      const res = await api.clearSession(id);
      dispatch({ type: 'SESSION_UPSERT', session: res.session });
      dispatch({ type: 'COMMAND_OUTPUT_SET', sessionId: id, output: null });
      await hydrateSession(id);
      return res.session;
    },
    [hydrateSession],
  );

  const requestMessageVoice = useCallback(async (sessionId: string, messageId: string) => {
    const result = await api.synthesizeMessage(sessionId, messageId);
    if (stateRef.current.sessions[sessionId]) dispatch({ type: 'MESSAGE_UPSERT', sessionId, message: result.message });
    return result;
  }, []);

  const saveTtsConfig = useCallback(async (patch: TtsConfigUpdateDto) => {
    const startedAtSeq = lastSeqRef.current;
    const config = await api.updateTtsConfig(patch);
    const { enabled, configured, provider, model, voice, defaultMode, ffmpegAvailable } = config;
    dispatch({ type: 'TTS_SUMMARY_SET', startedAtSeq, summary: { enabled, configured, provider, model, voice, defaultMode, ffmpegAvailable } });
    return config;
  }, []);

  const loadEarlierMessages = useCallback(async (id: string) => {
    const history = stateRef.current.histories[id];
    if (!history || !history.hasMore || history.messages.length === 0) return false;
    const oldestSeq = history.messages[0]!.seq;
    const res = await api.getSessionMessages(id, { beforeSeq: oldestSeq, limit: 50 });
    dispatch({
      type: 'HISTORY_PREPENDED',
      sessionId: id,
      messages: res.messages,
      hasMore: res.hasMore,
    });
    return res.messages.length > 0;
  }, []);

  const clearCommandOutput = useCallback((sessionId: string) => {
    dispatch({ type: 'COMMAND_OUTPUT_SET', sessionId, output: null });
  }, []);

  const sendMessage = useCallback(
    async (
      id: string,
      body: { content: string; attachmentIds?: string[]; mode?: 'auto' | 'steer' | 'queue' },
    ) => {
      const clientId = makeClientId();
      const res = await api.sendMessage(id, { ...body, clientId });
      if (res.message) {
        dispatch({ type: 'MESSAGE_UPSERT', sessionId: id, message: res.message });
      }
      if (res.action === 'command') {
        if (res.commandReply) {
          if (!res.message) {
            dispatch({
              type: 'COMMAND_OUTPUT_SET',
              sessionId: id,
              output: {
                id: makeClientId(),
                command: body.content.trim(),
                reply: res.commandReply,
                createdAt: Date.now(),
              },
            });
            if (!res.commandReply.includes('\n')) {
              pushToast(res.commandReply, 'info');
            }
          } else {
            dispatch({ type: 'COMMAND_OUTPUT_SET', sessionId: id, output: null });
            pushToast(res.commandReply, 'ok');
          }
        }
        await hydrateSession(id).catch(() => undefined);
      } else {
        dispatch({ type: 'COMMAND_OUTPUT_SET', sessionId: id, output: null });
      }
      return res;
    },
    [hydrateSession, pushToast],
  );

  const cancelQueuedMessage = useCallback(async (sessionId: string, messageId: string) => {
    const res = await api.cancelQueuedMessage(sessionId, messageId);
    dispatch({ type: 'MESSAGE_UPSERT', sessionId, message: res.message });
    return res.message;
  }, []);

  const interruptSession = useCallback(
    async (id: string, opts?: { cancelQueued?: boolean }) => {
      dispatch({ type: 'INTERRUPT_REQUESTED', sessionId: id });
      try {
        const res = await api.interruptSession(id, opts);
        if (res.session) {
          dispatch({ type: 'SESSION_UPSERT', session: res.session });
        }
        const shouldClearAndHeal =
          res.activeTurn === null ||
          res.interrupted === false ||
          res.session?.isRunning === false;
        if (shouldClearAndHeal) {
          dispatch({ type: 'ACTIVE_TURN_CLEARED', sessionId: id });
          void hydrateSession(id).catch(() => undefined);
        } else if (res.cancelledQueuedCount && res.cancelledQueuedCount > 0) {
          void hydrateSession(id).catch(() => undefined);
        }
        return {
          interrupted: res.interrupted,
          cancelledQueuedCount: res.cancelledQueuedCount ?? 0,
        };
      } catch (err) {
        void hydrateSession(id).catch(() => undefined);
        throw err;
      }
    },
    [hydrateSession],
  );

  const loadAgentsMd = useCallback(async () => {
    const res = await api.getAgentsMd();
    dispatch({ type: 'AGENTS_MD_SET', agentsMd: res.agentsMd });
    return res.agentsMd;
  }, []);

  const saveAgentsMd = useCallback(async (content: string) => {
    const res = await api.updateAgentsMd(content);
    dispatch({ type: 'AGENTS_MD_SET', agentsMd: res.agentsMd });
    return res.agentsMd;
  }, []);

  const refreshRunner = useCallback(async (id: RunnerId) => {
    const res = await api.refreshRunner(id);
    dispatch({ type: 'RUNNER_UPDATED', runner: res.runner });
  }, []);

  const setWechatQr = useCallback((qr: WechatQrState) => {
    dispatch({ type: 'WECHAT_QR_SET', qr });
  }, []);

  const updatePreferences = useCallback(async (patch: SystemPreferencesPatch) => {
    const res = await api.updateSystemPreferences(patch);
    dispatch({ type: 'PREFERENCES_SET', preferences: res.preferences });
    return res.preferences;
  }, []);

  const setDraft = useCallback((sessionId: string, text: string) => {
    dispatch({ type: 'DRAFT_SET', sessionId, text });
  }, []);

  const actions = useMemo<StoreActions>(
    () => ({
      pushToast,
      dismissToast,
      checkAuth,
      login,
      logout,
      loadBootstrap,
      loadSessions,
      createSession,
      updateSession,
      deleteSession,
      clearSession,
      hydrateSession,
      loadEarlierMessages,
      requestMessageVoice,
      saveTtsConfig,
      sendMessage,
      cancelQueuedMessage,
      clearCommandOutput,
      interruptSession,
      loadAgentsMd,
      saveAgentsMd,
      refreshRunner,
      loadRunners,
      loadChannels,
      loadPairing,
      setWechatQr,
      updatePreferences,
      setDraft,
    }),
    [
      pushToast,
      dismissToast,
      checkAuth,
      login,
      logout,
      loadBootstrap,
      loadSessions,
      createSession,
      updateSession,
      deleteSession,
      clearSession,
      hydrateSession,
      loadEarlierMessages,
      requestMessageVoice,
      saveTtsConfig,
      sendMessage,
      cancelQueuedMessage,
      clearCommandOutput,
      interruptSession,
      loadAgentsMd,
      saveAgentsMd,
      refreshRunner,
      loadRunners,
      loadChannels,
      loadPairing,
      setWechatQr,
      updatePreferences,
      setDraft,
    ],
  );

  return <StoreContext.Provider value={{ state, actions }}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreContextValue {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore must be used inside StoreProvider');
  return ctx;
}
