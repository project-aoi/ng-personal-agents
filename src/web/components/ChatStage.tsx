// Editorial Chat Stage: compact header w/ inline ModelSwitcher & cwd editor,
// anchor-preserved scrollable timeline, live turn stream, inline slash-command output,
// queued messages tray, Composer & Lightbox.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  BookOpen,
  Check,
  Clock,
  Copy,
  Eraser,
  Folder,
  Loader2,
  PanelLeftOpen,
  Plus,
  ScrollText,
  Settings,
  Terminal,
  Volume2,
  X,
} from 'lucide-react';
import type { BackendVariant, RunnerId, RunnerInfoDto, SessionDto, TtsMessageResultDto } from '../../shared/protocol';
import { parseSlashCommand } from '../../shared/slash';
import type { CommandOutputState, SessionHistoryState } from '../state/reducer';
import { copyTextToClipboard } from '../utils/clipboard';
import { formatClock, runnerLabel, shortenPath } from '../utils/format';
import { Composer } from './Composer';
import { FolderPicker } from './FolderPicker';
import { BrandMark, ChannelBadge } from './Icons';
import { LiveTurnView, MessageTurn } from './MessageTurn';
import { ModelSwitcher } from './ModelSwitcher';
import { StreamingMarkdown } from './StreamingMarkdown';

const STARTER_PROMPTS = [
  '看看当前仓库的 git status 和最近提交',
  '帮我排查一个报错并给出最小修复方案',
  '梳理这个目录的整体架构和核心入口文件',
  '检索我之前讨论过的相关记录',
];

function CommandOutputCard({
  output,
  sessionId,
  onDismiss,
}: {
  output: CommandOutputState;
  sessionId: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="cmd-reply-card" role="status" aria-live="polite">
      <div className="cmd-reply-head">
        <div className="row-gap" style={{ gap: 6 }}>
          <Terminal size={13} className="subtle" />
          <code className="mono" style={{ fontSize: 'var(--fs-xs)', fontWeight: 600 }}>
            {output.command}
          </code>
          <span className="subtle tabular" style={{ fontSize: 11 }}>
            {formatClock(output.createdAt)}
          </span>
        </div>
        <div className="row-gap" style={{ gap: 2 }}>
          <button
            type="button"
            className="icon-btn sm"
            onClick={() => {
              void copyTextToClipboard(output.reply).then((ok) => {
                if (!ok) return;
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
            title="复制命令输出"
            aria-label="复制命令输出"
          >
            {copied ? <Check size={12} style={{ color: 'var(--emerald)' }} /> : <Copy size={12} />}
          </button>
          <button
            type="button"
            className="icon-btn sm"
            onClick={onDismiss}
            title="收起"
            aria-label="收起命令输出"
          >
            <X size={13} />
          </button>
        </div>
      </div>
      <div className="cmd-reply-body">
        <StreamingMarkdown content={output.reply} sessionId={sessionId} />
      </div>
    </div>
  );
}

export interface ChatStageProps {
  session: SessionDto | null;
  history: SessionHistoryState | undefined;
  onReadAloud?: (sessionId: string, messageId: string) => Promise<TtsMessageResultDto>;
  runners: RunnerInfoDto[];
  draft: string;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onMobileBack: () => void;
  onNewSession: () => void;
  onOpenAgentsMd: () => void;
  onOpenSettings: () => void;
  onCreateQuickSession: (input: {
    title?: string;
    cwd?: string;
    runner?: RunnerId;
    model?: string;
    modelProvider?: string;
    effort?: string;
    backendVariant?: BackendVariant;
  }) => Promise<SessionDto>;
  onOpenTranscript: (sessionId: string) => void;
  onHydrate: (sessionId: string) => Promise<void>;
  onLoadEarlier: (sessionId: string) => Promise<boolean>;
  voiceDefaultMode?: SessionDto['voiceMode'];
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
      archived?: boolean;
      voiceMode?: SessionDto['voiceMode'] | null;
    },
  ) => Promise<SessionDto>;
  onClearSession: (id: string) => Promise<SessionDto>;
  onRefreshRunner: (id: RunnerId) => Promise<void>;
  onDraftChange: (sessionId: string, text: string) => void;
  onSendMessage: (
    id: string,
    body: { content: string; attachmentIds?: string[]; mode?: 'auto' | 'steer' | 'queue' },
  ) => Promise<void>;
  onCancelQueuedMessage: (sessionId: string, messageId: string) => Promise<void>;
  onClearCommandOutput: (sessionId: string) => void;
  onInterrupt: (
    id: string,
  ) => Promise<{ interrupted: boolean; cancelledQueuedCount: number }>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function ChatStage({
  session,
  history,
  onReadAloud,
  runners,
  draft,
  sidebarCollapsed,
  onExpandSidebar,
  onMobileBack,
  onNewSession,
  onOpenAgentsMd,
  onOpenSettings,
  onCreateQuickSession,
  onOpenTranscript,
  onHydrate,
  onLoadEarlier,
  voiceDefaultMode,
  onUpdateSession,
  onClearSession,
  onRefreshRunner,
  onDraftChange,
  onSendMessage,
  onCancelQueuedMessage,
  onClearCommandOutput,
  onInterrupt,
  onToast,
}: ChatStageProps) {
  const [loadingInitial, setLoadingInitial] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [sendingStarter, setSendingStarter] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [cwdPopoverOpen, setCwdPopoverOpen] = useState(false);
  const [cwdDraft, setCwdDraft] = useState('');
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [cancellingMsgIds, setCancellingMsgIds] = useState<Record<string, boolean>>({});
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);
  const [showScrollPill, setShowScrollPill] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const prependAnchorRef = useRef<number | null>(null);
  const cwdRef = useRef<HTMLDivElement>(null);
  const clearRef = useRef<HTMLDivElement>(null);
  const titleDoneRef = useRef(false);

  const sessionId = session?.id ?? null;

  // Hydrate messages + ActiveTurnSnapshot on session selection
  useEffect(() => {
    if (!sessionId) {
      setLoadingInitial(false);
      return;
    }
    setEditingTitle(false);
    setCwdPopoverOpen(false);
    setClearConfirmOpen(false);
    setSendingStarter(false);
    setInterrupting(false);
    setCancellingMsgIds({});
    atBottomRef.current = true;
    setShowScrollPill(false);

    let cancelled = false;
    setLoadingInitial(!history?.loaded);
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

  // Close popovers on outside click OR Escape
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCwdPopoverOpen(false);
        setClearConfirmOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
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
  const commandOutput = history?.commandOutput ?? null;
  const hasMore = history?.hasMore ?? false;

  // Tail change fingerprint for smooth anchor-based auto-scroll
  const tailKey = `${sessionId ?? ''}:${messages.length}:${messages[messages.length - 1]?.id ?? ''}:${activeTurn?.turnId ?? ''}:${activeTurn?.partialText.length ?? 0}:${activeTurn?.thinkingText.length ?? 0}:${activeTurn?.tools.length ?? 0}:${queuedMessages.length}:${commandOutput?.id ?? ''}`;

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
    } else if (messages.length > 0 || activeTurn || commandOutput) {
      setShowScrollPill(true);
    }
  }, [tailKey, messages.length, activeTurn, commandOutput]);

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
    const readyCount = runners.filter((r) => r.health.available).length;
    return (
      <div className="chat-stage">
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
          <span className="subtle" style={{ fontSize: 'var(--fs-sm)' }}>
            个人 Agent 工作台
          </span>
        </header>
        <div className="empty-stage">
          <div className="empty-card">
            <BrandMark />
            <h1 className="empty-title">24 小时个人 Agent 工作台</h1>
            <p className="empty-sub">
              直接驱动本机 Claude、Codex、AGY 与 TraeX，无缝同步 Web 与飞书 / Telegram / QQ /
              微信对话，所有记录以 Markdown 归档沉淀。
            </p>
            <div className="row-gap" style={{ justifyContent: 'center', marginTop: 4 }}>
              <button type="button" className="btn primary" onClick={onNewSession}>
                <Plus size={15} />
                <span>新建一个会话</span>
              </button>
              <button type="button" className="btn" onClick={onOpenAgentsMd}>
                <ScrollText size={14} />
                <span>记忆与规则 (AGENTS.md)</span>
              </button>
              <button type="button" className="btn" onClick={onOpenSettings}>
                <Settings size={14} />
                <span>配置引擎与 IM</span>
              </button>
            </div>
            <div className="empty-hints">
              {readyCount > 0 ? (
                <span className="badge ok">{readyCount} 个本机 CLI 已就绪</span>
              ) : (
                <span className="badge neutral">可在设置页检测本机 CLI 引擎</span>
              )}
              <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>
                按 <kbd className="kbd-pill">⌘K</kbd> 快速切换会话
              </span>
            </div>
          </div>
        </div>
        <div />
      </div>
    );
  }

  const currentRunnerInfo = runners.find((r) => r.id === session.runner);
  const canSteer = currentRunnerInfo?.capabilities.midTurnSteer ?? false;
  const isRunning = session.isRunning || activeTurn !== null;
  const isInterrupting = interrupting || /^interrupting/i.test(activeTurn?.status ?? '');

  const handleInterrupt = async () => {
    if (interrupting) return;
    setInterrupting(true);
    try {
      const { interrupted, cancelledQueuedCount } = await onInterrupt(session.id);
      if (interrupted) {
        onToast(
          cancelledQueuedCount > 0
            ? `已停止当前执行，并取消 ${cancelledQueuedCount} 条排队消息`
            : '已发送中断信号',
          'info',
        );
      } else {
        onToast('已校准会话状态（当前无运行中轮次）', 'info');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '中断失败', 'err');
    } finally {
      setInterrupting(false);
    }
  };

  const handleCancelQueued = async (messageId: string) => {
    if (cancellingMsgIds[messageId]) return;
    setCancellingMsgIds((prev) => ({ ...prev, [messageId]: true }));
    try {
      await onCancelQueuedMessage(session.id, messageId);
      onToast('已取消排队消息', 'info');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '取消排队消息失败', 'err');
    } finally {
      setCancellingMsgIds((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    }
  };

  const commitTitle = async () => {
    if (titleDoneRef.current) return;
    titleDoneRef.current = true;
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

  const cancelTitle = () => {
    titleDoneRef.current = true;
    setEditingTitle(false);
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

  const handleSendFromComposer = async (opts: {
    content: string;
    attachmentIds: string[];
    mode: 'auto' | 'steer' | 'queue';
  }) => {
    atBottomRef.current = true;

    // Handle `/new [title]` directly in WebUI so advertised command works seamlessly
    if (opts.attachmentIds.length === 0) {
      const parsed = parseSlashCommand(opts.content);
      if (parsed?.name === 'new') {
        const created = await onCreateQuickSession({
          title: parsed.rawArgs || undefined,
          cwd: session.cwd,
          runner: session.runner,
          model: session.model,
          modelProvider: session.modelProvider,
          effort: session.effort,
          backendVariant: session.backendVariant,
        });
        onToast(`已新建并切换到会话「${created.title}」`, 'ok');
        return;
      }
    }

    await onSendMessage(session.id, opts);
  };

  const handleStarterClick = async (prompt: string) => {
    if (sendingStarter) return;
    setSendingStarter(true);
    atBottomRef.current = true;
    try {
      await onSendMessage(session.id, { content: prompt, mode: 'auto' });
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败', 'err');
    } finally {
      setSendingStarter(false);
    }
  };

  const isEmptyTimeline =
    messages.length === 0 && !activeTurn && queuedMessages.length === 0 && !commandOutput;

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
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitTitle();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelTitle();
                  }
                }}
                onBlur={() => void commitTitle()}
                aria-label="编辑会话标题"
                autoFocus
              />
            ) : (
              <button
                type="button"
                className="chat-title"
                title="点击编辑会话标题"
                onClick={() => {
                  titleDoneRef.current = false;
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
                aria-expanded={cwdPopoverOpen}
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
                  className="model-popover cwd-popover"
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

            {voiceDefaultMode && (
              <label className="chat-voice-mode" title="自动朗读仅在本轮没有主动发送语音时生效">
                <Volume2 size={12} aria-hidden="true" />
                <select
                  aria-label="会话语音模式"
                  value={session.voiceMode ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value as SessionDto['voiceMode'] | '';
                    void onUpdateSession(session.id, { voiceMode: value || null })
                      .catch((error: unknown) => onToast(error instanceof Error ? error.message : '无法更新语音模式', 'err'));
                  }}
                >
                  <option value="">全局：{{ auto: '按需', off: '关闭', always: '自动朗读' }[voiceDefaultMode]}</option>
                  <option value="auto">按需语音</option>
                  <option value="always">自动朗读</option>
                  <option value="off">关闭自动朗读</option>
                </select>
              </label>
            )}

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
            onError={(msg) => onToast(msg, 'err')}
          />

          <button
            type="button"
            className="icon-btn sm"
            onClick={onOpenAgentsMd}
            title="随身记忆与全局规则 (AGENTS.md)"
            aria-label="打开随身记忆与全局规则"
          >
            <ScrollText size={15} />
          </button>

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
              aria-expanded={clearConfirmOpen}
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
        {session.archived && (
          <div className="archived-banner">
            <span>此会话已归档，你仍可查阅历史或继续对话。</span>
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                void onUpdateSession(session.id, { archived: false })
                  .then(() => onToast('已恢复到活跃会话列表', 'ok'))
                  .catch((err: unknown) =>
                    onToast(err instanceof Error ? err.message : '恢复失败', 'err'),
                  );
              }}
            >
              <ArchiveRestore size={12} />
              <span>恢复会话</span>
            </button>
          </div>
        )}

        <div
          ref={scrollerRef}
          className="timeline-scroll"
          onScroll={handleScroll}
          role="log"
          aria-label="对话记录"
        >
          {loadingInitial && isEmptyTimeline ? (
            <div className="empty-stage">
              <div className="row-gap subtle" style={{ fontSize: 'var(--fs-sm)' }}>
                <Loader2 size={16} className="spin" />
                <span>载入会话记录…</span>
              </div>
            </div>
          ) : isEmptyTimeline ? (
            <div className="empty-stage">
              <div className="empty-card">
                <div className="row-gap" style={{ justifyContent: 'center', gap: 6 }}>
                  <span className="badge runner">
                    {runnerLabel(session.runner)}
                    {session.model ? ` · ${session.model}` : ''}
                  </span>
                  {session.effort && <span className="badge neutral mono">{session.effort}</span>}
                </div>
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
                      disabled={sendingStarter}
                      onClick={() => void handleStarterClick(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
                <div className="subtle" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>
                  支持粘贴/拖拽图片与文件，输入 <code className="mono">/help</code> 查看快捷命令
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
                <MessageTurn key={msg.id} message={msg} onImageClick={handleImageClick}
                  onReadAloud={onReadAloud} voiceState={history?.voiceStates?.[msg.id]} />
              ))}

              {activeTurn && (
                <LiveTurnView
                  key={activeTurn.turnId}
                  turn={activeTurn}
                  onImageClick={handleImageClick}
                  onInterrupt={() => void handleInterrupt()}
                  interrupting={interrupting}
                />
              )}

              {commandOutput && (
                <CommandOutputCard
                  output={commandOutput}
                  sessionId={session.id}
                  onDismiss={() => onClearCommandOutput(session.id)}
                />
              )}

              {queuedMessages.length > 0 && (
                <div className="queued-tray" aria-label="排队中的消息">
                  <div className="queued-tray-head">
                    <Clock size={13} />
                    <span>排队等待执行（{queuedMessages.length} 条）</span>
                  </div>
                  {queuedMessages.map((qm) => (
                    <MessageTurn
                      key={qm.id}
                      message={qm}
                      onImageClick={handleImageClick}
                      onCancelQueued={() => void handleCancelQueued(qm.id)}
                      cancelling={Boolean(cancellingMsgIds[qm.id])}
                    />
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
        onDraftChange={onDraftChange}
        isRunning={isRunning}
        isInterrupting={isInterrupting}
        canSteer={canSteer}
        onSend={handleSendFromComposer}
        onInterrupt={handleInterrupt}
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
