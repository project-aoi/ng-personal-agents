// Pure display formatters & channel/runner metadata (zero DOM imports — Node-testable).

import type { ChannelConnectionState, ChannelId, MessageSource, RunnerId } from '../../shared/protocol';

export interface ChannelMeta {
  id: MessageSource;
  label: string;
  shortLabel: string;
  className: string;
}

export const CHANNEL_META: Record<MessageSource, ChannelMeta> = {
  web: { id: 'web', label: 'Web', shortLabel: 'Web', className: 'ch-web' },
  feishu: { id: 'feishu', label: '飞书', shortLabel: '飞书', className: 'ch-feishu' },
  telegram: { id: 'telegram', label: 'Telegram', shortLabel: 'TG', className: 'ch-telegram' },
  qq: { id: 'qq', label: 'QQ', shortLabel: 'QQ', className: 'ch-qq' },
  wechat: { id: 'wechat', label: '微信', shortLabel: '微信', className: 'ch-wechat' },
  cron: { id: 'cron', label: '定时', shortLabel: '定时', className: 'ch-cron' },
};

export const RUNNER_LABELS: Record<RunnerId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'AGY',
  traex: 'TraeX',
};

export const CONNECTION_STATE_LABELS: Record<ChannelConnectionState, string> = {
  disabled: '未启用',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  expired: '登录已过期',
  error: '连接异常',
};

export function channelLabel(channel: ChannelId | MessageSource): string {
  return CHANNEL_META[channel]?.label ?? channel;
}

export function runnerLabel(runner: RunnerId): string {
  return RUNNER_LABELS[runner] ?? runner;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days} 天前`;
  const d = new Date(timestampMs);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export function formatClock(timestampMs: number): string {
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatDateTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

export function formatUptime(uptimeSec: number): string {
  const s = Math.max(0, Math.floor(uptimeSec));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${s % 60}s`;
  return `${s}s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function shortenPath(fullPath: string): string {
  if (!fullPath) return '~';
  const normalized = fullPath.replace(/\\/g, '/');
  const homeMatch = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(normalized);
  const display = homeMatch ? `~${homeMatch[1] ?? ''}` : normalized;
  if (display.length <= 38) return display;
  const parts = display.split('/').filter(Boolean);
  if (parts.length <= 2) return display;
  const prefix = display.startsWith('~') ? '~/' : '/';
  return `${prefix}…/${parts.slice(-2).join('/')}`;
}

export function shortModelName(model?: string): string {
  if (!model) return '默认模型';
  return model.length > 26 ? `${model.slice(0, 24)}…` : model;
}

export function makeClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cli_${crypto.randomUUID()}`;
  }
  return `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function buildLiveStreamUrl(since: number, epoch?: string | null): string {
  if (!Number.isFinite(since) || since <= 0) {
    return '/api/events';
  }
  const params = new URLSearchParams();
  params.set('since', String(Math.floor(since)));
  if (epoch) {
    params.set('epoch', epoch);
  }
  return `/api/events?${params.toString()}`;
}

export interface FormattedTurnStatus {
  text: string;
  isAlert: boolean;
}

/**
 * Normalize server `ActiveTurnSnapshot.status` values into concise Chinese labels
 * and distinguish routine phases (Thinking/Writing/Running) from alert states (Interrupting/Recovering).
 */
export function formatTurnStatus(status?: string): FormattedTurnStatus {
  const raw = (status ?? '').trim();
  if (!raw || raw.toLowerCase() === 'running') {
    return { text: '正在等待模型响应…', isAlert: false };
  }
  if (/^interrupting/i.test(raw)) {
    return { text: '正在中断当前执行…', isAlert: true };
  }
  if (/^applying steering/i.test(raw)) {
    return { text: '正在应用插话引导…', isAlert: false };
  }
  if (/^recovering/i.test(raw)) {
    return { text: raw.replace(/^recovering/i, '正在自动恢复'), isAlert: true };
  }
  if (/^retrying/i.test(raw)) {
    return { text: '正在重试…', isAlert: true };
  }
  if (/^compacting/i.test(raw)) {
    return { text: '正在压缩上下文…', isAlert: true };
  }
  if (/^starting/i.test(raw)) {
    return { text: '正在启动执行…', isAlert: false };
  }
  if (/^thinking/i.test(raw)) {
    return { text: '正在思考…', isAlert: false };
  }
  if (/^writing/i.test(raw)) {
    return { text: '正在输出回复…', isAlert: false };
  }
  const runningToolMatch = /^running\s+(.+?)[…. ]*$/i.exec(raw);
  if (runningToolMatch && runningToolMatch[1]) {
    return { text: `正在调用 ${runningToolMatch[1]}…`, isAlert: false };
  }
  return { text: raw, isAlert: false };
}

/**
 * Extract optional leading YAML frontmatter (`---\nkey: val\n---`) from a transcript Markdown file
 * so rendered views can display structured metadata instead of raw `key: value` lines.
 */
export function parseTranscriptFrontmatter(content: string): {
  meta: Record<string, string>;
  body: string;
} {
  const normalized = content.replace(/\r\n?/g, '\n');
  const match = /^---\n([\s\S]*?)\n---(?:\n+|$)/.exec(normalized);
  if (!match || !match[1]) {
    return { meta: {}, body: content };
  }

  const meta: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).replace(/\\"/g, '"');
    }
    if (key && val) {
      meta[key] = val;
    }
  }

  return {
    meta,
    body: normalized.slice(match[0].length),
  };
}
