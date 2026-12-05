'use client';

/**
 * Minimal, dependency-free Markdown renderer for assistant output.
 *
 * Why not `react-markdown`: the console ships as a static export *and* inside
 * the Android shell, so every kilobyte and every new transitive dependency is
 * paid twice (bundle + `npm audit` surface). The assistant only needs headings,
 * lists, quotes, fenced code, bold / italic / inline code and links — all of
 * which are expressible as React nodes with **no** `dangerouslySetInnerHTML`, so
 * model output can never inject markup.
 *
 * Streaming safety: an unclosed ``` fence is rendered as an ordinary (open) code
 * block instead of swallowing the rest of the page into a `<pre>`; that is what
 * used to make the bubble flicker and the layout jump while tokens arrived.
 */

import { parseMarkdown, renderInline } from '@/lib/markdown';

export interface MarkdownLiteProps {
  readonly text: string;
  /** Render the breathing caret and mark an open fence as "still writing". */
  readonly streaming?: boolean;
  readonly className?: string;
}

export function MarkdownLite({ text, streaming = false, className }: MarkdownLiteProps) {
  const blocks = parseMarkdown(text);
  return (
    <div className={`md-lite${className === undefined ? '' : ` ${className}`}`.trim()}>
      {blocks.map((block, index) => {
        const key = `${block.kind}-${String(index)}`;
        switch (block.kind) {
          case 'heading': {
            const Tag = (`h${String(Math.min(4, block.level + 1))}` as 'h2');
            return <Tag key={key}>{renderInline(block.text)}</Tag>;
          }
          case 'bullets':
            return (
              <ul key={key} className="md-list">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case 'ordered':
            return (
              <ol key={key} className="md-list">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{renderInline(item)}</li>
                ))}
              </ol>
            );
          case 'quote':
            return (
              <blockquote key={key} className="md-quote">
                {renderInline(block.text)}
              </blockquote>
            );
          case 'code':
            return (
              <pre key={key} className={`md-code${block.open ? ' md-code-open' : ''}`}>
                <code>{block.code}</code>
                {block.lang !== '' && <span className="md-code-lang">{block.lang}</span>}
              </pre>
            );
          case 'paragraph':
          default:
            return <p key={key}>{renderInline(block.text)}</p>;
        }
      })}
      {streaming && <span className="md-cursor" aria-hidden="true" />}
      {streaming && blocks.some((block) => block.kind === 'code' && block.open) && (
        <div className="md-code-hint">代码块生成中…</div>
      )}
    </div>
  );
}
