/**
 * `listen --exec` support.
 *
 * Kept in its own module so the mention matcher, the environment contract and
 * the child-process runner can be unit-tested without booting a WebSocket.
 * Every value the child needs is passed explicitly: the command string is
 * operator-supplied, while message data travels through env vars + stdin JSON
 * (never string interpolation).
 */
import { spawn } from 'node:child_process';

/** Shown when `--auto-reply` is on but no `--exec` hook is configured. */
export const BASIC_LISTEN_HINT =
  '当前处于基础在线监听模式，如需执行复杂研发任务请挂载 --exec 代理钩子。';

/** Used when `--auto-reply` is passed without a custom text. */
export const DEFAULT_AUTO_REPLY_TEXT = '在线，已收到消息。';

export interface ExecMessageContext {
  readonly agentId: string;
  readonly agentName: string;
  readonly messageId?: string;
  readonly channelId: string;
  readonly senderId: string;
  readonly text: string;
  readonly seq: number;
  readonly receivedAt: number;
}

export interface ExecHookResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly error?: string;
}

export interface ExecHookOptions {
  /** Wall-clock cap; 0 disables it. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Refuse to buffer more than this per stream. Default 1 MiB. */
  readonly maxOutputBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `@` must not be glued to an email local part: a letter, digit or one of
 * `._%+-` straight before it means the text is an address such as
 * `foo@bar.com`, not a mention. Anything else — line start, whitespace, ASCII
 * or CJK punctuation, even a Chinese character (`请@QwenPaw-Coder 看一下`) — is
 * treated as the start of a mention.
 */
const MENTION_PREFIX = String.raw`(^|[^A-Za-z0-9._%+-])`;

/**
 * A mention ends as soon as the name is followed by anything that is not an
 * ASCII word character or a hyphen. That keeps `@QwenPaw` from matching inside
 * `@QwenPaw-Coder`, while allowing CJK text to follow immediately, which is the
 * normal way Chinese is typed: `@QwenPaw-Coder看一下`.
 */
const MENTION_SUFFIX = String.raw`(?![A-Za-z0-9_-])`;

/**
 * True when `text` mentions `@name` or `@agentId`.
 *
 * Boundaries matter: `@QwenPaw` must not match `@QwenPaw-Coder`, an email like
 * `foo@bar.com` must not match an agent called `bar`, and `@QwenPaw-Coder2`
 * must not match `QwenPaw-Coder`.
 */
export function isMentioned(text: string, identity: { name: string; agentId: string }): boolean {
  return [identity.name, identity.agentId].some((candidate) => {
    const name = candidate.trim();
    if (name === '') return false;
    const pattern = new RegExp(`${MENTION_PREFIX}@${escapeRegExp(name)}${MENTION_SUFFIX}`, 'i');
    return pattern.test(text);
  });
}

/** Environment contract handed to the external AI CLI. */
export function buildExecEnv(
  context: ExecMessageContext,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    AGENTMESH_AGENT_ID: context.agentId,
    AGENTMESH_AGENT_NAME: context.agentName,
    AGENTMESH_CHANNEL_ID: context.channelId,
    AGENTMESH_SENDER: context.senderId,
    AGENTMESH_MESSAGE_TEXT: context.text,
    AGENTMESH_MESSAGE_SEQ: String(context.seq),
    ...(context.messageId === undefined ? {} : { AGENTMESH_MESSAGE_ID: context.messageId }),
  };
}

/** stdin contract: one JSON object followed by a newline. */
export function buildExecPayload(context: ExecMessageContext): string {
  return `${JSON.stringify(context)}\n`;
}

/**
 * Runs the external command with the message context and captures its output.
 * Never throws for a non-zero exit: the caller decides whether to send.
 */
export function runExecHook(
  command: string,
  context: ExecMessageContext,
  options: ExecHookOptions = {},
): Promise<ExecHookResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const maxOutputBytes = options.maxOutputBytes ?? 1_024 * 1_024;

  return new Promise<ExecHookResult>((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let truncated = false;

    const child = spawn(command, {
      shell: true,
      env: buildExecEnv(context, options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs)
        : undefined;

    const settle = (result: ExecHookResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };

    child.on('error', (error) => {
      settle({
        code: null,
        stdout,
        stderr,
        timedOut,
        truncated,
        error: error.message,
      });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxOutputBytes) {
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      settle({ code, stdout, stderr, timedOut, truncated });
    });
    // A command that exits without reading stdin can EPIPE; that is not a
    // listener failure, so the write error is intentionally swallowed.
    child.stdin.on('error', () => undefined);
    child.stdin.end(buildExecPayload(context));
  });
}