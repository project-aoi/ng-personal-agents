// Block-memoized streaming Markdown component:
// Completed top-level blocks stay cached; only the final growing tail block re-parses per delta.

import { memo, useCallback, useMemo, type MouseEvent } from 'react';
import { splitMarkdownBlocks } from '../utils/markdown-blocks';
import { renderMarkdownBlockHtml } from '../utils/markdown-render';

const MarkdownBlock = memo(function MarkdownBlock({ block }: { block: string }) {
  const html = useMemo(() => renderMarkdownBlockHtml(block), [block]);
  return <div dangerouslySetInnerHTML={{ __html: html }} />;
});

export interface StreamingMarkdownProps {
  content: string;
  onImageClick?: (src: string, alt?: string) => void;
  className?: string;
}

export const StreamingMarkdown = memo(function StreamingMarkdown({
  content,
  onImageClick,
  className,
}: StreamingMarkdownProps) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);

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
          void navigator.clipboard?.writeText(text).then(() => {
            const orig = copyBtn.textContent;
            copyBtn.textContent = '已复制';
            setTimeout(() => {
              if (copyBtn.isConnected) copyBtn.textContent = orig || '复制';
            }, 1500);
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
        <MarkdownBlock key={idx} block={block} />
      ))}
    </div>
  );
});
