// Editorial User, Assistant, System, and Live Streaming Turn renderers.
// AI responses flow directly as warm editorial prose (NO boxed card!).

import { memo, useState } from 'react';
import { AlertTriangle, Check, Copy, FileText } from 'lucide-react';
import type { ActiveTurnSnapshot, AttachmentMeta, MessageDto } from '../../shared/protocol';
import {
  formatBytes,
  formatClock,
  formatDurationMs,
  formatTokenCount,
  runnerLabel,
} from '../utils/format';
import { ChannelBadge } from './Icons';
import { StreamingMarkdown } from './StreamingMarkdown';
import { TurnTrace } from './TurnTrace';

function AttachmentsList({
  attachments,
  onImageClick,
}: {
  attachments: AttachmentMeta[];
  onImageClick: (src: string, alt?: string) => void;
}) {
  if (!attachments || attachments.length === 0) return null;
  const images = attachments.filter((a) => a.isImage);
  const files = attachments.filter((a) => !a.isImage);

  return (
    <div className="att-grid">
      {images.map((img) => (
        <button
          key={img.id}
          type="button"
          className="att-img-btn"
          onClick={() => onImageClick(img.url, img.name)}
          title={img.name}
        >
          <img src={img.url} alt={img.name} loading="lazy" />
        </button>
      ))}
      {files.map((f) => (
        <a
          key={f.id}
          href={f.url}
          download={f.name}
          className="att-file-chip"
          title={`${f.name} (${formatBytes(f.sizeBytes)})`}
        >
          <FileText size={13} className="subtle" />
          <span className="truncate" style={{ maxWidth: 180 }}>
            {f.name}
          </span>
          <span className="subtle">{formatBytes(f.sizeBytes)}</span>
        </a>
      ))}
    </div>
  );
}

export const MessageTurn = memo(function MessageTurn({
  message,
  onImageClick,
}: {
  message: MessageDto;
  onImageClick: (src: string, alt?: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(message.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  if (message.role === 'system') {
    if (message.status === 'error') {
      return (
        <div className="turn-error-box" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>{message.content}</div>
        </div>
      );
    }
    return <div className="turn-system">{message.content}</div>;
  }

  if (message.role === 'user') {
    return (
      <div className={`turn-user${message.status === 'queued' ? ' queued' : ''}`}>
        <div className="turn-user-meta">
          {message.sourceChannel !== 'web' && (
            <ChannelBadge channel={message.sourceChannel} compact />
          )}
          {message.senderName && <span>{message.senderName}</span>}
          {message.status === 'steered' && <span className="badge warn">已插话引导</span>}
          {message.status === 'queued' && <span className="badge warn">排队等待</span>}
          <span className="tabular">{formatClock(message.createdAt)}</span>
        </div>
        {message.content.trim().length > 0 && (
          <div className="turn-user-bubble">{message.content}</div>
        )}
        <AttachmentsList attachments={message.attachments} onImageClick={onImageClick} />
      </div>
    );
  }

  // Editorial Assistant Turn (no boxed card)
  const trace = message.trace;
  const usage = trace?.usage;
  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0;

  return (
    <article className="turn-ai">
      <div className="turn-ai-head">
        <div className="turn-ai-who">
          <span className="turn-ai-label">
            {trace ? runnerLabel(trace.runner) : 'Assistant'}
          </span>
          {trace?.model && <span className="mono subtle">{trace.model}</span>}
          {trace?.effort && <span className="badge neutral mono">{trace.effort}</span>}
          {message.sourceChannel !== 'web' && (
            <ChannelBadge channel={message.sourceChannel} compact />
          )}
          <span className="subtle tabular">{formatClock(message.createdAt)}</span>
          {message.status === 'interrupted' && <span className="badge warn">已中断</span>}
        </div>
        <div className="turn-ai-actions">
          <button
            type="button"
            className="icon-btn sm"
            onClick={handleCopy}
            title="复制 Markdown 原文"
            aria-label="复制 Markdown 原文"
          >
            {copied ? (
              <Check size={13} style={{ color: 'var(--emerald)' }} />
            ) : (
              <Copy size={13} />
            )}
          </button>
        </div>
      </div>

      {trace && (
        <TurnTrace
          thinkingText={trace.thinkingText}
          tools={trace.tools}
          isLive={false}
          hasProse={message.content.trim().length > 0}
        />
      )}

      {message.content.trim().length > 0 && (
        <StreamingMarkdown content={message.content} onImageClick={onImageClick} />
      )}

      <AttachmentsList attachments={message.attachments} onImageClick={onImageClick} />

      {trace?.error && (
        <div className="turn-error-box" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>{trace.error}</div>
        </div>
      )}

      {usage && (totalTokens > 0 || usage.durationMs || usage.costUsd) && (
        <div className="turn-ai-foot">
          {totalTokens > 0 && (
            <span
              title={`输入 ${usage.inputTokens} / 输出 ${usage.outputTokens}${usage.cacheReadTokens ? ` / 缓存读取 ${usage.cacheReadTokens}` : ''}`}
            >
              {formatTokenCount(totalTokens)} tokens
            </span>
          )}
          {typeof usage.durationMs === 'number' && usage.durationMs > 0 && (
            <span>{formatDurationMs(usage.durationMs)}</span>
          )}
          {typeof usage.costUsd === 'number' && usage.costUsd > 0 && (
            <span>${usage.costUsd.toFixed(4)}</span>
          )}
        </div>
      )}
    </article>
  );
});

export function LiveTurnView({
  turn,
  onImageClick,
}: {
  turn: ActiveTurnSnapshot;
  onImageClick: (src: string, alt?: string) => void;
}) {
  const hasProse = turn.partialText.trim().length > 0;
  const hasTrace = turn.thinkingText.trim().length > 0 || turn.tools.length > 0;

  return (
    <article className="turn-ai" aria-live="polite">
      <div className="turn-ai-head">
        <div className="turn-ai-who">
          <span className="dot live" />
          <span className="turn-ai-label">{runnerLabel(turn.runner)}</span>
          {turn.model && <span className="mono subtle">{turn.model}</span>}
          {turn.effort && <span className="badge neutral mono">{turn.effort}</span>}
          {turn.sourceChannel !== 'web' && (
            <ChannelBadge channel={turn.sourceChannel} compact />
          )}
          {turn.status && turn.status !== 'running' && (
            <span className="badge warn">{turn.status}</span>
          )}
        </div>
      </div>

      <TurnTrace
        thinkingText={turn.thinkingText}
        tools={turn.tools}
        isLive={true}
        hasProse={hasProse}
      />

      {hasProse ? (
        <StreamingMarkdown content={turn.partialText} onImageClick={onImageClick} />
      ) : !hasTrace ? (
        <div className="live-thinking-pulse">
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span>
            {turn.status === 'interrupting'
              ? '正在中断当前执行…'
              : turn.status && turn.status !== 'running'
                ? turn.status
                : '正在等待模型响应…'}
          </span>
        </div>
      ) : null}
    </article>
  );
}
