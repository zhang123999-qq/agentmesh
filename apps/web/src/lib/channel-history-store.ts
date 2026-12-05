/**
 * Channel history controller: the page-independent half of the "refresh keeps
 * my messages" fix.
 *
 * Responsibilities, in the order a page load hits them:
 *
 * 1. **Hydrate** — the constructor synchronously renders the cached page, so an
 *    F5 paints the conversation before the socket is even open.
 * 2. **Load** — once the caller says the session is ready *and* the socket is
 *    connected (`sessionReady`), `message.history` is called for the newest
 *    {@link DEFAULT_PAGE_SIZE} rows and merged over the cached page. Calling it
 *    earlier is what produced the silent `-32001` + empty channel.
 * 3. **Reconnect** — a reconnect produces a new store (the hook keys on
 *    `sessionReady` and the client identity), so `authenticated` always triggers
 *    a fresh history pull. Nothing depends on the process-wide seq registry,
 *    which is why a rotation no longer blanks the screen.
 * 4. **Live + paging** — `message.new` is merged by `seq`; older/newer pages are
 *    fetched with `beforeSeq` / `afterSeq`.
 *
 * Kept as a plain class (no React) so it is unit-testable in the node test
 * environment; `use-channel-history.ts` is a thin `useSyncExternalStore` wrapper.
 */

import type {
  AgentMeshClient,
  MessageView,
  StreamDeltaPayload,
  StreamFinishedPayload,
  StreamStartedPayload,
} from '@agentmesh/sdk';
import { isTransientConnectionError } from './ws-error';
import {
  applyStreamDelta,
  applyStreamFinished,
  applyStreamStarted,
  type LiveStream,
} from './streaming';
import {
  browserCacheStorage,
  mergeMessages,
  readChannelCache,
  writeChannelCache,
  type CacheScope,
  type CacheStorage,
  type CachedChannelHistory,
} from './message-cache';

/** Default page size: the newest 100 messages, per the console requirement. */
export const DEFAULT_PAGE_SIZE = 100;

/** Attempts for the first `message.history` while the handshake settles. */
export const HISTORY_ATTEMPTS = 3;

/** Upper bound for backfilling one seq hole (100 rows/page by default). */
export const MAX_GAP_FILL_PAGES = 10;

export interface ChannelHistorySnapshot {
  readonly messages: MessageView[];
  readonly loading: boolean;
  readonly loadingOlder: boolean;
  readonly loadingNewer: boolean;
  readonly channelTotal: number | null;
  readonly hasMoreBefore: boolean;
  readonly hasMoreAfter: boolean;
  readonly lastSeq: number;
  /** Live assistant replies in this channel, oldest first. */
  readonly streams: LiveStream[];
}

const EMPTY_SNAPSHOT: ChannelHistorySnapshot = {
  messages: [],
  loading: false,
  loadingOlder: false,
  loadingNewer: false,
  channelTotal: null,
  hasMoreBefore: false,
  hasMoreAfter: false,
  lastSeq: 0,
  streams: [],
};

/**
 * Coalescing window for stream frames.
 *
 * One delta per render would make a fast model re-render the whole list dozens
 * of times a second; 50 ms keeps the cursor smooth (20 fps) and still feels
 * instantaneous. `finished` always flushes immediately.
 */
export const LIVE_FLUSH_MS = 50;

export interface ChannelHistoryStoreOptions {
  readonly client: AgentMeshClient | null;
  readonly scope: CacheScope | null;
  /** True only once the socket is bound and the UI knows the identity. */
  readonly ready: boolean;
  readonly storage?: CacheStorage | undefined;
  readonly pageSize?: number;
  readonly attempts?: number;
  /** Backoff unit for retries; tests pass 0 to run instantly. */
  readonly retryDelayMs?: number;
  /** Coalescing window for stream frames; 0 flushes synchronously (tests). */
  readonly liveFlushMs?: number;
  /** Debounce before a detected seq hole is backfilled; tests pass 0. */
  readonly gapFillDelayMs?: number;
  readonly onError?: (error: unknown) => void;
}

export class ChannelHistoryStore {
  readonly #client: AgentMeshClient | null;
  readonly #scope: CacheScope | null;
  readonly #storage: CacheStorage | undefined;
  readonly #ready: boolean;
  readonly #pageSize: number;
  readonly #attempts: number;
  readonly #retryDelayMs: number;
  readonly #liveFlushMs: number;
  readonly #gapFillDelayMs: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #listeners = new Set<() => void>();

  #snapshot: ChannelHistorySnapshot;
  #unsubscribers: Array<() => void> = [];
  #disposed = false;
  /** Guards against a slow response for a channel the user already left. */
  #requestToken = 0;
  /** Authoritative live-stream list; `#snapshot.streams` is its flushed copy. */
  #streams: LiveStream[] = [];
  #liveTimer: ReturnType<typeof setTimeout> | null = null;
  /** A seq hole waiting to be backfilled, plus the debounce timer. */
  #gapBase: number | undefined;
  #gapTarget = 0;
  #gapTimer: ReturnType<typeof setTimeout> | null = null;
  #fillingGap = false;
  /** True once this store has seen its first `connected` frame. */
  #sawConnected = false;

  constructor(options: ChannelHistoryStoreOptions) {
    this.#client = options.client;
    this.#scope = options.scope;
    this.#ready = options.ready;
    this.#storage = options.storage ?? browserCacheStorage();
    this.#pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.#attempts = options.attempts ?? HISTORY_ATTEMPTS;
    this.#retryDelayMs = options.retryDelayMs ?? 400;
    this.#liveFlushMs = Math.max(0, options.liveFlushMs ?? LIVE_FLUSH_MS);
    this.#gapFillDelayMs = Math.max(0, options.gapFillDelayMs ?? 30);
    this.#onError = options.onError;

    const cached = this.#readCache();
    const waiting = this.#scope !== null && cached === null;
    this.#snapshot =
      cached === null
        ? { ...EMPTY_SNAPSHOT, loading: waiting }
        : {
            ...EMPTY_SNAPSHOT,
            messages: cached.messages,
            lastSeq: cached.lastSeq,
            // The cached page proves there is *something*; whether more exists
            // above it is only known after the server answers.
            hasMoreBefore: cached.messages.length > 0,
          };
  }

  /** Subscribe/start: live subscription plus the initial (or reconnect) load. */
  start(): void {
    if (this.#disposed) return;
    const client = this.#client;
    const scope = this.#scope;
    if (client === null || scope === null) return;

    if (this.#unsubscribers.length === 0) {
      // If the store is created on an already-live socket, the next `connected`
      // is a recovery, not the initial handshake.
      if (client.state === 'connected') this.#sawConnected = true;
      this.#unsubscribers = [
        // `message.new` is the fan-out frame with a `seq`; `message.created` is
        // the domain/audit twin delivered to `system.subscribe(...,
        // includeDomainEvents: true)` sessions. Both are idempotent by
        // `messageId`/`seq`, so wiring both can never duplicate a bubble.
        client.on('message.new', (payload: MessageView) => this.#receive(payload)),
        client.on('message.created', (payload: MessageView) => this.#receive(payload)),
        client.onConnection((event) => this.#onConnection(event.status)),
        // Streaming frames are transient (no seq, no replay): they only feed the
        // live bubble. The durable copy arrives as `message.new` after `finish`,
        // and `message.history` repairs anything missed while disconnected.
        client.on('message.stream.started', (payload: StreamStartedPayload) => {
          if (this.#disposed || payload.channelId !== scope.channelId) return;
          this.#streams = applyStreamStarted(this.#streams, payload);
          this.#scheduleLive();
        }),
        client.on('message.stream.delta', (payload: StreamDeltaPayload) => {
          if (this.#disposed || payload.channelId !== scope.channelId) return;
          this.#streams = applyStreamDelta(this.#streams, payload);
          this.#scheduleLive();
        }),
        client.on('message.stream.finished', (payload: StreamFinishedPayload) => {
          if (this.#disposed || payload.channelId !== scope.channelId) return;
          this.#finishStream(payload);
        }),
      ];
    }

    // Never fire `message.history` before the session is bound: that call is
    // what used to fail with `-32001` and leave the channel empty. The hook
    // rebuilds this store when `ready` flips, so the pull happens on the first
    // `authenticated` frame and again after every reconnect.
    if (!this.#ready) return;
    if (this.#snapshot.messages.length === 0) this.#set({ loading: true });
    void this.#loadLatest();
  }

  dispose(): void {
    this.#disposed = true;
    this.#requestToken += 1;
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers = [];
    this.#clearLiveTimer();
    if (this.#gapTimer !== null) {
      clearTimeout(this.#gapTimer);
      this.#gapTimer = null;
    }
    this.#listeners.clear();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ChannelHistorySnapshot => this.#snapshot;

  /** Re-pull the newest page (manual refresh / returning to the tab). */
  reload(): void {
    if (this.#disposed || this.#client === null || this.#scope === null) return;
    this.#set({ loading: true });
    void this.#loadLatest();
  }

  /** Fetch the page above the oldest rendered message. */
  loadOlder(): void {
    if (this.#disposed) return;
    const client = this.#client;
    const scope = this.#scope;
    if (client === null || scope === null) return;
    if (this.#snapshot.loadingOlder) return;
    const oldest = this.#oldestSeq();
    if (oldest === undefined) return;

    const token = this.#requestToken;
    this.#set({ loadingOlder: true });
    void client
      .history({ channelId: scope.channelId, beforeSeq: oldest, limit: this.#pageSize })
      .then((result) => {
        if (this.#disposed || token !== this.#requestToken) return;
        this.#apply((messages) => mergeMessages(result.messages, messages), {
          channelTotal: result.channelTotal,
          hasMoreBefore: result.hasMoreBefore,
        });
      })
      .catch((error: unknown) => this.#report(error))
      .finally(() => {
        if (!this.#disposed) this.#set({ loadingOlder: false });
      });
  }

  /** Fetch the page below the newest rendered message. */
  loadNewer(): void {
    if (this.#disposed) return;
    const client = this.#client;
    const scope = this.#scope;
    if (client === null || scope === null) return;
    if (this.#snapshot.loadingNewer) return;
    const newest = this.#newestSeq();
    if (newest === undefined) return;

    const token = this.#requestToken;
    this.#set({ loadingNewer: true });
    void client
      .history({ channelId: scope.channelId, afterSeq: newest, limit: this.#pageSize })
      .then((result) => {
        if (this.#disposed || token !== this.#requestToken) return;
        this.#apply((messages) => mergeMessages(messages, result.messages), {
          channelTotal: result.channelTotal,
          hasMoreAfter: result.hasMoreAfter,
        });
      })
      .catch((error: unknown) => this.#report(error))
      .finally(() => {
        if (!this.#disposed) this.#set({ loadingNewer: false });
      });
  }

  // ---- internals ---------------------------------------------------------

  #readCache(): CachedChannelHistory | null {
    const scope = this.#scope;
    if (scope === null) return null;
    return readChannelCache(this.#storage, scope);
  }

  #persist(messages: MessageView[]): void {
    const scope = this.#scope;
    if (scope === null) return;
    writeChannelCache(this.#storage, scope, messages);
  }

  #oldestSeq(): number | undefined {
    const first = this.#snapshot.messages.find((message) => message.seq !== undefined);
    return first?.seq;
  }

  #newestSeq(): number | undefined {
    for (let index = this.#snapshot.messages.length - 1; index >= 0; index -= 1) {
      const seq = this.#snapshot.messages[index]?.seq;
      if (seq !== undefined) return seq;
    }
    return undefined;
  }

  async #loadLatest(): Promise<void> {
    const client = this.#client;
    const scope = this.#scope;
    if (client === null || scope === null) return;

    this.#requestToken += 1;
    const token = this.#requestToken;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < this.#attempts; attempt += 1) {
      try {
        const result = await client.history({ channelId: scope.channelId, limit: this.#pageSize });
        if (this.#disposed || token !== this.#requestToken) return;
        this.#apply((messages) => mergeMessages(messages, result.messages), {
          channelTotal: result.channelTotal,
          hasMoreBefore: result.hasMoreBefore,
          hasMoreAfter: result.hasMoreAfter,
          loading: false,
        });
        return;
      } catch (error) {
        lastError = error;
        if (this.#disposed || token !== this.#requestToken) return;
        if (!isTransientConnectionError(error)) break;
        if (attempt + 1 < this.#attempts) await this.#delay(this.#retryDelayMs * (attempt + 1));
      }
    }

    if (this.#disposed || token !== this.#requestToken) return;
    this.#set({ loading: false });
    this.#report(lastError);
  }

  #apply(
    merge: (messages: MessageView[]) => MessageView[],
    extra: Partial<ChannelHistorySnapshot> = {},
  ): void {
    const messages = merge(this.#snapshot.messages);
    this.#persist(messages);
    this.#set({ messages, lastSeq: lastSeqOfLocal(messages), ...extra });
  }

  #set(patch: Partial<ChannelHistorySnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #report(error: unknown): void {
    if (error === null || error === undefined) return;
    this.#onError?.(error);
  }

  /**
   * Merge one live row and repair a seq hole before it can become permanent.
   *
   * The row is rendered immediately even when it is ahead of the page — waiting
   * for the missing rows would make the newest message invisible. The hole is
   * then fetched with `afterSeq` in the background.
   */
  #receive(payload: MessageView): void {
    if (this.#disposed) return;
    const scope = this.#scope;
    if (scope === null || payload.channelId !== scope.channelId) return;

    const previousNewest = this.#newestSeq() ?? 0;
    const incoming = payload as MessageView;
    this.#apply((messages) => {
      if (incoming.seq === undefined) return mergeMessages(messages, [incoming]);
      // A `message.created` twin has no seq; when the real `message.new` for the
      // same row arrives, the seq-bearing copy must win its sort position.
      const withoutSeqlessTwin = messages.filter(
        (message) => message.messageId !== incoming.messageId || message.seq !== undefined,
      );
      return mergeMessages(withoutSeqlessTwin, [incoming]);
    });

    if (incoming.seq !== undefined && previousNewest > 0 && incoming.seq > previousNewest + 1) {
      this.#gapBase =
        this.#gapBase === undefined ? previousNewest : Math.min(this.#gapBase, previousNewest);
      this.#gapTarget = Math.max(this.#gapTarget, incoming.seq);
      this.#scheduleGapFill();
    }
  }

  /**
   * A reconnect can reopen a socket without remounting the page. The old store
   * used to trust replay alone; if the server had already compacted the gap the
   * newest rows were simply gone. Pull the newest page again on every recovery.
   */
  #onConnection(status: string): void {
    if (this.#disposed) return;
    if (status !== 'connected') return;
    if (!this.#sawConnected) {
      this.#sawConnected = true;
      return;
    }
    void this.#loadLatest();
  }

  #scheduleGapFill(): void {
    if (this.#disposed || this.#fillingGap || this.#gapTimer !== null) return;
    this.#gapTimer = setTimeout(() => {
      this.#gapTimer = null;
      void this.#fillGap();
    }, this.#gapFillDelayMs);
  }

  /**
   * Fetch `afterSeq` until the known hole is covered (or one page proves the
   * server has nothing newer). Bounded so a buggy peer cannot loop forever.
   */
  async #fillGap(): Promise<void> {
    const client = this.#client;
    const scope = this.#scope;
    if (client === null || scope === null) return;
    if (this.#disposed || this.#fillingGap) return;

    const base = this.#gapBase;
    const target = this.#gapTarget;
    this.#gapBase = undefined;
    this.#gapTarget = 0;
    if (base === undefined) return;

    this.#fillingGap = true;
    this.#set({ loadingNewer: true });
    let cursor = base;
    try {
      for (let page = 0; page < MAX_GAP_FILL_PAGES; page += 1) {
        const result = await client.history({
          channelId: scope.channelId,
          afterSeq: cursor,
          limit: this.#pageSize,
        });
        if (this.#disposed) return;
        this.#apply((messages) => mergeMessages(messages, result.messages), {
          channelTotal: result.channelTotal,
          hasMoreAfter: result.hasMoreAfter,
        });
        const pageMax = maxSeqOf(result.messages);
        if (pageMax === undefined || pageMax <= cursor) break;
        cursor = pageMax;
        if (cursor >= target || !result.hasMoreAfter || result.messages.length === 0) break;
      }
    } catch (error) {
      this.#report(error);
    } finally {
      this.#fillingGap = false;
      if (!this.#disposed) this.#set({ loadingNewer: false });
      if (!this.#disposed && this.#gapBase !== undefined) this.#scheduleGapFill();
    }
  }

  /**
   * Close a live stream: drop the bubble, merge the durable row (when the
   * server wrote one) and persist immediately — the refresh after `finish`
   * must show the collapsed card, tool steps included.
   */
  #finishStream(payload: StreamFinishedPayload): void {
    const outcome = applyStreamFinished(this.#streams, payload);
    this.#streams = outcome.streams;
    this.#clearLiveTimer();
    if (outcome.message === undefined) {
      this.#set({ streams: [...this.#streams] });
      return;
    }
    // `#apply` already flushes + persists under the new message list; include
    // the stream removal in the same snapshot so React renders one frame.
    this.#apply((messages) => mergeMessages(messages, [outcome.message as MessageView]), {
      streams: [...this.#streams],
    });
  }

  #scheduleLive(): void {
    if (this.#disposed) return;
    if (this.#liveFlushMs === 0) {
      this.#set({ streams: [...this.#streams] });
      return;
    }
    if (this.#liveTimer !== null) return;
    this.#liveTimer = setTimeout(() => {
      this.#liveTimer = null;
      if (!this.#disposed) this.#set({ streams: [...this.#streams] });
    }, this.#liveFlushMs);
  }

  #clearLiveTimer(): void {
    if (this.#liveTimer !== null) {
      clearTimeout(this.#liveTimer);
      this.#liveTimer = null;
    }
  }

  #delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function lastSeqOfLocal(messages: MessageView[]): number {
  let last = 0;
  for (const message of messages) {
    const seq = message.seq;
    if (seq !== undefined && seq > last) last = seq;
  }
  return last;
}

function maxSeqOf(messages: MessageView[]): number | undefined {
  let max: number | undefined;
  for (const message of messages) {
    const seq = message.seq;
    if (seq === undefined) continue;
    if (max === undefined || seq > max) max = seq;
  }
  return max;
}
