/**
 * Block-level parser for assistant Markdown (pure, no JSX).
 *
 * Kept apart from the React component so the node test environment can import
 * it directly: the project compiles JSX with the automatic runtime during
 * `next build`, and the unit-test runner only handles `.ts` modules.
 *
 * Streaming safety: an unclosed ``` fence is still a code block (`open: true`),
 * so a half-written answer never flashes back into prose or swallows the page.
 */

import { createElement, type ReactNode } from 'react';

export type MarkdownBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'ordered'; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; lang: string; code: string; open: boolean };

const HEADING = /^(#{1,4})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*(\d+)[.)]\s+(.*)$/;
const QUOTE = /^>\s?(.*)$/;
const FENCE = /^```([\w+-]*)\s*$/;
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\n]+\*)/g;
const LINK = /^\[([^\]]+)\]\(([^)]+)\)$/;

/**
 * Inline spans: bold, inline code, links, italics. Never raw HTML.
 *
 * Built with `createElement` rather than JSX so this module stays a plain `.ts`
 * file the unit tests can import; the renderer component only calls it.
 */
export function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > cursor) nodes.push(text.slice(cursor, start));
    const token = match[0];
    key += 1;
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(createElement('strong', { key }, token.slice(2, -2)));
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        createElement('code', { key, className: 'md-inline-code' }, token.slice(1, -1)),
      );
    } else if (token.startsWith('[')) {
      const link = LINK.exec(token);
      const label = link?.[1] ?? token;
      const href = link?.[2] ?? '#';
      // Only http(s)/mailto/relative links; a `javascript:` href from model
      // output is rendered as plain text.
      const safe = /^(https?:\/\/|mailto:|\/)/i.test(href);
      nodes.push(
        safe
          ? createElement(
              'a',
              { key, href, target: '_blank', rel: 'noreferrer noopener' },
              label,
            )
          : createElement('span', { key }, label),
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(createElement('em', { key }, token.slice(1, -1)));
    } else {
      nodes.push(token);
    }
    cursor = start + token.length;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

/** Split the source into block-level nodes. */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    blocks.push({ kind: 'paragraph', text: paragraph.join('\n').trim() });
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const fence = FENCE.exec(line);
    if (fence !== null) {
      flushParagraph();
      const lang = fence[1] ?? '';
      const code: string[] = [];
      let closed = false;
      index += 1;
      for (; index < lines.length; index += 1) {
        const inner = lines[index] ?? '';
        if (/^```\s*$/.test(inner)) {
          closed = true;
          break;
        }
        code.push(inner);
      }
      blocks.push({ kind: 'code', lang, code: code.join('\n'), open: !closed });
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flushParagraph();
      const level = Math.min(4, (heading[1] ?? '#').length);
      blocks.push({ kind: 'heading', level, text: heading[2] ?? '' });
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote !== null) {
      flushParagraph();
      blocks.push({ kind: 'quote', text: quote[1] ?? '' });
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet !== null) {
      flushParagraph();
      const items = [bullet[1] ?? ''];
      while (index + 1 < lines.length) {
        const next = BULLET.exec(lines[index + 1] ?? '');
        if (next === null) break;
        items.push(next[1] ?? '');
        index += 1;
      }
      blocks.push({ kind: 'bullets', items });
      continue;
    }
    const ordered = ORDERED.exec(line);
    if (ordered !== null) {
      flushParagraph();
      const items = [ordered[2] ?? ''];
      while (index + 1 < lines.length) {
        const next = ORDERED.exec(lines[index + 1] ?? '');
        if (next === null) break;
        items.push(next[2] ?? '');
        index += 1;
      }
      blocks.push({ kind: 'ordered', items });
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return blocks;
}
