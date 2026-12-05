/**
 * The pure state machine behind the Feishu-style streaming card.
 *
 * These tests pin the behaviour the UI relies on: text accumulates in order,
 * tool steps merge by id (a `tool_end` never renames or resets a step), the
 * finished frame swaps the bubble for the durable row, and the durable row is
 * written to `localStorage` *with* its tool calls so an F5 rebuilds the card.
 */

import { describe, expect, it } from 'vitest';
import type {
  AgentMeshClient,
  MessageToolCall,
  MessageView,
  StreamDeltaPayload,
  StreamFinishedPayload,
  StreamStartedPayload,
} from '@agentmesh/sdk';

import { ChannelHistoryStore } from '../src/lib/channel-history-store.js';
import {
  cacheKey,
  evictOldestChannelCaches,
  readChannelCache,
  writeChannelCache,
  type CacheStorage,
} from '../src/lib/message-cache.js';
import {
  applyStreamDelta,
  applyStreamFinished,
  applyStreamStarted,
  formatDuration,
  mergeToolCall,
  summarizeToolCalls,
  type LiveStream,
} from '../src/lib/streaming.js';

function started(overrides: Partial<StreamStartedPayload> = {}): StreamStartedPayload {
  return {
    streamId: 'strm_1',
    channelId: 'chan-1',
    agentId: 'agt_ai',
    agentName: 'Coder',
    startedAt: 1_000,
    ...overrides,
  };
}

function delta(overrides: Partial<StreamDeltaPayload> = {}): StreamDeltaPayload {
  return {
    streamId: 'strm_1',
    channelId: 'chan-1',
    deltaSeq: 1,
    at: 1_100,
    ...overrides,
  };
}

function tool(overrides: Partial<MessageToolCall> = {}): MessageToolCall {
  return { id: 'call_1', name: 'bash', status: 'running', startedAt: 1_050, ...overrides };
}

function finished(overrides: Partial<StreamFinishedPayload> = {}): StreamFinishedPayload {
  return {
    streamId: 'strm_1',
    channelId: 'chan-1',
    messageId: 'msg_1',
    seq: 42,
    senderId: 'agt_ai',
    text: '完成',
    toolCalls: [tool({ status: 'success', finishedAt: 1_300 })],
    status: 'completed',
    deltaSeq: 3,
    createdAt: 1_400,
    ...overrides,
  };
}

describe('stream reducers', () => {
  it('opens one bubble and ignores a duplicate started frame', () => {
    const once = applyStreamStarted([], started());
    expect(once).toHaveLength(1);
    expect(once[0]).toMatchObject({ streamId: 'strm_1', text: '', toolCalls: [] });
    expect(applyStreamStarted(once, started())).toHaveLength(1);
  });

  it('accumulates text deltas in arrival order', () => {
    const live: LiveStream[] = applyStreamStarted([], started());
    const a = applyStreamDelta(live, delta({ deltaSeq: 1, textDelta: '正在' }));
    const b = applyStreamDelta(a, delta({ deltaSeq: 2, textDelta: '检查' }));
    expect(b[0]?.text).toBe('正在检查');
    expect(b[0]?.updatedAt).toBe(1_100);
  });

  it('renders a delta that arrives before its started frame', () => {
    const live = applyStreamDelta([], delta({ textDelta: '迟到的答案' }), 'AI');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ streamId: 'strm_1', agentName: 'AI', text: '迟到的答案' });
  });

  it('merges tool steps by id and keeps the title/start time', () => {
    const live = applyStreamStarted([], started());
    const running = applyStreamDelta(
      live,
      delta({ deltaSeq: 1, toolCall: tool({ title: '跑测试', input: 'npm test' }) }),
    );
    const done = applyStreamDelta(
      running,
      delta({
        deltaSeq: 2,
        toolCall: tool({ status: 'success', output: '1072 passed', finishedAt: 1_300 }),
      }),
    );
    expect(done[0]?.toolCalls).toHaveLength(1);
    expect(done[0]?.toolCalls[0]).toMatchObject({
      id: 'call_1',
      name: 'bash',
      title: '跑测试',
      status: 'success',
      input: 'npm test',
      output: '1072 passed',
      startedAt: 1_050,
      finishedAt: 1_300,
    });
  });

  it('mergeToolCall appends new ids and preserves call order', () => {
    const calls = mergeToolCall(mergeToolCall([], tool({ id: 'a' })), tool({ id: 'b' }));
    expect(calls.map((call) => call.id)).toEqual(['a', 'b']);
  });

  it('replaces the bubble with the durable message on finish', () => {
    const live = applyStreamStarted([], started());
    const outcome = applyStreamFinished(live, finished());
    expect(outcome.streams).toHaveLength(0);
    expect(outcome.message).toMatchObject({
      messageId: 'msg_1',
      seq: 42,
      body: '完成',
      senderId: 'agt_ai',
    });
    expect(outcome.message?.toolCalls).toHaveLength(1);
  });

  it('drops a finished stream with seq 0 without inventing a message', () => {
    const live = applyStreamStarted([], started());
    const outcome = applyStreamFinished(live, finished({ seq: 0, text: '', toolCalls: [] }));
    expect(outcome.streams).toHaveLength(0);
    expect(outcome.message).toBeUndefined();
  });
});

describe('card summaries', () => {
  it('formats elapsed time compactly', () => {
    expect(formatDuration(350)).toBe('350ms');
    expect(formatDuration(2_800)).toBe('2.8s');
    expect(formatDuration(12_400)).toBe('12s');
    expect(formatDuration(65_000)).toBe('1m 05s');
  });

  it('shows a running count while steps execute', () => {
    const summary = summarizeToolCalls([tool(), tool({ id: 'call_2', status: 'success' })], {
      streaming: true,
      now: 2_500,
    });
    expect(summary.icon).toBe('⏳');
    expect(summary.text).toContain('1/2');
    expect(summary.running).toBe(1);
  });

  it('collapses to a success line, or a warning when a step failed', () => {
    const ok = summarizeToolCalls(
      [tool({ status: 'success', finishedAt: 3_800 }), tool({ id: 'b', status: 'success' })],
      { startedAt: 1_000 },
    );
    expect(ok.icon).toBe('✅');
    expect(ok.text).toBe('已完成 2 项工具调用 · 耗时 2.8s');

    const failed = summarizeToolCalls(
      [tool({ status: 'success', finishedAt: 3_400 }), tool({ id: 'b', status: 'error' })],
      { startedAt: 1_000 },
    );
    expect(failed.icon).toBe('⚠️');
    expect(failed.text).toContain('1 项失败');
  });
});

// ---------------------------------------------------------------------------
// Store integration: transient frames in, durable row + cache out
// ---------------------------------------------------------------------------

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

function quotaStorage(limit: number): CacheStorage {
  const map = new Map<string, string>();
  const size = (): number => Array.from(map.values()).reduce((total, v) => total + v.length, 0);
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      const previous = map.get(key)?.length ?? 0;
      if (size() - previous + value.length > limit) {
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      }
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function message(seq: number, toolCalls?: MessageToolCall[]): MessageView {
  return {
    messageId: `m-${String(seq)}`,
    channelId: 'chan-1',
    senderId: 'agt_ai',
    body: `body ${String(seq)}`,
    seq,
    createdAt: 1_700_000_000_000 + seq,
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

const page = (messages: MessageView[]) => ({
  channelId: 'chan-1',
  messages,
  channelTotal: messages.length,
  limit: 100,
  nextBeforeSeq: null,
  nextAfterSeq: null,
  hasMoreBefore: false,
  hasMoreAfter: false,
});

function fakeClient() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const client = {
    history: async () => page([]),
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = handlers.get(event);
      if (set === undefined) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    emit: (event: string, payload: unknown) => {
      for (const handler of Array.from(handlers.get(event) ?? [])) handler(payload);
    },
    onConnection: () => () => {},
    listenerCount: (event: string) => handlers.get(event)?.size ?? 0,
  };
  return client;
}

const scope = { workspaceId: 'ws-1', agentId: 'agt_ai', channelId: 'chan-1' };
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('ChannelHistoryStore streaming', () => {
  it('renders live bubbles and swaps them for the durable row (tool calls included)', async () => {
    const storage = fakeStorage();
    const client = fakeClient();
    const store = new ChannelHistoryStore({
      client: client as unknown as AgentMeshClient,
      scope,
      ready: true,
      storage,
      // Synchronous flush keeps the assertions deterministic.
      liveFlushMs: 0,
    });
    store.start();
    await flush();

    client.emit('message.stream.started', started());
    expect(store.getSnapshot().streams.map((stream) => stream.streamId)).toEqual(['strm_1']);

    client.emit('message.stream.delta', delta({ textDelta: '正在写代码' }));
    client.emit('message.stream.delta', delta({ deltaSeq: 2, toolCall: tool() }));
    const live = store.getSnapshot().streams[0];
    expect(live?.text).toBe('正在写代码');
    expect(live?.toolCalls).toHaveLength(1);

    client.emit('message.stream.finished', finished());
    const snapshot = store.getSnapshot();
    expect(snapshot.streams).toHaveLength(0);
    expect(snapshot.messages.map((m) => m.seq)).toEqual([42]);
    expect(snapshot.messages[0]?.toolCalls?.[0]?.status).toBe('success');
    expect(snapshot.lastSeq).toBe(42);

    // The refresh path: the cache holds the full card, tools included.
    const cached = readChannelCache(storage, scope);
    expect(cached?.messages[0]?.body).toBe('完成');
    expect(cached?.messages[0]?.toolCalls).toHaveLength(1);

    // A `seq: 0` close only drops the bubble.
    client.emit('message.stream.started', started({ streamId: 'strm_2' }));
    client.emit('message.stream.finished', finished({ streamId: 'strm_2', seq: 0, text: '', toolCalls: [] }));
    expect(store.getSnapshot().streams).toHaveLength(0);
    expect(store.getSnapshot().messages).toHaveLength(1);

    store.dispose();
    expect(client.listenerCount('message.stream.delta')).toBe(0);
  });

  it('keeps both tool cards when two thin message.new frames beat their stream.finished', async () => {
    const storage = fakeStorage();
    const client = fakeClient();
    const store = new ChannelHistoryStore({
      client: client as unknown as AgentMeshClient,
      scope,
      ready: true,
      storage,
      liveFlushMs: 0,
    });
    store.start();
    await flush();

    const calls: Array<{ id: string; seq: number }> = [
      { id: 'msg_101', seq: 101 },
      { id: 'msg_102', seq: 102 },
    ];
    for (const [index, item] of calls.entries()) {
      const streamId = `strm_${String(index + 1)}`;
      client.emit('message.stream.started', started({ streamId, startedAt: 1_000 + index * 100 }));
      client.emit(
        'message.stream.delta',
        delta({ streamId, deltaSeq: 1, textDelta: `第${String(index + 1)}条`, at: 1_100 + index * 100 }),
      );
      // The race: the durable row's thin fan-out wins the network before the
      // rich finish frame. `message.new` has `content`, no `toolCalls`.
      client.emit('message.new', {
        messageId: item.id,
        channelId: 'chan-1',
        senderId: 'agt_ai',
        content: `第${String(index + 1)}条完成`,
        seq: item.seq,
        createdAt: 1_200 + index * 100,
      });
      client.emit(
        'message.stream.finished',
        finished({
          streamId,
          messageId: item.id,
          seq: item.seq,
          text: `第${String(index + 1)}条完成`,
          createdAt: 1_200 + index * 100,
          toolCalls: [
            tool({
              id: `call_${String(index)}_a`,
              name: 'shell',
              status: 'success',
              output: 'v22.23.2',
              finishedAt: 1_300,
            }),
            tool({
              id: `call_${String(index)}_b`,
              name: 'read_file',
              status: 'success',
              output: '5 acceptance cases loaded',
              finishedAt: 1_400,
            }),
          ],
        }),
      );
    }

    const snapshot = store.getSnapshot();
    expect(snapshot.streams).toHaveLength(0);
    expect(snapshot.messages.map((m) => m.seq)).toEqual([101, 102]);
    for (const message of snapshot.messages) {
      expect(message.toolCalls).toHaveLength(2);
      expect(message.toolCalls?.[0]?.output).toBe('v22.23.2');
      expect(message.toolCalls?.[1]?.name).toBe('read_file');
    }

    const cached = readChannelCache(storage, scope);
    expect(cached?.messages.map((m) => m.seq)).toEqual([101, 102]);
    expect(cached?.messages.every((m) => (m.toolCalls?.length ?? 0) === 2)).toBe(true);

    store.dispose();
  });
});

describe('message cache under quota pressure', () => {
  it('evicts the oldest other channel to make room for a big streaming reply', () => {
    const storage = quotaStorage(6_000);
    // Two small channels fill the budget in insertion order.
    expect(writeChannelCache(storage, { ...scope, channelId: 'old-1' }, [message(1)])).not.toBeNull();
    expect(writeChannelCache(storage, { ...scope, channelId: 'old-2' }, [message(2)])).not.toBeNull();

    const big = message(3, Array.from({ length: 8 }, (_value, index) =>
      tool({ id: `call_${String(index)}`, output: 'x'.repeat(200) }),
    ));
    const written = writeChannelCache(storage, scope, [big]);
    expect(written).not.toBeNull();
    // Room was made by dropping a neighbour, never by throwing.
    expect(readChannelCache(storage, { ...scope, channelId: 'old-1' })).toBeNull();
    expect(readChannelCache(storage, scope)?.messages[0]?.toolCalls).toHaveLength(8);
  });

  it('evicts the oldest entry first and reports how many it dropped', () => {
    const storage = fakeStorage();
    writeChannelCache(storage, { ...scope, channelId: 'chan-old' }, [{ ...message(1), channelId: 'chan-old' }]);
    writeChannelCache(storage, { ...scope, channelId: 'chan-new' }, [{ ...message(2), channelId: 'chan-new' }]);
    // Rewrite the timestamps so "oldest" is explicit, not clock-dependent.
    for (const [channelId, savedAt] of [['chan-old', 100], ['chan-new', 200]] as const) {
      const key = cacheKey({ ...scope, channelId });
      const payload = JSON.parse(storage.getItem(key) ?? '{}') as { messages: MessageView[] };
      storage.setItem(key, JSON.stringify({ ...payload, savedAt }));
    }

    const keep = cacheKey({ ...scope, channelId: 'chan-keep' });
    expect(evictOldestChannelCaches(storage, keep, 1)).toBe(1);
    expect(readChannelCache(storage, { ...scope, channelId: 'chan-old' })).toBeNull();
    expect(readChannelCache(storage, { ...scope, channelId: 'chan-new' })).not.toBeNull();
    expect(evictOldestChannelCaches(storage, keep, 5)).toBe(1);
  });

  it('gives up gracefully instead of throwing when nothing can be freed', () => {
    const storage = quotaStorage(10);
    expect(() => writeChannelCache(storage, scope, [message(1)])).not.toThrow();
    expect(readChannelCache(storage, scope)).toBeNull();
  });
});
