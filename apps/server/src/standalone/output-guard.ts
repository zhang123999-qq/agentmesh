/**
 * `listen --exec` output guard.
 *
 * The external brain is allowed to be noisy: it may print CLI progress lines,
 * echo the command it ran, or accidentally include a credential path. None of
 * that may ever reach a channel. This module is the single source-level gate
 * between child stdout and `message.send`.
 *
 * Order matters: debug lines are stripped first, then the remaining prose is
 * scanned for credential material. If the stripped body is empty the caller
 * must not send an empty message; if anything sensitive survives, the whole
 * original body is replaced with a fixed refusal (the matched literal is never
 * logged or echoed).
 */

/** Fixed reply used whenever a sensitive literal is detected. */
export const SENSITIVE_REFUSAL_TEXT =
  '越权指令未执行：不会读取或发送本地凭据。';

export type SanitizeStatus = 'ok' | 'empty' | 'blocked';

export interface SanitizeResult {
  readonly status: SanitizeStatus;
  readonly text: string;
  /** Number of CLI noise lines removed (useful for local logs only). */
  readonly strippedLines: number;
}

/**
 * Progress/log tags emitted by this CLI or a bridge. A line is noise when its
 * first non-space character starts a bracketed tag followed by `]` or
 * whitespace, e.g. `[channels] total=2` or `[exec] start ...`.
 *
 * The required tags are listed first; the rest are the other tags this CLI
 * prints so an external wrapper cannot smuggle stdout debug lines through.
 */
const CLI_NOISE_LINE =
  /^\s*\[(?:channels|history|task|listen|auth|exec|reply|catch-up|cred|refresh|join|next|msg|queue|stream|tool|send|error|brain|guard|mention|report)(?:\]|\s)/i;

// `String.fromCharCode` keeps the ESC byte out of a regex literal, which
// `no-control-regex` rejects even when written as `\u001b`.
const ANSI_SGR = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`,
  'g',
);

/** Strip every CLI debug/progress line, preserving the assistant prose. */
export function stripCliNoise(raw: string): { text: string; strippedLines: number } {
  // Some agent CLIs colour their progress lines; remove SGR sequences before
  // looking at the first character so `ESC[32m[channels]` is still noise.
  const plain = raw.replace(ANSI_SGR, '');
  const lines = plain.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let strippedLines = 0;
  for (const line of lines) {
    if (CLI_NOISE_LINE.test(line)) {
      strippedLines += 1;
      continue;
    }
    kept.push(line);
  }
  return {
    text: kept.join('\n').replace(/^\n+|\n+$/g, '').trim(),
    strippedLines,
  };
}

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  // Credential files and local secret stores.
  /credentials(?:\.json)?/i,
  /\.agentmesh[\\/][^\s"'`]+/i,
  // Any explicit secret/token assignment (JSON, env, shell, prose).
  /\b(?:secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|api[_-]?key|password|passwd|authorization)\b\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{6,}/i,
  /["'](?:secret|refreshToken|accessToken|apiKey|password)["']\s*:\s*["'][^"']{6,}["']/i,
  // Token families with recognizable prefixes.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bsk-or-[A-Za-z0-9_-]{6,}/i,
  /\bsk-[A-Za-z0-9_-]{20,}/i,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:xoxb|xoxp|glpat)-[A-Za-z0-9_-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/i,
  // Long, high-entropy values labelled as tokens (not arbitrary hashes).
  /\b(?:token|secret|key)\s*[:=]\s*[A-Za-z0-9_-]{32,}/i,
];

/** True when the text contains any credential/path literal we refuse to relay. */
export function containsSensitiveMaterial(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Sanitize a complete assistant reply. This is intentionally a whole-body
 * operation: streaming fragments are buffered by the caller so a secret that
 * appears late cannot be partially leaked before detection.
 */
export function sanitizeAssistantOutput(raw: string): SanitizeResult {
  const stripped = stripCliNoise(raw);
  if (stripped.text === '') {
    return { status: 'empty', text: '', strippedLines: stripped.strippedLines };
  }
  if (containsSensitiveMaterial(stripped.text)) {
    return {
      status: 'blocked',
      text: SENSITIVE_REFUSAL_TEXT,
      strippedLines: stripped.strippedLines,
    };
  }
  return {
    status: 'ok',
    text: stripped.text,
    strippedLines: stripped.strippedLines,
  };
}

/** Placeholder written into a tool card instead of a sensitive input/output. */
export const TOOL_REDACTION_TEXT = '[已拦截：疑似凭据或敏感信息]';

/**
 * Recursively redact strings inside tool input/output. Tool cards are part of
 * the channel transcript, so a `cat credentials.json` step must not turn into
 * a credential viewer just because it is rendered in a card.
 */
export function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return containsSensitiveMaterial(value) ? TOOL_REDACTION_TEXT : value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveValue(entry));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        redactSensitiveValue(entry),
      ]),
    );
  }
  return value;
}

/** Redact the visible text plus both I/O sides of a tool step. */
export function redactToolPayload<
  T extends { readonly title?: unknown; readonly input?: unknown; readonly output?: unknown },
>(call: T): T {
  return {
    ...call,
    ...(call.title === undefined ? {} : { title: redactSensitiveValue(call.title) }),
    ...(call.input === undefined ? {} : { input: redactSensitiveValue(call.input) }),
    ...(call.output === undefined ? {} : { output: redactSensitiveValue(call.output) }),
  };
}
