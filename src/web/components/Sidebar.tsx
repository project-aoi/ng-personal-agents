// Collapsible Left Session Rail + Top Surface Switcher (对话 / 归档 / 规则 / 设置).
// Displays channel badges, runner pill, live running dot, search, channel filters,
// and clean popover actions (pin, rename, archive, delete — zero window.alert/prompt/confirm).

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import type { ChannelId, SessionDto } from '../../shared/protocol';
import type { ConnectionState } from '../api/live';
import { formatRelativeTime } from '../utils/format';
import type { ThemePreference } from '../utils/theme';
import { BrandMark, ChannelBadge, ConnectionDot, RunnerBadge } from './Icons';

export type SurfaceKey = 'chat' | 'transcripts' | 'agents' | 'settings';
export type ChannelFilter = 'all' | 'web' | ChannelId;

const CHANNEL_FILTERS: Array<{ key: ChannelFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'web', label: 'Web' },
  { key: 'feishu', label: '飞书' },
  { key: 'telegram', label: 'TG' },
  { key: 'qq', label: 'QQ' },
  { key: 'wechat', label: '微信' },
];

export interface SidebarProps {
  surface: SurfaceKey;
  onSurfaceChange: (surface: SurfaceKey) => void;
  sessions: SessionDto[];
  activeSessionId: string | null;
  connectionState: ConnectionState;
  themePref: ThemePreference;
  onCycleTheme: () => void;
  showArchived: boolean;
  onToggleArchived: () => void;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onOpenQuickSwitcher: () => void;
  onCollapse: () => void;
  onPinSession: (session: SessionDto) => Promise<void>;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onArchiveSession: (session: SessionDto) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
}

function SessionRow({
  session,
  active,
  onSelect,
  onPin,
  onRename,
  onArchive,
  onDelete,
}: {
  session: SessionDto;
  active: boolean;
  onSelect: () => void;
  onPin: () => Promise<void>;
  onRename: (title: string) => Promise<void>;
  onArchive: () => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameVal, setRenameVal] = useState(session.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const renameDoneRef = useRef(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const uniqueChannels = useMemo(() => {
    const seen = new Set<ChannelId>();
    for (const lc of session.linkedChannels) {
      if (lc.enabled) seen.add(lc.channel);
    }
    return Array.from(seen);
  }, [session.linkedChannels]);

  const submitRename = async () => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    const trimmed = renameVal.trim();
    setRenaming(false);
    if (trimmed && trimmed !== session.title) {
      await onRename(trimmed);
    }
  };

  const cancelRename = () => {
    renameDoneRef.current = true;
    setRenaming(false);
  };

  return (
    <div className={`sb-item${active ? ' active' : ''}`}>
      {renaming ? (
        <div style={{ padding: '7px 8px', display: 'flex', gap: 4 }}>
          <input
            className="input"
            style={{ height: 28, fontSize: 'var(--fs-xs)' }}
            value={renameVal}
            onChange={(e) => setRenameVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void submitRename();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelRename();
              }
            }}
            onBlur={() => void submitRename()}
            aria-label="重命名会话"
            autoFocus
          />
        </div>
      ) : (
        <button type="button" className="sb-item-btn" onClick={onSelect}>
          <div className="sb-item-row1">
            {session.isRunning && <span className="dot live" title="运行中" />}
            {session.pinned && !session.isRunning && (
              <Pin size={11} className="subtle" style={{ flexShrink: 0 }} />
            )}
            <span className="sb-item-title">{session.title}</span>
            <span className="sb-item-time">{formatRelativeTime(session.updatedAt)}</span>
          </div>

          {session.lastMessagePreview && (
            <div className="sb-item-preview">{session.lastMessagePreview}</div>
          )}

          <div className="sb-item-meta">
            <RunnerBadge runner={session.runner} model={session.model} />
            {uniqueChannels.length === 0 ? (
              <ChannelBadge channel="web" compact />
            ) : (
              uniqueChannels.map((ch) => <ChannelBadge key={ch} channel={ch} compact />)
            )}
          </div>
        </button>
      )}

      {!renaming && (
        <div className="sb-item-menu-btn popover-anchor" ref={menuRef}>
          <button
            type="button"
            className="icon-btn sm"
            aria-label="会话操作"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((v) => !v);
              setConfirmDelete(false);
            }}
          >
            <MoreHorizontal size={14} />
          </button>

          {menuOpen && (
            <div className="menu-pop" role="menu">
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void onPin();
                }}
              >
                {session.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                <span>{session.pinned ? '取消置顶' : '置顶会话'}</span>
              </button>

              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  renameDoneRef.current = false;
                  setRenameVal(session.title);
                  setRenaming(true);
                }}
              >
                <Pencil size={13} />
                <span>重命名</span>
              </button>

              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void onArchive();
                }}
              >
                <Archive size={13} />
                <span>{session.archived ? '恢复归档' : '归档会话'}</span>
              </button>

              <div className="menu-sep" />

              {confirmDelete ? (
                <div style={{ padding: '4px 6px', display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 11, color: 'var(--crimson)' }}>
                    仅删除记录，不删工作目录
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="btn xs danger"
                      style={{ flex: 1 }}
                      onClick={() => {
                        setMenuOpen(false);
                        setConfirmDelete(false);
                        void onDelete();
                      }}
                    >
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => setConfirmDelete(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="menu-item danger"
                  role="menuitem"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={13} />
                  <span>删除会话</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Sidebar({
  surface,
  onSurfaceChange,
  sessions,
  activeSessionId,
  connectionState,
  themePref,
  onCycleTheme,
  showArchived,
  onToggleArchived,
  onSelectSession,
  onNewSession,
  onOpenQuickSwitcher,
  onCollapse,
  onPinSession,
  onRenameSession,
  onArchiveSession,
  onDeleteSession,
}: SidebarProps) {
  const [search, setSearch] = useState('');
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>('all');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (showArchived ? !s.archived : s.archived) return false;

      if (channelFilter === 'web') {
        if (s.linkedChannels.some((c) => c.enabled)) return false;
      } else if (channelFilter !== 'all') {
        if (!s.linkedChannels.some((c) => c.enabled && c.channel === channelFilter)) return false;
      }

      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q) ||
        (s.lastMessagePreview?.toLowerCase().includes(q) ?? false) ||
        s.linkedChannels.some((c) => (c.chatName ?? '').toLowerCase().includes(q))
      );
    });
  }, [sessions, search, channelFilter, showArchived]);

  const pinned = useMemo(() => filtered.filter((s) => s.pinned), [filtered]);
  const unpinned = useMemo(() => filtered.filter((s) => !s.pinned), [filtered]);

  const ThemeIcon = themePref === 'light' ? Sun : themePref === 'dark' ? Moon : Monitor;
  const themeTitle =
    themePref === 'light'
      ? '亮色纸感（点击切换暗色）'
      : themePref === 'dark'
        ? '暗色墨感（点击跟随系统）'
        : '跟随系统（点击切换亮色）';

  return (
    <aside className="sidebar" aria-label="主导航与会话列表">
      <div className="sb-top">
        <div className="brand">
          <BrandMark />
          <span className="brand-name truncate">Personal Agents</span>
        </div>
        <div className="sb-top-actions">
          <button
            type="button"
            className="icon-btn sm"
            onClick={onCycleTheme}
            title={themeTitle}
            aria-label={themeTitle}
          >
            <ThemeIcon size={15} />
          </button>
          <button
            type="button"
            className="icon-btn sm desktop-only"
            onClick={onCollapse}
            title="收起侧边栏"
            aria-label="收起侧边栏"
          >
            <PanelLeftClose size={15} />
          </button>
        </div>
      </div>

      {/* Desktop 4-Surface Switcher */}
      <nav className="sb-nav" aria-label="视图切换">
        <button
          type="button"
          className={`sb-nav-btn${surface === 'chat' ? ' active' : ''}`}
          onClick={() => onSurfaceChange('chat')}
        >
          <MessageSquare size={12} />
          <span>对话</span>
        </button>
        <button
          type="button"
          className={`sb-nav-btn${surface === 'transcripts' ? ' active' : ''}`}
          onClick={() => onSurfaceChange('transcripts')}
        >
          <BookOpen size={12} />
          <span>归档</span>
        </button>
        <button
          type="button"
          className={`sb-nav-btn${surface === 'agents' ? ' active' : ''}`}
          onClick={() => onSurfaceChange('agents')}
        >
          <ScrollText size={12} />
          <span>规则</span>
        </button>
        <button
          type="button"
          className={`sb-nav-btn${surface === 'settings' ? ' active' : ''}`}
          onClick={() => onSurfaceChange('settings')}
        >
          <Settings size={12} />
          <span>设置</span>
        </button>
      </nav>

      {/* New Session Button */}
      <div className="sb-actions">
        <button type="button" className="btn sb-new-btn" onClick={onNewSession}>
          <Plus size={15} />
          <span>新建会话</span>
        </button>
      </div>

      {/* Search */}
      <div className="sb-search-wrap">
        <Search size={13} className="sb-search-icon" />
        <input
          className="sb-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && search) {
              setSearch('');
            }
          }}
          placeholder="搜索会话标题、目录…"
          aria-label="搜索会话"
        />
        {search ? (
          <button
            type="button"
            className="icon-btn sm sb-search-clear"
            onClick={() => setSearch('')}
            aria-label="清除搜索"
          >
            <X size={12} />
          </button>
        ) : (
          <button
            type="button"
            className="sb-kbd-btn desktop-only"
            onClick={onOpenQuickSwitcher}
            title="快速切换会话 (⌘K / Ctrl+K)"
            aria-label="打开快速切换面板"
          >
            ⌘K
          </button>
        )}
      </div>

      {/* Channel Filter Chips */}
      <div className="sb-filters" role="group" aria-label="渠道筛选">
        {CHANNEL_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={`chip${channelFilter === f.key ? ' active' : ''}`}
            onClick={() => setChannelFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Session List */}
      <div className="sb-list">
        {filtered.length === 0 ? (
          <div className="sb-empty">
            <div>
              {search || channelFilter !== 'all'
                ? '没有匹配的会话'
                : showArchived
                  ? '暂无已归档会话'
                  : '还没有会话'}
            </div>
            {(search || channelFilter !== 'all') ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  setSearch('');
                  setChannelFilter('all');
                }}
              >
                清除筛选条件
              </button>
            ) : !showArchived ? (
              <button type="button" className="btn xs" onClick={onNewSession}>
                <Plus size={12} />
                <span>新建第一个会话</span>
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {pinned.length > 0 && (
              <>
                <div className="sb-group-label">置顶</div>
                {pinned.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    active={surface === 'chat' && activeSessionId === s.id}
                    onSelect={() => onSelectSession(s.id)}
                    onPin={() => onPinSession(s)}
                    onRename={(t) => onRenameSession(s.id, t)}
                    onArchive={() => onArchiveSession(s)}
                    onDelete={() => onDeleteSession(s.id)}
                  />
                ))}
              </>
            )}

            {unpinned.length > 0 && (
              <>
                {pinned.length > 0 && <div className="sb-group-label">最近</div>}
                {unpinned.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    active={surface === 'chat' && activeSessionId === s.id}
                    onSelect={() => onSelectSession(s.id)}
                    onPin={() => onPinSession(s)}
                    onRename={(t) => onRenameSession(s.id, t)}
                    onArchive={() => onArchiveSession(s)}
                    onDelete={() => onDeleteSession(s.id)}
                  />
                ))}
              </>
            )}
          </>
        )}
      </div>

      <div className="sb-foot">
        <ConnectionDot state={connectionState} />
        <button
          type="button"
          className={`sb-archive-toggle${showArchived ? ' active' : ''}`}
          onClick={onToggleArchived}
        >
          {showArchived ? '返回活跃' : '已归档'}
        </button>
      </div>
    </aside>
  );
}
