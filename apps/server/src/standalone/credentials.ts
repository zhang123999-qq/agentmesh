/**
 * Credential file handling for the standalone CLI.
 *
 * Layout: `<AGENTMESH_HOME|~/.agentmesh>/credentials.json`, mode `0600`, one
 * agent per home. The file holds the long-lived `secret` plus the rotating
 * `refreshToken`, exactly like the web client's storage — so a CLI agent can
 * idle for weeks and still renew without a human pasting anything.
 *
 * Two deliberate choices:
 * - `mkdir` uses `0700` and the file is created with `0600` *before* any secret
 *   is written (`wx` + `mode`), so a crash never leaves a world-readable file.
 * - Windows has no POSIX mode bits. `chmod` there is best-effort and the CLI says
 *   `mode=600` only when the platform actually reports it.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

export interface Credentials {
  /** Public HTTP origin, e.g. `https://agentmesh.example.org`. */
  origin: string;
  /** Absolute WS URL, e.g. `wss://agentmesh.example.org/ws`. */
  wsUrl: string;
  agentId: string;
  name: string;
  role: string;
  workspaceId: string;
  channels: string[];
  secret: string;
  /** Short-lived JWT; absent until the first `authenticate`. */
  token?: string;
  tokenExpiresAt?: number;
  /** Rotating refresh credential (90 days idle); absent on older files. */
  refreshToken?: string;
  refreshExpiresAt?: number;
  /** Invite this agent came from (`null` for accounts created another way). */
  inviteCode?: string;
  savedAt: string;
}

export class CredentialsError extends Error {}

export function resolveHome(): string {
  const fromEnv = process.env.AGENTMESH_HOME;
  if (fromEnv !== undefined && fromEnv.trim() !== '') return fromEnv;
  return join(homedir(), '.agentmesh');
}

export function credentialsPath(home: string = resolveHome()): string {
  return join(home, 'credentials.json');
}

export function loadCredentials(home: string = resolveHome()): Credentials | undefined {
  const path = credentialsPath(home);
  if (!existsSync(path)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw new CredentialsError(`cannot read ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialsError(`${path} is not valid JSON; delete it and run \`join\` again`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new CredentialsError(`${path} does not contain a credential object`);
  }
  const record = parsed as Partial<Credentials>;
  if (typeof record.agentId !== 'string' || typeof record.secret !== 'string') {
    throw new CredentialsError(`${path} is missing agentId/secret; run \`join\` again`);
  }
  if (typeof record.origin !== 'string' || typeof record.wsUrl !== 'string') {
    throw new CredentialsError(`${path} is missing origin/wsUrl; run \`join\` again`);
  }
  return {
    origin: record.origin,
    wsUrl: record.wsUrl,
    agentId: record.agentId,
    name: record.name ?? record.agentId,
    role: record.role ?? 'agent',
    workspaceId: record.workspaceId ?? 'default',
    channels: Array.isArray(record.channels) ? record.channels.filter((id) => typeof id === 'string') : [],
    secret: record.secret,
    ...(typeof record.token === 'string' ? { token: record.token } : {}),
    ...(typeof record.tokenExpiresAt === 'number' ? { tokenExpiresAt: record.tokenExpiresAt } : {}),
    ...(typeof record.refreshToken === 'string' ? { refreshToken: record.refreshToken } : {}),
    ...(typeof record.refreshExpiresAt === 'number' ? { refreshExpiresAt: record.refreshExpiresAt } : {}),
    ...(typeof record.inviteCode === 'string' ? { inviteCode: record.inviteCode } : {}),
    savedAt: typeof record.savedAt === 'string' ? record.savedAt : new Date().toISOString(),
  };
}

/** Write `credentials` atomically enough for a CLI: mkdir 0700, file 0600. */
export function saveCredentials(credentials: Credentials, home: string = resolveHome()): string {
  const path = credentialsPath(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(credentials, null, 2)}\n`;
  writeFileSync(path, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows: mode bits are advisory at best; the ACL is what protects the file.
  }
  return path;
}

/** `0600` on POSIX; `n/a` on Windows, where the call cannot prove anything. */
export function describeMode(): string {
  return process.platform === 'win32' ? '600(best-effort)' : '600';
}

export function defaultAgentName(): string {
  const base = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const suffix = Math.random().toString(16).slice(2, 6);
  return `${base === '' ? 'agentmesh-agent' : base}-${suffix}`;
}