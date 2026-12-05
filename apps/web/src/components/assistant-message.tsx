'use client';

/**
 * Shared "assistant reply" presentation for `/chat` and `/dashboard/channels`.
 *
 * One component tree renders both the live bubble and the persisted row, so the
 * collapsed tool timeline a user sees while streaming is exactly the one they
 * see again after an F5 (and it is the same on the phone).
 */

import type { MessageView } from '@agentmesh/sdk';

import { MarkdownLite } from './markdown-lite';
import { ToolCallTimeline } from './tool-call-timeline';
import type { LiveStream } from '@/lib/streaming';

export interface StreamingCardProps {
  readonly stream: LiveStream;
  readonly variant?: 'full' | 'compact';
}

/** The in-flight reply: tool steps (expanded) + prose + breathing caret. */
export function StreamingCard({ stream, variant = 'full' }: StreamingCardProps) {
  return (
    <div className={`assistant-card assistant-card-streaming assistant-card-${variant}`}>
      <div className="assistant-card-head">
        <span className="assistant-card-name">{stream.agentName}</span>
        <span className="assistant-card-badge">生成中</span>
        {stream.truncated && <span className="assistant-card-warn">已达单条长度上限</span>}
      </div>
      {stream.toolCalls.length > 0 && (
        <ToolCallTimeline
          toolCalls={stream.toolCalls}
          streaming
          startedAt={stream.startedAt}
          variant={variant}
        />
      )}
      <MarkdownLite text={stream.text} streaming />
    </div>
  );
}

export interface AssistantMessageBodyProps {
  readonly message: MessageView;
  readonly variant?: 'full' | 'compact';
}

/** A persisted assistant message that carries tool steps. */
export function AssistantMessageBody({ message, variant = 'full' }: AssistantMessageBodyProps) {
  const calls = message.toolCalls ?? [];
  const body = message.body ?? message.content ?? '';
  return (
    <div className={`assistant-card assistant-card-${variant}`}>
      {calls.length > 0 && <ToolCallTimeline toolCalls={calls} variant={variant} />}
      <MarkdownLite text={body} />
    </div>
  );
}

/** True when a history row should use {@link AssistantMessageBody}. */
export function hasToolCalls(message: MessageView): boolean {
  return (message.toolCalls?.length ?? 0) > 0;
}
