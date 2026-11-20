// Block-memoized streaming Markdown component:
// Completed top-level blocks stay cached; only the final growing tail block re-parses per delta.

import { memo, useCallback, useMemo, type MouseEvent } from 'react';
import type { AttachmentMeta } from '../../shared/protocol';
import { copyTextToClipboard } from '../utils/clipboard';
import { splitMarkdownBlocks, type MarkdownImageContext } from '../utils/markdown-blocks';
import { renderMarkdownBlockHtml } from '../utils/markdown-render';

const MarkdownBlock = memo(function MarkdownBlock({
  block,
  imageCtx,
}: {
  block: string;
  imageCtx?: MarkdownImageContext;
}) {
  const html = useMemo(() => renderMarkdownBlockHtml(block, imageCtx), [block, imageCtx]);
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
});

export interface StreamingMarkdownProps {
  content: string;
  sessionId?: string;
  attachments?: AttachmentMeta[];
  onImageClick?: (src: string, alt?: string) => void;
  className?: string;
}

const copyTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  sessionId,
  attachments,
  onImageClick,
  className,
}: StreamingMarkdownProps) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);
  const imageCtx = useMemo<MarkdownImageContext | undefined>(() => {
    if (!sessionId && (!attachments || attachments.length === 0)) return undefined;
    return { sessionId, attachments };
  }, [sessionId, attachments]);

  const handleClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-code]');
      if (copyBtn) {
        const wrap = copyBtn.closest('.md-code-wrap');
        const codeEl = wrap?.querySelector('pre code');
        const text = codeEl?.textContent ?? '';
        if (text) {
          void copyTextToClipboard(text).then((ok) => {
            if (!copyBtn.isConnected) return;
            const prevTimer = copyTimers.get(copyBtn);
            if (prevTimer) clearTimeout(prevTimer);

            copyBtn.textContent = ok ? '已复制' : '复制失败';
            copyBtn.dataset.copied = ok ? '1' : '0';
            const timer = setTimeout(() => {
              if (copyBtn.isConnected) {
                copyBtn.textContent = '复制';
                delete copyBtn.dataset.copied;
              }
              copyTimers.delete(copyBtn);
            }, 1600);
            copyTimers.set(copyBtn, timer);
          });
        }
        return;
      }

      const img = target.closest<HTMLImageElement>('img[data-lightbox-img]');
      if (img && onImageClick) {
        const src = img.getAttribute('src');
        if (src) onImageClick(src, img.getAttribute('alt') || undefined);
      }
    },
    [onImageClick],
  );

  if (blocks.length === 0) return null;

  return (
    <div
      className={`md-prose${className ? ` ${className}` : ''}`}
      onClick={handleClick}
    >
      {blocks.map((block, idx) => (
        <MarkdownBlock key={idx} block={block} imageCtx={imageCtx} />
      ))}
    </div>
  );
});
