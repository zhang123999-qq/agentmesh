import { describe, expect, it, vi } from 'vitest';
import type { AgentMeshClient, MessageView } from '@agentmesh/sdk';

import { ChannelHistoryStore, DEFAULT_PAGE_SIZE } from '../src/lib/channel-history-store.js';
import { readChannelCache, writeChannelCache, type CacheStorage } from '../src/lib/message-cache.js';

/**
 * The controller behind `/chat` and `/dashboard/channels`.
 *
 * The bug being pinned: an F5 (or a reconnect after a silent token rotation)
 * used to leave the page empty because history was never re-pulled, or was
 * filtered through the process-wide seq registry. Here we assert the three
 * guarantees the fix rests on:
 *
 * - no `message.history` until `ready` (the handshake bound the identity);
 * - a fresh store per refresh/reconnect *does* pull history again;
 * - the cached page paints first and is merged (deduped by seq) with the
 *   server page, then written back.
 */

function fakeStorage(): CacheStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function message(seq: number): MessageView {
  return {
    messageId: `m-${seq}`,
    channelId: 'chan-1',
    senderId: 'agt_1',
    body: `body ${seq}`,
    seq,
    createdAt: 1_700_000_000_000 + seq,
  };
}

function page(
  messages: MessageView[],
  extra: Partial<{
    channelTotal: number;
    hasMoreBefore: boolean;
    hasMoreAfter: boolean;
    nextBeforeSeq: number | null;
    nextAfterSeq: number | null;
  }> = {},
) {
  return {
    channelId: 'chan-1',
    messages,
    channelTotal: extra.channelTotal ?? messages.length,
    limit: DEFAULT_PAGE_SIZE,
    nextBeforeSeq: extra.nextBeforeSeq ?? null,
    nextAfterSeq: extra.nextAfterSeq ?? null,
    hasMoreBefore: extra.hasMoreBefore ?? false,
    hasMoreAfter: extra.hasMoreAfter ?? false,
  };
}

function fakeClient() {
  // Event-aware: the store also subscribes to the three transient stream
  // events, so a global listener set would feed a `message.new` payload into
  // the stream reducers.
  const listeners = new Map<string, Set<(payload: MessageView) => void>>();
  const connectionListeners = new Set<(event: { status: string }) => void>();
  const history = vi.fn();
  const client = {
    history,
    on: vi.fn((event: string, handler: (payload: MessageView) => void) => {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    }),
    onConnection: vi.fn((handler: (event: { status: string }) => void) => {
      connectionListeners.add(handler);
      return () => connectionListeners.delete(handler);
    }),
    emit: (payload: MessageView, event = 'message.new') => {
      for (const listener of Array.from(listeners.get(event) ?? [])) listener(payload);
    },
    emitConnection: (status: string) => {
      for (const listener of Array.from(connectionListeners)) listener({ status });
    },
    listenerCount: (event?: string) =>
      event === undefined
        ? Array.from(listeners.values()).reduce((total, set) => total + set.size, 0)
        : (listeners.get(event)?.size ?? 0),
    connectionCount: () => connectionListeners.size,
  };
  return {
    client: client as unknown as AgentMeshClient,
    history,
    emit: client.emit,
    emitConnection: client.emitConnection,
    clientRaw: client,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const scope = { workspaceId: 'ws-1', agentId: 'agt_1', channelId: 'chan-1' };

describe('ChannelHistoryStore', () => {
  it('does not call message.history before the session is ready', () => {
    const storage = fakeStorage();
    const { client, history } = fakeClient();
    const store = new ChannelHistoryStore({ client, scope, ready: false, storage });

    store.start();

    expect(history).not.toHaveBeenCalled();
    expect(store.getSnapshot().loading).toBe(true);
    store.dispose();
  });

  it('pulls the newest 100 messages once ready and hydrates from the cache first', async () => {
    const storage = fakeStorage();
    writeChannelCache(storage, scope, [message(1), message(2)]);

    const { client, history } = fakeClient();
    history.mockResolvedValue(page([message(2), message(3)], { hasMoreBefore: true }));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });

    // Stale-while-revalidate: the cached rows are visible synchronously.
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2]);

    store.start();
    await flush();

    expect(history).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledWith({ channelId: 'chan-1', limit: DEFAULT_PAGE_SIZE });
    const snapshot = store.getSnapshot();
    expect(snapshot.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(snapshot.loading).toBe(false);
    expect(snapshot.hasMoreBefore).toBe(true);
    expect(snapshot.lastSeq).toBe(3);
    // And the merged page is written back for the next refresh.
    expect(readChannelCache(storage, scope)?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);

    store.dispose();
  });

  it('re-pulls history on every reconnect (a rebuilt store), never from the seq registry', async () => {
    const storage = fakeStorage();
    const { client, history } = fakeClient();
    history.mockResolvedValueOnce(page([message(1)]));
    history.mockResolvedValueOnce(page([message(1), message(2)]));

    const first = new ChannelHistoryStore({ client, scope, ready: true, storage });
    first.start();
    await flush();
    first.dispose();

    // What the hook does when `sessionReady` flips after a reconnect.
    const second = new ChannelHistoryStore({ client, scope, ready: true, storage });
    expect(second.getSnapshot().messages.map((m) => m.seq)).toEqual([1]);

    second.start();
    await flush();

    expect(history).toHaveBeenCalledTimes(2);
    expect(second.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2]);
    second.dispose();
  });

  it('retries a transient handshake race, then succeeds', async () => {
    const storage = fakeStorage();
    const { client, history } = fakeClient();
    const notConnected = Object.assign(new Error('Client is not connected'), { code: 1006 });
    history.mockRejectedValueOnce(notConnected).mockResolvedValueOnce(page([message(5)]));

    const store = new ChannelHistoryStore({
      client,
      scope,
      ready: true,
      storage,
      attempts: 3,
      retryDelayMs: 0,
    });
    store.start();
    await flush();
    await flush();

    expect(history).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([5]);
    store.dispose();
  });

  it('reports a terminal failure and keeps the cached page on screen', async () => {
    const storage = fakeStorage();
    writeChannelCache(storage, scope, [message(1)]);
    const { client, history } = fakeClient();
    history.mockRejectedValue(new Error('boom'));
    const onError = vi.fn();

    const store = new ChannelHistoryStore({ client, scope, ready: true, storage, onError });
    store.start();
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1]);
    expect(store.getSnapshot().loading).toBe(false);
    store.dispose();
  });

  it('merges live pushes by seq and persists them without duplicates', async () => {
    const storage = fakeStorage();
    const { client, history, emit } = fakeClient();
    history.mockResolvedValue(page([message(1)]));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });
    store.start();
    await flush();

    emit(message(2));
    emit(message(2));
    emit({ ...message(9), channelId: 'other' });

    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(readChannelCache(storage, scope)?.messages.map((m) => m.seq)).toEqual([1, 2]);
    store.dispose();
  });

  it('backfills a seq hole with afterSeq and keeps the newest row visible meanwhile', async () => {
    const storage = fakeStorage();
    const { client, history, emit } = fakeClient();
    history
      .mockResolvedValueOnce(page([message(1)]))
      .mockResolvedValueOnce(page([message(2), message(3), message(4)]));
    const store = new ChannelHistoryStore({
      client,
      scope,
      ready: true,
      storage,
      gapFillDelayMs: 0,
    });
    store.start();
    await flush();

    emit(message(4));

    // The live row is painted immediately; the hole is repaired in the
    // background instead of waiting for a manual refresh.
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 4]);
    await flush();
    expect(history).toHaveBeenLastCalledWith({
      channelId: 'chan-1',
      afterSeq: 1,
      limit: DEFAULT_PAGE_SIZE,
    });

    await flush();

    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(store.getSnapshot().lastSeq).toBe(4);
    expect(readChannelCache(storage, scope)?.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    store.dispose();
  });

  it('pages through a large hole instead of stopping at the first chunk', async () => {
    const storage = fakeStorage();
    const { client, history, emit } = fakeClient();
    history
      .mockResolvedValueOnce(page([message(1)]))
      .mockResolvedValueOnce(page([message(2), message(3)], { hasMoreAfter: true }))
      .mockResolvedValueOnce(page([message(4), message(5)], { hasMoreAfter: false }));
    const store = new ChannelHistoryStore({
      client,
      scope,
      ready: true,
      storage,
      gapFillDelayMs: 0,
      pageSize: 2,
    });
    store.start();
    await flush();

    emit(message(5));
    await flush();
    await flush();
    await flush();

    expect(history).toHaveBeenNthCalledWith(2, {
      channelId: 'chan-1',
      afterSeq: 1,
      limit: 2,
    });
    expect(history).toHaveBeenNthCalledWith(3, {
      channelId: 'chan-1',
      afterSeq: 3,
      limit: 2,
    });
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    store.dispose();
  });

  it('does not call history for a contiguous live row', async () => {
    const storage = fakeStorage();
    const { client, history, emit } = fakeClient();
    history.mockResolvedValue(page([message(1)]));
    const store = new ChannelHistoryStore({
      client,
      scope,
      ready: true,
      storage,
      gapFillDelayMs: 0,
    });
    store.start();
    await flush();

    emit(message(2));
    await flush();
    await flush();

    expect(history).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2]);
    store.dispose();
  });

  it('accepts the message.created twin and lets the seq-bearing copy replace it', async () => {
    const storage = fakeStorage();
    const { client, history, emit } = fakeClient();
    history.mockResolvedValue(page([message(1)]));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });
    store.start();
    await flush();

    const twin = { ...message(2), seq: undefined };
    emit(twin, 'message.created');
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, undefined]);

    emit(message(2), 'message.new');
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(store.getSnapshot().messages).toHaveLength(2);
    store.dispose();
  });

  it('re-pulls the newest page when an existing store reconnects', async () => {
    const storage = fakeStorage();
    const { client, history, emitConnection } = fakeClient();
    history.mockResolvedValueOnce(page([message(1)]));
    history.mockResolvedValueOnce(page([message(1), message(2), message(3)]));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });
    store.start();
    await flush();

    // The first `connected` is the handshake the store was created for.
    emitConnection('connected');
    await flush();
    expect(history).toHaveBeenCalledTimes(1);

    // A later recovery (socket dropped and came back) must not rely on replay.
    emitConnection('connected');
    await flush();
    expect(history).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    store.dispose();
  });

  it('pages backwards with beforeSeq and forwards with afterSeq', async () => {
    const storage = fakeStorage();
    const { client, history } = fakeClient();
    history.mockResolvedValueOnce(page([message(5), message(6)], { hasMoreBefore: true }));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });
    store.start();
    await flush();

    history.mockResolvedValueOnce(page([message(3), message(4)], { hasMoreBefore: false }));
    store.loadOlder();
    await flush();
    expect(history).toHaveBeenLastCalledWith({
      channelId: 'chan-1',
      beforeSeq: 5,
      limit: DEFAULT_PAGE_SIZE,
    });
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([3, 4, 5, 6]);
    expect(store.getSnapshot().hasMoreBefore).toBe(false);

    history.mockResolvedValueOnce(page([message(7)], { hasMoreAfter: false }));
    store.loadNewer();
    await flush();
    expect(history).toHaveBeenLastCalledWith({
      channelId: 'chan-1',
      afterSeq: 6,
      limit: DEFAULT_PAGE_SIZE,
    });
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([3, 4, 5, 6, 7]);
    store.dispose();
  });

  it('stops listening and mutating after dispose', async () => {
    const storage = fakeStorage();
    const { client, history, emit, clientRaw } = fakeClient();
    history.mockResolvedValue(page([message(1)]));
    const store = new ChannelHistoryStore({ client, scope, ready: true, storage });
    store.start();
    await flush();

    // `message.new` + `message.created` + three transient stream frames, plus
    // one connection listener for reconnect catch-up.
    expect(clientRaw.listenerCount()).toBe(5);
    expect(clientRaw.connectionCount()).toBe(1);
    store.dispose();
    expect(clientRaw.listenerCount()).toBe(0);
    expect(clientRaw.connectionCount()).toBe(0);

    emit(message(2));
    expect(store.getSnapshot().messages.map((m) => m.seq)).toEqual([1]);
    store.reload();
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('renders nothing (and does not call the network) without a channel', () => {
    const { client, history } = fakeClient();
    const store = new ChannelHistoryStore({ client, scope: null, ready: true, storage: fakeStorage() });
    store.start();

    expect(history).not.toHaveBeenCalled();
    expect(store.getSnapshot().messages).toEqual([]);
    expect(store.getSnapshot().loading).toBe(false);
    store.dispose();
  });
});