import { z } from 'zod';

/**
 * Ephemeral assistant-stream frames.
 *
 * A streamed assistant reply is *not* an event: nothing about the token-by-token
 * typing is worth a row in the event log, and writing one per delta would turn
 * "type a paragraph" into hundreds of SQLite transactions (the exact write
 * amplification the streaming design exists to avoid). The only durable facts
 * are the RPC methods' own effect — one message row (plus its
 * `message.created` event) written atomically by `message.stream.finish`.
 *
 * So the three `message.stream.*` notifications travel on a **transient
 * channel**: same JSON-RPC notification envelope as events
 * (`{jsonrpc, method, params}`), but
 *
 * - no `seq` (there is no event row to carry one),
 * - no replay (a reconnecting client learns the final text through
 *   `message.history`, never through a stream replay),
 * - no dedupe watermark (frames are ordered by `deltaSeq` inside one stream).
 *
 * Keeping them out of `NOTIFICATION_EVENT_TYPES` is deliberate: that list feeds
 * `publishEvent`, resume replay and the `seq` dedupe set, none of which may see
 * a frame that has no row behind it.
 */

/** Stream frame methods (server → client notifications). */
export const STREAM_EVENT_TYPES = [
  'message.stream.started',
  'message.stream.delta',
  'message.stream.finished',
] as const;

export type StreamEventType = (typeof STREAM_EVENT_TYPES)[number];

export function isStreamEventType(method: string): method is StreamEventType {
  return (STREAM_EVENT_TYPES as readonly string[]).includes(method);
}

// ---------------------------------------------------------------------------
// Hard limits (one source of truth for server, CLI and web)
// ---------------------------------------------------------------------------

/** Longest accepted assistant body for one stream (32 KiB). */
export const MAX_STREAM_TEXT_BYTES = 32 * 1024;
/** Most tool-call steps one stream may report. */
export const MAX_STREAM_TOOL_CALLS = 50;
/** Longest stored `input` / `output` of one tool call, in characters. */
export const MAX_TOOL_CALL_IO_CHARS = 2048;
/** Concurrent live streams a single account may own. */
export const MAX_ACTIVE_STREAMS_PER_AGENT = 5;
/** A stream with no delta for this long is auto-aborted server-side. */
export const STREAM_IDLE_TIMEOUT_MS = 300_000;

/** Tool-call statuses, including the terminal failure spellings. */
export const TOOL_CALL_STATUSES = ['running', 'success', 'error', 'aborted'] as const;
export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];

export const toolCallStatusSchema = z.enum(TOOL_CALL_STATUSES);

/**
 * One tool step as stored (`messages.tool_calls_json`) and pushed.
 *
 * `input` / `output` are already-normalised strings: producers may hand over a
 * JSON object, the server stringifies it once and truncates to
 * {@link MAX_TOOL_CALL_IO_CHARS}, so every consumer (DB, web, CLI echo) agrees.
 */
export const toolCallSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  title: z.string().max(256).optional(),
  status: toolCallStatusSchema,
  input: z.string().max(MAX_TOOL_CALL_IO_CHARS).optional(),
  output: z.string().max(MAX_TOOL_CALL_IO_CHARS).optional(),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
});
export type ToolCall = z.infer<typeof toolCallSchema>;

/** Looser shape accepted on the wire (input/output may still be objects). */
export const toolCallParamSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  title: z.string().max(256).optional(),
  status: toolCallStatusSchema.optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
});
export type ToolCallParam = z.infer<typeof toolCallParamSchema>;

export const streamStartedPayloadSchema = z.object({
  streamId: z.string().min(1),
  channelId: z.string().min(1),
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  replyToMessageId: z.string().min(1).optional(),
  startedAt: z.number(),
});
export type StreamStartedPayload = z.infer<typeof streamStartedPayloadSchema>;

export const streamDeltaPayloadSchema = z.object({
  streamId: z.string().min(1),
  channelId: z.string().min(1),
  /** Monotonic per-stream frame counter (1, 2, 3 …). */
  deltaSeq: z.number().int().positive(),
  textDelta: z.string().optional(),
  toolCall: toolCallSchema.optional(),
  /** True once the 32 KiB body cap silently dropped further text. */
  truncated: z.boolean().optional(),
  at: z.number(),
});
export type StreamDeltaPayload = z.infer<typeof streamDeltaPayloadSchema>;

export const streamFinishedPayloadSchema = z.object({
  streamId: z.string().min(1),
  channelId: z.string().min(1),
  /** Durable message id; the client swaps the streaming bubble for this row. */
  messageId: z.string().min(1),
  /** Global `events.seq` of the persisted message. */
  seq: z.number(),
  senderId: z.string().min(1),
  /** Final body (authoritative server copy). */
  text: z.string(),
  toolCalls: z.array(toolCallSchema),
  status: z.enum(['completed', 'aborted']),
  /** Last `deltaSeq` this stream emitted (0 when it never streamed). */
  deltaSeq: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export type StreamFinishedPayload = z.infer<typeof streamFinishedPayloadSchema>;

export function safeParseStreamStarted(
  value: unknown,
): z.ZodSafeParseResult<StreamStartedPayload> {
  return streamStartedPayloadSchema.safeParse(value);
}

export function safeParseStreamDelta(
  value: unknown,
): z.ZodSafeParseResult<StreamDeltaPayload> {
  return streamDeltaPayloadSchema.safeParse(value);
}

export function safeParseStreamFinished(
  value: unknown,
): z.ZodSafeParseResult<StreamFinishedPayload> {
  return streamFinishedPayloadSchema.safeParse(value);
}

/**
 * Byte length of a UTF-8 string (the 32 KiB cap is bytes, not code units: a
 * Chinese assistant reply is 3 bytes per character, so counting `.length`
 * would let a "32 K" body occupy 96 KiB on the wire).
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/**
 * Cut `value` to at most `maxBytes` of UTF-8 without splitting a code point.
 * Returns `{ text, truncated }` so callers can mark the frame.
 */
export function truncateUtf8(
  value: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (utf8ByteLength(value) <= maxBytes) return { text: value, truncated: false };
  let used = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (used + size > maxBytes) break;
    used += size;
    end += char.length;
  }
  return { text: value.slice(0, end), truncated: true };
}

const ELLIPSIS = '…';

/**
 * Normalise an arbitrary tool input/output into a bounded string.
 *
 * Objects/arrays are JSON-stringified (one level, best effort) because the
 * stored column and every renderer expect text; `null`/`undefined` stay
 * `undefined` so an absent field is not rendered as the string "null".
 */
export function normalizeToolCallIo(
  value: unknown,
  maxChars = MAX_TOOL_CALL_IO_CHARS,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}${ELLIPSIS}`;
}

/** Deterministic de-duplication key for a tool call update. */
export function toolCallKey(call: Pick<ToolCall, 'id'>): string {
  return call.id;
}
