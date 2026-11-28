// Editorial User, Assistant, System, and Live Streaming Turn renderers.
// AI responses flow directly as warm editorial prose (NO boxed card!).

import { memo, useState } from 'react';
import { AlertTriangle, Check, Copy, FileText, Loader2, Square, Volume2, X } from 'lucide-react';
import type { ActiveTurnSnapshot, AttachmentMeta, MessageDto, MessageVoiceState, TtsMessageResultDto } from '../../shared/protocol';
import { copyTextToClipboard } from '../utils/clipboard';
import { isPlayableAudioAttachment } from '../utils/tts-config';
import {
  formatBytes,
  formatClock,
  formatDurationMs,
  formatTokenCount,
  formatTurnStatus,
  runnerLabel,
} from '../utils/format';
import { ChannelBadge } from './Icons';
import { StreamingMarkdown } from './StreamingMarkdown';
import { TurnTrace } from './TurnTrace';
import { beginVoicePlayback, VoiceAudioCard, VoiceSynthesisState } from './VoiceAudioCard';

function AttachmentsList({
  attachments,
  onImageClick,
  playback,
}: {
  attachments: AttachmentMeta[];
  playback?: { id: string; request: number };
  onImageClick: (src: string, alt?: string) => void;
}) {
  if (!attachments || attachments.length === 0) return null;
  const images = attachments.filter((a) => a.isImage);
  const audio = attachments.filter(isPlayableAudioAttachment);
  const files = attachments.filter((a) => !a.isImage && !audio.includes(a));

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
      {audio.map((a) => <VoiceAudioCard key={a.id} src={a.url} name={a.name} audio={a.audio} downloadUrl={a.url}
        playRequest={playback?.id === a.id ? playback.request : undefined} />)}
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
  onCancelQueued,
  cancelling = false,
  onReadAloud,
  voiceState,
}: {
  message: MessageDto;
  onImageClick: (src: string, alt?: string) => void;
  onCancelQueued?: () => void;
  cancelling?: boolean;
  onReadAloud?: (sessionId: string, messageId: string) => Promise<TtsMessageResultDto>;
  voiceState?: MessageVoiceState;
}) {
  const [copied, setCopied] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [voiceError, setVoiceError] = useState<string>();
  const [playback, setPlayback] = useState<{ id: string; request: number }>();
  const busy = requesting || voiceState?.status === 'synthesizing';
  const displayVoiceState: MessageVoiceState | undefined = busy ? { status: 'synthesizing' }
    : voiceError ? { status: 'error', error: voiceError } : voiceState;
  const readAloud = () => {
    if (busy || !onReadAloud) return;
    const request = beginVoicePlayback();
    setRequesting(true);
    setVoiceError(undefined);
    void onReadAloud(message.sessionId, message.id).then(({ attachment }) => {
      setPlayback({ id: attachment.id, request });
    }, (error: unknown) => {
      setVoiceError(error instanceof Error ? error.message : '语音合成失败，请重试。');
    }).finally(() => setRequesting(false));
  };

  const handleCopy = () => {
    void copyTextToClipboard(message.content).then((ok) => {
      if (!ok) return;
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
          {message.status === 'interrupted' && <span className="badge neutral">已中断</span>}
          <span className="tabular">{formatClock(message.createdAt)}</span>
          {message.status === 'queued' && onCancelQueued && (
            <button
              type="button"
              className="btn xs ghost queued-cancel-btn"
              disabled={cancelling}
              onClick={onCancelQueued}
              title="取消这条排队消息"
              aria-label="取消排队消息"
            >
              {cancelling ? <Loader2 size={11} className="spin" /> : <X size={11} />}
              <span>取消</span>
            </button>
          )}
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
  const trimmedContent = message.content.trim();
  // Avoid duplicating `Error: <msg>` prose when the exact same message is shown in `.turn-error-box`.
  const isDuplicateErrorProse =
    message.status === 'error' &&
    Boolean(trace?.error) &&
    (trimmedContent === trace?.error?.trim() || trimmedContent === `Error: ${trace?.error?.trim()}`);
  const showProse = trimmedContent.length > 0 && !isDuplicateErrorProse;

  const audioOnly = !trimmedContent && message.attachments.some((attachment) => attachment.audio);
  const attachmentList = <AttachmentsList attachments={message.attachments} onImageClick={onImageClick} playback={playback} />;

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
          {message.status === 'error' && <span className="badge err">执行出错</span>}
        </div>
        {trimmedContent.length > 0 && (
          <div className="turn-ai-actions">
            {onReadAloud && ['done', 'interrupted'].includes(message.status) && (
              <button type="button" className="btn xs ghost voice-read-btn" onClick={readAloud} disabled={busy} title="朗读这条消息">
                <Volume2 size={14} /> <span>朗读</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn sm"
              onClick={handleCopy}
              title={copied ? '已复制' : '复制 Markdown 原文'}
              aria-label="复制 Markdown 原文"
            >
              {copied ? (
                <Check size={13} style={{ color: 'var(--emerald)' }} />
              ) : (
                <Copy size={13} />
              )}
            </button>
          </div>
        )}
      </div>

      {audioOnly && attachmentList}
      {trace && (
        <TurnTrace
          thinkingText={trace.thinkingText}
          tools={trace.tools}
          isLive={false}
          hasProse={showProse}
        />
      )}

      {showProse && (
        <StreamingMarkdown
          content={message.content}
          sessionId={message.sessionId}
          attachments={message.attachments}
          onImageClick={onImageClick}
        />
      )}

      {!audioOnly && attachmentList}
      {displayVoiceState && <VoiceSynthesisState state={displayVoiceState} onRetry={onReadAloud ? readAloud : undefined} />}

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
  onInterrupt,
  interrupting = false,
}: {
  turn: ActiveTurnSnapshot;
  onImageClick: (src: string, alt?: string) => void;
  onInterrupt?: () => void;
  interrupting?: boolean;
}) {
  const hasProse = turn.partialText.trim().length > 0;
  const hasTrace = turn.thinkingText.trim().length > 0 || turn.tools.length > 0;
  const formattedStatus = formatTurnStatus(turn.status);
  const isInterrupting = interrupting || /^interrupting/i.test(turn.status.trim());

  return (
    <article className="turn-ai" aria-live="polite">
      <div className="turn-ai-head">
        <div className="turn-ai-who">
          <span className={`dot ${isInterrupting ? 'warn' : 'live'}`} />
          <span className="turn-ai-label">{runnerLabel(turn.runner)}</span>
          {turn.model && <span className="mono subtle">{turn.model}</span>}
          {turn.effort && <span className="badge neutral mono">{turn.effort}</span>}
          {turn.sourceChannel !== 'web' && (
            <ChannelBadge channel={turn.sourceChannel} compact />
          )}
          {formattedStatus.isAlert ? (
            <span className="badge warn">{formattedStatus.text}</span>
          ) : (
            <span className="subtle">{formattedStatus.text}</span>
          )}
        </div>
        {onInterrupt && (
          <button
            type="button"
            className="btn xs danger live-stop-pill"
            disabled={interrupting}
            onClick={onInterrupt}
            title="立即停止当前输出"
            aria-label="停止当前输出"
          >
            {interrupting ? (
              <Loader2 size={10} className="spin" />
            ) : (
              <Square size={9} fill="currentColor" />
            )}
            <span>{isInterrupting ? '中断中' : '停止'}</span>
          </button>
        )}
      </div>

      <TurnTrace
        thinkingText={turn.thinkingText}
        tools={turn.tools}
        isLive={true}
        hasProse={hasProse}
      />

      {hasProse ? (
        <StreamingMarkdown
          content={turn.partialText}
          sessionId={turn.sessionId}
          onImageClick={onImageClick}
        />
      ) : !hasTrace ? (
        <div className="live-thinking-pulse">
          <span className="typing-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          <span>{formattedStatus.text}</span>
        </div>
      ) : null}
    </article>
  );
}
