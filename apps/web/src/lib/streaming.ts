/**
 * Live assistant streams — the pure state machine behind the Feishu-style card.
 *
 * Kept free of React so it can be unit-tested in the node environment and reused
 * by both surfaces (`/chat` and `/dashboard/channels`). The store owns one array
 * of {@link LiveStream}; every incoming frame is folded in with the helpers
 * below, and only `message.stream.finished` turns a stream into a durable
 * {@link MessageView} (which then goes through the normal cache path).
 */

import type { MessageToolCall, MessageView, StreamDeltaPayload, StreamFinishedPayload, StreamStartedPayload } from '@agentmesh/sdk';

export interface LiveStream {
  readonly streamId: string;
  readonly channelId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly startedAt: number;
  readonly replyToMessageId?: string;
  text: string;
  toolCalls: MessageToolCall[];
  /** The 32 KiB server cap dropped further text. */
  truncated: boolean;
  /** Last frame seen (drives the breathing cursor / elapsed timer). */
  updatedAt: number;
}

/** Newest frame wins; a repeated `started` for the same id is a no-op. */
export function applyStreamStarted(
  streams: readonly LiveStream[],
  payload: StreamStartedPayload,
): LiveStream[] {
  if (streams.some((stream) => stream.streamId === payload.streamId)) return [...streams];
  return [
    ...streams,
    {
      streamId: payload.streamId,
      channelId: payload.channelId,
      agentId: payload.agentId,
      agentName: payload.agentName,
      startedAt: payload.startedAt,
      ...(payload.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: payload.replyToMessageId }),
      text: '',
      toolCalls: [],
      truncated: false,
      updatedAt: payload.startedAt,
    },
  ];
}

/**
 * Fold one delta in.
 *
 * A delta for an unknown stream (the client joined the channel mid-reply, or a
 * frame was dropped) still renders: the bubble is created with a generic name,
 * because showing the answer late beats showing nothing. `finished` is the
 * authoritative repair.
 */
export function applyStreamDelta(
  streams: readonly LiveStream[],
  payload: StreamDeltaPayload,
  fallbackAgentName = 'AI',
): LiveStream[] {
  const index = streams.findIndex((stream) => stream.streamId === payload.streamId);
  if (index === -1) {
    const stub: LiveStream = {
      streamId: payload.streamId,
      channelId: payload.channelId,
      agentId: payload.streamId,
      agentName: fallbackAgentName,
      startedAt: payload.at,
      text: payload.textDelta ?? '',
      toolCalls: payload.toolCall === undefined ? [] : [payload.toolCall],
      truncated: payload.truncated === true,
      updatedAt: payload.at,
    };
    return [...streams, stub];
  }
  const current = streams[index];
  if (current === undefined) return [...streams];
  const next: LiveStream = {
    ...current,
    text: payload.textDelta === undefined ? current.text : current.text + payload.textDelta,
    toolCalls:
      payload.toolCall === undefined
        ? current.toolCalls
        : mergeToolCall(current.toolCalls, payload.toolCall),
    truncated: current.truncated || payload.truncated === true,
    updatedAt: payload.at,
  };
  const copy = [...streams];
  copy[index] = next;
  return copy;
}

/** Replace a step with the same id, append otherwise (call order preserved). */
export function mergeToolCall(
  calls: readonly MessageToolCall[],
  call: MessageToolCall,
): MessageToolCall[] {
  const index = calls.findIndex((entry) => entry.id === call.id);
  if (index === -1) return [...calls, call];
  const previous = calls[index];
  if (previous === undefined) return [...calls, call];
  const title = call.title ?? previous.title;
  const merged: MessageToolCall = {
    ...previous,
    ...call,
    startedAt: call.startedAt ?? previous.startedAt,
    ...(title === undefined ? {} : { title }),
  };
  const copy = [...calls];
  copy[index] = merged;
  return copy;
}

export interface StreamFinishOutcome {
  readonly streams: LiveStream[];
  /** Durable message to merge into history (absent for a never-written stream). */
  readonly message?: MessageView;
}

/**
 * Close a stream.
 *
 * `seq === 0` marks the server's "nothing was generated" close: the bubble is
 * dropped without a message row (otherwise an empty assistant line would be
 * cached and re-rendered after every refresh).
 */
export function applyStreamFinished(
  streams: readonly LiveStream[],
  payload: StreamFinishedPayload,
): StreamFinishOutcome {
  const remaining = streams.filter((stream) => stream.streamId !== payload.streamId);
  if (payload.seq <= 0) return { streams: remaining };
  const message: MessageView = {
    messageId: payload.messageId,
    channelId: payload.channelId,
    senderId: payload.senderId,
    body: payload.text,
    seq: payload.seq,
    createdAt: payload.createdAt,
    ...(payload.toolCalls.length === 0 ? {} : { toolCalls: payload.toolCalls }),
  };
  return { streams: remaining, message };
}

/** Drop every stream of a channel (channel switch / logout). */
export function streamsForChannel(
  streams: readonly LiveStream[],
  channelId: string,
): LiveStream[] {
  return streams.filter((stream) => stream.channelId === channelId);
}

/** `350ms`, `2.8s`, `1m 05s` — compact, one decimal max. */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1000) return `${String(Math.round(safe))}ms`;
  const seconds = safe / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds - minutes * 60);
  return `${String(minutes)}m ${String(rest).padStart(2, '0')}s`;
}

export interface ToolSummary {
  readonly icon: string;
  readonly text: string;
  readonly failed: number;
  readonly running: number;
  readonly total: number;
}

/**
 * One-line status for the collapsed card:
 * `✅ 已完成 3 项工具调用 · 耗时 2.8s`,
 * `⚠️ 3 项工具调用 · 1 项失败 · 耗时 2.4s`,
 * `⏳ 正在执行 2/3 项工具调用 · 已用 1.2s`.
 */
export function summarizeToolCalls(
  calls: readonly MessageToolCall[],
  options: { streaming?: boolean; startedAt?: number; now?: number } = {},
): ToolSummary {
  const total = calls.length;
  const running = calls.filter((call) => call.status === 'running').length;
  const failed = calls.filter((call) => call.status === 'error' || call.status === 'aborted').length;
  const now = options.now ?? Date.now();
  const streaming = options.streaming === true || running > 0;
  const started = options.startedAt ?? calls[0]?.startedAt ?? now;
  const lastFinished = calls.reduce<number>((latest, call) => {
    const value = call.finishedAt ?? call.startedAt;
    return value > latest ? value : latest;
  }, started);
  const elapsed = Math.max(0, (streaming ? now : lastFinished) - started);

  if (streaming) {
    const done = total - running;
    return {
      icon: '⏳',
      text:
        total === 0
          ? '正在准备工具调用…'
          : `正在执行 ${String(done)}/${String(total)} 项工具调用 · 已用 ${formatDuration(elapsed)}`,
      failed,
      running,
      total,
    };
  }
  if (failed > 0) {
    return {
      icon: '⚠️',
      text: `${String(total)} 项工具调用 · ${String(failed)} 项失败 · 耗时 ${formatDuration(elapsed)}`,
      failed,
      running,
      total,
    };
  }
  return {
    icon: '✅',
    text: `已完成 ${String(total)} 项工具调用 · 耗时 ${formatDuration(elapsed)}`,
    failed,
    running,
    total,
  };
}
