// Editorial Chat Stage: compact header w/ inline ModelSwitcher & cwd editor,
// anchor-preserved scrollable timeline, live turn stream, queued messages tray, Composer & Lightbox.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  BookOpen,
  Clock,
  Eraser,
  Folder,
  Loader2,
  PanelLeftOpen,
  X,
} from 'lucide-react';
import type { BackendVariant, RunnerId, RunnerInfoDto, SessionDto } from '../../shared/protocol';
import type { SessionHistoryState } from '../state/reducer';
import { shortenPath } from '../utils/format';
import { Composer } from './Composer';
import { FolderPicker } from './FolderPicker';
import { ChannelBadge } from './Icons';
import { LiveTurnView, MessageTurn } from './MessageTurn';
import { ModelSwitcher } from './ModelSwitcher';

const STARTER_PROMPTS = [
  '看看当前仓库的 git status 和最近提交',
  '帮我排查一个报错并给出最小修复方案',
  '检索我之前讨论过的相关记录',
];

export interface ChatStageProps {
  session: SessionDto | null;
  history: SessionHistoryState | undefined;
  runners: RunnerInfoDto[];
  draft: string;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onMobileBack: () => void;
  onNewSession: () => void;
  onOpenTranscript: (sessionId: string) => void;
  onHydrate: (sessionId: string) => Promise<void>;
  onLoadEarlier: (sessionId: string) => Promise<boolean>;
  onUpdateSession: (
    id: string,
    patch: {
      title?: string;
      cwd?: string;
      runner?: RunnerId;
      model?: string | null;
      modelProvider?: string | null;
      effort?: string | null;
      backendVariant?: BackendVariant | null;
    },
  ) => Promise<SessionDto>;
  onClearSession: (id: string) => Promise<SessionDto>;
  onRefreshRunner: (id: RunnerId) => Promise<void>;
  onDraftChange: (sessionId: string, text: string) => void;
  onSendMessage: (
    id: string,
    body: { content: string; attachmentIds?: string[]; mode?: 'auto' | 'steer' | 'queue' },
  ) => Promise<void>;
  onInterrupt: (id: string) => Promise<void>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function ChatStage({
  session,
  history,
  runners,
  draft,
  sidebarCollapsed,
  onExpandSidebar,
  onMobileBack,
  onNewSession,
  onOpenTranscript,
  onHydrate,
  onLoadEarlier,
  onUpdateSession,
  onClearSession,
  onRefreshRunner,
  onDraftChange,
  onSendMessage,
  onInterrupt,
  onToast,
}: ChatStageProps) {
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [cwdPopoverOpen, setCwdPopoverOpen] = useState(false);
  const [cwdDraft, setCwdDraft] = useState('');
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
  const [showScrollPill, setShowScrollPill] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const prependAnchorRef = useRef<number | null>(null);
  const cwdRef = useRef<HTMLDivElement>(null);
  const clearRef = useRef<HTMLDivElement>(null);

  const sessionId = session?.id ?? null;

  // Hydrate messages + ActiveTurnSnapshot on session selection
  useEffect(() => {
    if (!sessionId) return;
    setEditingTitle(false);
    setCwdPopoverOpen(false);
    setClearConfirmOpen(false);
    atBottomRef.current = true;
    setShowScrollPill(false);

    let cancelled = false;
    if (!history?.loaded) setLoadingInitial(true);
    onHydrate(sessionId)
      .catch((err: unknown) => {
        if (!cancelled) {
          onToast(err instanceof Error ? err.message : '加载会话历史失败', 'err');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingInitial(false);
      });
    return () => {
      cancelled = true;
    };
    // Hydrate specifically when sessionId changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Close popovers on outside click
  useEffect(() => {
    if (!cwdPopoverOpen && !clearConfirmOpen) return;
    const onDown = (e: PointerEvent) => {
      if (cwdPopoverOpen && cwdRef.current && !cwdRef.current.contains(e.target as Node)) {
        setCwdPopoverOpen(false);
      }
      if (clearConfirmOpen && clearRef.current && !clearRef.current.contains(e.target as Node)) {
        setClearConfirmOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [cwdPopoverOpen, clearConfirmOpen]);

  // Close lightbox on Escape
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  const messages = history?.messages ?? [];
  const activeTurn = history?.activeTurn ?? null;
  const queuedMessages = history?.queuedMessages ?? [];
  const hasMore = history?.hasMore ?? false;

  // Tail change fingerprint for smooth anchor-based auto-scroll
  const tailKey = `${sessionId ?? ''}:${messages.length}:${messages[messages.length - 1]?.id ?? ''}:${activeTurn?.partialText.length ?? 0}:${activeTurn?.thinkingText.length ?? 0}:${activeTurn?.tools.length ?? 0}:${queuedMessages.length}`;

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    // Restore exact scroll offset after prepending older messages
    if (prependAnchorRef.current !== null) {
      el.scrollTop = el.scrollHeight - prependAnchorRef.current;
      prependAnchorRef.current = null;
      return;
    }

    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowScrollPill(false);
    } else if (messages.length > 0 || activeTurn) {
      setShowScrollPill(true);
    }
  }, [tailKey, messages.length, activeTurn]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    atBottomRef.current = nearBottom;
    if (nearBottom) setShowScrollPill(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    atBottomRef.current = true;
    setShowScrollPill(false);
  }, []);

  const handleLoadEarlier = async () => {
    if (!sessionId || loadingEarlier || !hasMore) return;
    const el = scrollerRef.current;
    if (el) {
      prependAnchorRef.current = el.scrollHeight - el.scrollTop;
    }
    setLoadingEarlier(true);
    try {
      await onLoadEarlier(sessionId);
    } catch (err) {
      prependAnchorRef.current = null;
      onToast(err instanceof Error ? err.message : '加载更早消息失败', 'err');
    } finally {
      setLoadingEarlier(false);
    }
  };

  const handleImageClick = useCallback((src: string, alt?: string) => {
    setLightbox({ src, alt });
  }, []);

  if (!session) {
    return (
      <div className="chat-stage">
        <header className="chat-header">
          {sidebarCollapsed && (
            <button
              type="button"
              className="icon-btn sm desktop-only"
              onClick={onExpandSidebar}
              title="展开侧边栏"
              aria-label="展开侧边栏"
            >
              <PanelLeftOpen size={16} />
            </button>
          )}
          <span className="subtle" style={{ fontSize: 'var(--fs-sm)' }}>
            未选择会话
          </span>
        </header>
        <div className="empty-stage">
          <div className="empty-card">
            <h1 className="empty-title">24 小时个人 Agent 工作台</h1>
            <p className="empty-sub">
              直接驱动本机 Claude、Codex、AGY 与 TraeX，无缝同步 Web 与飞书 / Telegram / QQ /
              微信对话，所有记录以 Markdown 归档沉淀。
            </p>
            <button type="button" className="btn primary" onClick={onNewSession}>
              新建一个会话
            </button>
          </div>
        </div>
        <div />
      </div>
    );
  }

  const currentRunnerInfo = runners.find((r) => r.id === session.runner);
  const canSteer = currentRunnerInfo?.capabilities.midTurnSteer ?? false;
  const isRunning = session.isRunning || activeTurn !== null;

  const commitTitle = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed && trimmed !== session.title) {
      try {
        await onUpdateSession(session.id, { title: trimmed });
      } catch (err) {
        onToast(err instanceof Error ? err.message : '重命名失败', 'err');
      }
    }
  };

  const commitCwd = async () => {
    const trimmed = cwdDraft.trim();
    if (!trimmed || trimmed === session.cwd) {
      setCwdPopoverOpen(false);
      return;
    }
    try {
      await onUpdateSession(session.id, { cwd: trimmed });
      setCwdPopoverOpen(false);
      onToast('已切换工作目录，新目录将在下一轮生效', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '更新目录失败', 'err');
    }
  };

  const handleClear = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await onClearSession(session.id);
      setClearConfirmOpen(false);
      onToast('已清空当前上下文', 'ok');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '清空失败', 'err');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="chat-stage">
      {/* Compact Editorial Header */}
      <header className="chat-header">
        <button
          type="button"
          className="icon-btn sm mobile-only"
          onClick={onMobileBack}
          aria-label="返回会话列表"
        >
          <ArrowLeft size={17} />
        </button>

        {sidebarCollapsed && (
          <button
            type="button"
            className="icon-btn sm desktop-only"
            onClick={onExpandSidebar}
            title="展开侧边栏"
            aria-label="展开侧边栏"
          >
            <PanelLeftOpen size={16} />
          </button>
        )}

        <div className="chat-head-main">
          <div className="chat-title-row">
            {editingTitle ? (
              <input
                className="input chat-title-input"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitTitle();
                  if (e.key === 'Escape') setEditingTitle(false);
                }}
                onBlur={() => void commitTitle()}
                autoFocus
              />
            ) : (
              <button
                type="button"
                className="chat-title"
                title="点击编辑会话标题"
                onClick={() => {
                  setTitleDraft(session.title);
                  setEditingTitle(true);
                }}
              >
                {session.title}
              </button>
            )}
          </div>

          <div className="chat-sub-row">
            {/* Clickable cwd pill */}
            <div className="popover-anchor" ref={cwdRef}>
              <button
                type="button"
                className="cwd-pill"
                title={`工作目录：${session.cwd}（点击修改）`}
                onClick={() => {
                  setCwdDraft(session.cwd);
                  setCwdPopoverOpen((v) => !v);
                }}
              >
                <Folder size={11} />
                <span className="truncate">{shortenPath(session.cwd)}</span>
              </button>

              {cwdPopoverOpen && (
                <div
                  className="model-popover"
                  style={{ left: 0, right: 'auto', width: 'min(420px, calc(100vw - 24px))' }}
                  role="dialog"
                  aria-label="修改工作目录"
                >
                  <div className="field">
                    <span className="field-label">会话工作目录（cwd）</span>
                    <FolderPicker value={cwdDraft} onChange={setCwdDraft} />
                    <span className="field-hint">修改目录会重置当前 CLI 进程上下文。</span>
                  </div>
                  <div className="modal-foot">
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setCwdPopoverOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn sm primary"
                      onClick={() => void commitCwd()}
                    >
                      保存目录
                    </button>
                  </div>
                </div>
              )}
            </div>

            {session.linkedChannels
              .filter((lc) => lc.enabled)
              .map((lc) => (
                <ChannelBadge
                  key={lc.bindingKey}
                  channel={lc.channel}
                  compact
                  title={lc.chatName ? `${lc.channel}: ${lc.chatName}` : lc.bindingKey}
                />
              ))}
          </div>
        </div>

        <div className="chat-head-actions">
          <ModelSwitcher
            session={session}
            runners={runners}
            onSwitch={async (patch) => {
              await onUpdateSession(session.id, patch);
              onToast('模型设置已更新，下轮生效', 'ok');
            }}
            onRefreshRunner={onRefreshRunner}
          />

          <button
            type="button"
            className="icon-btn sm"
            onClick={() => onOpenTranscript(session.id)}
            title="查看原始 Transcript 归档"
            aria-label="查看原始 Transcript 归档"
          >
            <BookOpen size={15} />
          </button>

          <div className="popover-anchor" ref={clearRef}>
            <button
              type="button"
              className="icon-btn sm"
              onClick={() => setClearConfirmOpen((v) => !v)}
              title="清空上下文 (/clear)"
              aria-label="清空上下文"
            >
              <Eraser size={15} />
            </button>

            {clearConfirmOpen && (
              <div className="menu-pop" style={{ width: 230, padding: 11 }} role="dialog">
                <div style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, marginBottom: 4 }}>
                  清空当前上下文？
                </div>
                <div className="subtle" style={{ fontSize: 11.5, marginBottom: 10 }}>
                  将重置底层 CLI 对话历史，已归档的 Markdown Transcript 和工作目录文件均不受影响。
                </div>
                <div className="row-gap" style={{ justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => setClearConfirmOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={clearing}
                    onClick={() => void handleClear()}
                  >
                    {clearing && <Loader2 size={11} className="spin" />}
                    <span>确认清空</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Unified Anchor-Preserved Timeline */}
      <div className="timeline-wrap">
        <div
          ref={scrollerRef}
          className="timeline-scroll"
          onScroll={handleScroll}
          role="log"
          aria-label="对话记录"
        >
          {loadingInitial && messages.length === 0 ? (
            <div className="empty-stage">
              <div className="row-gap subtle" style={{ fontSize: 'var(--fs-sm)' }}>
                <Loader2 size={16} className="spin" />
                <span>载入会话记录…</span>
              </div>
            </div>
          ) : messages.length === 0 && !activeTurn && queuedMessages.length === 0 ? (
            <div className="empty-stage">
              <div className="empty-card">
                <h2 className="empty-title">{session.title}</h2>
                <p className="empty-sub">
                  工作目录 <code className="mono">{shortenPath(session.cwd)}</code>
                </p>
                <div className="prompt-chips">
                  {STARTER_PROMPTS.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className="prompt-chip"
                      onClick={() => {
                        atBottomRef.current = true;
                        void onSendMessage(session.id, { content: p, mode: 'auto' });
                      }}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="timeline-inner">
              {hasMore && (
                <div className="load-earlier">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={loadingEarlier}
                    onClick={() => void handleLoadEarlier()}
                  >
                    {loadingEarlier && <Loader2 size={13} className="spin" />}
                    <span>加载更早消息</span>
                  </button>
                </div>
              )}

              {messages.map((msg) => (
                <MessageTurn key={msg.id} message={msg} onImageClick={handleImageClick} />
              ))}

              {activeTurn && (
                <LiveTurnView turn={activeTurn} onImageClick={handleImageClick} />
              )}

              {queuedMessages.length > 0 && (
                <div className="queued-tray" aria-label="排队中的消息">
                  <div className="queued-tray-head">
                    <Clock size={13} />
                    <span>排队等待执行（{queuedMessages.length} 条）</span>
                  </div>
                  {queuedMessages.map((qm) => (
                    <MessageTurn key={qm.id} message={qm} onImageClick={handleImageClick} />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {showScrollPill && (
          <button type="button" className="scroll-pill" onClick={scrollToBottom}>
            <ArrowDown size={13} />
            <span>最新输出</span>
          </button>
        )}
      </div>

      {/* Composer */}
      <Composer
        sessionId={session.id}
        draft={draft}
        onDraftChange={(text) => onDraftChange(session.id, text)}
        isRunning={isRunning}
        canSteer={canSteer}
        onSend={async (opts) => {
          atBottomRef.current = true;
          await onSendMessage(session.id, opts);
        }}
        onInterrupt={async () => {
          await onInterrupt(session.id);
          onToast('已发送中断信号', 'info');
        }}
        onError={(msg) => onToast(msg, 'err')}
      />

      {/* Image Lightbox */}
      {lightbox && (
        <div
          className="lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            className="icon-btn lightbox-close"
            onClick={() => setLightbox(null)}
            aria-label="关闭预览"
          >
            <X size={18} />
          </button>
          <img
            src={lightbox.src}
            alt={lightbox.alt || '预览图片'}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
