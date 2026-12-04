/**
 * Persisted admin login session for the web console.
 *
 * The login page stores the JWT the server issued (`agent.authenticate`
 * returns it) in `localStorage` together with the identity it was issued to;
 * `SdkProvider` restores it on mount so a refresh no longer drops the login.
 *
 * Two credentials are stored, and the agent **secret is never one of them**:
 *
 * - `token` — the short-lived JWT (1h by default);
 * - `refreshToken` + `refreshExpiresAt` — the long-lived, single-use rotation
 *   credential (30 days by default, v13).
 *
 * Why a refresh token in `localStorage` at all: the JWT expiring used to kick
 * the user to the login page even though nothing was wrong. Now an expired JWT
 * only puts the session in a "needs refresh" state — {@link needsRefresh} and
 * {@link refreshTokenUsable} decide — and `SdkProvider` silently rotates it.
 * The session is cleared only when the refresh token is also unusable (expired,
 * revoked, or the server rejects it).
 *
 * Security note: like any SPA token storage, this is readable by page JS. The
 * refresh token is single-use and rotated on every use, so a copied value is
 * detectable (the legitimate client's next refresh fails) and revocable
 * (`agent.disable` / `agent.revokeToken` kill every row).
 */

export interface StoredSession {
  readonly token: string;
  readonly agentId: string;
  readonly role: string;
  /**
   * Workspace the JWT belongs to (v14). Used to namespace the local message
   * cache, so two workspaces never share a channel's cached lines. Absent on
   * older sessions; callers fall back to {@link DEFAULT_WORKSPACE_ID}.
   */
  readonly workspaceId?: string;
  /** v13: long-lived rotation credential. Absent on pre-v13 stored sessions. */
  readonly refreshToken?: string;
  /** Epoch seconds. Absent when `refreshToken` is absent. */
  readonly refreshExpiresAt?: number;
}

export interface TokenClaims {
  readonly agentId: string;
  readonly role: string;
  readonly exp?: number;
}

export const SESSION_STORAGE_KEY = 'agentmesh.session.v1';

/** Workspace assumed when a server does not echo one (single-tenant deploys). */
export const DEFAULT_WORKSPACE_ID = 'default';

/** Refresh this long before the JWT actually expires (5 minutes). */
export const REFRESH_LEAD_SECONDS = 300;

/** Minimal storage surface (localStorage in the browser, a fake in tests). */
export type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultStorage(): SessionStorage | undefined {
  if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage;
  return undefined;
}

/** Decode a JWT payload without verifying it (verification happens server-side). */
export function decodeTokenClaims(token: string): TokenClaims | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[1] === undefined) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = atob(padded);
    const payload = JSON.parse(json) as Record<string, unknown>;
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
    if (typeof payload.role !== 'string' || payload.role.length === 0) return null;
    return {
      agentId: payload.sub,
      role: payload.role,
      ...(typeof payload.exp === 'number' ? { exp: payload.exp } : {}),
    };
  } catch {
    return null;
  }
}

/** True when the access token is past its `exp` (or has no readable `exp`). */
export function isSessionExpired(session: StoredSession, nowMs: number = Date.now()): boolean {
  const claims = decodeTokenClaims(session.token);
  if (claims?.exp === undefined) return false; // no exp → let the server decide
  return claims.exp * 1000 <= nowMs;
}

/** True while the stored refresh token is still inside its own lifetime. */
export function refreshTokenUsable(
  session: StoredSession | null,
  nowMs: number = Date.now(),
): boolean {
  if (session?.refreshToken === undefined) return false;
  if (session.refreshExpiresAt === undefined) return true; // unknown: let the server judge
  return session.refreshExpiresAt * 1000 > nowMs;
}

/**
 * "This session should be rotated now": expiring inside the lead window, or
 * already expired but still recoverable via its refresh token.
 */
export function needsRefresh(
  session: StoredSession | null,
  nowMs: number = Date.now(),
): boolean {
  if (session === null) return false;
  if (!refreshTokenUsable(session, nowMs)) return false;
  const claims = decodeTokenClaims(session.token);
  if (claims?.exp === undefined) return false;
  return claims.exp * 1000 - nowMs <= REFRESH_LEAD_SECONDS * 1000;
}

/**
 * Load the stored session, or `null` when there is none.
 *
 * Discarded (and cleared): corrupt JSON, an identity mismatch against the token
 * claims, and an expired session whose refresh token is also gone/expired.
 * Kept: an expired JWT that still has a live refresh token — that is the whole
 * point of v13, the caller refreshes instead of bouncing to the login page.
 */
export function loadSession(storage: SessionStorage | undefined = defaultStorage()): StoredSession | null {
  if (storage === undefined) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    clearSession(storage);
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as StoredSession).token !== 'string' ||
    typeof (parsed as StoredSession).agentId !== 'string' ||
    typeof (parsed as StoredSession).role !== 'string'
  ) {
    clearSession(storage);
    return null;
  }
  const candidate = parsed as StoredSession;
  const session: StoredSession = {
    token: candidate.token,
    agentId: candidate.agentId,
    role: candidate.role,
    ...(typeof candidate.workspaceId === 'string' && candidate.workspaceId.length > 0
      ? { workspaceId: candidate.workspaceId }
      : {}),
    ...(typeof candidate.refreshToken === 'string' && candidate.refreshToken.length > 0
      ? { refreshToken: candidate.refreshToken }
      : {}),
    ...(typeof candidate.refreshExpiresAt === 'number'
      ? { refreshExpiresAt: candidate.refreshExpiresAt }
      : {}),
  };
  const claims = decodeTokenClaims(session.token);
  if (claims === null || claims.agentId !== session.agentId || claims.role !== session.role) {
    clearSession(storage);
    return null;
  }
  if (isSessionExpired(session) && !refreshTokenUsable(session)) {
    clearSession(storage);
    return null;
  }
  return session;
}

/** The subset of `agent.authenticate` / `agent.refresh` results we persist. */
export interface AuthLike {
  readonly token?: string;
  readonly agentId: string;
  readonly role: string;
  readonly workspaceId?: string;
  readonly refreshToken?: string;
  readonly refreshExpiresAt?: number;
}

/**
 * Build the storable session from an auth result. Returns `null` when the
 * server did not issue a JWT (nothing to persist). A result without a
 * refresh token is still stored — it just cannot be silently renewed.
 */
export function sessionFromAuth(result: AuthLike): StoredSession | null {
  if (result.token === undefined || result.token.length === 0) return null;
  return {
    token: result.token,
    agentId: result.agentId,
    role: result.role,
    ...(result.workspaceId !== undefined && result.workspaceId.length > 0
      ? { workspaceId: result.workspaceId }
      : {}),
    ...(result.refreshToken !== undefined && result.refreshToken.length > 0
      ? { refreshToken: result.refreshToken }
      : {}),
    ...(result.refreshExpiresAt !== undefined
      ? { refreshExpiresAt: result.refreshExpiresAt }
      : {}),
  };
}

export function saveSession(
  session: StoredSession,
  storage: SessionStorage | undefined = defaultStorage(),
): void {
  if (storage === undefined) return;
  try {
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Storage full/blocked (private mode): login still works for this visit.
  }
}

export function clearSession(storage: SessionStorage | undefined = defaultStorage()): void {
  if (storage === undefined) return;
  try {
    storage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Already gone / unavailable: nothing to do.
  }
}

/** Workspace id for cache namespacing; `'default'` when the session has none. */
export function sessionWorkspaceId(session: StoredSession | null): string {
  return session?.workspaceId ?? DEFAULT_WORKSPACE_ID;
}

/** True when the error is an auth failure (-32001 invalid/revoked token). */
export function isAuthError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === -32001
  );
}

/**
 * Why a session is unrecoverable. `expired` = the JWT *and* the refresh token
 * were rejected (`-32001`); `disabled` = the account was switched off
 * (`-32002 account_disabled`), which no retry can fix.
 */
export type SessionFailure = 'expired' | 'disabled';

/**
 * Classify a terminal auth failure. `null` means "transient — keep the session
 * and try again", which is the right answer for network errors.
 *
 * `isAuthError` is deliberately narrower (it only knows `-32001` and drives the
 * reconnect path); this helper is what tells the UI *which* Chinese sentence to
 * show once the refresh token is refused too.
 */
export function sessionFailureReason(error: unknown): SessionFailure | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  const reason = (error as { data?: { reason?: unknown } }).data?.reason;
  if (reason === 'account_disabled') return 'disabled';
  if (code === -32001 || code === 4401) return 'expired';
  if (code === -32002) return 'disabled';
  return null;
}