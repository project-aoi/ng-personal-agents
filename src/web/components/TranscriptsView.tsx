// Surface 2 — Transcripts Explorer (/transcripts):
// Split-pane full-text search across Markdown transcripts, rendered/raw viewer, copy absPath, jump to session.

import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Loader2,
  PanelLeftOpen,
  Search,
  X,
} from 'lucide-react';
import type { MessageSource, TranscriptDetailDto, TranscriptEntryDto } from '../../shared/protocol';
import { api } from '../api/client';
import { formatBytes, formatDateTime } from '../utils/format';
import { ChannelBadge } from './Icons';
import { StreamingMarkdown } from './StreamingMarkdown';

export interface TranscriptsViewProps {
  initialSessionId: string | null;
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
  onJumpToSession: (sessionId: string) => void;
  onToast: (text: string, tone?: 'info' | 'ok' | 'warn' | 'err') => void;
}

export function TranscriptsView({
  initialSessionId,
  sidebarCollapsed,
  onExpandSidebar,
  onJumpToSession,
  onToast,
}: TranscriptsViewProps) {
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<TranscriptEntryDto[]>([]);
  const [transcriptsDir, setTranscriptsDir] = useState('');
  const [loadingList, setLoadingList] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(initialSessionId);
  const [detail, setDetail] = useState<TranscriptDetailDto | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [viewMode, setViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [copiedPath, setCopiedPath] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string } | null>(null);

  useEffect(() => {
    if (initialSessionId) setSelectedId(initialSessionId);
  }, [initialSessionId]);

  const fetchList = useCallback(
    async (q: string) => {
      setLoadingList(true);
      try {
        const res = await api.listTranscripts(q.trim() || undefined);
        setEntries(res.entries);
        setTranscriptsDir(res.transcriptsDir);
        setSelectedId((prev) => {
          if (prev && res.entries.some((e) => e.sessionId === prev)) return prev;
          return prev ?? res.entries[0]?.sessionId ?? null;
        });
      } catch (err) {
        onToast(err instanceof Error ? err.message : '读取归档列表失败', 'err');
      } finally {
        setLoadingList(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchList(query);
    }, 220);
    return () => clearTimeout(timer);
  }, [query, fetchList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .getTranscript(selectedId)
      .then((res) => {
        if (!cancelled) setDetail(res.transcript);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDetail(null);
          onToast(err instanceof Error ? err.message : '读取 Transcript 失败', 'err');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, onToast]);

  const copyAbsPath = () => {
    if (!detail) return;
    void navigator.clipboard?.writeText(detail.absPath).then(() => {
      setCopiedPath(true);
      onToast('已复制文件路径', 'ok');
      setTimeout(() => setCopiedPath(false), 1600);
    });
  };

  return (
    <div className={`transcripts-view${selectedId ? ' tr-has-detail' : ''}`}>
      {/* Left List Pane */}
      <section className="tr-list-pane" aria-label="归档索引">
        <div className="tr-head">
          <div className="row-between">
            <div className="row-gap">
              {sidebarCollapsed && (
                <button
                  type="button"
                  className="icon-btn sm desktop-only"
                  onClick={onExpandSidebar}
                  title="展开侧边栏"
                >
                  <PanelLeftOpen size={15} />
                </button>
              )}
              <div>
                <h1 style={{ fontSize: 'var(--fs-md)', fontWeight: 650 }}>归档检索</h1>
                {transcriptsDir && (
                  <div className="mono subtle truncate" style={{ fontSize: 11, maxWidth: 240 }} title={transcriptsDir}>
                    {transcriptsDir}
                  </div>
                )}
              </div>
            </div>
            <span className="badge neutral tabular">{entries.length} 份</span>
          </div>

          <div style={{ position: 'relative' }}>
            <Search
              size={13}
              className="subtle"
              style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)' }}
            />
            <input
              className="input"
              style={{ height: 32, paddingLeft: 29, paddingRight: 28, fontSize: 'var(--fs-xs)' }}
              placeholder="全文检索 Markdown 对话归档…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="icon-btn sm"
                style={{ position: 'absolute', right: 3, top: 3 }}
                onClick={() => setQuery('')}
                aria-label="清空搜索"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>

        <div className="tr-list">
          {loadingList ? (
            <div className="row-gap subtle" style={{ padding: '20px 12px', fontSize: 'var(--fs-xs)' }}>
              <Loader2 size={14} className="spin" />
              <span>检索归档中…</span>
            </div>
          ) : entries.length === 0 ? (
            <div
              className="subtle"
              style={{ padding: '32px 14px', textAlign: 'center', fontSize: 'var(--fs-xs)' }}
            >
              {query ? '没有匹配的归档内容' : '还没有对话归档，完成首轮对话后会自动生成。'}
            </div>
          ) : (
            entries.map((entry) => (
              <button
                key={entry.sessionId}
                type="button"
                className={`tr-entry${selectedId === entry.sessionId ? ' active' : ''}`}
                onClick={() => setSelectedId(entry.sessionId)}
              >
                <div className="row-between" style={{ width: '100%' }}>
                  <span className="truncate" style={{ fontWeight: 550, fontSize: 'var(--fs-sm)' }}>
                    {entry.title}
                  </span>
                  <span className="subtle tabular" style={{ fontSize: 11, flexShrink: 0 }}>
                    {entry.turnCount} 轮
                  </span>
                </div>

                {entry.snippet && (
                  <div className="tr-snippet" title={entry.snippet}>
                    {entry.matchLine ? `L${entry.matchLine}: ` : ''}
                    {entry.snippet}
                  </div>
                )}

                <div className="row-between" style={{ width: '100%' }}>
                  <div className="row-gap" style={{ gap: 4 }}>
                    {entry.channels.map((ch) => (
                      <ChannelBadge
                        key={ch}
                        channel={ch as MessageSource}
                        compact
                      />
                    ))}
                  </div>
                  <span className="subtle tabular" style={{ fontSize: 11 }}>
                    {formatBytes(entry.sizeBytes)}
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </section>

      {/* Right Viewer Pane */}
      <section className="tr-viewer-pane" aria-label="Transcript 阅读器">
        {detail ? (
          <>
            <div className="tr-viewer-head">
              <div className="row-gap" style={{ minWidth: 0 }}>
                <button
                  type="button"
                  className="icon-btn sm mobile-only"
                  onClick={() => setSelectedId(null)}
                  aria-label="返回列表"
                >
                  <ArrowLeft size={16} />
                </button>
                <div style={{ minWidth: 0 }}>
                  <div className="truncate" style={{ fontWeight: 600, fontSize: 'var(--fs-md)' }}>
                    {detail.title}
                  </div>
                  <div className="mono subtle truncate" style={{ fontSize: 11.5 }} title={detail.absPath}>
                    {detail.relPath} · {formatDateTime(detail.updatedAt)} · {formatBytes(detail.sizeBytes)}
                  </div>
                </div>
              </div>

              <div className="row-gap">
                <div className="pill-group">
                  <button
                    type="button"
                    className={`pill-btn${viewMode === 'rendered' ? ' active' : ''}`}
                    onClick={() => setViewMode('rendered')}
                  >
                    <Eye size={12} />
                    <span>渲染</span>
                  </button>
                  <button
                    type="button"
                    className={`pill-btn${viewMode === 'raw' ? ' active' : ''}`}
                    onClick={() => setViewMode('raw')}
                  >
                    <Code2 size={12} />
                    <span>原文</span>
                  </button>
                </div>

                <button type="button" className="btn sm" onClick={copyAbsPath} title={detail.absPath}>
                  {copiedPath ? <Check size={13} style={{ color: 'var(--emerald)' }} /> : <Copy size={13} />}
                  <span>复制路径</span>
                </button>

                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => onJumpToSession(detail.sessionId)}
                >
                  <ExternalLink size={13} />
                  <span>进入会话</span>
                </button>
              </div>
            </div>

            <div className="tr-viewer-body">
              <div className="tr-viewer-inner">
                {loadingDetail ? (
                  <div className="row-gap subtle">
                    <Loader2 size={15} className="spin" />
                    <span>载入归档内容…</span>
                  </div>
                ) : viewMode === 'raw' ? (
                  <pre className="tr-raw-pre">{detail.content}</pre>
                ) : (
                  <StreamingMarkdown
                    content={detail.content}
                    onImageClick={(src, alt) => setLightbox({ src, alt })}
                  />
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="empty-stage">
            <div className="empty-card">
              <FileText size={28} className="subtle" />
              <div className="empty-sub">
                {loadingDetail ? '载入中…' : '从左侧选择一份会话归档查看完整 Markdown 记录'}
              </div>
            </div>
          </div>
        )}
      </section>

      {lightbox && (
        <div className="lightbox" role="dialog" aria-modal="true" onClick={() => setLightbox(null)}>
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
