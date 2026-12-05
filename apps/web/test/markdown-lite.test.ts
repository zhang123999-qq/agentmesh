/**
 * `markdown-lite` — the zero-dependency renderer used for streaming answers.
 *
 * The two rules that matter for a stream of partial text: an unclosed code
 * fence must still render as code (no flashing back to prose), and model output
 * can never smuggle in a `javascript:` link.
 */

import { describe, expect, it } from 'vitest';

import { parseMarkdown, renderInline } from '../src/lib/markdown.js';

describe('parseMarkdown', () => {
  it('parses headings, lists, quotes and paragraphs in order', () => {
    const blocks = parseMarkdown(
      [
        '# 标题',
        '',
        '第一段',
        '',
        '- 一',
        '- 二',
        '',
        '1. 甲',
        '2. 乙',
        '',
        '> 引用',
      ].join('\n'),
    );
    expect(blocks.map((block) => block.kind)).toEqual([
      'heading',
      'paragraph',
      'bullets',
      'ordered',
      'quote',
    ]);
    expect(blocks[0]).toMatchObject({ kind: 'heading', level: 1, text: '标题' });
    expect(blocks[2]).toMatchObject({ kind: 'bullets', items: ['一', '二'] });
    expect(blocks[3]).toMatchObject({ kind: 'ordered', items: ['甲', '乙'] });
  });

  it('keeps an unclosed fence as code so a streaming answer never flashes', () => {
    const blocks = parseMarkdown('说明\n\n```ts\nconst a = 1;\n');
    const code = blocks.find((block) => block.kind === 'code');
    expect(code).toMatchObject({ kind: 'code', lang: 'ts', open: true });
  });

  it('closes a fenced block and keeps the language tag', () => {
    const blocks = parseMarkdown('```js\nrun();\n```');
    expect(blocks[0]).toMatchObject({ kind: 'code', lang: 'js', open: false, code: 'run();' });
  });

  it('normalises CRLF and keeps blank-line separated paragraphs apart', () => {
    const blocks = parseMarkdown('a\r\n\r\nb');
    expect(blocks).toEqual([
      { kind: 'paragraph', text: 'a' },
      { kind: 'paragraph', text: 'b' },
    ]);
  });
});

describe('renderInline', () => {
  const types = (text: string): unknown[] => renderInline(text).map((node) =>
    typeof node === 'string' ? 'text' : (node as { type: unknown }).type,
  );

  it('renders bold, italics, inline code and safe links', () => {
    expect(types('**粗** *斜* `码` [文档](https://example.com)')).toEqual([
      'strong',
      'text',
      'em',
      'text',
      'code',
      'text',
      'a',
    ]);
  });

  it('degrades a javascript: link to plain label text', () => {
    const nodes = renderInline('[点我](javascript:alert(1))');
    expect(types('[点我](javascript:alert(1))')).not.toContain('a');
    expect(nodes.length).toBeGreaterThan(0);
  });

  it('accepts relative paths and mailto', () => {
    expect(types('[a](/docs)')).toContain('a');
    expect(types('[b](mailto:x@example.com)')).toContain('a');
  });
});
