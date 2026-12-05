/**
 * `listen --exec` streaming bridge.
 *
 * The external AI CLI is the producer; this module turns its stdout into the
 * event stream `message.stream.*` expects. Two producer shapes are supported
 * without asking anyone to rewrite their tool:
 *
 * 1. **JSONL** — one JSON object per line. Several dialects are recognised
 *    (our own `{type:'tool_start'|'tool_end'|'text'}`, Anthropic's
 *    `content_block_delta` / `tool_use` / `tool_result`, and OpenAI-ish
 *    `{type:'text', text}`), because "the agent CLI you already run" is the
 *    whole point of `--exec`.
 * 2. **Plain text** — every non-JSON line is assistant prose. A script that
 *    just `console.log`s its answer streams with zero changes.
 *
 * Text is coalesced into 60 ms windows before it is sent: a model that emits
 * one token per line would otherwise cost one WebSocket frame (and one React
 * render) per token. Tool events bypass the window — a step appearing 60 ms
 * late feels broken, and they are rare.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { buildExecEnv, buildExecPayload, type ExecMessageContext } from './listen-exec.js';

/**
 * Wire shape of one tool step.
 *
 * Declared locally on purpose: the standalone CLI is bundled into a single file
 * that must keep zero runtime dependencies, so importing `@agentmesh/protocol`
 * (and its zod) here would inflate the 33 KB script to ~800 KB.
 */
export interface ToolCallParam {
  readonly id: string;
  readonly name: string;
  readonly title?: string;
  readonly status?: 'running' | 'success' | 'error' | 'aborted';
  readonly input?: unknown;
  readonly output?: unknown;
  readonly startedAt?: number;
  readonly finishedAt?: number;
}

/** Tool `input`/`output` cap applied before anything leaves this process. */
export const CLI_TOOL_IO_LIMIT = 2000;

const ELLIPSIS = '…';

/** JSON-stringify + truncate an arbitrary tool payload (mirrors the server). */
export function normalizeToolIo(value: unknown, maxChars = CLI_TOOL_IO_LIMIT): string | undefined {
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

/** Text sent to the UI on one flush. */
export interface ExecTextBatch {
  readonly text: string;
}

export interface ExecStreamHandlers {
  /** Coalesced assistant text (already >= 1 character). */
  readonly onText?: (batch: ExecTextBatch) => void;
  /** A tool step started or finished; `id` is stable across both frames. */
  readonly onTool?: (call: ToolCallParam) => void;
}

export interface ExecStreamOptions {
  readonly timeoutMs?: number;
  /** Hard cap on streamed text (~2× the server body cap by default). */
  readonly maxTextBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly throttleMs?: number;
  /** Injected for tests; defaults to `spawn` with a shell. */
  readonly spawn?: typeof spawn;
}

export interface ExecStreamOutcome {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  /** Bytes of assistant text streamed to the caller. */
  readonly textBytes: number;
  /** Full assistant text (bounded by `maxTextBytes`), for the legacy path. */
  readonly text: string;
  readonly stderr: string;
  readonly error?: string;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function readText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  const record = asRecord(value);
  if (record === undefined) return undefined;
  for (const key of ['text', 'content', 'delta', 'value']) {
    const inner = record[key];
    if (typeof inner === 'string') return inner;
  }
  return undefined;
}

function readId(record: JsonRecord): string | undefined {
  for (const key of ['id', 'tool_use_id', 'toolUseId', 'tool_call_id', 'callId']) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

function readName(record: JsonRecord): string | undefined {
  for (const key of ['name', 'tool', 'tool_name', 'toolName']) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** Normalise `status` / `is_error` / `error` into the wire enum. */
function readToolStatus(record: JsonRecord, fallback: ToolCallParam['status']): ToolCallParam['status'] {
  const raw = record.status;
  if (raw === 'running' || raw === 'success' || raw === 'error' || raw === 'aborted') return raw;
  if (record.is_error === true || record.isError === true || record.error !== undefined) return 'error';
  if (raw === 'failed' || raw === 'failure') return 'error';
  if (raw === 'ok' || raw === 'completed' || raw === 'done') return 'success';
  return fallback;
}

function readTimestamp(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parse one JSON line into zero or more stream events.
 *
 * Returns `undefined` when the line is valid JSON but not a shape this bridge
 * understands (e.g. a keep-alive `{"type":"ping"}`) — the caller must not treat
 * that as assistant prose.
 */
export function parseExecJsonLine(
  line: string,
  now: () => number = Date.now,
): ToolCallParam[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  if (record === undefined) return undefined;
  const type = typeof record.type === 'string' ? record.type : undefined;
  if (type === undefined) return undefined;

  switch (type) {
    case 'tool_start':
    case 'tool_use': {
      const name = readName(record) ?? 'tool';
      const id = readId(record) ?? `tool_${String(now())}_${name}`;
      return [
        {
          id,
          name,
          status: 'running',
          startedAt: readTimestamp(record, 'startedAt') ?? now(),
          ...(typeof record.title === 'string' ? { title: record.title } : {}),
          ...(record.input === undefined && record.arguments === undefined
            ? {}
            : { input: normalizeToolIo(record.input ?? record.arguments, CLI_TOOL_IO_LIMIT) }),
        },
      ];
    }
    case 'tool_end':
    case 'tool_result': {
      const name = readName(record) ?? 'tool';
      const id = readId(record) ?? `tool_${String(now())}_${name}`;
      const output = record.output ?? record.content ?? record.result;
      return [
        {
          id,
          name,
          status: readToolStatus(record, 'success'),
          finishedAt: readTimestamp(record, 'finishedAt') ?? now(),
          ...(output === undefined ? {} : { output: normalizeToolIo(output, CLI_TOOL_IO_LIMIT) }),
        },
      ];
    }
    default:
      return undefined;
  }
}

/** Text payload of one JSON line, when the shape carries assistant prose. */
export function parseExecTextLine(line: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  if (record === undefined) return undefined;
  const type = record.type;
  if (type === 'text' || type === 'text_delta' || type === 'content_block_delta') {
    return readText(record.delta ?? record) ?? readText(record);
  }
  if (type === 'message_delta') {
    const delta = asRecord(record.delta);
    return delta === undefined ? undefined : readText(delta);
  }
  return undefined;
}

export interface CoalescerOptions {
  readonly windowMs?: number;
  readonly flush: (text: string) => void;
  readonly now?: () => number;
  /** Injectable timer hooks so tests need no real waiting. */
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

/**
 * Text coalescer: accumulate deltas, flush at most once per window.
 *
 * `flushNow()` is used before tool frames and at `finish`, so no character is
 * ever left behind by a pending timer.
 */
export class TextCoalescer {
  readonly #windowMs: number;
  readonly #flush: (text: string) => void;
  readonly #setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  #buffer = '';
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: CoalescerOptions) {
    this.#windowMs = Math.max(0, options.windowMs ?? 60);
    this.#flush = options.flush;
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  }

  push(text: string): void {
    if (text === '') return;
    this.#buffer += text;
    if (this.#windowMs === 0) {
      this.flushNow();
      return;
    }
    this.#timer ??= this.#setTimer(() => {
      this.#timer = undefined;
      this.flushNow();
    }, this.#windowMs);
  }

  flushNow(): string {
    if (this.#timer !== undefined) {
      this.#clearTimer(this.#timer);
      this.#timer = undefined;
    }
    const text = this.#buffer;
    this.#buffer = '';
    if (text !== '') this.#flush(text);
    return text;
  }

  dispose(): void {
    if (this.#timer !== undefined) {
      this.#clearTimer(this.#timer);
      this.#timer = undefined;
    }
    this.#buffer = '';
  }
}

/**
 * Spawn the external CLI and stream its stdout line by line.
 *
 * Resolves (never rejects for a non-zero exit) with the exit facts; the caller
 * owns the `message.stream.finish` handshake, so a failed child still closes
 * the bubble explicitly.
 */
export function runExecStream(
  command: string,
  context: ExecMessageContext,
  handlers: ExecStreamHandlers = {},
  options: ExecStreamOptions = {},
): Promise<ExecStreamOutcome> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const maxTextBytes = options.maxTextBytes ?? 128 * 1024;
  const spawnImpl = options.spawn ?? spawn;

  return new Promise<ExecStreamOutcome>((resolve) => {
    let settled = false;
    let timedOut = false;
    let truncated = false;
    let textBytes = 0;
    let fullText = '';
    let stderr = '';
    let error: string | undefined;

    const coalescer = new TextCoalescer({
      ...(options.throttleMs === undefined ? {} : { windowMs: options.throttleMs }),
      flush: (text) => {
        if (textBytes >= maxTextBytes) {
          truncated = true;
          return;
        }
        textBytes += Buffer.byteLength(text, 'utf8');
        if (fullText.length < maxTextBytes) fullText += text;
        handlers.onText?.({ text });
      },
    });

    const child = spawnImpl(command, {
      shell: true,
      env: buildExecEnv(context, options.env),
      stdio: ['pipe', 'pipe', 'pipe'] as const,
      windowsHide: true,
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs)
        : undefined;

    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      coalescer.flushNow();
      coalescer.dispose();
      resolve({
        code,
        timedOut,
        truncated,
        textBytes,
        text: fullText,
        stderr,
        ...(error === undefined ? {} : { error }),
      });
    };

    child.on('error', (err) => {
      error = err.message;
      settle(null);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length >= 64 * 1024) return;
      stderr += chunk.toString('utf8');
    });

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    // `readline` gives one line at a time, so the very first token reaches the
    // socket while the model is still thinking — the whole point of the bridge.
    lines.on('line', (line) => {
      const toolEvents = parseExecJsonLine(line);
      if (toolEvents !== undefined) {
        for (const call of toolEvents) {
          // Tool steps carry their own timestamps and must not be reordered
          // behind buffered text: flush, then emit.
          coalescer.flushNow();
          handlers.onTool?.(call);
        }
        return;
      }
      const text = parseExecTextLine(line);
      if (text !== undefined) {
        coalescer.push(text);
        return;
      }
      if (line.trim() === '') return;
      let looksJson = true;
      try {
        JSON.parse(line);
      } catch {
        looksJson = false;
      }
      if (looksJson) return; // unknown JSON event: ignore, not prose
      coalescer.push(`${line}\n`);
    });

    child.on('close', (code) => {
      settle(code);
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(buildExecPayload(context));
  });
}

// ---------------------------------------------------------------------------
// RPC-side streaming session
// ---------------------------------------------------------------------------

/** Minimal RPC surface an `AssistantStream` needs (AgentSession satisfies it). */
export interface StreamRpc {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface OpenStreamOptions {
  readonly channelId: string;
  readonly replyToMessageId?: string;
  readonly throttleMs?: number;
  readonly onError?: (error: unknown) => void;
}

export interface FinishStreamOptions {
  readonly status?: 'completed' | 'aborted';
  /** Overrides the accumulated text (e.g. a normalised final answer). */
  readonly text?: string;
  readonly toolCalls?: readonly ToolCallParam[];
}

export interface FinishStreamResult {
  readonly messageId?: string;
  readonly aborted: boolean;
  readonly error?: unknown;
}

/**
 * One live reply, driven by the CLI.
 *
 * All frames are serialised through `#chain`: `message.stream.delta` order must
 * match the order the model produced it in, and `finish` must never overtake a
 * pending coalesced text frame. RPC failures are reported, not thrown — losing
 * the socket mid-reply is normal, and the server's disconnect hook already
 * persisted whatever it had.
 */
export class AssistantStream {
  readonly #rpc: StreamRpc;
  readonly #channelId: string;
  readonly #streamId: string;
  readonly #coalescer: TextCoalescer;
  readonly #tools = new Map<string, ToolCallParam>();
  readonly #onError?: (error: unknown) => void;
  #text = '';
  #chain: Promise<void> = Promise.resolve();
  #finished = false;

  private constructor(
    rpc: StreamRpc,
    channelId: string,
    streamId: string,
    options: { throttleMs?: number; onError?: (error: unknown) => void },
  ) {
    this.#rpc = rpc;
    this.#channelId = channelId;
    this.#streamId = streamId;
    if (options.onError !== undefined) this.#onError = options.onError;
    this.#coalescer = new TextCoalescer({
      ...(options.throttleMs === undefined ? {} : { windowMs: options.throttleMs }),
      flush: (text) => {
        this.#enqueue('message.stream.delta', { textDelta: text });
      },
    });
  }

  static async open(rpc: StreamRpc, options: OpenStreamOptions): Promise<AssistantStream> {
    const started = await rpc.call<{ streamId: string }>('message.stream.start', {
      channelId: options.channelId,
      ...(options.replyToMessageId === undefined
        ? {}
        : { replyToMessageId: options.replyToMessageId }),
    });
    return new AssistantStream(rpc, options.channelId, started.streamId, {
      ...(options.throttleMs === undefined ? {} : { throttleMs: options.throttleMs }),
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    });
  }

  get streamId(): string {
    return this.#streamId;
  }

  /** Everything the model has said so far (including not-yet-flushed text). */
  get text(): string {
    return this.#text;
  }

  get toolCalls(): ToolCallParam[] {
    return [...this.#tools.values()];
  }

  pushText(delta: string): void {
    if (this.#finished || delta === '') return;
    this.#text += delta;
    this.#coalescer.push(delta);
  }

  tool(call: ToolCallParam): void {
    if (this.#finished) return;
    const previous = this.#tools.get(call.id);
    // `tool_end` lines often omit the name (it lives on `tool_start`); keep the
    // one we already know instead of degrading the card to "tool".
    const name = call.name === 'tool' && previous !== undefined ? previous.name : call.name;
    const merged: ToolCallParam = {
      ...previous,
      ...call,
      name,
      status: call.status ?? previous?.status ?? 'running',
      startedAt: call.startedAt ?? previous?.startedAt ?? Date.now(),
    };
    this.#tools.set(call.id, merged);
    this.#coalescer.flushNow();
    this.#enqueue('message.stream.delta', { toolCall: merged });
  }

  /** Flush, close the stream, and persist exactly one message. */
  async finish(options: FinishStreamOptions = {}): Promise<FinishStreamResult> {
    if (this.#finished) return { aborted: true };
    this.#finished = true;
    this.#coalescer.flushNow();
    this.#coalescer.dispose();
    const text = (options.text ?? this.#text).trimEnd();
    const toolCalls = options.toolCalls ?? [...this.#tools.values()];
    const status = options.status ?? 'completed';
    // Nothing to persist (the child printed nothing): close the bubble as
    // aborted instead of leaving an empty message on the server.
    if (status === 'completed' && text === '' && toolCalls.length === 0) {
      await this.#chain;
      return this.#finishRemote('aborted', '', []);
    }
    await this.#chain;
    return this.#finishRemote(status, text, toolCalls);
  }

  async #finishRemote(
    status: 'completed' | 'aborted',
    text: string,
    toolCalls: readonly ToolCallParam[],
  ): Promise<FinishStreamResult> {
    try {
      const result = await this.#rpc.call<{ messageId?: string }>('message.stream.finish', {
        channelId: this.#channelId,
        streamId: this.#streamId,
        text,
        toolCalls,
        status,
      });
      return {
        aborted: status === 'aborted',
        ...(typeof result.messageId === 'string' ? { messageId: result.messageId } : {}),
      };
    } catch (error) {
      this.#onError?.(error);
      return { aborted: status === 'aborted', error };
    }
  }

  #enqueue(method: string, params: unknown): void {
    this.#chain = this.#chain.then(async () => {
      try {
        await this.#rpc.call(method, { channelId: this.#channelId, streamId: this.#streamId, ...(params as object) });
      } catch (error) {
        this.#onError?.(error);
      }
    });
  }
}

