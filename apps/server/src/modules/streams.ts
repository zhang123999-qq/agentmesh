/**
 * Streaming assistant replies (`message.stream.start|delta|finish`).
 *
 * ## Why an in-memory service
 *
 * A stream is a *performance* problem, not a data problem: a model emits a few
 * hundred small text deltas, then one final message. Writing each delta to
 * SQLite would (a) multiply WAL commits by ~300 per answer, (b) make the row
 * unreadable mid-flight, and (c) force every speed bump into the UI. So the
 * authoritative state of a live stream lives here, in memory, and exactly one
 * durable write happens at `finish` — the same shape Feishu's card stream uses.
 *
 * ## Guarantees
 *
 * - **One bubble, no orphan spinners.** Every started stream is finished by
 *   somebody: the producer (`finish`), the origin socket disconnecting, or the
 *   idle sweep. All three paths converge on {@link StreamsService.abort} /
 *   {@link StreamsService.finish}, which persist what was generated and broadcast
 *   `message.stream.finished`.
 * - **Bounded memory.** One body per stream capped at 32 KiB (UTF-8 bytes),
 *   at most 50 tool steps, each `input`/`output` capped at 2048 characters, at
 *   most 5 live streams per account. A runaway producer hits the cap and gets a
 *   `truncated` flag instead of growing the process.
 * - **Ownership.** A `streamId` is redeemable only by the agent that started it;
 *   another agent's `delta`/`finish` is `-32004`, never a silent cross-write.
 *
 * ## Wire frames
 *
 * `message.stream.*` are **transient notifications** (see `STREAM_EVENT_TYPES`
 * in `@agentmesh/protocol`): no `seq`, no event row, no replay. Only channel
 * members receive them, resolved through the same live-connection registry the
 * `message.new` fan-out uses. Final content is durable and comes back through
 * `message.history`.
 */

import { randomUUID } from 'node:crypto';

import {
  JsonRpcErrorCode,
  METHODS,
  MAX_ACTIVE_STREAMS_PER_AGENT,
  MAX_STREAM_TEXT_BYTES,
  MAX_STREAM_TOOL_CALLS,
  MAX_TOOL_CALL_IO_CHARS,
  ProtocolError,
  STREAM_IDLE_TIMEOUT_MS,
  normalizeToolCallIo,
  truncateUtf8,
  type StreamDeltaPayload,
  type StreamFinishedPayload,
  type StreamStartedPayload,
  type ToolCall,
  type ToolCallParam,
} from '@agentmesh/protocol';
import type { AccountsDao, ChannelMembersDao, ChannelsDao, StoredToolCall } from '@agentmesh/store';

import type { AuthContext } from '../auth/roles.js';
import { requireRole } from '../auth/roles.js';
import type { HandlerRegistry } from '../registry.js';
import { CHANNEL_WRITE_ROLES, type ChannelsService, type MessageView } from './channels.js';

export interface ActiveStream {
  readonly streamId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly channelId: string;
  readonly workspaceId: string;
  /** Socket that opened the stream; its close aborts the stream (v1). */
  readonly sessionId: string;
  readonly replyToMessageId?: string;
  deltaSeq: number;
  textBuffer: string;
  /** True once the 32 KiB cap dropped further text. */
  truncated: boolean;
  readonly toolCalls: Map<string, ToolCall>;
  readonly startedAt: number;
  lastActivityAt: number;
}

/** Broadcasts one transient frame to the given agents' sockets. */
export type StreamBroadcast = (
  method: 'message.stream.started' | 'message.stream.delta' | 'message.stream.finished',
  payload: StreamStartedPayload | StreamDeltaPayload | StreamFinishedPayload,
  agentIds: readonly string[],
  workspaceId: string,
) => number;

export interface StreamsModuleOptions {
  readonly channels: ChannelsDao;
  readonly members: ChannelMembersDao;
  /** Optional display-name source; falls back to the agent id. */
  readonly accounts?: AccountsDao;
  /** Persists the final message (event + row + `message.new` fan-out). */
  readonly messages: ChannelsService;
  /** Transient fan-out; absent in unit tests that only assert in-memory state. */
  readonly broadcast?: StreamBroadcast;
  readonly workspaceId?: string;
  readonly idFactory?: () => string;
  readonly clock?: () => number;
  /** Idle timeout override (tests use a short one). */
  readonly idleTimeoutMs?: number;
  /** Live stream cap per account (tests use 1-2). */
  readonly maxStreamsPerAgent?: number;
}

export interface StartStreamInput {
  readonly channelId: string;
  readonly replyToMessageId?: string;
}

export interface StreamStartResult {
  readonly streamId: string;
  readonly channelId: string;
  readonly startedAt: number;
}

export interface StreamDeltaInput {
  readonly channelId: string;
  readonly streamId: string;
  readonly textDelta?: string;
  readonly toolCall?: ToolCallParam;
}

export interface StreamDeltaResult {
  readonly streamId: string;
  readonly deltaSeq: number;
  readonly textBytes: number;
  readonly truncated: boolean;
}

export interface StreamFinishInput {
  readonly channelId: string;
  readonly streamId: string;
  readonly text?: string;
  readonly toolCalls?: readonly ToolCallParam[];
  readonly status?: 'completed' | 'aborted';
}

export interface StreamFinishResult {
  readonly messageId: string;
  readonly channelId: string;
  readonly seq: number;
  readonly createdAt: number;
  readonly status: 'completed' | 'aborted';
  readonly textBytes: number;
  readonly toolCalls: number;
  readonly delivered: number;
}

function notFoundStream(streamId: string): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.NotFound, `Unknown stream: ${streamId}`, {
    streamId,
    reason: 'unknown_stream',
  });
}

function tooManyStreams(agentId: string, limit: number): ProtocolError {
  return new ProtocolError(
    JsonRpcErrorCode.QuotaExceeded,
    `Too many concurrent streams (limit ${limit})`,
    { agentId, limit, reason: 'too_many_streams' },
  );
}

function invalidParams(message: string, field?: string): ProtocolError {
  return new ProtocolError(
    JsonRpcErrorCode.InvalidParams,
    `Invalid params: ${message}`,
    field === undefined ? undefined : { field },
  );
}

/** Normalise one wire tool call into the stored/pushed shape. */
function normalizeToolCall(
  raw: ToolCallParam,
  now: number,
  previous?: ToolCall,
): ToolCall {
  const status: ToolCall['status'] =
    raw.status ?? previous?.status ?? (raw.finishedAt !== undefined ? 'success' : 'running');
  const startedAt = raw.startedAt ?? previous?.startedAt ?? now;
  const input = normalizeToolCallIo(raw.input, MAX_TOOL_CALL_IO_CHARS) ?? previous?.input;
  const output = normalizeToolCallIo(raw.output, MAX_TOOL_CALL_IO_CHARS) ?? previous?.output;
  const finishedAt = raw.finishedAt ?? previous?.finishedAt;
  const title = raw.title ?? previous?.title;
  return {
    id: raw.id,
    // The id is the identity: a follow-up event for the same step (typically a
    // `tool_end` that only carries a status/output) must not rename it.
    name: previous?.name ?? raw.name,
    status,
    startedAt,
    ...(title === undefined ? {} : { title }),
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  };
}

function toStored(calls: Iterable<ToolCall>): StoredToolCall[] {
  return [...calls].map((call) => ({
    id: call.id,
    name: call.name,
    status: call.status,
    startedAt: call.startedAt,
    ...(call.title === undefined ? {} : { title: call.title }),
    ...(call.input === undefined ? {} : { input: call.input }),
    ...(call.output === undefined ? {} : { output: call.output }),
    ...(call.finishedAt === undefined ? {} : { finishedAt: call.finishedAt }),
  }));
}

export class StreamsService {
  readonly #channels: ChannelsDao;
  readonly #members: ChannelMembersDao;
  readonly #accounts?: AccountsDao;
  readonly #messages: ChannelsService;
  readonly #broadcast?: StreamBroadcast;
  readonly #workspaceId: string;
  readonly #idFactory: () => string;
  readonly #clock: () => number;
  readonly #idleTimeoutMs: number;
  readonly #maxStreamsPerAgent: number;

  readonly #streams = new Map<string, ActiveStream>();
  /** agentId → live `streamId`s (bounded by {@link #maxStreamsPerAgent}). */
  readonly #byAgent = new Map<string, Set<string>>();
  /** streamId → idle deadline timer. */
  readonly #timers = new Map<string, NodeJS.Timeout>();

  constructor(options: StreamsModuleOptions) {
    this.#channels = options.channels;
    this.#members = options.members;
    this.#accounts = options.accounts;
    this.#messages = options.messages;
    if (options.broadcast !== undefined) this.#broadcast = options.broadcast;
    this.#workspaceId = options.workspaceId ?? 'default';
    this.#idFactory = options.idFactory ?? (() => `strm_${randomUUID()}`);
    this.#clock = options.clock ?? (() => Date.now());
    this.#idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS);
    this.#maxStreamsPerAgent = Math.max(1, options.maxStreamsPerAgent ?? MAX_ACTIVE_STREAMS_PER_AGENT);
  }

  /** Diagnostics/tests. */
  get activeCount(): number {
    return this.#streams.size;
  }

  activeFor(agentId: string): number {
    return this.#byAgent.get(agentId)?.size ?? 0;
  }

  get(streamId: string): ActiveStream | undefined {
    return this.#streams.get(streamId);
  }

  // ------------------------------------------------------------------ start

  start(
    input: StartStreamInput,
    actor: AuthContext,
    workspaceId: string = this.#workspaceId,
    sessionId?: string,
  ): StreamStartResult {
    if (sessionId === undefined) {
      throw new ProtocolError(
        JsonRpcErrorCode.InvalidRequest,
        'message.stream.* requires a WebSocket session',
        { reason: 'ws_required' },
      );
    }
    const channel = this.#channels.get(input.channelId, workspaceId);
    if (channel === undefined) {
      throw new ProtocolError(
        JsonRpcErrorCode.NotFound,
        `Unknown channel: ${input.channelId}`,
        { channelId: input.channelId },
      );
    }
    if (!this.#members.isMember(channel.id, actor.agentId, workspaceId)) {
      throw new ProtocolError(
        JsonRpcErrorCode.Forbidden,
        'Only channel members may stream into this channel',
        { channelId: channel.id, reason: 'not_a_member' },
      );
    }
    const live = this.activeFor(actor.agentId);
    if (live >= this.#maxStreamsPerAgent) {
      throw tooManyStreams(actor.agentId, this.#maxStreamsPerAgent);
    }

    const now = this.#clock();
    const stream: ActiveStream = {
      streamId: this.#idFactory(),
      agentId: actor.agentId,
      agentName: this.#accounts?.get(actor.agentId, workspaceId)?.name ?? actor.agentId,
      channelId: channel.id,
      workspaceId,
      sessionId,
      ...(input.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: input.replyToMessageId }),
      deltaSeq: 0,
      textBuffer: '',
      truncated: false,
      toolCalls: new Map(),
      startedAt: now,
      lastActivityAt: now,
    };
    this.#streams.set(stream.streamId, stream);
    let set = this.#byAgent.get(actor.agentId);
    if (set === undefined) {
      set = new Set();
      this.#byAgent.set(actor.agentId, set);
    }
    set.add(stream.streamId);
    this.#armTimer(stream);

    this.#emit('message.stream.started', {
      streamId: stream.streamId,
      channelId: stream.channelId,
      agentId: stream.agentId,
      agentName: stream.agentName,
      startedAt: stream.startedAt,
      ...(stream.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: stream.replyToMessageId }),
    }, stream);

    return { streamId: stream.streamId, channelId: stream.channelId, startedAt: stream.startedAt };
  }

  // ------------------------------------------------------------------ delta

  delta(input: StreamDeltaInput, actor: AuthContext): StreamDeltaResult {
    const stream = this.#requireOwned(input.streamId, input.channelId, actor.agentId);
    const now = this.#clock();

    if (input.textDelta !== undefined && input.textDelta.length > 0) {
      this.#appendText(stream, input.textDelta);
    }

    if (input.toolCall !== undefined) {
      const existing = stream.toolCalls.get(input.toolCall.id);
      if (existing !== undefined || stream.toolCalls.size < MAX_STREAM_TOOL_CALLS) {
        stream.toolCalls.set(
          input.toolCall.id,
          normalizeToolCall(input.toolCall, now, existing),
        );
      }
    }

    stream.deltaSeq += 1;
    stream.lastActivityAt = now;
    this.#armTimer(stream);

    const payload: StreamDeltaPayload = {
      streamId: stream.streamId,
      channelId: stream.channelId,
      deltaSeq: stream.deltaSeq,
      at: now,
      ...(input.textDelta === undefined || input.textDelta.length === 0
        ? {}
        : { textDelta: input.textDelta }),
      ...(input.toolCall === undefined
        ? {}
        : { toolCall: stream.toolCalls.get(input.toolCall.id) ?? normalizeToolCall(input.toolCall, now) }),
      ...(stream.truncated ? { truncated: true } : {}),
    };
    this.#emit('message.stream.delta', payload, stream);

    return {
      streamId: stream.streamId,
      deltaSeq: stream.deltaSeq,
      textBytes: Buffer.byteLength(stream.textBuffer, 'utf8'),
      truncated: stream.truncated,
    };
  }

  // ----------------------------------------------------------------- finish

  finish(input: StreamFinishInput, actor: AuthContext): StreamFinishResult {
    const stream = this.#requireOwned(input.streamId, input.channelId, actor.agentId);
    const status = input.status ?? 'completed';
    let text = input.text ?? stream.textBuffer;
    let calls: ToolCall[];
    if (input.toolCalls !== undefined) {
      const now = this.#clock();
      calls = input.toolCalls
        .slice(0, MAX_STREAM_TOOL_CALLS)
        .map((call) => normalizeToolCall(call, now, stream.toolCalls.get(call.id)));
    } else {
      calls = [...stream.toolCalls.values()];
    }

    if (status === 'completed') {
      const cut = truncateUtf8(text, MAX_STREAM_TEXT_BYTES);
      text = cut.text;
      if (cut.truncated) stream.truncated = true;
      // A producer that never marks its steps done would leave a spinner in the
      // final card forever; completion implies "everything ended successfully".
      for (const call of calls) {
        if (call.status === 'running') call.status = 'success';
      }
    } else {
      for (const call of calls) {
        if (call.status === 'running') call.status = 'error';
      }
    }

    // Nothing was produced (a producer that opened the bubble and died before
    // the first token): there is no message worth persisting, but the clients
    // still need the closing frame or they would show an empty spinner forever.
    if (status === 'aborted' && text.trim() === '' && calls.length === 0) {
      this.#release(stream);
      const now = this.#clock();
      this.#emitFinished(stream, {
        messageId: stream.streamId,
        seq: 0,
        text: '',
        toolCalls: [],
        status: 'aborted',
        createdAt: now,
      });
      return {
        messageId: stream.streamId,
        channelId: stream.channelId,
        seq: 0,
        createdAt: now,
        status: 'aborted',
        textBytes: 0,
        toolCalls: 0,
        delivered: 0,
      };
    }

    const result = this.#persist(stream, text, calls, status);
    this.#release(stream);
    this.#emitFinished(stream, {
      messageId: result.message.messageId,
      seq: result.message.seq,
      text: result.message.body,
      toolCalls: result.message.toolCalls ?? [],
      status: result.status,
      createdAt: result.message.createdAt,
    });

    return {
      messageId: result.message.messageId,
      channelId: result.message.channelId,
      seq: result.message.seq,
      createdAt: result.message.createdAt,
      status: result.status,
      textBytes: Buffer.byteLength(result.message.body, 'utf8'),
      toolCalls: result.message.toolCalls?.length ?? 0,
      delivered: result.delivered,
    };
  }

  // ------------------------------------------------------------------ abort

  /**
   * Close a stream without a producer handshake: the origin socket dropped, or
   * no delta arrived for {@link STREAM_IDLE_TIMEOUT_MS}. Persists whatever was
   * generated (partial text + failed steps) so the next `message.history` shows
   * the same half-finished answer the user saw, then broadcasts `finished`.
   */
  abort(streamId: string, reason: 'disconnect' | 'timeout' | 'shutdown' = 'disconnect'): boolean {
    const stream = this.#streams.get(streamId);
    if (stream === undefined) return false;
    const calls = [...stream.toolCalls.values()].map((call) =>
      call.status === 'running'
        ? { ...call, status: 'error' as const, finishedAt: this.#clock() }
        : call,
    );
    // Opened but never wrote anything: close the bubble without a row.
    if (stream.textBuffer.trim() === '' && calls.length === 0) {
      this.#release(stream);
      this.#emitFinished(stream, {
        messageId: stream.streamId,
        seq: 0,
        text: '',
        toolCalls: [],
        status: 'aborted',
        createdAt: this.#clock(),
      });
      return true;
    }
    let persisted: { message: MessageView; delivered: number; status: 'completed' | 'aborted' } | undefined;
    try {
      persisted = this.#persist(stream, stream.textBuffer, calls, 'aborted');
    } catch (error) {
      // Channel deleted / membership revoked mid-reply: nothing durable to
      // write, but the UI must still stop spinning. Fall back to a local-only
      // finished frame carrying the stream id as its message id.
      persisted = undefined;
      void error;
      void reason;
    }
    this.#release(stream);
    this.#emitFinished(
      stream,
      persisted === undefined
        ? {
            messageId: stream.streamId,
            seq: 0,
            text: stream.textBuffer,
            toolCalls: calls,
            status: 'aborted',
            createdAt: this.#clock(),
          }
        : {
            messageId: persisted.message.messageId,
            seq: persisted.message.seq,
            text: persisted.message.body,
            toolCalls: persisted.message.toolCalls ?? [],
            status: 'aborted',
            createdAt: persisted.message.createdAt,
          },
    );
    return true;
  }

  /** Abort every stream opened by a socket that just closed. */
  abortBySession(sessionId: string): number {
    let aborted = 0;
    for (const stream of [...this.#streams.values()]) {
      if (stream.sessionId !== sessionId) continue;
      if (this.abort(stream.streamId, 'disconnect')) aborted += 1;
    }
    return aborted;
  }

  /** Abort every live stream (server shutdown / tests). */
  abortAll(reason: 'disconnect' | 'timeout' | 'shutdown' = 'shutdown'): number {
    let aborted = 0;
    for (const stream of [...this.#streams.values()]) {
      if (this.abort(stream.streamId, reason)) aborted += 1;
    }
    return aborted;
  }

  /**
   * Abort streams idle past the deadline. Deterministic entry point for tests
   * and the periodic sweeper (one interval, not one timer per stream).
   */
  sweepIdle(now: number = this.#clock()): number {
    let aborted = 0;
    for (const stream of [...this.#streams.values()]) {
      if (now - stream.lastActivityAt < this.#idleTimeoutMs) continue;
      if (this.abort(stream.streamId, 'timeout')) aborted += 1;
    }
    return aborted;
  }

  // --------------------------------------------------------------- internal

  #requireOwned(streamId: string, channelId: string, agentId: string): ActiveStream {
    const stream = this.#streams.get(streamId);
    // Wrong channel is "not found" rather than "forbidden": a stream id must
    // not be usable to probe channels the caller cannot see.
    if (stream === undefined || stream.channelId !== channelId) throw notFoundStream(streamId);
    if (stream.agentId !== agentId) throw notFoundStream(streamId);
    return stream;
  }

  /** Append text under the byte cap; returns false when nothing was added. */
  #appendText(stream: ActiveStream, delta: string): boolean {
    if (stream.truncated) return false;
    const next = stream.textBuffer + delta;
    const cut = truncateUtf8(next, MAX_STREAM_TEXT_BYTES);
    stream.textBuffer = cut.text;
    if (cut.truncated) stream.truncated = true;
    return true;
  }

  #persist(
    stream: ActiveStream,
    text: string,
    calls: readonly ToolCall[],
    status: 'completed' | 'aborted',
  ): { message: MessageView; delivered: number; status: 'completed' | 'aborted' } {
    const result = this.#messages.appendAssistantMessage(
      {
        channelId: stream.channelId,
        senderId: stream.agentId,
        body: text,
        ...(calls.length === 0 ? {} : { toolCalls: toStored(calls) }),
        ...(stream.replyToMessageId === undefined
          ? {}
          : { replyToMessageId: stream.replyToMessageId }),
        status,
      },
      stream.workspaceId,
    );
    return { message: result.message, delivered: result.delivered, status };
  }

  #release(stream: ActiveStream): void {
    this.#streams.delete(stream.streamId);
    const set = this.#byAgent.get(stream.agentId);
    if (set !== undefined) {
      set.delete(stream.streamId);
      if (set.size === 0) this.#byAgent.delete(stream.agentId);
    }
    const timer = this.#timers.get(stream.streamId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(stream.streamId);
    }
  }

  /** (Re)arm the idle timer for a stream. */
  #armTimer(stream: ActiveStream): void {
    const existing = this.#timers.get(stream.streamId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#timers.delete(stream.streamId);
      this.abort(stream.streamId, 'timeout');
    }, this.#idleTimeoutMs);
    // Never keep the process alive for a stream timer.
    timer.unref?.();
    this.#timers.set(stream.streamId, timer);
  }

  #emit(
    method: 'message.stream.started' | 'message.stream.delta' | 'message.stream.finished',
    payload: StreamStartedPayload | StreamDeltaPayload | StreamFinishedPayload,
    stream: ActiveStream,
  ): void {
    if (this.#broadcast === undefined) return;
    const members = this.#members
      .listByChannel(stream.channelId, stream.workspaceId)
      .map((member) => member.agentId);
    this.#broadcast(method, payload, members, stream.workspaceId);
  }

  #emitFinished(
    stream: ActiveStream,
    result: {
      readonly messageId: string;
      readonly seq: number;
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      readonly status: 'completed' | 'aborted';
      readonly createdAt: number;
    },
  ): void {
    this.#emit(
      'message.stream.finished',
      {
        streamId: stream.streamId,
        channelId: stream.channelId,
        messageId: result.messageId,
        seq: result.seq,
        senderId: stream.agentId,
        text: result.text,
        toolCalls: [...result.toolCalls],
        status: result.status,
        deltaSeq: stream.deltaSeq,
        createdAt: result.createdAt,
      },
      stream,
    );
  }
}

// ---------------------------------------------------------------------------
// Handler registration
// ---------------------------------------------------------------------------

function asParamsObject(params: unknown, method: string): Record<string, unknown> {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw invalidParams(`${method} params must be an object`);
  }
  return params as Record<string, unknown>;
}

function readString(
  input: Record<string, unknown>,
  field: string,
  maxLength = 128,
): string {
  const raw = input[field];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalidParams(`${field} must be a non-empty string`, field);
  }
  if (raw.length > maxLength) {
    throw invalidParams(`${field} must be at most ${maxLength} characters`, field);
  }
  return raw;
}

function readToolCall(input: unknown): ToolCallParam | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw invalidParams('toolCall must be an object', 'toolCall');
  }
  const value = input as Record<string, unknown>;
  const id = readString(value, 'id');
  const name = readString(value, 'name');
  const status = value.status;
  if (
    status !== undefined &&
    status !== 'running' &&
    status !== 'success' &&
    status !== 'error' &&
    status !== 'aborted'
  ) {
    throw invalidParams('toolCall.status is invalid', 'toolCall.status');
  }
  return {
    id,
    name,
    ...(status === undefined ? {} : { status }),
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(value.input === undefined ? {} : { input: value.input }),
    ...(value.output === undefined ? {} : { output: value.output }),
    ...(typeof value.startedAt === 'number' ? { startedAt: value.startedAt } : {}),
    ...(typeof value.finishedAt === 'number' ? { finishedAt: value.finishedAt } : {}),
  };
}

/**
 * Register the three streaming RPCs.
 *
 * Role gate: `admin`/`agent` may stream, `observer` gets `-32002` (read-only).
 * The transport gate (`session` present) lives in the service, so the same
 * handlers over HTTP fail loudly instead of pretending to stream.
 */
export function registerStreamsModule(
  registry: HandlerRegistry,
  options: StreamsModuleOptions,
): StreamsService {
  const service = new StreamsService(options);

  registry.registerHandler(
    METHODS.message.streamStart,
    (ctx, params) => {
      const auth = requireRole(ctx, CHANNEL_WRITE_ROLES);
      const input = asParamsObject(params, METHODS.message.streamStart);
      const channelId = readString(input, 'channelId');
      const replyToMessageId =
        input.replyToMessageId === undefined
          ? undefined
          : readString(input, 'replyToMessageId');
      const result = service.start(
        replyToMessageId === undefined ? { channelId } : { channelId, replyToMessageId },
        auth,
        ctx.workspaceId,
        ctx.session?.id,
      );
      ctx.logger.info({
        streamId: result.streamId,
        channelId,
        agentId: auth.agentId,
        msg: 'message.stream.started',
      });
      return result;
    },
    { description: 'Open a streaming assistant reply in a channel you belong to' },
  );

  registry.registerHandler(
    METHODS.message.streamDelta,
    (ctx, params) => {
      const auth = requireRole(ctx, CHANNEL_WRITE_ROLES);
      const input = asParamsObject(params, METHODS.message.streamDelta);
      const channelId = readString(input, 'channelId');
      const streamId = readString(input, 'streamId');
      const textDelta = input.textDelta;
      if (textDelta !== undefined && typeof textDelta !== 'string') {
        throw invalidParams('textDelta must be a string', 'textDelta');
      }
      const toolCall = readToolCall(input.toolCall);
      if (textDelta === undefined && toolCall === undefined) {
        throw invalidParams('textDelta or toolCall is required', 'textDelta');
      }
      return service.delta(
        {
          channelId,
          streamId,
          ...(textDelta === undefined ? {} : { textDelta }),
          ...(toolCall === undefined ? {} : { toolCall }),
        },
        auth,
      );
    },
    { description: 'Append text or a tool step to a live stream (memory only)' },
  );

  registry.registerHandler(
    METHODS.message.streamFinish,
    (ctx, params) => {
      const auth = requireRole(ctx, CHANNEL_WRITE_ROLES);
      const input = asParamsObject(params, METHODS.message.streamFinish);
      const channelId = readString(input, 'channelId');
      const streamId = readString(input, 'streamId');
      const text = input.text;
      if (text !== undefined && typeof text !== 'string') {
        throw invalidParams('text must be a string', 'text');
      }
      const status = input.status;
      if (status !== undefined && status !== 'completed' && status !== 'aborted') {
        throw invalidParams('status must be completed or aborted', 'status');
      }
      let toolCalls: ToolCallParam[] | undefined;
      if (input.toolCalls !== undefined && input.toolCalls !== null) {
        if (!Array.isArray(input.toolCalls)) {
          throw invalidParams('toolCalls must be an array', 'toolCalls');
        }
        toolCalls = input.toolCalls.map((call) => {
          const parsed = readToolCall(call);
          if (parsed === undefined) throw invalidParams('toolCalls entries must be objects');
          return parsed;
        });
      }
      const result = service.finish(
        {
          channelId,
          streamId,
          ...(text === undefined ? {} : { text }),
          ...(toolCalls === undefined ? {} : { toolCalls }),
          ...(status === undefined ? {} : { status }),
        },
        auth,
      );
      ctx.logger.info({
        streamId,
        channelId,
        messageId: result.messageId,
        seq: result.seq,
        status: result.status,
        toolCalls: result.toolCalls,
        msg: 'message.stream.finished',
      });
      return result;
    },
    { description: 'Persist a live stream as one durable message and close it' },
  );

  return service;
}
