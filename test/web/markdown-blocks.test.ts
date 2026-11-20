import { describe, expect, it } from 'vitest';
import {
  isSafeImageUrl,
  isSafeLinkHref,
  resolveMarkdownImageUrl,
  splitMarkdownBlocks,
} from '../../src/web/utils/markdown-blocks';

describe('splitMarkdownBlocks (O(tail) streaming memoization)', () => {
  it('splits paragraphs, headings, and lists on top-level blank lines', () => {
    const md = '# Title\n\nFirst paragraph.\n\n- item 1\n- item 2\n\nFinal paragraph.';
    expect(splitMarkdownBlocks(md)).toEqual([
      '# Title',
      'First paragraph.',
      '- item 1\n- item 2',
      'Final paragraph.',
    ]);
  });

  it('keeps fenced code blocks with internal blank lines intact as single blocks', () => {
    const md = [
      'Intro text',
      '',
      '```ts',
      'function add(a: number, b: number) {',
      '',
      '  return a + b;',
      '}',
      '```',
      '',
      'Outro text',
    ].join('\n');

    expect(splitMarkdownBlocks(md)).toEqual([
      'Intro text',
      '```ts\nfunction add(a: number, b: number) {\n\n  return a + b;\n}\n```',
      'Outro text',
    ]);
  });

  it('handles tilde fences and unclosed streaming code fences safely', () => {
    const md = 'Before\n\n~~~bash\necho "hi"\n\necho "still streaming';
    expect(splitMarkdownBlocks(md)).toEqual([
      'Before',
      '~~~bash\necho "hi"\n\necho "still streaming',
    ]);
  });

  it('preserves exact string identity of completed leading blocks while tail streams', () => {
    const step1 = 'Paragraph one.\n\n```js\nconsole.log(1);\n```\n\nStreaming start';
    const step2 = `${step1} and more tokens arriving...`;

    const blocks1 = splitMarkdownBlocks(step1);
    const blocks2 = splitMarkdownBlocks(step2);

    expect(blocks1).toHaveLength(3);
    expect(blocks2).toHaveLength(3);
    expect(blocks2[0]).toBe(blocks1[0]);
    expect(blocks2[1]).toBe(blocks1[1]);
    expect(blocks2[2]).toBe('Streaming start and more tokens arriving...');
  });

  it('validates safe image URLs and link hrefs', () => {
    expect(isSafeImageUrl('/api/attachments/sess_1/2026-11-20/img.png')).toBe(true);
    expect(isSafeImageUrl('https://example.com/pic.webp')).toBe(true);
    expect(isSafeImageUrl('data:image/png;base64,abc')).toBe(true);
    expect(isSafeImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeImageUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);

    expect(isSafeLinkHref('https://example.com')).toBe(true);
    expect(isSafeLinkHref('mailto:owner@example.com')).toBe(true);
    expect(isSafeLinkHref('/transcripts/sess_1')).toBe(true);
    expect(isSafeLinkHref('//evil.com/phish')).toBe(false);
    expect(isSafeLinkHref('javascript:alert(1)')).toBe(false);
    expect(isSafeLinkHref('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeImageUrl('/api/attachments/sess_1/../../etc/passwd')).toBe(false);
  });

  it('safely rewrites daemon attachment & relative date image paths while blocking traversal and arbitrary files', () => {
    expect(
      resolveMarkdownImageUrl(
        '/home/desktop/.ng-personal-agents/attachments/sess_1/2026-11-20/att_1-plot.png',
      ),
    ).toBe('/api/attachments/sess_1/2026-11-20/att_1-plot.png');

    expect(
      resolveMarkdownImageUrl(
        'file:///home/desktop/.ng-personal-agents/attachments/sess_1/2026-11-20/att_2-photo.webp',
      ),
    ).toBe('/api/attachments/sess_1/2026-11-20/att_2-photo.webp');

    expect(
      resolveMarkdownImageUrl('./2026-11-20/att_3-screen.jpg', { sessionId: 'sess_1' }),
    ).toBe('/api/attachments/sess_1/2026-11-20/att_3-screen.jpg');

    expect(
      resolveMarkdownImageUrl('chart.png', {
        sessionId: 'sess_1',
        attachments: [
          {
            name: 'chart.png',
            path: '/data/attachments/sess_1/2026-11-20/att_4-chart.png',
            url: '/api/attachments/sess_1/2026-11-20/att_4-chart.png',
            isImage: true,
          },
        ],
      }),
    ).toBe('/api/attachments/sess_1/2026-11-20/att_4-chart.png');

    // Fail-closed on traversal, SVG, dangerous schemes, and arbitrary local paths
    expect(resolveMarkdownImageUrl('../secret.png', { sessionId: 'sess_1' })).toBeNull();
    expect(resolveMarkdownImageUrl('/etc/passwd', { sessionId: 'sess_1' })).toBeNull();
    expect(
      resolveMarkdownImageUrl('2026-11-20/xss.svg', { sessionId: 'sess_1' }),
    ).toBeNull();
    expect(resolveMarkdownImageUrl('javascript:alert(1)')).toBeNull();
  });
});
