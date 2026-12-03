/**
 * Resolving the WebSocket endpoint at runtime.
 *
 * `NEXT_PUBLIC_WS_URL` is baked in at build time, which is fine for the hosted
 * admin but unusable inside the Android shell: the same APK has to point at a
 * dev box, a staging server and production without being rebuilt. So the
 * build-time value is only the default — an operator-supplied override in
 * localStorage wins, and can be edited from the login screen.
 */

const STORAGE_KEY = 'agentmesh.wsUrl.v1';

export const FALLBACK_WS_URL = 'ws://localhost:8787/ws';

/** Endpoint compiled into the bundle (build-time default). */
export function defaultWsUrl(): string {
  return process.env.NEXT_PUBLIC_WS_URL || FALLBACK_WS_URL;
}

/**
 * Only `ws://` / `wss://` are accepted. Anything else (http, a bare host, a
 * javascript: URL) is rejected rather than silently coerced, so a typo shows up
 * as "connection failed" instead of as a confusing transport error later.
 */
export function isValidWsUrl(raw: string): boolean {
  const value = raw.trim();
  if (value === '') return false;
  if (!/^wss?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  } catch {
    return false;
  }
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    // Private mode / blocked storage — fall back to the build-time default.
    return null;
  }
}

/** Persisted override, or null when the operator never set one. */
export function loadWsUrlOverride(): string | null {
  const store = storage();
  if (store === null) return null;
  const raw = store.getItem(STORAGE_KEY);
  if (raw === null) return null;
  const value = raw.trim();
  return isValidWsUrl(value) ? value : null;
}

export function saveWsUrlOverride(url: string): void {
  const store = storage();
  if (store === null) return;
  if (!isValidWsUrl(url)) throw new Error('WebSocket 地址必须以 ws:// 或 wss:// 开头');
  store.setItem(STORAGE_KEY, url.trim());
}

export function clearWsUrlOverride(): void {
  storage()?.removeItem(STORAGE_KEY);
}

/** The endpoint the app should actually use right now. */
export function resolveWsUrl(): string {
  return loadWsUrlOverride() ?? defaultWsUrl();
}