// Top-level Warm Editorial Paper & Ink WebUI Application.
// Clean History API routing across 4 surfaces (Chat / Transcripts / Agents Rules / Settings),
// AuthGate, Cmd/Ctrl+K quick switcher, responsive desktop + mobile layout, and ToastHost.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Loader2, MessageSquare, ScrollText, Search, Settings, X } from 'lucide-react';
import type { SessionDto } from '../shared/protocol';
import { AgentsMdView } from './components/AgentsMdView';
import { AuthGate } from './components/AuthGate';
import { ChatStage } from './components/ChatStage';
import { NewSessionModal } from './components/NewSessionModal';
import { SettingsView, type SettingsTabKey } from './components/SettingsView';
import { Sidebar, type SurfaceKey } from './components/Sidebar';
import { TranscriptsView } from './components/TranscriptsView';
import { StoreProvider, useStore } from './state/store';
import {
  applyThemePreference,
  readThemePreference,
  subscribeSystemTheme,
  type ThemePreference,
} from './utils/theme';

interface RouteState {
  surface: SurfaceKey;
  sessionId: string | null;
  transcriptSessionId: string | null;
  settingsTab: SettingsTabKey;
}

function parseLocation(pathname: string): RouteState {
  if (pathname.startsWith('/transcripts')) {
    const rest = pathname.slice('/transcripts'.length).replace(/^\/+/, '');
    return {
      surface: 'transcripts',
      sessionId: null,
      transcriptSessionId: rest ? decodeURIComponent(rest) : null,
      settingsTab: 'runners',
    };
  }
  if (pathname === '/agents' || pathname.startsWith('/agents/')) {
    return {
      surface: 'agents',
      sessionId: null,
      transcriptSessionId: null,
      settingsTab: 'runners',
    };
  }
  if (pathname.startsWith('/settings')) {
    const rest = pathname.slice('/settings'.length).replace(/^\/+/, '');
    const tab: SettingsTabKey =
      rest === 'channels' || rest === 'system' || rest === 'runners' || rest === 'voice' ? rest : 'runners';
    return {
      surface: 'settings',
      sessionId: null,
      transcriptSessionId: null,
      settingsTab: tab,
    };
  }
  if (pathname.startsWith('/chat/')) {
    const id = pathname.slice('/chat/'.length).replace(/^\/+/, '');
    return {
      surface: 'chat',
      sessionId: id ? decodeURIComponent(id) : null,
      transcriptSessionId: null,
      settingsTab: 'runners',
    };
  }
  return {
    surface: 'chat',
    sessionId: null,
    transcriptSessionId: null,
    settingsTab: 'runners',
  };
}

function routeToPath(r: RouteState): string {
  if (r.surface === 'transcripts') {
    return r.transcriptSessionId
      ? `/transcripts/${encodeURIComponent(r.transcriptSessionId)}`
      : '/transcripts';
  }
  if (r.surface === 'agents') {
    return '/agents';
  }
  if (r.surface === 'settings') {
    return r.settingsTab === 'runners' ? '/settings' : `/settings/${r.settingsTab}`;
  }
  return r.sessionId ? `/chat/${encodeURIComponent(r.sessionId)}` : '/';
}

function QuickSwitcherModal({
  open,
  sessions,
  onClose,
  onSelect,
}: {
  open: boolean;
  sessions: SessionDto[];
  onClose: () => void;
  onSelect: (id: string) => void;
}) {
  const [q, setQ] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (!open) return;
    setQ('');
    setActiveIdx(0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const hits = useMemo(() => {
    const query = q.trim().toLowerCase();
    const list = sessions.filter((s) => !s.archived);
    if (!query) return list.slice(0, 10);
    return list
      .filter(
        (s) =>
          s.title.toLowerCase().includes(query) ||
          s.cwd.toLowerCase().includes(query) ||
          (s.lastMessagePreview?.toLowerCase().includes(query) ?? false),
      )
      .slice(0, 12);
  }, [sessions, q]);

  useEffect(() => {
    setActiveIdx(0);
  }, [q, hits.length]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="快速切换会话"
        style={{ maxWidth: 460, gap: 10 }}
      >
        <div style={{ position: 'relative' }}>
          <Search
            size={14}
            className="subtle"
            style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)' }}
          />
          <input
            className="input"
            style={{ paddingLeft: 32 }}
            placeholder="快速跳转会话（输入标题、目录或内容）…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown' && hits.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % hits.length);
              } else if (e.key === 'ArrowUp' && hits.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + hits.length) % hits.length);
              } else if (e.key === 'Enter' && hits[activeIdx]) {
                e.preventDefault();
                onSelect(hits[activeIdx]!.id);
                onClose();
              }
            }}
            autoFocus
          />
        </div>
        <div
          role="listbox"
          aria-label="匹配的会话"
          style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 300, overflowY: 'auto' }}
        >
          {hits.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              className={`mp-model-item${idx === activeIdx ? ' selected' : ''}`}
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => {
                onSelect(s.id);
                onClose();
              }}
            >
              <div className="mp-model-top">
                <span className="mp-model-name truncate">{s.title}</span>
                <span className="badge runner">{s.runner}</span>
              </div>
              <span className="mp-model-id truncate">{s.cwd}</span>
            </button>
          ))}
          {hits.length === 0 && (
            <div className="subtle" style={{ padding: 14, textAlign: 'center', fontSize: 'var(--fs-xs)' }}>
              没有匹配的会话
            </div>
          )}
        </div>
        <div className="row-between subtle" style={{ fontSize: 11, paddingTop: 2 }}>
          <span>↑↓ 选择 · Enter 跳转</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}

function AppShell({
  route,
  navigate,
}: {
  route: RouteState;
  navigate: (next: RouteState, replace?: boolean) => void;
}) {
  const { state, actions } = useStore();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [themePref, setThemePref] = useState<ThemePreference>(readThemePreference);
  const missingProbeRef = useRef<string | null>(null);

  // Apply & watch system theme
  useEffect(() => {
    applyThemePreference(themePref);
    if (themePref !== 'system') return;
    return subscribeSystemTheme(() => applyThemePreference('system'));
  }, [themePref]);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) => (prev === 'light' ? 'dark' : prev === 'dark' ? 'system' : 'light'));
  }, []);

  // Global Cmd/Ctrl+K shortcut
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setNewModalOpen(false);
        setQuickOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const orderedSessions = useMemo(
    () => state.sessionOrder.map((id) => state.sessions[id]).filter((s): s is SessionDto => Boolean(s)),
    [state.sessionOrder, state.sessions],
  );

  const activeSessions = useMemo(
    () => orderedSessions.filter((s) => !s.archived),
    [orderedSessions],
  );

  const activeSession = useMemo(() => {
    if (route.sessionId && state.sessions[route.sessionId]) {
      return state.sessions[route.sessionId] ?? null;
    }
    return null;
  }, [route.sessionId, state.sessions]);

  // If a direct URL points to an archived session not yet loaded in memory, hydrate it once;
  // if deleted (404), return cleanly to `/`.
  useEffect(() => {
    if (
      !state.sessionsLoaded ||
      route.surface !== 'chat' ||
      !route.sessionId ||
      state.sessions[route.sessionId]
    ) {
      missingProbeRef.current = null;
      return;
    }
    if (missingProbeRef.current === route.sessionId) return;
    missingProbeRef.current = route.sessionId;
    const targetId = route.sessionId;
    actions.hydrateSession(targetId).catch(() => {
      navigate({ ...route, sessionId: null }, true);
    });
  }, [state.sessionsLoaded, route, state.sessions, actions, navigate]);

  // On desktop, auto-select first active session when on bare `/`
  useEffect(() => {
    if (route.surface !== 'chat' || route.sessionId || activeSessions.length === 0) return;
    if (typeof window !== 'undefined' && window.matchMedia('(min-width: 861px)').matches) {
      const firstActive = activeSessions[0];
      if (firstActive) {
        navigate({ ...route, sessionId: firstActive.id }, true);
      }
    }
  }, [route, activeSessions, navigate]);

  const handleToggleArchived = useCallback(() => {
    const next = !showArchived;
    setShowArchived(next);
    void actions.loadSessions({ archived: next }).catch((err: unknown) => {
      actions.pushToast(err instanceof Error ? err.message : '加载会话列表失败', 'err');
    });
  }, [showArchived, actions]);

  // Loading auth status
  if (!state.authChecked) {
    return (
      <div className="auth-screen">
        <div className="row-gap subtle" style={{ fontSize: 'var(--fs-sm)' }}>
          <Loader2 size={16} className="spin" />
          <span>连接个人工作台…</span>
        </div>
      </div>
    );
  }

  // Auth Gate
  if (state.authRequired && !state.authenticated) {
    return <AuthGate onLogin={actions.login} />;
  }

  // Mobile: show main pane on `/chat/:id`, `/transcripts`, `/settings`; hide bottom nav ONLY inside active chat thread
  const mobileShowMain = route.surface !== 'chat' || Boolean(route.sessionId);
  const mobileHideNav = route.surface === 'chat' && Boolean(route.sessionId);

  return (
    <div
      className={`shell${mobileShowMain ? ' mobile-show-main' : ''}${mobileHideNav ? ' mobile-hide-nav' : ''}`}
    >
      <div className={`sidebar-wrap${sidebarCollapsed ? ' collapsed' : ''}`}>
        <Sidebar
          surface={route.surface}
          onSurfaceChange={(surface) =>
            navigate({
              surface,
              sessionId: surface === 'chat' ? route.sessionId : null,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
          sessions={orderedSessions}
          activeSessionId={route.sessionId}
          connectionState={state.connectionState}
          themePref={themePref}
          onCycleTheme={cycleTheme}
          showArchived={showArchived}
          onToggleArchived={handleToggleArchived}
          onSelectSession={(id) =>
            navigate({
              surface: 'chat',
              sessionId: id,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
          onNewSession={() => {
            setQuickOpen(false);
            setNewModalOpen(true);
          }}
          onOpenQuickSwitcher={() => {
            setNewModalOpen(false);
            setQuickOpen(true);
          }}
          onCollapse={() => setSidebarCollapsed(true)}
          onPinSession={async (sess) => {
            await actions.updateSession(sess.id, { pinned: !sess.pinned });
          }}
          onRenameSession={async (id, title) => {
            await actions.updateSession(id, { title });
            actions.pushToast('已重命名会话', 'ok');
          }}
          onArchiveSession={async (sess) => {
            await actions.updateSession(sess.id, { archived: !sess.archived });
            actions.pushToast(sess.archived ? '已恢复会话' : '已归档会话', 'ok');
          }}
          onDeleteSession={async (id) => {
            await actions.deleteSession(id);
            if (route.sessionId === id) {
              navigate({ ...route, sessionId: null }, true);
            }
            actions.pushToast('已删除会话记录（本地目录保留）', 'ok');
          }}
        />
      </div>

      <main className={`main-pane${route.surface !== 'chat' ? ' paper' : ''}`}>
        {route.surface === 'chat' && (
          <ChatStage
            session={activeSession}
            history={activeSession ? state.histories[activeSession.id] : undefined}
            onReadAloud={state.ttsSummary?.enabled && state.ttsSummary.configured ? actions.requestMessageVoice : undefined}
            runners={state.runners}
            draft={activeSession ? (state.drafts[activeSession.id] ?? '') : ''}
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={() => setSidebarCollapsed(false)}
            onMobileBack={() =>
              navigate({
                surface: 'chat',
                sessionId: null,
                transcriptSessionId: null,
                settingsTab: route.settingsTab,
              })
            }
            onNewSession={() => {
              setQuickOpen(false);
              setNewModalOpen(true);
            }}
            onOpenAgentsMd={() =>
              navigate({
                surface: 'agents',
                sessionId: null,
                transcriptSessionId: null,
                settingsTab: route.settingsTab,
              })
            }
            onOpenSettings={() =>
              navigate({
                surface: 'settings',
                sessionId: null,
                transcriptSessionId: null,
                settingsTab: 'runners',
              })
            }
            onCreateQuickSession={async (body) => {
              const created = await actions.createSession(body);
              navigate({
                surface: 'chat',
                sessionId: created.id,
                transcriptSessionId: null,
                settingsTab: route.settingsTab,
              });
              return created;
            }}
            onOpenTranscript={(sid) =>
              navigate({
                surface: 'transcripts',
                sessionId: null,
                transcriptSessionId: sid,
                settingsTab: route.settingsTab,
              })
            }
            onHydrate={actions.hydrateSession}
            onLoadEarlier={actions.loadEarlierMessages}
            voiceDefaultMode={state.ttsSummary?.enabled && state.ttsSummary.configured ? state.ttsSummary.defaultMode : undefined}
            onUpdateSession={actions.updateSession}
            onClearSession={actions.clearSession}
            onRefreshRunner={actions.refreshRunner}
            onDraftChange={actions.setDraft}
            onSendMessage={async (id, body) => {
              await actions.sendMessage(id, body);
            }}
            onCancelQueuedMessage={async (sid, msgId) => {
              await actions.cancelQueuedMessage(sid, msgId);
            }}
            onClearCommandOutput={actions.clearCommandOutput}
            onInterrupt={actions.interruptSession}
            onToast={actions.pushToast}
          />
        )}

        {route.surface === 'transcripts' && (
          <TranscriptsView
            initialSessionId={route.transcriptSessionId}
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={() => setSidebarCollapsed(false)}
            onJumpToSession={(sid) =>
              navigate({
                surface: 'chat',
                sessionId: sid,
                transcriptSessionId: null,
                settingsTab: route.settingsTab,
              })
            }
            onStartNewChat={() => {
              setQuickOpen(false);
              setNewModalOpen(true);
            }}
            onToast={actions.pushToast}
          />
        )}

        {route.surface === 'agents' && (
          <AgentsMdView
            agentsMd={state.agentsMd}
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={() => setSidebarCollapsed(false)}
            onLoad={actions.loadAgentsMd}
            onSave={actions.saveAgentsMd}
            onToast={actions.pushToast}
          />
        )}

        {route.surface === 'settings' && (
          <SettingsView
            tab={route.settingsTab}
            onTabChange={(settingsTab) =>
              navigate({ ...route, surface: 'settings', settingsTab })
            }
            sidebarCollapsed={sidebarCollapsed}
            onExpandSidebar={() => setSidebarCollapsed(false)}
            runners={state.runners}
            channels={state.channels}
            sessions={activeSessions}
            pairing={state.pairing}
            outboxFailed={state.outboxCounts.failed}
            wechatQr={state.wechatQr}
            preferences={state.preferences}
            authRequired={state.authRequired}
            themePref={themePref}
            onThemeChange={setThemePref}
            onRefreshRunner={actions.refreshRunner}
            onRefreshChannels={actions.loadChannels}
            onRefreshPairing={actions.loadPairing}
            onSetWechatQr={actions.setWechatQr}
            onSavePreferences={actions.updatePreferences}
            onSaveTtsConfig={actions.saveTtsConfig}
            onOpenAgentsMd={() =>
              navigate({
                surface: 'agents',
                sessionId: null,
                transcriptSessionId: null,
                settingsTab: route.settingsTab,
              })
            }
            onLogout={actions.logout}
            onToast={actions.pushToast}
          />
        )}
      </main>

      {/* Mobile Bottom Navigation (4 compact surfaces; auto-hidden inside active mobile chat) */}
      <nav className="mobile-nav" aria-label="底部导航">
        <button
          type="button"
          className={`mobile-nav-btn${route.surface === 'chat' ? ' active' : ''}`}
          onClick={() =>
            navigate({
              surface: 'chat',
              sessionId: null,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
        >
          <MessageSquare size={18} />
          <span>对话</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn${route.surface === 'transcripts' ? ' active' : ''}`}
          onClick={() =>
            navigate({
              surface: 'transcripts',
              sessionId: null,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
        >
          <BookOpen size={18} />
          <span>归档</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn${route.surface === 'agents' ? ' active' : ''}`}
          onClick={() =>
            navigate({
              surface: 'agents',
              sessionId: null,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
        >
          <ScrollText size={18} />
          <span>规则</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn${route.surface === 'settings' ? ' active' : ''}`}
          onClick={() =>
            navigate({
              surface: 'settings',
              sessionId: null,
              transcriptSessionId: null,
              settingsTab: route.settingsTab,
            })
          }
        >
          <Settings size={18} />
          <span>设置</span>
        </button>
      </nav>

      {/* New Session Modal */}
      <NewSessionModal
        open={newModalOpen}
        runners={state.runners}
        preferences={state.preferences}
        onClose={() => setNewModalOpen(false)}
        onCreate={async (body) => {
          const created = await actions.createSession(body);
          navigate({
            surface: 'chat',
            sessionId: created.id,
            transcriptSessionId: null,
            settingsTab: route.settingsTab,
          });
          return created;
        }}
      />

      {/* Cmd/Ctrl+K Quick Session Switcher */}
      <QuickSwitcherModal
        open={quickOpen}
        sessions={activeSessions}
        onClose={() => setQuickOpen(false)}
        onSelect={(id) =>
          navigate({
            surface: 'chat',
            sessionId: id,
            transcriptSessionId: null,
            settingsTab: route.settingsTab,
          })
        }
      />

      {/* Non-Blocking Toasts */}
      {state.toasts.length > 0 && (
        <div className="toast-host" aria-live="polite">
          {state.toasts.map((t) => (
            <div key={t.id} className={`toast ${t.tone}`}>
              <span className="toast-text">{t.text}</span>
              <button
                type="button"
                className="icon-btn sm"
                style={{ width: 20, height: 20, flexShrink: 0 }}
                onClick={() => actions.dismissToast(t.id)}
                aria-label="关闭通知"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function App() {
  const [route, setRoute] = useState<RouteState>(() => parseLocation(window.location.pathname));

  useEffect(() => {
    const onPop = () => setRoute(parseLocation(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((next: RouteState, replace = false) => {
    const nextPath = routeToPath(next);
    if (window.location.pathname !== nextPath) {
      if (replace) {
        window.history.replaceState(null, '', nextPath);
      } else {
        window.history.pushState(null, '', nextPath);
      }
    }
    setRoute(next);
  }, []);

  return (
    <StoreProvider activeSessionId={route.surface === 'chat' ? route.sessionId : null}>
      <AppShell route={route} navigate={navigate} />
    </StoreProvider>
  );
}
