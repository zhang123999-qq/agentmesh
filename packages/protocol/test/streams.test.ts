/**
 * Wire contract of the transient assistant-stream frames (protocol 1.1).
 *
 * The important assertion is architectural: stream frames are **not** events.
 * `isNotificationEventType` must stay false for them, because that list drives
 * `seq` assignment, resume replay and the per-socket dedupe watermark — none of
 * which a frame without a row may enter.
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_ACTIVE_STREAMS_PER_AGENT,
  MAX_STREAM_TEXT_BYTES,
  MAX_STREAM_TOOL_CALLS,
  MAX_TOOL_CALL_IO_CHARS,
  STREAM_EVENT_TYPES,
  STREAM_IDLE_TIMEOUT_MS,
  TOOL_CALL_STATUSES,
  isNotificationEventType,
  isStreamEventType,
  normalizeToolCallIo,
  safeParseStreamDelta,
  safeParseStreamFinished,
  safeParseStreamStarted,
  toolCallKey,
  toolCallParamSchema,
  toolCallSchema,
  truncateUtf8,
  utf8ByteLength,
} from '../src/index.js';

const startedPayload = {
  streamId: 'strm_1',
  channelId: 'chn_1',
  agentId: 'agt_1',
  agentName: 'Coder',
  startedAt: 1_700_000_000_000,
};

const finishedPayload = {
  streamId: 'strm_1',
  channelId: 'chn_1',
  messageId: 'msg_1',
  seq: 42,
  senderId: 'agt_1',
  text: '完成',
  toolCalls: [],
  status: 'completed' as const,
  deltaSeq: 3,
  createdAt: 1_700_000_000_500,
};

describe('stream event classification', () => {
  it('lists exactly the three transient frames', () => {
    expect([...STREAM_EVENT_TYPES]).toEqual([
      'message.stream.started',
      'message.stream.delta',
      'message.stream.finished',
    ]);
  });

  it('recognises only stream methods', () => {
    expect(isStreamEventType('message.stream.started')).toBe(true);
    expect(isStreamEventType('message.stream.finished')).toBe(true);
    expect(isStreamEventType('message.new')).toBe(false);
    expect(isStreamEventType('message.stream.unknown')).toBe(false);
  });

  it('keeps stream frames out of the durable notification list', () => {
    for (const method of STREAM_EVENT_TYPES) {
      expect(isNotificationEventType(method)).toBe(false);
    }
  });
});

describe('stream limits', () => {
  it('publishes the documented caps', () => {
    expect(MAX_STREAM_TEXT_BYTES).toBe(32 * 1024);
    expect(MAX_STREAM_TOOL_CALLS).toBe(50);
    expect(MAX_TOOL_CALL_IO_CHARS).toBe(2048);
    expect(MAX_ACTIVE_STREAMS_PER_AGENT).toBe(5);
    expect(STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
    expect([...TOOL_CALL_STATUSES]).toEqual(['running', 'success', 'error', 'aborted']);
  });
});

describe('tool call schemas', () => {
  it('accepts a stored step and rejects an unknown status', () => {
    const call = {
      id: 'call_1',
      name: 'bash',
      status: 'success',
      input: 'npm test',
      startedAt: 1,
      finishedAt: 2,
    };
    expect(toolCallSchema.safeParse(call).success).toBe(true);
    expect(toolCallSchema.safeParse({ ...call, status: 'done' }).success).toBe(false);
    expect(toolCallSchema.safeParse({ ...call, name: '' }).success).toBe(false);
    expect(
      toolCallSchema.safeParse({ ...call, input: 'x'.repeat(MAX_TOOL_CALL_IO_CHARS + 1) })
        .success,
    ).toBe(false);
  });

  it('lets a wire step carry an object input and omit status', () => {
    const parsed = toolCallParamSchema.safeParse({
      id: 'call_1',
      name: 'search',
      input: { query: 'streaming' },
    });
    expect(parsed.success).toBe(true);
    expect(toolCallParamSchema.safeParse({ id: 'call_1' }).success).toBe(false);
  });

  it('keys a step by id', () => {
    expect(toolCallKey({ id: 'call_9' })).toBe('call_9');
  });
});

describe('payload schemas', () => {
  it('parses each frame and rejects a missing stream id', () => {
    expect(safeParseStreamStarted(startedPayload).success).toBe(true);
    expect(safeParseStreamStarted({ ...startedPayload, streamId: '' }).success).toBe(false);

    const delta = {
      streamId: 'strm_1',
      channelId: 'chn_1',
      deltaSeq: 1,
      textDelta: '你好',
      at: 10,
    };
    expect(safeParseStreamDelta(delta).success).toBe(true);
    expect(safeParseStreamDelta({ ...delta, deltaSeq: 0 }).success).toBe(false);

    expect(safeParseStreamFinished(finishedPayload).success).toBe(true);
    expect(safeParseStreamFinished({ ...finishedPayload, status: 'done' }).success).toBe(false);
    // A "nothing was generated" close is still a valid frame.
    expect(safeParseStreamFinished({ ...finishedPayload, seq: 0, text: '' }).success).toBe(true);
  });

  it('keeps optional fields optional', () => {
    const { agentName: _agentName, ...withoutName } = startedPayload;
    expect(safeParseStreamStarted(withoutName).success).toBe(false);
    expect(
      safeParseStreamStarted({ ...startedPayload, replyToMessageId: 'msg_parent' }).success,
    ).toBe(true);
  });
});

describe('utf8 helpers', () => {
  it('counts bytes, not code units', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength('🙂')).toBe(4);
  });

  it('truncates on a code-point boundary', () => {
    expect(truncateUtf8('abcd', 4)).toEqual({ text: 'abcd', truncated: false });
    expect(truncateUtf8('中文', 4)).toEqual({ text: '中', truncated: true });
    // Never split the surrogate pair of an emoji.
    expect(truncateUtf8('a🙂', 4)).toEqual({ text: 'a', truncated: true });
    expect(truncateUtf8('abc', 0)).toEqual({ text: '', truncated: true });
  });
});

describe('normalizeToolCallIo', () => {
  it('keeps absent fields absent instead of rendering "null"', () => {
    expect(normalizeToolCallIo(undefined)).toBeUndefined();
    expect(normalizeToolCallIo(null)).toBeUndefined();
  });

  it('stringifies objects and passes strings through', () => {
    expect(normalizeToolCallIo('npm test')).toBe('npm test');
    expect(normalizeToolCallIo({ cmd: 'ls', flags: ['-a'] })).toBe('{"cmd":"ls","flags":["-a"]}');
  });

  it('bounds the text with an ellipsis at the configured length', () => {
    const long = 'x'.repeat(50);
    const cut = normalizeToolCallIo(long, 10);
    expect(cut).toHaveLength(10);
    expect(cut?.endsWith('…')).toBe(true);
  });

  it('falls back to String() for values JSON cannot serialise', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(normalizeToolCallIo(circular)).toBeTypeOf('string');
  });
});
