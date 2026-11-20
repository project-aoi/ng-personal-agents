// Surface 3 — Cross-Agent Carry-On Memory & Global Rules Editor (AGENTS.md) (/agents):
// Warm Editorial Paper & Ink live Markdown editor with split/edit/preview modes,
// starter snippet chips, 1-click path copy, Cmd/Ctrl+S save, and non-destructive SSE live sync.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Columns2,
  Copy,
  Eye,
  FileCode2,
  Loader2,
  PanelLeftOpen,
  PenLine,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Sparkles,
} from 'lucide-react';
import type { AgentsMdDto } from '../../shared/protocol';
import {
  AGENTS_MD_SNIPPETS,
  appendAgentsMdSnippet,
  materializeAgentsMdSnippet,
  reconcileAgentsMdUpdate,
  utf8ByteLength,
  type AgentsMdEditorSyncState,
} from '../utils/agents-md';
import { copyTextToClipboard } from '../utils/clipboard';
import { formatBytes, formatDateTime, formatRelativeTime } from '../utils/format';
import { StreamingMarkdown } from './StreamingMarkdown';

type ViewMode = 'split' | 'edit' | 'preview';

export interface AgentsMdViewProps {
  agentsMd: AgentsMdDto | null;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onLoad: () => Promise<AgentsMdDto>;
  onSave: (content: string) => Promise<AgentsMdDto>;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

function getIsDesktop(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(min-width: 861px)').matches;
}

function getIsMac(): boolean {
  if (typeof navigator === 'undefined') return true;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

export function AgentsMdView({
  agentsMd,
  sidebarCollapsed,
  onExpandSidebar,
  onLoad,
  onSave,
  onToast,
}: AgentsMdViewProps) {
  const [syncState, setSyncState] = useState<AgentsMdEditorSyncState>(() =>
    agentsMd
      ? {
          initialized: true,
          draft: agentsMd.content,
          baseContent: agentsMd.content,
          baseHash: agentsMd.hash,
          externalUpdate: null,
        }
      : {
          initialized: false,
          draft: '',
          baseContent: '',
          baseHash: '',
          externalUpdate: null,
        },
  );
  const [loading, setLoading] = useState(!agentsMd);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [isDesktop, setIsDesktop] = useState(getIsDesktop);
  const [viewMode, setViewMode] = useState<ViewMode>(() => (getIsDesktop() ? 'split' : 'edit'));
  const [liveSyncedNotice, setLiveSyncedNotice] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const savingRef = useRef(false);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncStateRef = useRef(syncState);
  syncStateRef.current = syncState;

  const isDirty = syncState.initialized && syncState.draft !== syncState.baseContent;
  const externalUpdate = syncState.externalUpdate;
  const saveShortcutLabel = useMemo(() => (getIsMac() ? '⌘S' : 'Ctrl+S'), []);

  // Keep desktop/mobile layout mode crisp across viewport resizes
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mq = window.matchMedia('(min-width: 861px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsDesktop(e.matches);
      if (!e.matches) {
        setViewMode((prev) => (prev === 'split' ? 'edit' : prev));
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Load freshest disk state on mount (quietly if bootstrap already populated store)
  useEffect(() => {
    let cancelled = false;
    if (!agentsMd) setLoading(true);
    onLoad()
      .catch((err: unknown) => {
        if (!cancelled) {
          onToast(err instanceof Error ? err.message : '读取 AGENTS.md 失败', 'err');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // Run on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reconcile store updates (initial REST load OR live SSE `agents_md_updated`)
  useEffect(() => {
    if (!agentsMd) return;
    const result = reconcileAgentsMdUpdate(syncStateRef.current, agentsMd);
    if (result.state !== syncStateRef.current) {
      setSyncState(result.state);
    }
    if (result.kind === 'auto_synced' && !savingRef.current) {
      setLiveSyncedNotice(true);
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => setLiveSyncedNotice(false), 3200);
    }
  }, [agentsMd]);

  useEffect(() => {
    return () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
  }, []);

  const handleSave = useCallback(
    async (opts?: { forceOverwrite?: boolean }) => {
      if (savingRef.current || !syncState.initialized) return;
      if (!isDirty && !externalUpdate && !opts?.forceOverwrite) {
        onToast('AGENTS.md 已是最新，无需保存', 'info');
        return;
      }

      savingRef.current = true;
      setSaving(true);
      const submittedContent = syncState.draft;
      try {
        const saved = await onSave(submittedContent);
        setSyncState((prev) => ({
          initialized: true,
          draft: prev.draft === submittedContent ? saved.content : prev.draft,
          baseContent: saved.content,
          baseHash: saved.hash,
          externalUpdate: null,
        }));
        onToast(
          opts?.forceOverwrite
            ? '已使用当前编辑覆盖保存 AGENTS.md'
            : '已保存随身记忆与全局规则 (AGENTS.md)',
          'ok',
        );
      } catch (err) {
        onToast(err instanceof Error ? err.message : '保存 AGENTS.md 失败', 'err');
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [syncState.initialized, syncState.draft, isDirty, externalUpdate, onSave, onToast],
  );

  // Cmd/Ctrl+S keyboard shortcut inside AgentsMdView
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave]);

  const handleRefreshFromDisk = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const latest = await onLoad();
      if (!isDirty) {
        setSyncState({
          initialized: true,
          draft: latest.content,
          baseContent: latest.content,
          baseHash: latest.hash,
          externalUpdate: null,
        });
        onToast('已刷新磁盘上的 AGENTS.md', 'ok');
      } else if (latest.hash !== syncState.baseHash && latest.content !== syncState.draft) {
        setSyncState((prev) => ({ ...prev, externalUpdate: latest }));
        onToast('磁盘文件已有新变动，请在上方横幅选择合并方式', 'warn');
      } else {
        onToast('磁盘文件与当前基线一致', 'info');
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : '刷新失败', 'err');
    } finally {
      setRefreshing(false);
    }
  };

  const handleRevert = () => {
    const target = externalUpdate ?? agentsMd;
    setSyncState((prev) => ({
      initialized: true,
      draft: target ? target.content : prev.baseContent,
      baseContent: target ? target.content : prev.baseContent,
      baseHash: target ? target.hash : prev.baseHash,
      externalUpdate: null,
    }));
    onToast('已还原未保存的更改', 'info');
  };

  const handleLoadLatestDisk = () => {
    if (!externalUpdate) return;
    setSyncState({
      initialized: true,
      draft: externalUpdate.content,
      baseContent: externalUpdate.content,
      baseHash: externalUpdate.hash,
      externalUpdate: null,
    });
    onToast('已加载磁盘最新版本的 AGENTS.md', 'ok');
  };

  const handleInsertSnippet = (markdown: string) => {
    const materialized = materializeAgentsMdSnippet(markdown);
    setSyncState((prev) => ({
      ...prev,
      initialized: true,
      draft: appendAgentsMdSnippet(prev.draft, materialized),
    }));
    if (viewMode === 'preview') {
      setViewMode(isDesktop ? 'split' : 'edit');
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.scrollTop = el.scrollHeight;
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  };

  const handleCopyPath = () => {
    if (!agentsMd?.path) return;
    void copyTextToClipboard(agentsMd.path).then((ok) => {
      if (!ok) {
        onToast('复制路径失败', 'err');
        return;
      }
      setCopiedPath(true);
      onToast('已复制 AGENTS.md 文件路径', 'ok');
      setTimeout(() => setCopiedPath(false), 1600);
    });
  };

  const effectiveMode: ViewMode = !isDesktop && viewMode === 'split' ? 'edit' : viewMode;
  const draftBytes = useMemo(() => utf8ByteLength(syncState.draft), [syncState.draft]);
  const draftLines = useMemo(
    () => (syncState.draft ? syncState.draft.split('\n').length : 0),
    [syncState.draft],
  );

  return (
    <div className="agents-view">
      {/* Editorial Header */}
      <header className="agents-head">
        <div className="agents-head-top">
          <div className="agents-title-group">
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
            <div style={{ minWidth: 0 }}>
              <div className="agents-title-row">
                <ScrollText size={18} className="subtle" style={{ flexShrink: 0 }} />
                <h1 className="agents-title">随身记忆与全局规则 (AGENTS.md)</h1>
                {isDirty && (
                  <span className="agents-dirty-pill" title="存在尚未保存的本地更改">
                    <span className="dot warn" />
                    <span>未保存</span>
                  </span>
                )}
                {!isDirty && liveSyncedNotice && (
                  <span className="badge ok">已实时同步</span>
                )}
              </div>
              <p className="agents-sub">
                跨 Claude、Codex、AGY、TraeX 所有会话自动加载的随身记忆与全局规则（~200 条）；Agent 会在对话中按 [YYYY-MM-DD|∞/⚑] 规范自主维护并实时同步
              </p>
            </div>
          </div>

          <div className="agents-head-controls">
            <div className="pill-group" role="tablist" aria-label="编辑与预览视图">
              {isDesktop && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveMode === 'split'}
                  className={`pill-btn${effectiveMode === 'split' ? ' active' : ''}`}
                  onClick={() => setViewMode('split')}
                >
                  <Columns2 size={12} />
                  <span>分栏</span>
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === 'edit'}
                className={`pill-btn${effectiveMode === 'edit' ? ' active' : ''}`}
                onClick={() => setViewMode('edit')}
              >
                <PenLine size={12} />
                <span>编辑</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === 'preview'}
                className={`pill-btn${effectiveMode === 'preview' ? ' active' : ''}`}
                onClick={() => setViewMode('preview')}
              >
                <Eye size={12} />
                <span>预览</span>
              </button>
            </div>

            {isDirty && (
              <button
                type="button"
                className="btn sm"
                disabled={saving}
                onClick={handleRevert}
                title="放弃当前修改并恢复磁盘内容"
              >
                <RotateCcw size={12} />
                <span>还原</span>
              </button>
            )}

            <button
              type="button"
              className="btn sm primary"
              disabled={saving || loading || (!isDirty && !externalUpdate)}
              onClick={() => void handleSave()}
              title={`保存 AGENTS.md (${saveShortcutLabel})`}
            >
              {saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
              <span>保存 ({saveShortcutLabel})</span>
            </button>
          </div>
        </div>

        {/* File Path Pill & Metadata Row */}
        <div className="agents-meta-row">
          <div className="agents-meta-left">
            {agentsMd?.path ? (
              <div className="agents-path-pill" title={agentsMd.path}>
                <FileCode2 size={12} className="subtle" style={{ flexShrink: 0 }} />
                <code className="mono truncate">{agentsMd.path}</code>
                <button
                  type="button"
                  className="agents-path-copy"
                  onClick={handleCopyPath}
                  title="复制 AGENTS.md 文件路径"
                  aria-label="复制 AGENTS.md 文件路径"
                >
                  {copiedPath ? (
                    <Check size={11} style={{ color: 'var(--emerald)' }} />
                  ) : (
                    <Copy size={11} />
                  )}
                  <span>{copiedPath ? '已复制' : '复制'}</span>
                </button>
              </div>
            ) : (
              <span className="subtle" style={{ fontSize: 'var(--fs-xs)' }}>
                {loading ? '正在读取文件路径…' : '等待加载 AGENTS.md'}
              </span>
            )}

            {agentsMd && (
              <div className="agents-stats tabular">
                <span>
                  {formatBytes(isDirty ? draftBytes : agentsMd.sizeBytes)}
                  {isDirty && agentsMd.sizeBytes !== draftBytes
                    ? `（磁盘 ${formatBytes(agentsMd.sizeBytes)}）`
                    : ''}
                </span>
                <span aria-hidden="true">·</span>
                <span>{draftLines} 行</span>
                {agentsMd.updatedAt > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span title={formatDateTime(agentsMd.updatedAt)}>
                      更新于 {formatRelativeTime(agentsMd.updatedAt)}（
                      {formatDateTime(agentsMd.updatedAt)}）
                    </span>
                  </>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="icon-btn sm"
            disabled={refreshing || loading}
            onClick={() => void handleRefreshFromDisk()}
            title="从磁盘重新读取 AGENTS.md"
            aria-label="从磁盘重新读取 AGENTS.md"
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>

        {/* Starter Snippet Chips */}
        <div className="agents-snippets" role="group" aria-label="快速插入记忆与规则模板">
          <span className="agents-snippets-label">
            <Sparkles size={12} />
            <span>快速插入</span>
          </span>
          {AGENTS_MD_SNIPPETS.map((snippet) => (
            <button
              key={snippet.id}
              type="button"
              className="chip"
              disabled={loading}
              onClick={() => handleInsertSnippet(snippet.markdown)}
            >
              {snippet.label}
            </button>
          ))}
        </div>
      </header>

      {/* Non-destructive External Update Banner (ONLY shown when dirty & SSE updated disk) */}
      {externalUpdate && (
        <div className="agents-conflict-banner" role="alert">
          <div className="row-gap" style={{ gap: 8 }}>
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
            <span>
              <strong>Agent 刚刚在后台更新了 AGENTS.md</strong>
              <span className="subtle" style={{ marginLeft: 6 }}>
                （{formatBytes(externalUpdate.sizeBytes)} ·{' '}
                {formatDateTime(externalUpdate.updatedAt)}）
              </span>
            </span>
          </div>
          <div className="row-gap" style={{ gap: 6 }}>
            <button type="button" className="btn xs" onClick={handleLoadLatestDisk}>
              加载磁盘最新版本
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={saving}
              onClick={() => void handleSave({ forceOverwrite: true })}
            >
              保留当前编辑并覆盖保存
            </button>
          </div>
        </div>
      )}

      {/* Main Editor / Preview Workspace */}
      {loading && !syncState.initialized ? (
        <div className="empty-stage">
          <div className="row-gap subtle" style={{ fontSize: 'var(--fs-sm)' }}>
            <Loader2 size={16} className="spin" />
            <span>载入随身记忆与全局规则 AGENTS.md…</span>
          </div>
        </div>
      ) : (
        <div className={`agents-workspace mode-${effectiveMode}`}>
          {(effectiveMode === 'split' || effectiveMode === 'edit') && (
            <section className="agents-pane agents-editor-pane" aria-label="Markdown 编辑器">
              <div className="agents-pane-bar">
                <span>Markdown 编辑</span>
                <span className="mono subtle">AGENTS.md</span>
              </div>
              <textarea
                ref={textareaRef}
                className="agents-editor-textarea"
                value={syncState.draft}
                onChange={(e) => {
                  const next = e.target.value;
                  setSyncState((prev) => ({ ...prev, initialized: true, draft: next }));
                }}
                placeholder={[
                  '# 随身记忆与全局规则 (AGENTS.md)',
                  '',
                  '记录希望 Claude、Codex、AGY、TraeX 跨会话持续记住的个人偏好、工程规范、活跃项目线索与重要提醒。',
                  '推荐使用 - [YYYY-MM-DD] / [YYYY-MM-DD|⚑]（高重要） / [YYYY-MM-DD|∞]（永久）格式；Agent 也会在对话中自主维护此文件。',
                  '',
                  '你也可以点击上方「快速插入」模板，或在任意 Web / IM 对话中发送 `/agents add <条目>`。',
                ].join('\n')}
                spellCheck={false}
                aria-label="AGENTS.md 内容编辑框"
              />
            </section>
          )}

          {(effectiveMode === 'split' || effectiveMode === 'preview') && (
            <section className="agents-pane agents-preview-pane" aria-label="Markdown 实时预览">
              <div className="agents-pane-bar">
                <span>实时排版预览</span>
                <span className="subtle">
                  {syncState.draft.trim() ? '跨 4 个 Runner 自动加载与自主维护' : '空白内容'}
                </span>
              </div>
              <div className="agents-preview-scroll">
                <div className="agents-preview-inner">
                  {syncState.draft.trim() ? (
                    <StreamingMarkdown content={syncState.draft} />
                  ) : (
                    <div className="agents-preview-empty">
                      <ScrollText size={24} className="subtle" />
                      <div className="agents-preview-empty-title">暂无随身记忆与全局规则</div>
                      <p className="agents-preview-empty-sub">
                        写下个人偏好、工程规范、活跃项目或重要提醒后，Claude、Codex、AGY、TraeX
                        的所有新旧会话都会自动加载，并在需要时按规范自主更新此文件。
                      </p>
                      <div className="agents-preview-empty-chips">
                        {AGENTS_MD_SNIPPETS.map((snippet) => (
                          <button
                            key={snippet.id}
                            type="button"
                            className="btn xs"
                            onClick={() => handleInsertSnippet(snippet.markdown)}
                          >
                            {snippet.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
