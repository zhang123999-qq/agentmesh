import { describe, expect, it } from 'vitest';

import {
  MAX_CACHED_MESSAGES,
  MESSAGE_CACHE_VERSION,
  cacheKey,
  clearMessageCaches,
  dropChannelCache,
  lastSeqOf,
  mergeMessages,
  readChannelCache,
  trimMessages,
  writeChannelCache,
  type CacheStorage,
} from '../src/lib/message-cache.js';
import type { MessageToolCall, MessageView } from '@agentmesh/sdk';

/**
 * Local per-channel cache: the layer that lets an F5 / cold start paint the
 * conversation before the socket is up. These tests pin namespacing, trimming,
 * dedupe and the "corrupt entry must not brick the page" behaviour.
 */

function fakeStorage(initial: Record<string, string> = {}, maxValueLength = Number.POSITIVE_INFINITY) {
  const map = new Map(Object.entries(initial));
  const storage: CacheStorage & { dump: () => Record<string, string> } = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > maxValueLength) throw new Error('QuotaExceededError');
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    dump: () => Object.fromEntries(map),
  };
  return storage;
}

function message(seq: number, overrides: Partial<MessageView> = {}): MessageView {
  return {
    messageId: `m-${seq}`,
    channelId: 'chan-1',
    senderId: 'agt_1',
    body: `body ${seq}`,
    seq,
    createdAt: 1_700_000_000_000 + seq,
    ...overrides,
  };
}

const scope = { workspaceId: 'ws-1', agentId: 'agt_1', channelId: 'chan-1' };

function tool(id: string, overrides: Partial<MessageToolCall> = {}): MessageToolCall {
  return {
    id,
    name: 'shell',
    status: 'success',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_000_500,
    ...overrides,
  };
}

describe('message cache', () => {
  it('namespaces the key by workspace, account and channel', () => {
    const base = cacheKey(scope);
    expect(base).toContain('ws-1');
    expect(base).toContain('chan-1');
    expect(cacheKey({ ...scope, agentId: 'agt_2' })).not.toBe(base);
    expect(cacheKey({ ...scope, workspaceId: 'ws-2' })).not.toBe(base);
    expect(cacheKey({ ...scope, channelId: 'chan-2' })).not.toBe(base);
    // Slashes/colons in an id must not break the key structure.
    expect(cacheKey({ ...scope, channelId: 'a/b:c' })).not.toContain('a/b:c');
  });

  it('round-trips a page and reports the seq watermark', () => {
    const storage = fakeStorage();
    const written = writeChannelCache(storage, scope, [message(1), message(2), message(3)]);
    expect(written?.lastSeq).toBe(3);

    const read = readChannelCache(storage, scope);
    expect(read?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(read?.lastSeq).toBe(3);
    expect(readChannelCache(storage, { ...scope, channelId: 'other' })).toBeNull();
  });

  it('keeps only the newest 200 messages', () => {
    const storage = fakeStorage();
    const all = Array.from({ length: 250 }, (_, index) => message(index + 1));
    writeChannelCache(storage, scope, all);

    const read = readChannelCache(storage, scope);
    expect(read?.messages).toHaveLength(MAX_CACHED_MESSAGES);
    expect(read?.messages[0]?.seq).toBe(51);
    expect(read?.lastSeq).toBe(250);

    const trimmed = trimMessages(all, 10);
    expect(trimmed.map((m) => m.seq)).toEqual([241, 242, 243, 244, 245, 246, 247, 248, 249, 250]);
  });

  it('merges pages by seq, then by messageId, ascending', () => {
    const merged = mergeMessages(
      [message(3), message(1)],
      [message(2), message(3, { body: 'duplicate copy' })],
    );
    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(merged.find((m) => m.seq === 3)?.body).toBe('body 3');

    const noSeq = { ...message(0), seq: undefined, messageId: 'live-1' };
    const deduped = mergeMessages([noSeq], [{ ...noSeq, body: 'again' }]);
    expect(deduped).toHaveLength(1);
    expect(lastSeqOf([message(7), message(9), noSeq])).toBe(9);
  });

  it('merges a thin live row into the rich streamed row without dropping tools', () => {
    const thin: MessageView = {
      messageId: 'm-42',
      channelId: 'chan-1',
      senderId: 'agt_ai',
      content: '完成',
      seq: 42,
      createdAt: 1_700_000_000_042,
    };
    const rich: MessageView = {
      ...thin,
      body: '完成',
      toolCalls: [
        tool('call_1', { name: 'shell', output: 'v22.23.2', title: '检查 Node' }),
        tool('call_2', { name: 'read_file', output: '5 acceptance cases loaded' }),
      ],
    };

    // Both orders must end with the full card and keep the original cursor.
    for (const merged of [mergeMessages([thin], [rich]), mergeMessages([rich], [thin])]) {
      expect(merged).toHaveLength(1);
      expect(merged[0]?.seq).toBe(42);
      expect(merged[0]?.createdAt).toBe(thin.createdAt);
      expect(merged[0]?.toolCalls).toHaveLength(2);
      expect(merged[0]?.toolCalls?.[0]?.output).toBe('v22.23.2');
      expect(merged[0]?.toolCalls?.[1]?.name).toBe('read_file');
    }
  });

  it('field-merges equal-length tool lists instead of letting the thin copy win', () => {
    const thin = message(43, {
      toolCalls: [tool('call_1', { status: 'running', finishedAt: undefined })],
    });
    const rich = message(43, {
      toolCalls: [tool('call_1', { status: 'success', output: 'done', finishedAt: 1_700_000_001_000 })],
    });

    const merged = mergeMessages([thin], [rich]);
    expect(merged[0]?.toolCalls).toHaveLength(1);
    expect(merged[0]?.toolCalls?.[0]).toMatchObject({
      status: 'success',
      output: 'done',
      finishedAt: 1_700_000_001_000,
    });
  });

  it('preserves the assigned seq when a seq-less twin arrives first', () => {
    const twin = { ...message(0), messageId: 'm-live', seq: undefined, content: 'live' };
    const durable = { ...twin, body: 'live reply', seq: 77 };
    const merged = mergeMessages([twin], [durable]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.seq).toBe(77);
    expect(merged[0]?.messageId).toBe('m-live');
  });

  it('uses cache version 2 and discards a poisoned v1 entry', () => {
    expect(MESSAGE_CACHE_VERSION).toBe(2);
    const storage = fakeStorage({
      [cacheKey(scope)]: JSON.stringify({ v: 1, messages: [message(1)] }),
    });
    expect(readChannelCache(storage, scope)).toBeNull();
    expect(storage.getItem(cacheKey(scope))).toBeNull();
  });

  it('merges a new page into the previous entry instead of replacing it', () => {
    const storage = fakeStorage();
    writeChannelCache(storage, scope, [message(1), message(2)]);
    writeChannelCache(storage, scope, [message(2), message(3)]);

    expect(readChannelCache(storage, scope)?.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  it('drops corrupt, foreign and version-mismatched entries', () => {
    const corrupt = fakeStorage({ [cacheKey(scope)]: '{not json' });
    expect(readChannelCache(corrupt, scope)).toBeNull();
    expect(corrupt.getItem(cacheKey(scope))).toBeNull();

    const foreign = fakeStorage({
      [cacheKey(scope)]: JSON.stringify({ v: 2, messages: [message(1, { channelId: 'other' })] }),
    });
    expect(readChannelCache(foreign, scope)).toBeNull();

    const oldVersion = fakeStorage({
      [cacheKey(scope)]: JSON.stringify({ v: 1, messages: [message(1)] }),
    });
    expect(readChannelCache(oldVersion, scope)).toBeNull();

    const garbageRows = fakeStorage({
      [cacheKey(scope)]: JSON.stringify({ v: 2, messages: [{ nope: true }] }),
    });
    expect(readChannelCache(garbageRows, scope)).toBeNull();
  });

  it('degrades to a smaller page when the browser quota is full', () => {
    const storage = fakeStorage({}, 12_000);
    const messages = Array.from({ length: 120 }, (_, index) => message(index + 1));
    const written = writeChannelCache(storage, scope, messages);

    expect(written).not.toBeNull();
    expect(written?.messages.length).toBeLessThanOrEqual(50);
    expect(readChannelCache(storage, scope)?.messages.length).toBe(written?.messages.length);
  });

  it('clears every channel and the index on logout', () => {
    const storage = fakeStorage();
    writeChannelCache(storage, scope, [message(1)]);
    writeChannelCache(storage, { ...scope, channelId: 'chan-2' }, [
      message(2, { channelId: 'chan-2' }),
    ]);
    expect(Object.keys(storage.dump()).length).toBeGreaterThan(2);

    clearMessageCaches(storage);
    expect(Object.keys(storage.dump())).toEqual([]);
  });

  it('drops a single channel without touching the others', () => {
    const storage = fakeStorage();
    writeChannelCache(storage, scope, [message(1)]);
    writeChannelCache(storage, { ...scope, channelId: 'chan-2' }, [
      message(2, { channelId: 'chan-2' }),
    ]);

    dropChannelCache(storage, scope);
    expect(readChannelCache(storage, scope)).toBeNull();
    expect(readChannelCache(storage, { ...scope, channelId: 'chan-2' })?.messages).toHaveLength(1);
  });

  it('survives a storage that refuses every write', () => {
    const storage = fakeStorage({}, 0);
    expect(writeChannelCache(storage, scope, [message(1)])).toBeNull();
    expect(readChannelCache(storage, scope)).toBeNull();
    expect(writeChannelCache(undefined, scope, [message(1)])).toBeNull();
  });
});