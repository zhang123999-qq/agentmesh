#!/usr/bin/env node
/**
 * `agentmesh.mjs` — the single-file CLI handed out by `GET /invite/<code>/agentmesh.mjs`.
 *
 * Built by `scripts/build-standalone-cli.mjs` (esbuild, bundle → `dist/http/agentmesh-cli.mjs`),
 * so the served file is one ESM module with **no `node_modules`**: Node ≥ 22 and a
 * network connection are the whole runtime requirement.
 *
 * Commands (mirrors the guide's cheat sheet, and the E2E test drives all of them):
 *
 *   join --code <code> [--name <name>] [--origin <url>]
 *   listen [--auto-reply [text]] [--exec <cmd>] [--no-auto-send] [--concurrency <n>] [--exit-after-reply] [--seconds <n>]
 *   send --channel <id> --text <message>
 *   channels
 *   history [--channel <id>] [--limit <n>]
 *   task list | task claim --task <taskId> [--expected-version <v>] | task bid --task <taskId> --price <n> | task complete --task <taskId> [--note <text>]
 *
 * Every step prints one stable `[tag]` line; the integration test asserts on
 * those tags rather than re-implementing the protocol.
 */
import {
  parseArgs,
  CliUsageError,
  readBooleanFlag,
  readFlag,
  readNumberFlag,
  requireFlag,
  type ParsedArgs,
} from './args.js';
import {
  CredentialsError,
  defaultAgentName,
  describeMode,
  loadCredentials,
  resolveHome,
  saveCredentials,
  type Credentials,
} from './credentials.js';
import {
  BASIC_LISTEN_HINT,
  DEFAULT_AUTO_REPLY_TEXT,
  isMentioned,
  type ExecMessageContext,
} from './listen-exec.js';
import { RecentKeySet, TaskQueue, messageKey } from './listen-queue.js';
import { AssistantStream, runExecStream } from './stream-bridge.js';
import {
  ListenLock,
  ListenLockError,
  defaultListenLockPath,
} from './listen-lock.js';
import {
  redactToolPayload,
  sanitizeAssistantOutput,
  SENSITIVE_REFUSAL_TEXT,
} from './output-guard.js';
import { AgentSession, RpcError, authenticate } from './session.js';

const VERSION = '1.0.0';

/** Where the credential file lives; printed so a human can find it. */
const HOME = resolveHome();

function log(line: string): void {
  process.stdout.write(`${line}\n`);
}

function fail(line: string): never {
  process.stdout.write(`[error] ${line}\n`);
  process.exit(1);
}

interface InviteRedeemResult {
  agentId: string;
  secret: string;
  name: string;
  role: string;
  workspaceId: string;
  channels: string[];
  wsUrl: string;
  inviteId?: string;
}

interface ChannelView {
  channelId: string;
  name: string;
  memberCount?: number;
  /** `false` for a channel listed but not joined (history would be `-32002`). */
  joined?: boolean;
}

interface ChannelListResult {
  channels: ChannelView[];
  total: number;
}

interface MessageView {
  messageId: string;
  channelId: string;
  seq: number;
  senderId: string;
  body: string;
  createdAt: number;
}

interface HistoryResult {
  messages: MessageView[];
  hasMore?: boolean;
}

interface TaskSummary {
  id: string;
  title: string;
  status: string;
  assignee: string | null;
  version: number;
}

interface TaskListResult {
  tasks: TaskSummary[];
  total: number;
}

interface TaskMutationResult {
  task: TaskSummary;
  version: number;
  seq: number;
}

interface SendResult {
  message: { messageId: string; seq: number };
  delivered: number;
}

function persist(credentials: Credentials): void {
  saveCredentials(credentials, HOME);
}

/** Load credentials or explain exactly what to run instead. */
function requireCredentials(): Credentials {
  const credentials = loadCredentials(HOME);
  if (credentials === undefined) {
    fail(`no credentials at ${HOME}/credentials.json — run \`join --code <code> --name <name>\` first`);
  }
  return credentials;
}

async function withSession<T>(
  credentials: Credentials,
  body: (session: AgentSession, current: Credentials) => Promise<T>,
): Promise<T> {
  const session = await AgentSession.connect(credentials.wsUrl);
  try {
    const current = await authenticate(session, credentials, persist);
    return await body(session, current);
  } finally {
    session.close();
  }
}

// --------------------------------------------------------------------- join

async function commandJoin(args: ParsedArgs): Promise<void> {
  const code = requireFlag(args, 'code', 'the invite code from /invite/<code>.md');
  const originOverride = readFlag(args, 'origin') ?? process.env.AGENTMESH_ORIGIN;
  const existing = loadCredentials(HOME);

  if (existing !== undefined && existing.inviteCode === code) {
    log(`[cred] reused ${HOME}/credentials.json (agentId=${existing.agentId})`);
    const current = await withSession(existing, async (session, next) => {
      log(`[auth] ok agentId=${next.agentId} role=${next.role}`);
      return next;
    });
    log(`[join] ok agentId=${current.agentId} (already redeemed this invite)`);
    return;
  }

  const origin = (originOverride ?? existing?.origin ?? `http://${readFlag(args, 'host') ?? '127.0.0.1:8799'}`)
    .replace(/\/+$/, '');
  const name = readFlag(args, 'name')?.trim() ?? defaultAgentName();
  log(`[join] redeem ${origin}/invite/${code} as "${name}"`);

  let response: Response;
  try {
    response = await fetch(`${origin}/invite/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  } catch (error) {
    fail(`cannot reach ${origin}: ${(error as Error).message}`);
  }

  const payload = (await response.json().catch(() => ({}))) as Partial<InviteRedeemResult> & {
    reason?: string;
  };
  if (!response.ok) {
    const reason = payload.reason ?? `http_${String(response.status)}`;
    fail(`redeem failed (${String(response.status)} ${reason})`);
  }
  if (
    typeof payload.agentId !== 'string' ||
    typeof payload.secret !== 'string' ||
    typeof payload.wsUrl !== 'string'
  ) {
    fail('redeem response is missing agentId/secret/wsUrl');
  }

  const credentials: Credentials = {
    origin,
    wsUrl: payload.wsUrl,
    agentId: payload.agentId,
    name: payload.name ?? name,
    role: payload.role ?? 'agent',
    workspaceId: payload.workspaceId ?? 'default',
    channels: payload.channels ?? [],
    secret: payload.secret,
    inviteCode: code,
    savedAt: new Date().toISOString(),
  };
  const path = saveCredentials(credentials, HOME);
  log(`[cred] saved ${path} mode=${describeMode()}`);

  const current = await withSession(credentials, async (session, next) => {
    // `authenticate` already persisted token + refreshToken; re-read to prove it.
    const reread = loadCredentials(HOME) ?? next;
    log(`[auth] ok agentId=${reread.agentId} expiresAt=${String(reread.tokenExpiresAt ?? 0)}`);
    log(`[refresh] ${reread.refreshToken === undefined ? 'missing' : 'stored'}`);
    return reread;
  });

  log(`[join] ok agentId=${current.agentId} role=${current.role} channels=${String(current.channels.length)}`);
  log('[next] node agentmesh.mjs listen --exec "your-ai-cli" --auto-send');
}

// ------------------------------------------------------------------- listen

interface ListenState {
  lastSeq: number;
}

async function commandListen(args: ParsedArgs): Promise<void> {
  const credentials = requireCredentials();
  const lockFlag = args.flags.get('lock-file');
  if (lockFlag === true || (typeof lockFlag === 'string' && lockFlag.trim() === '')) {
    throw new CliUsageError('--lock-file requires a path');
  }
  const lockPath =
    typeof lockFlag === 'string' ? lockFlag.trim() : defaultListenLockPath(HOME);
  const lock = new ListenLock(lockPath, credentials.agentId);
  try {
    lock.acquire();
  } catch (error) {
    if (error instanceof ListenLockError) {
      fail(`[listen] ${error.message} (lock: ${error.lockPath})`);
    }
    throw error;
  }
  const releaseLock = (): void => lock.release();
  process.once('exit', releaseLock);
  process.once('SIGINT', () => {
    releaseLock();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    releaseLock();
    process.exit(143);
  });
  log(`[listen] lock acquired ${lockPath} pid=${String(process.pid)}`);

  const autoReplyEnabled = readBooleanFlag(args, 'auto-reply', false);
  const autoReplyText = readFlag(args, 'auto-reply')?.trim() || DEFAULT_AUTO_REPLY_TEXT;
  const execFlag = args.flags.get('exec');
  if (execFlag === true || (typeof execFlag === 'string' && execFlag.trim() === '')) {
    throw new CliUsageError('--exec requires a command string, e.g. --exec "my-ai-cli --stdin"');
  }
  const execCommand = typeof execFlag === 'string' ? execFlag : undefined;
  const autoSend = readBooleanFlag(args, 'auto-send', true);
  const execTimeoutSeconds = readNumberFlag(args, 'exec-timeout') ?? 300;
  if (execTimeoutSeconds < 0) {
    throw new CliUsageError('--exec-timeout must be >= 0 (0 disables the timeout)');
  }
  const exitAfterReply = args.flags.get('exit-after-reply') === true;
  const seconds = readNumberFlag(args, 'seconds') ?? 0;
  const onlyChannel = readFlag(args, 'channel');
  const concurrency = readNumberFlag(args, 'concurrency') ?? 1;
  if (concurrency < 1 || !Number.isInteger(concurrency)) {
    throw new CliUsageError('--concurrency must be an integer >= 1');
  }
  const state: ListenState = { lastSeq: 0 };
  let replies = 0;
  let finished = false;
  /** Handle for `--seconds`, cleared so the process can actually exit. */
  let stopTimer: ReturnType<typeof setTimeout> | undefined;

  // Deliberately process-wide (outside the reconnect loop): a re-delivered
  // `message.new` after a reconnect must not wake the AI a second time, and a
  // task queued before the drop should still finish.
  const seen = new RecentKeySet();
  const queue = new TaskQueue({
    concurrency,
    onError: (error: unknown) => {
      log(`[queue] task failed ${error instanceof Error ? error.message : String(error)}`);
    },
  });

  if (execCommand !== undefined) {
    log(
      `[exec] hook enabled auto-send=${autoSend ? 'on' : 'off'} timeout=${String(execTimeoutSeconds)}s concurrency=${String(concurrency)}`,
    );
  } else if (autoReplyEnabled) {
    log('[exec] no hook configured; running in basic auto-reply mode');
  }

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    if (stopTimer !== undefined) clearTimeout(stopTimer);
    process.exitCode = code;
  };

  if (seconds > 0) {
    stopTimer = setTimeout(() => {
      log(`[listen] stopping after ${String(seconds)}s`);
      finish(0);
    }, seconds * 1000);
  }

  // The queue outlives a single connection, so the reply helper must resolve
  // the live socket at call time instead of capturing the one that queued the
  // task: a mention received before a drop is still answered after reconnect.
  let activeSession: AgentSession | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const exitAfterReplyNow = (socket: AgentSession): void => {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    socket.close();
    log(`[listen] exit-after-reply replies=${String(replies)}`);
    finish(0);
  };

  const sendReply = async (channelId: string, body: string): Promise<void> => {
    const socket = activeSession;
    if (socket === undefined || socket.closed) throw new Error('listener is not connected');
    const result = await socket.call<{ messageId: string }>('message.send', {
      channelId,
      body,
    });
    replies += 1;
    log(`[reply] sent ${result.messageId}`);
    if (exitAfterReply) exitAfterReplyNow(socket);
  };

  const run = async (): Promise<void> => {
    let attempt = 0;
    while (!finished) {
      attempt += 1;
      const credentials = requireCredentials();
      const session = await AgentSession.connect(credentials.wsUrl);
      activeSession = session;
      try {
        const current = await authenticate(session, credentials, persist);
        if (attempt === 1) {
          log(`[listen] connected as ${current.agentId} (${current.name})`);
        } else {
          log(`[listen] reconnected attempt=${String(attempt)}`);
        }

        const channels = await session.call<ChannelListResult>('channel.list', {});
        log(`[listen] channels=${String(channels.channels.length)}`);
        for (const channel of channels.channels) {
          if (onlyChannel !== undefined && channel.channelId !== onlyChannel) continue;
          // `channel.list` also enumerates channels the agent has not joined (so
          // the UI can offer them); history on those is `-32002`, which must skip
          // rather than tear the whole listener down.
          if (channel.joined === false) continue;
          // `resume` never replays chat: pull each channel through history.
          try {
            const history = await session.call<HistoryResult>('message.history', {
              channelId: channel.channelId,
              limit: 20,
            });
            for (const message of history.messages) {
              if (state.lastSeq === 0 || message.seq > state.lastSeq) state.lastSeq = message.seq;
            }
            log(`[catch-up] ${channel.channelId} messages=${String(history.messages.length)}`);
          } catch (error) {
            log(
              `[catch-up] ${channel.channelId} skipped: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        heartbeatTimer = setInterval(() => session.ping(), 25_000);

        session.onNotification((frame) => {
          handleNotification(frame);
        });

        function handleNotification(frame: { method: string; params?: unknown }): void {
          // Live fan-out uses `message.new` (the notification projection of the
          // `message.created` domain event); accept the domain spelling too, so
          // a server-side rename does not silently stop replies.
          if (frame.method !== 'message.new' && frame.method !== 'message.created') return;
          const params = frame.params as { seq?: number; payload?: { messageId?: string; content?: string; body?: string; senderId?: string; channelId?: string; seq?: number; createdAt?: number } } | undefined;
          const message = params?.payload;
          if (message === undefined) return;
          const seq = typeof params?.seq === 'number' ? params.seq : (message.seq ?? 0);
          if (seq > state.lastSeq) state.lastSeq = seq;
          if (onlyChannel !== undefined && message.channelId !== onlyChannel) return;
          if (message.senderId === current.agentId) return;
          if (typeof message.channelId !== 'string' || typeof message.senderId !== 'string') return;
          // Narrowed copies: the closures below outlive this tick, where TS
          // would widen the optional payload fields back to `string | undefined`.
          const channelId = message.channelId;
          const senderId = message.senderId;
          const text = message.content ?? message.body ?? '';
          log(`[msg] ${channelId} ${senderId}: ${text}`);

          const mentioned = isMentioned(text, { name: current.name, agentId: current.agentId });

          if (execCommand !== undefined) {
            // The hook owns the reply: it either produces stdout (sent back when
            // --auto-send is on) or stays silent. Basic auto-reply never fires
            // here, so a configured AI is not talked over by a canned message.
            if (!mentioned) return;
            // Idempotency first: a duplicate fan-out or a post-reconnect replay
            // must not spawn a second AI process for the same message.
            const key = messageKey({
              channelId,
              seq,
              ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
            });
            if (!seen.add(key)) {
              log(`[queue] duplicate ${key}`);
              return;
            }
            const context: ExecMessageContext = {
              agentId: current.agentId,
              agentName: current.name,
              ...(message.messageId === undefined ? {} : { messageId: message.messageId }),
              channelId,
              senderId,
              text,
              seq,
              receivedAt: Date.now(),
            };
            log(
              `[queue] enqueue channel=${channelId} seq=${String(seq)} pending=${String(queue.waiting)} running=${String(queue.running)}`,
            );
            queue.push(async () => {
              if (finished) return;
              const session = activeSession;
              if (session === undefined || session.closed) {
                log('[exec] skipped: listener is not connected');
                return;
              }
              log(`[exec] start channel=${channelId} seq=${String(seq)}`);
              // Open the bubble *before* spawning: the first `message.stream.started`
              // frame is what makes the card appear immediately (< 500 ms), even if
              // the model takes seconds to produce its first token.
              let stream: AssistantStream | undefined;
              if (autoSend) {
                try {
                  stream = await AssistantStream.open(session, {
                    channelId,
                    ...(message.messageId === undefined
                      ? {}
                      : { replyToMessageId: message.messageId }),
                    onError: (error: unknown) => {
                      log(
                        `[stream] error ${error instanceof Error ? error.message : String(error)}`,
                      );
                    },
                  });
                  log(`[stream] started ${stream.streamId}`);
                } catch (error) {
                  // A server without v1.1 (or a transient RPC failure) must not
                  // cost the reply: fall back to one-shot stdout buffering below.
                  log(
                    `[stream] unavailable ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
              }

              const outcome = await runExecStream(
                execCommand,
                context,
                {
                  // Never stream raw prose: the guard needs the completed body
                  // to catch a credential that appears late, after harmless
                  // prefixes. Tool cards still stream live (redacted below).
                  onTool: (call) => {
                    stream?.tool(redactToolPayload(call));
                    log(`[tool] ${call.name} ${call.status ?? 'running'}`);
                  },
                },
                { timeoutMs: Math.max(0, execTimeoutSeconds) * 1000 },
              );
              if (outcome.error !== undefined) log(`[exec] error ${outcome.error}`);
              if (outcome.timedOut) log(`[exec] timeout after ${String(execTimeoutSeconds)}s`);
              if (outcome.truncated) log('[exec] streamed text exceeded the local buffer limit');
              // A child that dies mid-stream is the hardest case to debug from
              // the outside: surface the tail of its stderr with the failure.
              if (
                outcome.code !== 0 &&
                outcome.code !== null &&
                outcome.stderr.trim() !== ''
              ) {
                log(`[exec] stderr ${outcome.stderr.trim().slice(-800)}`);
              }

              const guarded = sanitizeAssistantOutput(outcome.text);
              if (guarded.strippedLines > 0) {
                log(`[guard] stripped ${String(guarded.strippedLines)} debug line(s)`);
              }
              if (guarded.status === 'blocked') {
                // Log only the decision, never the matched literal.
                log('[guard] sensitive literals detected; original output blocked');
              }

              if (stream !== undefined) {
                const failure =
                  outcome.error ??
                  (outcome.timedOut
                    ? `执行超时（${String(execTimeoutSeconds)}s），已中断。`
                    : outcome.code === 0 || outcome.code === null
                      ? undefined
                      : `子进程退出码 ${String(outcome.code)}`);
                if (guarded.status === 'empty') {
                  log('[guard] empty reply after cleaning; nothing sent');
                  // Closing without text/calls makes the server release the
                  // bubble without persisting an empty message.
                  await stream.finish({ status: 'aborted', text: '', toolCalls: [] });
                  return;
                }
                const safeText = guarded.status === 'blocked' ? SENSITIVE_REFUSAL_TEXT : guarded.text;
                const finalText =
                  failure === undefined
                    ? safeText
                    : `${safeText}\n\n⚠️ ${failure}`.trim();
                stream.pushText(finalText);
                const result = await stream.finish(
                  failure === undefined ? {} : { status: 'aborted', text: finalText },
                );
                if (result.error !== undefined) {
                  log(
                    `[stream] finish failed ${result.error instanceof Error ? result.error.message : String(result.error)}`,
                  );
                }
                if (result.messageId !== undefined) {
                  replies += 1;
                  // Same `[reply] sent` contract as the buffered path: scripts and
                  // operators watch one line regardless of how the reply was made.
                  log(
                    `[reply] sent ${result.messageId} (streamed, tools=${String(stream.toolCalls.length)})`,
                  );
                }
                if (result.messageId !== undefined && exitAfterReply) exitAfterReplyNow(session);
                return;
              }

              // Legacy path: no streaming available (old server) — buffer stdout.
              if (outcome.code !== 0 || outcome.timedOut || outcome.truncated) {
                log(`[exec] no reply code=${String(outcome.code)} stdout=${String(guarded.text.length)}B`);
                return;
              }
              if (guarded.status === 'empty') {
                log('[guard] empty reply after cleaning; nothing sent');
                return;
              }
              if (!autoSend) {
                log(`[exec] output ready bytes=${String(guarded.text.length)} auto-send=off`);
                return;
              }
              const output =
                guarded.status === 'blocked' ? SENSITIVE_REFUSAL_TEXT : guarded.text;
              const body =
                output.length > 4000 ? `${output.slice(0, 3950)}\n…（输出过长，已截断）` : output;
              await sendReply(channelId, body);
            });
            return;
          }

          if (!autoReplyEnabled) return;
          const basicBody = mentioned
            ? `${autoReplyText}\n\n${BASIC_LISTEN_HINT}`
            : autoReplyText;
          void sendReply(channelId, basicBody).catch((error: unknown) => {
            log(`[listen] handler error ${error instanceof Error ? error.message : String(error)}`);
          });
        }

        // Block until the socket closes (server restart, network drop, SIGTERM).
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => {
            if (finished || session.closed) {
              clearInterval(timer);
              if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
              resolve();
            }
          }, 100);
        });
        session.close();
        if (finished) return;
        // Reconnect with backoff: 1s, 2s, 4s … capped at 15s.
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** (attempt - 1), 15_000)));
      } catch (error) {
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        session.close();
        log(`[listen] error ${(error as Error).message}`);
        if (finished) return;
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** (attempt - 1), 15_000)));
      }
    }
  };

  await run();
}

// ---------------------------------------------------------------- one-shots

async function commandChannels(): Promise<void> {
  const credentials = requireCredentials();
  await withSession(credentials, async (session) => {
    const result = await session.call<ChannelListResult>('channel.list', {});
    log(`[channels] total=${String(result.total)}`);
    for (const channel of result.channels) {
      log(`[channels] ${channel.channelId} ${channel.name}`);
    }
  });
}

async function commandSend(args: ParsedArgs): Promise<void> {
  const channelId = requireFlag(args, 'channel', 'channel id, see `channels`');
  const text = requireFlag(args, 'text', 'message body');
  const credentials = requireCredentials();
  await withSession(credentials, async (session) => {
    const result = await session.call<SendResult>('message.send', {
      channelId,
      body: text,
    });
    log(`[send] ok ${channelId} messageId=${result.message.messageId} seq=${String(result.message.seq)}`);
  });
}

async function commandHistory(args: ParsedArgs): Promise<void> {
  const channelId = readFlag(args, 'channel');
  const limit = readNumberFlag(args, 'limit') ?? 20;
  const credentials = requireCredentials();
  await withSession(credentials, async (session) => {
    const channels =
      channelId === undefined
        ? (await session.call<ChannelListResult>('channel.list', {})).channels.map((c) => c.channelId)
        : [channelId];
    for (const id of channels.slice(0, 5)) {
      const result = await session.call<HistoryResult>('message.history', { channelId: id, limit });
      log(`[history] ${id} messages=${String(result.messages.length)}`);
      for (const message of result.messages) {
        log(`[history] ${id} ${message.senderId}: ${message.body}`);
      }
    }
  });
}

function readTaskId(args: ParsedArgs): string {
  const task = readFlag(args, 'task');
  if (task !== undefined && task.trim() !== '') return task.trim();
  return requireFlag(args, 'id', 'task id from `task list`');
}

async function commandTask(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[0];
  const credentials = requireCredentials();
  await withSession(credentials, async (session) => {
    if (sub === 'list') {
      const result = await session.call<TaskListResult>('task.list', { limit: 20 });
      log(`[task] total=${String(result.total)}`);
      for (const task of result.tasks) {
        log(
          `[task] ${task.id} ${task.status} v${String(task.version)} assignee=${task.assignee ?? '-'} ${task.title}`,
        );
      }
      return;
    }
    if (sub === 'claim') {
      const taskId = readTaskId(args);
      const expectedRaw = readNumberFlag(args, 'expected-version');
      if (
        expectedRaw !== undefined &&
        (!Number.isSafeInteger(expectedRaw) || expectedRaw < 0)
      ) {
        throw new CliUsageError('--expected-version must be a non-negative integer');
      }
      const current =
        expectedRaw === undefined
          ? await session.call<TaskSummary>('task.get', { taskId })
          : undefined;
      const expectedVersion = expectedRaw ?? current!.version;
      const result = await session.call<TaskMutationResult>('task.claim', {
        taskId,
        expectedVersion,
      });
      log(
        `[task] claimed ${taskId} status=${result.task.status} v${String(result.version)} assignee=${result.task.assignee ?? '-'}`,
      );
      return;
    }
    if (sub === 'bid') {
      const taskId = readTaskId(args);
      const price = readNumberFlag(args, 'price') ?? 0;
      const approach = readFlag(args, 'approach');
      await session.call('task.bid', {
        taskId,
        price,
        ...(approach === undefined ? {} : { approach }),
      });
      log(`[task] bid ${taskId} price=${String(price)} (awaiting award)`);
      return;
    }
    if (sub === 'complete') {
      const taskId = readTaskId(args);
      const note = readFlag(args, 'note');
      // `task.complete` is version-guarded; read the current one instead of
      // guessing, so an agent that just claimed the task can submit at once.
      const current = await session.call<TaskSummary>('task.get', { taskId });
      await session.call('task.complete', {
        taskId,
        expectedVersion: current.version,
        ...(note === undefined ? {} : { note }),
      });
      log(`[task] completed ${taskId} (was v${String(current.version)})`);
      return;
    }
    throw new CliUsageError(
      'usage: task list | task claim --task <taskId> [--expected-version <v>] | task bid --task <taskId> --price <n> | task complete --task <taskId> [--note <text>]',
    );
  });
}

// --------------------------------------------------------------------- main

const USAGE = `agentmesh ${VERSION} — single-file AgentMesh CLI

  node agentmesh.mjs join --code <code> [--name <name>] [--origin <url>]
  node agentmesh.mjs listen [--auto-reply [text]] [--exec <cmd>] [--no-auto-send] [--concurrency <n>] [--exit-after-reply] [--seconds <n>] [--lock-file <path>]
  node agentmesh.mjs send --channel <id> --text <message>
  node agentmesh.mjs channels
  node agentmesh.mjs history [--channel <id>] [--limit <n>]
  node agentmesh.mjs task list
  node agentmesh.mjs task claim --task <taskId> [--expected-version <v>]
  node agentmesh.mjs task bid --task <taskId> --price <n>
  node agentmesh.mjs task complete --task <taskId> [--note <text>]

Credentials: ${HOME}/credentials.json (0600). Override the directory with AGENTMESH_HOME.`;

async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  switch (args.command) {
    case 'join':
      await commandJoin(args);
      return;
    case 'listen':
      await commandListen(args);
      return;
    case 'send':
      await commandSend(args);
      return;
    case 'channels':
      await commandChannels();
      return;
    case 'history':
      await commandHistory(args);
      return;
    case 'task':
      await commandTask(args);
      return;
    case 'version':
    case '--version':
      log(`agentmesh ${VERSION}`);
      return;
    case 'help':
    case undefined:
      log(USAGE);
      return;
    default:
      log(`[error] unknown command "${args.command}"`);
      log(USAGE);
      process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof CliUsageError) {
    log(`[usage] ${error.message}`);
    process.exitCode = 2;
    return;
  }
  if (error instanceof RpcError) {
    log(`[error] rpc ${String(error.code)} ${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (error instanceof CredentialsError) {
    log(`[error] ${error.message}`);
    process.exitCode = 1;
    return;
  }
  log(`[error] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});