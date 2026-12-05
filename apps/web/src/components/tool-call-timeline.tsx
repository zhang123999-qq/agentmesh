'use client';

/**
 * Feishu-style tool-call timeline.
 *
 * Two states, both driven by the same data:
 *
 * - **streaming** — expanded by default, one row per step, live elapsed timer,
 *   spinner / ✓ / ✕ badges. This is what the user sees while the agent works.
 * - **finished** — collapsed to a single status line
 *   (`✅ 已完成 3 项工具调用 · 耗时 2.8s`); clicking expands the same rows with
 *   the recorded `input` / `output`, each in its own scrollable block so a long
 *   shell dump cannot stretch the chat view.
 *
 * Mounted by both `/chat` and `/dashboard/channels`; `variant` only tunes sizes.
 */

import { useEffect, useRef, useState } from 'react';
import type { MessageToolCall } from '@agentmesh/sdk';

import { formatDuration, summarizeToolCalls } from '@/lib/streaming';

export interface ToolCallTimelineProps {
  readonly toolCalls: readonly MessageToolCall[];
  /** True while the reply is still being generated. */
  readonly streaming?: boolean;
  /** Wall clock of the reply start (else the first step's `startedAt`). */
  readonly startedAt?: number;
  readonly variant?: 'full' | 'compact';
}

function StatusIcon({ status }: { status: MessageToolCall['status'] }) {
  if (status === 'running') {
    return (
      <span className="tool-status tool-status-running" aria-label="运行中">
        <span className="tool-spinner" aria-hidden="true" />
      </span>
    );
  }
  if (status === 'success') {
    return (
      <span className="tool-status tool-status-ok" aria-label="成功">
        ✓
      </span>
    );
  }
  return (
    <span className="tool-status tool-status-failed" aria-label="失败">
      ✕
    </span>
  );
}

export function ToolCallTimeline({
  toolCalls,
  streaming = false,
  startedAt,
  variant = 'full',
}: ToolCallTimelineProps) {
  const runningCount = toolCalls.filter((call) => call.status === 'running').length;
  const [open, setOpen] = useState(streaming || runningCount > 0);
  const [now, setNow] = useState(() => Date.now());
  const wasStreaming = useRef(streaming);

  // Open while generating, fold to one line on completion. Only the *transition*
  // matters: a manual expand right after finish must survive the next render.
  useEffect(() => {
    if (wasStreaming.current === streaming) return;
    wasStreaming.current = streaming;
    setOpen(streaming);
  }, [streaming]);

  // Only tick while something is actually moving: an idle card must not keep a
  // timer (and a re-render) alive forever.
  useEffect(() => {
    if (!open || !streaming) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [open, streaming]);

  if (toolCalls.length === 0 && !streaming) return null;

  const summary = summarizeToolCalls(toolCalls, {
    streaming,
    ...(startedAt === undefined ? {} : { startedAt }),
    now,
  });

  return (
    <div className={`tool-timeline tool-timeline-${variant}`}>
      <button
        type="button"
        className="tool-timeline-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="tool-timeline-icon" aria-hidden="true">
          {summary.icon}
        </span>
        <span className="tool-timeline-summary">{summary.text}</span>
        <span className="tool-timeline-toggle">{open ? '收起' : '查看详情'}</span>
      </button>

      {open && (
        <ol className="tool-timeline-steps">
          {toolCalls.map((call) => {
            const finished = call.finishedAt ?? (call.status === 'running' ? now : call.startedAt);
            const duration = Math.max(0, finished - call.startedAt);
            return (
              <li key={call.id} className={`tool-step tool-step-${call.status}`}>
                <div className="tool-step-head">
                  <StatusIcon status={call.status} />
                  <span className="tool-step-name">{call.name}</span>
                  {call.title !== undefined && call.title !== '' && (
                    <span className="tool-step-title">{call.title}</span>
                  )}
                  <span className="tool-step-duration">{formatDuration(duration)}</span>
                </div>
                {call.input !== undefined && call.input !== '' && (
                  <div className="tool-io">
                    <span className="tool-io-label">参数</span>
                    <pre className="tool-io-body">{call.input}</pre>
                  </div>
                )}
                {call.output !== undefined && call.output !== '' && (
                  <div className="tool-io">
                    <span className="tool-io-label">输出</span>
                    <pre className="tool-io-body">{call.output}</pre>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
