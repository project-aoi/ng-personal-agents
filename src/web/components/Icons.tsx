// Crisp editorial badges & indicators for channels, runners, and live daemon connection.

import { Clock, Globe, MessageCircle, Send } from 'lucide-react';
import type { ChannelConnectionState, MessageSource, RunnerId } from '../../shared/protocol';
import type { ConnectionState } from '../api/live';
import { CHANNEL_META, CONNECTION_STATE_LABELS, runnerLabel } from '../utils/format';

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      ng
    </span>
  );
}

export function ChannelBadge({
  channel,
  compact = false,
  title,
}: {
  channel: MessageSource;
  compact?: boolean;
  title?: string;
}) {
  const meta = CHANNEL_META[channel] ?? {
    id: channel,
    label: channel,
    shortLabel: channel,
    className: 'ch-web',
  };

  const icon =
    channel === 'web' ? (
      <Globe size={11} strokeWidth={2} />
    ) : channel === 'telegram' ? (
      <Send size={10} strokeWidth={2} />
    ) : channel === 'cron' ? (
      <Clock size={10} strokeWidth={2} />
    ) : (
      <MessageCircle size={10.5} strokeWidth={2} />
    );

  return (
    <span className={`badge ${meta.className}`} title={title ?? meta.label}>
      {icon}
      <span>{compact ? meta.shortLabel : meta.label}</span>
    </span>
  );
}

export function RunnerBadge({ runner, model }: { runner: RunnerId; model?: string }) {
  return (
    <span className="badge runner" title={model ? `${runnerLabel(runner)} · ${model}` : runnerLabel(runner)}>
      {runner}
    </span>
  );
}

export function ChannelStateBadge({ state }: { state: ChannelConnectionState }) {
  const dotClass =
    state === 'connected'
      ? 'ok'
      : state === 'connecting' || state === 'reconnecting'
        ? 'warn'
        : state === 'disabled'
          ? 'off'
          : 'err';

  return (
    <span className={`badge state-${state}`}>
      <span className={`dot ${dotClass}`} />
      <span>{CONNECTION_STATE_LABELS[state]}</span>
    </span>
  );
}

export function ConnectionDot({ state }: { state: ConnectionState }) {
  const dotClass =
    state === 'connected'
      ? 'ok'
      : state === 'connecting' || state === 'reconnecting'
        ? 'warn'
        : 'err';
  const label =
    state === 'connected'
      ? '实时已连接'
      : state === 'reconnecting'
        ? '正在重连…'
        : state === 'connecting'
          ? '连接中…'
          : '已断开';

  return (
    <span className="sb-conn" title={`SSE 实时流：${label}`}>
      <span className={`dot ${dotClass}`} />
      <span>{label}</span>
    </span>
  );
}
