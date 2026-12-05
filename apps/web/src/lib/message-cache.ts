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

import type { MessageToolCall, MessageView } from '@agentmesh/sdk';

/**
 * Bumped when the payload shape or merge semantics change; older entries are
 * dropped, not read.
 *
 * v2 (2026-12-05): a thin `message.new` (no `toolCalls`) that arrived before
 * `message.stream.finished` used to poison the cache. The new merge keeps the
 * richer copy, so every v1 entry must be discarded once and rebuilt from
 * `message.history`.
 */
export const MESSAGE_CACHE_VERSION = 2;

/**
 * Key namespace. Deliberately kept at `v1` even though the payload is now v2:
 * the existing keys are where the poisoned entries live, and keeping the same
 * key means `readChannelCache` drops them immediately instead of leaving a
 * cross-account cache behind on logout.
 */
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

/** The visible text of a row, whichever field the producer used. */
function textOf(message: MessageView): string {
  return message.body ?? message.content ?? '';
}

/**
 * Pick the more complete text without letting an unrelated longer string win.
 *
 * `message.new` carries `content` and `message.history` carries `body`; a
 * streamed push can also be a prefix of the durable row. When one value is a
 * strict prefix of the other, the longer one is the completed copy. Two
 * unrelated values keep the earlier one, which is the authoritative page the
 * caller merged first.
 */
function richerText(previous: string, incoming: string): string {
  if (incoming.length === 0) return previous;
  if (previous.length === 0) return incoming;
  if (incoming.length > previous.length && incoming.startsWith(previous)) return incoming;
  if (previous.length > incoming.length && previous.startsWith(incoming)) return previous;
  return previous;
}

/** How complete one tool step is; used only to pick a merge base. */
function toolDetailScore(call: MessageToolCall): number {
  let score = call.status === 'running' ? 0 : 2;
  for (const value of [call.title, call.input, call.output]) {
    if (value !== undefined && value.length > 0) score += 1;
  }
  if (call.finishedAt !== undefined) score += 1;
  return score;
}

function toolListScore(calls: readonly MessageToolCall[] | undefined): number {
  if (calls === undefined || calls.length === 0) return 0;
  return calls.length * 100 + calls.reduce((total, call) => total + toolDetailScore(call), 0);
}

/** Field-level merge of one step that exists in both copies. */
function mergeToolCall(previous: MessageToolCall, incoming: MessageToolCall): MessageToolCall {
  const status =
    previous.status === 'running' && incoming.status !== 'running'
      ? incoming.status
      : previous.status;
  const title = richerText(previous.title ?? '', incoming.title ?? '');
  const input = richerText(previous.input ?? '', incoming.input ?? '');
  const output = richerText(previous.output ?? '', incoming.output ?? '');
  return {
    ...previous,
    ...incoming,
    status,
    ...(title.length === 0 ? {} : { title }),
    ...(input.length === 0 ? {} : { input }),
    ...(output.length === 0 ? {} : { output }),
    // The first observation of a step is its real start; a later frame must
    // not move the elapsed-time baseline forward.
    startedAt: Math.min(previous.startedAt, incoming.startedAt),
    ...(previous.finishedAt === undefined && incoming.finishedAt === undefined
      ? {}
      : { finishedAt: Math.max(previous.finishedAt ?? 0, incoming.finishedAt ?? 0) }),
  };
}

/**
 * Merge two `toolCalls` arrays by step id.
 *
 * The longer list is the base (it has the call order the server persisted);
 * matching steps are merged field by field, and any step missing from the base
 * is appended. An empty/thin list can therefore never erase a rich one.
 */
function mergeToolCalls(
  previous: readonly MessageToolCall[] | undefined,
  incoming: readonly MessageToolCall[] | undefined,
): MessageToolCall[] | undefined {
  const previousCalls = previous ?? [];
  const incomingCalls = incoming ?? [];
  if (previousCalls.length === 0 && incomingCalls.length === 0) return undefined;
  if (previousCalls.length === 0) return [...incomingCalls];
  if (incomingCalls.length === 0) return [...previousCalls];

  const incomingIsBase = toolListScore(incomingCalls) >= toolListScore(previousCalls);
  const base = incomingIsBase ? incomingCalls : previousCalls;
  const supplement = incomingIsBase ? previousCalls : incomingCalls;
  const byId = new Map(supplement.map((call) => [call.id, call]));
  const seen = new Set<string>();
  const merged: MessageToolCall[] = base.map((call) => {
    seen.add(call.id);
    const other = byId.get(call.id);
    return other === undefined ? call : mergeToolCall(other, call);
  });
  for (const call of supplement) {
    if (!seen.has(call.id)) merged.push(call);
  }
  return merged;
}

/** Merge two rows that describe the same message (`messageId` or `seq`). */
function mergeMessage(previous: MessageView, incoming: MessageView): MessageView {
  const text = richerText(textOf(previous), textOf(incoming));
  const hasBody = previous.body !== undefined || incoming.body !== undefined;
  const hasContent = previous.content !== undefined || incoming.content !== undefined;
  const toolCalls = mergeToolCalls(previous.toolCalls, incoming.toolCalls);
  return {
    ...previous,
    ...incoming,
    // Identity and the assigned cursor are one-time facts: never let a later
    // thin frame move them (or blank them out).
    messageId: previous.messageId,
    channelId: previous.channelId,
    senderId: previous.senderId,
    ...(hasBody ? { body: text } : {}),
    ...(hasContent ? { content: text } : {}),
    seq: previous.seq ?? incoming.seq,
    createdAt: previous.createdAt,
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

/**
 * Merge any number of message pages into one ascending, de-duplicated list.
 *
 * `seq` is the identity when both sides have one (a live push and its history
 * row are the same line); `messageId` catches pushes that arrive without a seq.
 * Duplicate rows are **field-merged**, never dropped: a thin `message.new`
 * (no `toolCalls`) can arrive before the rich `message.stream.finished` row,
 * and either order must end with the full tool card. Earlier arguments win
 * only for identity/timestamps and unrelated text; richer tool calls and a
 * clear prefix extension win.
 */
export function mergeMessages(...pages: MessageView[][]): MessageView[] {
  const merged: MessageView[] = [];
  for (const message of pages.flat().slice().sort(compareMessages)) {
    const index = merged.findIndex(
      (candidate) =>
        candidate.messageId === message.messageId ||
        (message.seq !== undefined && candidate.seq === message.seq),
    );
    if (index === -1) {
      merged.push(message);
      continue;
    }
    const previous = merged[index];
    if (previous !== undefined) merged[index] = mergeMessage(previous, message);
  }
  return merged.sort(compareMessages);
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
 * Delete the oldest *other* channel entries, oldest `savedAt` first.
 *
 * Used when `localStorage.setItem` throws `QuotaExceededError`: a streaming
 * reply with 50 tool cards is much bigger than a chat line, so the cache that
 * has been filling for weeks must make room instead of the write failing and
 * the conversation disappearing after an F5.
 *
 * @returns how many entries were evicted (0 when nothing else is cached).
 */
export function evictOldestChannelCaches(
  storage: CacheStorage | undefined,
  keepKey: string,
  count = 1,
): number {
  if (storage === undefined) return 0;
  const candidates = readIndex(storage).filter((key) => key !== keepKey);
  if (candidates.length === 0) return 0;
  const aged = candidates.map((key) => {
    let savedAt = 0;
    try {
      const raw = storage.getItem(key);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as Partial<CachePayload> | null;
        if (typeof parsed?.savedAt === 'number') savedAt = parsed.savedAt;
      }
    } catch {
      // Unreadable entry: treat it as the oldest and let it go first.
      savedAt = 0;
    }
    return { key, savedAt };
  });
  aged.sort((a, b) => a.savedAt - b.savedAt);
  let evicted = 0;
  for (const entry of aged) {
    if (evicted >= count) break;
    try {
      storage.removeItem(entry.key);
      evicted += 1;
    } catch {
      // Keep going: one stubborn key must not block the rest.
    }
  }
  if (evicted > 0) {
    const removed = new Set(aged.slice(0, evicted).map((entry) => entry.key));
    writeIndex(
      storage,
      readIndex(storage).filter((key) => !removed.has(key)),
    );
  }
  return evicted;
}

/**
 * Persist the current page for a channel and return what was actually stored.
 *
 * Writes merge with the previous entry (a page fetched just before a live push
 * must not drop that push), keep only the newest {@link MAX_CACHED_MESSAGES},
 * and degrade in two steps when the browser says the quota is full:
 * evict the oldest other-channel entries first, then shrink this channel's page
 * to {@link QUOTA_FALLBACK_MESSAGES}. A failed write never throws — a cache miss
 * only costs a `message.history` round-trip.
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
    // QuotaExceededError (or Safari's "private mode" rejection): make room by
    // dropping the least recently written channels, then retry the real page.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (evictOldestChannelCaches(storage, key, 1) === 0) break;
      if (store(merged)) break;
    }
    if (!store(merged)) {
      merged = merged.slice(Math.max(0, merged.length - QUOTA_FALLBACK_MESSAGES));
      if (merged.length === 0 || !store(merged)) {
        dropChannelCache(storage, scope);
        return null;
      }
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