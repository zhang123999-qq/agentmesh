/**
 * Deterministic browser harness for the P0 tool-card race.
 *
 * It mounts the real `ChannelHistoryStore` + `AssistantMessageBody` in Chromium
 * and replays the exact production order: `message.stream.started` →
 * `message.new` (thin, no toolCalls) → `message.stream.finished` (rich). The
 * runner then reloads twice and checks the card survives both the server
 * history path and the localStorage path.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentMeshClient, MessageToolCall, MessageView } from '@agentmesh/sdk';

import { AssistantMessageBody } from '../../src/components/assistant-message';
import {
  ChannelHistoryStore,
  type ChannelHistorySnapshot,
} from '../../src/lib/channel-history-store';

const CHANNEL_ID = 'chn_e2e_race';
const AGENT_ID = 'agt_e2e_ai';

const TOOLS: readonly MessageToolCall[] = [
  {
    id: 'call_shell',
    name: 'shell',
    title: '检查 Node 版本',
    status: 'success',
    input: 'node --version',
    output: 'v22.23.2',
    startedAt: 1_700_000_000_100,
    finishedAt: 1_700_000_000_600,
  },
  {
    id: 'call_read',
    name: 'read_file',
    title: '读取验收用例',
    status: 'success',
    input: 'acceptance.md',
    output: '5 acceptance cases loaded',
    startedAt: 1_700_000_000_700,
    finishedAt: 1_700_000_001_200,
  },
];

function durableMessage(index: number, text: string): MessageView {
  const seq = 100 + index;
  return {
    messageId: `msg_e2e_${String(index)}`,
    channelId: CHANNEL_ID,
    senderId: AGENT_ID,
    body: text,
    content: text,
    seq,
    createdAt: 1_700_000_000_000 + index * 10_000,
    toolCalls: TOOLS,
  };
}

const SERVER_MESSAGES: MessageView[] = [
  durableMessage(1, '第一条完成'),
  durableMessage(2, '第二条完成'),
];

type Listener = (payload: unknown) => void;

function createClient(mode: string): AgentMeshClient {
  const listeners = new Map<string, Set<Listener>>();
  const connectionListeners = new Set<(event: { status: string }) => void>();
  return {
    state: 'connected',
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
    onConnection(listener: (event: { status: string }) => void) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    history: async () => ({
      channelId: CHANNEL_ID,
      messages: mode === 'full' ? SERVER_MESSAGES : [],
      channelTotal: mode === 'full' ? SERVER_MESSAGES.length : 0,
      limit: 100,
      nextBeforeSeq: null,
      nextAfterSeq: null,
      hasMoreBefore: false,
      hasMoreAfter: false,
    }),
    emit(event: string, payload: unknown) {
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    emitConnection(status: string) {
      for (const listener of connectionListeners) listener({ status });
    },
  } as unknown as AgentMeshClient & {
    emit: (event: string, payload: unknown) => void;
  };
}

const browserClient = createClient(
  window.localStorage.getItem('e2e-toolcard-history') ?? 'empty',
) as AgentMeshClient & { emit: (event: string, payload: unknown) => void };

function emitPair(index: number): void {
  const seq = 100 + index;
  const streamId = `strm_e2e_${String(index)}`;
  const text = index === 1 ? '第一条完成' : '第二条完成';
  const startedAt = 1_700_000_000_000 + index * 10_000;

  browserClient.emit('message.stream.started', {
    streamId,
    channelId: CHANNEL_ID,
    agentId: AGENT_ID,
    agentName: 'E2E Coder',
    startedAt,
  });
  browserClient.emit('message.stream.delta', {
    streamId,
    channelId: CHANNEL_ID,
    deltaSeq: 1,
    textDelta: text.slice(0, 2),
    at: startedAt + 100,
  });
  // The race: the thin fan-out arrives before the rich finish frame.
  browserClient.emit('message.new', {
    messageId: `msg_e2e_${String(index)}`,
    channelId: CHANNEL_ID,
    senderId: AGENT_ID,
    content: text,
    seq,
    createdAt: startedAt,
  });
  browserClient.emit('message.stream.finished', {
    streamId,
    channelId: CHANNEL_ID,
    messageId: `msg_e2e_${String(index)}`,
    seq,
    senderId: AGENT_ID,
    text,
    toolCalls: TOOLS,
    status: 'completed',
    deltaSeq: 1,
    createdAt: startedAt,
  });
}

declare global {
  interface Window {
    __e2e?: {
      emitPair: (index: number) => void;
      snapshot: () => ChannelHistorySnapshot;
      setHistoryMode: (mode: 'full' | 'empty') => void;
    };
  }
}

function App() {
  const [store] = useState(
    () =>
      new ChannelHistoryStore({
        client: browserClient,
        scope: { workspaceId: 'default', agentId: AGENT_ID, channelId: CHANNEL_ID },
        ready: true,
        storage: window.localStorage,
        liveFlushMs: 0,
        retryDelayMs: 0,
        gapFillDelayMs: 0,
      }),
  );
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );

  useEffect(() => {
    window.__e2e = {
      emitPair,
      snapshot: store.getSnapshot,
      setHistoryMode: (mode) => window.localStorage.setItem('e2e-toolcard-history', mode),
    };
    store.start();
    return () => {
      store.dispose();
      delete window.__e2e;
    };
  }, [store]);

  return (
    <main style={{ fontFamily: 'sans-serif', maxWidth: 760, margin: '24px auto' }}>
      <h1 style={{ fontSize: 18 }}>tool-card race E2E</h1>
      <div data-testid="message-count">{snapshot.messages.length}</div>
      {snapshot.messages.map((message) => (
        <div
          key={message.messageId}
          data-testid="message"
          data-message-id={message.messageId}
          style={{ marginBottom: 16 }}
        >
          <AssistantMessageBody message={message} variant="compact" />
        </div>
      ))}
    </main>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<App />);
