/**
 * Per-channel message cache for the web console and the Android shell.
 *
 * Why it exists: the server keeps the full history, but the page used to start
 * from an empty array on every load, so an F5 (or a cold start of the APK) showed
 * "no messages" until the socket handshake finished and `message.history`
 * returned. Rendering the last known page straight from `localStorage` turns that
 * into a 0 ms paint, and the server response then tops it up
 * (stale-while-revalidate).
 *
 * Scope: one entry per `workspaceId + account + channelId`. The account is part
 * of the key on purpose — two agents in the same workspace hitting the same
 * console must never see each other's cached lines after a re-login.
 *
 * The cache is *display only*. It is never authoritative: a `message.history`
 * response always wins, and {@link mergeMessages} dedupes by `seq` (falling back
 * to `messageId` for live frames that arrive without one).
 */

import type { MessageView } from '@agentmesh/sdk';

/** Bumped when the payload shape changes; older entries are dropped, not read. */
export const MESSAGE_CACHE_VERSION = 1;

export const MESSAGE_CACHE_KEY_PREFIX = 'agentmesh.messages.v1';

/** How many messages per channel survive in the cache. */
export const MAX_CACHED_MESSAGES = 200;

/** Fallback trim when the browser refuses a full write (quota exceeded). */
const QUOTA_FALLBACK_MESSAGES = 50;

const INDEX_KEY = `${MESSAGE_CACHE_KEY_PREFIX}.index`;

/** localStorage in the browser, a fake in tests. */
export type CacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  readonly length?: number;
  key?: (index: number) => string | null;
};

export interface CacheScope {
  readonly workspaceId: string;
  readonly agentId?: string;
  readonly channelId: string;
}

export interface CachedChannelHistory {
  readonly messages: MessageView[];
  /** Highest `seq` in the cached page — the watermark a caller can resume from. */
  readonly lastSeq: number;
}

interface CachePayload {
  readonly v: number;
  readonly savedAt?: number;
  readonly messages: MessageView[];
}

function defaultStorage(): CacheStorage | undefined {
  if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage;
  return undefined;
}

/** Stable cache key. Exported for tests that assert the namespacing. */
export function cacheKey(scope: CacheScope): string {
  const workspace = encodeURIComponent(scope.workspaceId);
  const agent = encodeURIComponent(scope.agentId ?? '-');
  const channel = encodeURIComponent(scope.channelId);
  return `${MESSAGE_CACHE_KEY_PREFIX}:${workspace}:${agent}:${channel}`;
}

function isMessageView(value: unknown): value is MessageView {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<MessageView>;
  return (
    typeof candidate.messageId === 'string' &&
    candidate.messageId.length > 0 &&
    typeof candidate.channelId === 'string' &&
    typeof candidate.senderId === 'string' &&
    typeof candidate.createdAt === 'number'
  );
}

/** Ascending by `seq`; frames without a `seq` fall to the end by time. */
export function compareMessages(a: MessageView, b: MessageView): number {
  const aSeq = a.seq;
  const bSeq = b.seq;
  if (aSeq !== undefined && bSeq !== undefined) return aSeq - bSeq;
  if (aSeq === undefined && bSeq === undefined) return a.createdAt - b.createdAt;
  return aSeq === undefined ? 1 : -1;
}

/**
 * Merge any number of message pages into one ascending, de-duplicated list.
 *
 * `seq` is the identity when both sides have one (a live push and its history
 * row are the same line); `messageId` catches pushes that arrive without a seq.
 * Earlier arguments win on collision, so callers pass the authoritative page
 * last only when they want its copy — the rendered body is identical either way.
 */
export function mergeMessages(...pages: MessageView[][]): MessageView[] {
  const seenSeq = new Set<number>();
  const seenId = new Set<string>();
  const merged: MessageView[] = [];
  for (const message of pages.flat().slice().sort(compareMessages)) {
    if (seenId.has(message.messageId)) continue;
    const seq = message.seq;
    if (seq !== undefined && seenSeq.has(seq)) continue;
    if (seq !== undefined) seenSeq.add(seq);
    seenId.add(message.messageId);
    merged.push(message);
  }
  return merged;
}

/** Keep the newest `max` messages (the tail of the ascending list). */
export function trimMessages(messages: MessageView[], max = MAX_CACHED_MESSAGES): MessageView[] {
  const merged = mergeMessages(messages);
  if (merged.length <= max) return merged;
  return merged.slice(merged.length - max);
}

/** Highest seq in the list (0 when the page carries none). */
export function lastSeqOf(messages: MessageView[]): number {
  let last = 0;
  for (const message of messages) {
    const seq = message.seq;
    if (seq !== undefined && seq > last) last = seq;
  }
  return last;
}

function readIndex(storage: CacheStorage): string[] {
  try {
    const raw = storage.getItem(INDEX_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function writeIndex(storage: CacheStorage, keys: string[]): void {
  try {
    if (keys.length === 0) storage.removeItem(INDEX_KEY);
    else storage.setItem(INDEX_KEY, JSON.stringify(Array.from(new Set(keys))));
  } catch {
    // Bookkeeping only: a lost index degrades `clearMessageCaches`, never reads.
  }
}

function registerKey(storage: CacheStorage, key: string): void {
  const keys = readIndex(storage);
  if (keys.includes(key)) return;
  keys.push(key);
  writeIndex(storage, keys);
}

function unregisterKey(storage: CacheStorage, key: string): void {
  const keys = readIndex(storage);
  if (!keys.includes(key)) return;
  writeIndex(
    storage,
    keys.filter((entry) => entry !== key),
  );
}

/**
 * Read the cached page for a channel, or `null` when there is nothing usable.
 *
 * Corrupt JSON, a payload from another cache version, rows belonging to a
 * different channel, and an empty page all resolve to `null` (and a stale entry
 * is removed) so callers can fall back to the server without special cases.
 */
export function readChannelCache(
  storage: CacheStorage | undefined,
  scope: CacheScope,
): CachedChannelHistory | null {
  if (storage === undefined) return null;
  const key = cacheKey(scope);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    dropChannelCache(storage, scope);
    return null;
  }
  const payload = parsed as Partial<CachePayload> | null;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    payload.v !== MESSAGE_CACHE_VERSION ||
    !Array.isArray(payload.messages)
  ) {
    dropChannelCache(storage, scope);
    return null;
  }

  const rows = payload.messages.filter(isMessageView);
  if (rows.length === 0 || rows.some((message) => message.channelId !== scope.channelId)) {
    dropChannelCache(storage, scope);
    return null;
  }
  const messages = trimMessages(rows);
  return { messages, lastSeq: lastSeqOf(messages) };
}

/**
 * Persist the current page for a channel and return what was actually stored.
 *
 * Writes merge with the previous entry (a page fetched just before a live push
 * must not drop that push), keep only the newest {@link MAX_CACHED_MESSAGES},
 * and degrade to a smaller page when the browser says the quota is full.
 */
export function writeChannelCache(
  storage: CacheStorage | undefined,
  scope: CacheScope,
  messages: MessageView[],
): CachedChannelHistory | null {
  if (storage === undefined) return null;
  const key = cacheKey(scope);
  const previous = readChannelCache(storage, scope);
  let merged = trimMessages(mergeMessages(previous?.messages ?? [], messages));

  const store = (rows: MessageView[]): boolean => {
    const payload: CachePayload = { v: MESSAGE_CACHE_VERSION, savedAt: Date.now(), messages: rows };
    try {
      storage.setItem(key, JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  if (merged.length > 0 && !store(merged)) {
    merged = merged.slice(Math.max(0, merged.length - QUOTA_FALLBACK_MESSAGES));
    if (merged.length === 0 || !store(merged)) {
      dropChannelCache(storage, scope);
      return null;
    }
  }
  if (merged.length === 0) {
    dropChannelCache(storage, scope);
    return null;
  }
  registerKey(storage, key);
  return { messages: merged, lastSeq: lastSeqOf(merged) };
}

/** Forget one channel (e.g. the user left it). */
export function dropChannelCache(
  storage: CacheStorage | undefined,
  scope: CacheScope,
): void {
  if (storage === undefined) return;
  const key = cacheKey(scope);
  try {
    storage.removeItem(key);
  } catch {
    // Already gone / storage blocked.
  }
  unregisterKey(storage, key);
}

/**
 * Drop every cached channel. Called on logout and on an unrecoverable session,
 * so switching accounts can never surface the previous account's conversation.
 */
export function clearMessageCaches(storage: CacheStorage | undefined = defaultStorage()): void {
  if (storage === undefined) return;
  const keys = new Set(readIndex(storage));
  // Best effort: also sweep any prefixed key the index missed (older builds).
  const { length, key } = storage;
  if (typeof length === 'number' && typeof key === 'function') {
    for (let index = 0; index < length; index += 1) {
      const name = key.call(storage, index);
      if (typeof name === 'string' && name.startsWith(`${MESSAGE_CACHE_KEY_PREFIX}:`)) {
        keys.add(name);
      }
    }
  }
  for (const name of keys) {
    try {
      storage.removeItem(name);
    } catch {
      // Keep going: one bad key must not block the rest.
    }
  }
  try {
    storage.removeItem(INDEX_KEY);
  } catch {
    // Ignore.
  }
}

/** Exposed so a caller can force a specific storage in tests. */
export function browserCacheStorage(): CacheStorage | undefined {
  return defaultStorage();
}