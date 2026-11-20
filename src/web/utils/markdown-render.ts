// Browser Markdown renderer: marked v15 + DOMPurify + selective highlight.js/lib/core (~15 languages).

import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked, Renderer, type Tokens } from 'marked';
import {
  isSafeLinkHref,
  resolveMarkdownImageUrl,
  type MarkdownImageContext,
} from './markdown-blocks';

hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('zsh', bash);
hljs.registerLanguage('json', json);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('go', go);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('c', c);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const renderer = new Renderer();
let activeImageCtx: MarkdownImageContext | undefined;

renderer.code = function ({ text, lang }: Tokens.Code): string {
  const cleanLang = (lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  let highlighted: string;
  if (cleanLang && hljs.getLanguage(cleanLang)) {
    try {
      highlighted = hljs.highlight(text, { language: cleanLang, ignoreIllegals: true }).value;
    } catch {
      highlighted = escapeHtml(text);
    }
  } else {
    highlighted = escapeHtml(text);
  }
  const langLabel = escapeHtml(cleanLang || 'text');
  return `<div class="md-code-wrap"><div class="md-code-bar"><span class="md-code-lang">${langLabel}</span><button type="button" class="md-copy-btn" data-copy-code="1" aria-label="复制代码">复制</button></div><pre><code class="hljs${cleanLang ? ` language-${langLabel}` : ''}">${highlighted}</code></pre></div>`;
};

renderer.link = function ({ href, title, tokens }: Tokens.Link): string {
  const inner = this.parser.parseInline(tokens);
  if (!href || !isSafeLinkHref(href)) {
    return inner;
  }
  const safeHref = escapeHtml(href);
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  const isExternal = /^https?:\/\//i.test(href);
  const extAttrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
  return `<a href="${safeHref}"${titleAttr}${extAttrs}>${inner}</a>`;
};

renderer.image = function ({ href, title, text }: Tokens.Image): string {
  const resolved = href ? resolveMarkdownImageUrl(href, activeImageCtx) : null;
  if (!resolved) {
    return `<span class="subtle">[图片: ${escapeHtml(text || href || '')}]</span>`;
  }
  const safeSrc = escapeHtml(resolved);
  const safeAlt = escapeHtml(text || '');
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  return `<img src="${safeSrc}" alt="${safeAlt}"${titleAttr} loading="lazy" data-lightbox-img="1" />`;
};

renderer.table = function (token: Tokens.Table): string {
  const headerCells = token.header
    .map((cell, i) => {
      const align = token.align[i];
      const style = align ? ` style="text-align:${align}"` : '';
      return `<th${style}>${this.parser.parseInline(cell.tokens)}</th>`;
    })
    .join('');

  const bodyRows = token.rows
    .map((row) => {
      const cells = row
        .map((cell, i) => {
          const align = token.align[i];
          const style = align ? ` style="text-align:${align}"` : '';
          return `<td${style}>${this.parser.parseInline(cell.tokens)}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');

  return `<div class="md-table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
};

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer,
});

const PURIFY_CONFIG = {
  ADD_ATTR: ['target', 'rel', 'data-copy-code', 'data-lightbox-img', 'loading', 'aria-label'],
};

export function renderMarkdownBlockHtml(block: string, imageCtx?: MarkdownImageContext): string {
  activeImageCtx = imageCtx;
  try {
    const rawHtml = markedInstance.parse(block, { async: false });
    return DOMPurify.sanitize(rawHtml, PURIFY_CONFIG);
  } finally {
    activeImageCtx = undefined;
  }
}
