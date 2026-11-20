// Chat Composer: auto-grow textarea, CJK IME guard, drag-drop/paste/file upload,
// per-session draft persistence, `/` slash-command autocomplete, and Interrupt / Steer / Queue controls.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowUp,
  CornerDownRight,
  FileText,
  Loader2,
  Paperclip,
  Square,
  X,
} from 'lucide-react';
import type { AttachmentMeta } from '../../shared/protocol';
import { api } from '../api/client';
import { formatBytes } from '../utils/format';
import {
  createImeTracker,
  markCompositionEnd,
  markCompositionStart,
  resolveComposerKeyAction,
} from '../utils/ime';
import { matchSlashHints, type SlashCommandHint } from '../utils/slash-hints';

export interface ComposerProps {
  sessionId: string;
  draft: string;
  onDraftChange: (text: string) => void;
  isRunning: boolean;
  canSteer: boolean;
  onSend: (opts: {
    content: string;
    attachmentIds: string[];
    mode: 'auto' | 'steer' | 'queue';
  }) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onError: (message: string) => void;
}

export function Composer({
  sessionId,
  draft,
  onDraftChange,
  isRunning,
  canSteer,
  onSend,
  onInterrupt,
  onError,
}: ComposerProps) {
  const [attachments, setAttachments] = useState<AttachmentMeta[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imeRef = useRef(createImeTracker());

  // Reset pending attachments when switching sessions
  useEffect(() => {
    setAttachments([]);
    setSlashIdx(0);
  }, [sessionId]);

  // Auto-grow textarea cleanly
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 180)}px`;
  }, [draft]);

  const slashHints = useMemo<SlashCommandHint[]>(() => matchSlashHints(draft), [draft]);

  useEffect(() => {
    setSlashIdx(0);
  }, [slashHints.length, draft]);

  const handleUploadFiles = useCallback(
    async (fileList: File[]) => {
      if (fileList.length === 0 || uploading) return;
      setUploading(true);
      try {
        const res = await api.uploadAttachments(sessionId, fileList);
        setAttachments((prev) => [...prev, ...res.attachments]);
      } catch (err) {
        onError(err instanceof Error ? err.message : '附件上传失败');
      } finally {
        setUploading(false);
      }
    },
    [sessionId, uploading, onError],
  );

  const handleSubmit = useCallback(
    async (mode: 'auto' | 'steer' | 'queue') => {
      const content = draft.trim();
      if ((!content && attachments.length === 0) || sending || uploading) return;

      const attIds = attachments.map((a) => a.id);
      const prevDraft = draft;
      const prevAtts = attachments;

      setSending(true);
      onDraftChange('');
      setAttachments([]);

      try {
        await onSend({ content, attachmentIds: attIds, mode });
      } catch (err) {
        onDraftChange(prevDraft);
        setAttachments(prevAtts);
        onError(err instanceof Error ? err.message : '消息发送失败');
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
    },
    [draft, attachments, sending, uploading, onDraftChange, onSend, onError],
  );

  const applySlashHint = (hint: SlashCommandHint) => {
    const needsArg = hint.usage.includes(' ');
    onDraftChange(needsArg ? `/${hint.name} ` : `/${hint.name}`);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Slash popover navigation
    if (slashHints.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashHints.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashHints.length) % slashHints.length);
        return;
      }
      if (e.key === 'Tab') {
        const picked = slashHints[slashIdx];
        if (picked) {
          e.preventDefault();
          applySlashHint(picked);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onDraftChange('');
        return;
      }
    }

    const action = resolveComposerKeyAction(
      {
        key: e.key,
        keyCode: e.keyCode,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        isComposing: e.nativeEvent.isComposing,
      },
      imeRef.current,
      { isRunning, canSteer },
    );

    if (action === 'steer') {
      e.preventDefault();
      void handleSubmit('steer');
    } else if (action === 'submit') {
      e.preventDefault();
      void handleSubmit(isRunning ? 'queue' : 'auto');
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item && item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const handleInterrupt = async () => {
    if (interrupting) return;
    setInterrupting(true);
    try {
      await onInterrupt();
    } catch (err) {
      onError(err instanceof Error ? err.message : '中断失败');
    } finally {
      setInterrupting(false);
    }
  };

  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !sending && !uploading;

  return (
    <div className="composer-zone">
      <div className="composer-inner">
        {slashHints.length > 0 && (
          <div className="slash-pop" role="listbox" aria-label="快捷命令">
            {slashHints.map((hint, idx) => (
              <button
                key={hint.name}
                type="button"
                role="option"
                aria-selected={idx === slashIdx}
                className={`slash-item${idx === slashIdx ? ' active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applySlashHint(hint);
                }}
              >
                <span className="slash-cmd">{hint.usage}</span>
                <span className="slash-desc">{hint.description}</span>
              </button>
            ))}
          </div>
        )}

        <div
          className={`composer-card${dragOver ? ' dragover' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
        >
          {isRunning && (
            <div className="composer-status-strip">
              <span className="row-gap" style={{ gap: 7 }}>
                <span className="dot live" />
                <span>
                  {canSteer
                    ? '运行中 · Enter 排队发送，⌘/Ctrl+Enter 立即插话引导'
                    : '运行中 · 发送的新消息将自动排队接力'}
                </span>
              </span>
              <button
                type="button"
                className="btn xs danger"
                onClick={() => void handleInterrupt()}
                disabled={interrupting}
              >
                {interrupting ? <Loader2 size={11} className="spin" /> : <Square size={10} />}
                <span>停止</span>
              </button>
            </div>
          )}

          {attachments.length > 0 && (
            <div className="composer-pending-atts">
              {attachments.map((att) => (
                <span key={att.id} className="pending-att">
                  {att.isImage ? (
                    <img src={att.url} alt={att.name} />
                  ) : (
                    <FileText size={13} className="subtle" />
                  )}
                  <span className="truncate">{att.name}</span>
                  <span className="subtle" style={{ fontSize: 10.5 }}>
                    {formatBytes(att.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    className="icon-btn sm"
                    style={{ width: 20, height: 20 }}
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                    aria-label={`移除 ${att.name}`}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => markCompositionStart(imeRef.current)}
            onCompositionEnd={() => markCompositionEnd(imeRef.current)}
            onPaste={handlePaste}
            placeholder={
              isRunning
                ? canSteer
                  ? '输入补充指令（插话或排队）…'
                  : '输入下一条消息（将在本轮结束后自动执行）…'
                : '输入消息，拖拽或粘贴图片/文件，输入 / 查看快捷命令…'
            }
            aria-label="消息输入框"
          />

          <div className="composer-bar">
            <div className="composer-bar-left">
              <button
                type="button"
                className="icon-btn sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                title="上传图片或文件"
                aria-label="上传图片或文件"
              >
                {uploading ? <Loader2 size={15} className="spin" /> : <Paperclip size={15} />}
              </button>
              <span className="composer-kbd">
                {uploading ? '上传中…' : 'Enter 发送 · Shift+Enter 换行'}
              </span>
            </div>

            <div className="composer-bar-right">
              {isRunning && canSteer && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={!canSend}
                  onClick={() => void handleSubmit('steer')}
                  title="向正在执行的 Agent 立即插话引导"
                >
                  <CornerDownRight size={13} />
                  <span>插话引导</span>
                </button>
              )}

              <button
                type="button"
                className="btn sm primary"
                disabled={!canSend}
                onClick={() => void handleSubmit(isRunning ? 'queue' : 'auto')}
              >
                {sending ? (
                  <Loader2 size={13} className="spin" />
                ) : (
                  <ArrowUp size={14} />
                )}
                <span>{isRunning ? '排队发送' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length > 0) void handleUploadFiles(files);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}
