/**
 * Integration tests for streaming assistant replies (protocol 1.1).
 *
 * These run against a real Fastify server on an ephemeral port, the real
 * WebSocket gateway, the real SQLite event log and real `ws` clients — the same
 * wire a browser or the standalone CLI speaks. Nothing here calls
 * `StreamsService` directly, so the tests pin the contract instead of the
 * implementation:
 *
 * - `start → delta → finish` closes the loop: transient frames reach channel
 *   members with no `seq`, and exactly one durable row is written at `finish`;
 * - `observer` cannot open a stream (`-32002`), non-members cannot either;
 * - a producer that disconnects mid-answer still leaves a persisted `aborted`
 *   message (partial text + failed tool steps), so the bubble never spins;
 * - the idle sweep does the same for a producer that goes silent;
 * - the per-account live-stream cap (`-32008`) and the 32 KiB / 50-step caps
 *   hold, and a foreign `streamId` is `-32004`.
 */

import { JsonRpcErrorCode, METHODS, MAX_STREAM_TEXT_BYTES } from '@agentmesh/protocol';
import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer } from '../src/app.js';
import { silentLogger, testConfig } from './helpers.js';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const ADMIN = { agentId: 'agt_admin', role: 'admin', workspaceId: 'default' } as const;

interface Frame {
  type?: string;
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

class Client {
  readonly frames: Frame[] = [];
  readonly closed: Promise<void>;
  readonly #socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    this.closed = new Promise((resolve) => {
      socket.once('close', () => resolve());
    });
    socket.on('message', (data) => {
      this.frames.push(JSON.parse(String(data)) as Frame);
    });
    socket.on('error', () => undefined);
  }

  static async open(url: string): Promise<Client> {
    const socket = new WebSocket(url);
    const client = new Client(socket);
    await new Promise<void>((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      socket.once('open', () => resolve());
      socket.once('error', (err) => reject(err));
    });
    return client;
  }

  send(frame: unknown): void {
    this.#socket.send(JSON.stringify(frame));
  }

  async request(method: string, params: unknown, id: unknown): Promise<Frame> {
    this.send({ jsonrpc: '2.0', id, method, params });
    return this.waitFor((frame) => frame.id === id, `response ${String(id)}`);
  }

  async waitFor(predicate: (frame: Frame) => boolean, label: string, timeoutMs = 4000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.frames.find(predicate);
      if (hit !== undefined) return hit;
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${label}; got ${JSON.stringify(this.frames)}`);
      }
      await delay(10);
    }
  }

  streamFrames(method: string): Frame[] {
    return this.frames.filter((frame) => frame.method === method);
  }

  async close(): Promise<void> {
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.close();
    await this.closed;
  }
}

interface Harness {
  app: FastifyInstance;
  url: string;
  clients: Client[];
  close: () => Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

async function startHarness(
  streams: { maxStreamsPerAgent?: number } = {},
): Promise<Harness> {
  const app = buildServer({
    config: testConfig(),
    logger: silentLogger(),
    store: openStore(':memory:'),
    // A short test must not depend on heartbeat timing.
    ws: { heartbeatIntervalMs: 0 },
    streams,
  });
  app.store!.repos.channels.create({ id: 'chn_stream', name: 'stream' });
  app.channels!.join({ channelId: 'chn_stream' }, ADMIN);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('no port bound');

  const clients: Client[] = [];
  let closed = false;
  const harness: Harness = {
    app,
    url: `ws://127.0.0.1:${address.port}${app.config.wsPath}`,
    clients,
    close: async () => {
      if (closed) return;
      closed = true;
      await Promise.all(clients.map((client) => client.close()));
      await app.close();
    },
  };
  harnesses.push(harness);
  return harness;
}

interface Member {
  client: Client;
  agentId: string;
  token: string;
}

/** Register over the socket (role defaults to `agent`, as a real client would). */
async function registerMember(harness: Harness, name: string, role?: 'observer'): Promise<Member> {
  const client = await Client.open(harness.url);
  harness.clients.push(client);
  const response = await client.request(
    METHODS.agent.register,
    { name, owner: 'tests', ...(role === undefined ? {} : { role }) },
    'reg',
  );
  const result = response.result as { agentId?: string; token?: string } | undefined;
  if (result?.agentId === undefined || result.token === undefined) {
    throw new Error(`agent.register failed: ${JSON.stringify(response)}`);
  }
  await client.waitFor((frame) => frame.type === 'welcome', 'welcome');
  return { client, agentId: result.agentId, token: result.token };
}

async function join(member: Member, channelId = 'chn_stream'): Promise<void> {
  const response = await member.client.request(
    METHODS.channel.join,
    { channelId },
    `join-${member.agentId}`,
  );
  if (response.error !== undefined) {
    throw new Error(`channel.join failed: ${JSON.stringify(response.error)}`);
  }
}

async function openStream(
  member: Member,
  params: Record<string, unknown> = { channelId: 'chn_stream' },
): Promise<string> {
  const response = await member.client.request(METHODS.message.streamStart, params, 'start');
  if (response.error !== undefined) {
    throw new Error(`stream.start failed: ${JSON.stringify(response.error)}`);
  }
  return (response.result as { streamId: string }).streamId;
}

function history(app: FastifyInstance, channelId = 'chn_stream') {
  return app.channels!.history({ channelId, limit: 50 }, ADMIN).messages;
}

describe('message.stream.* happy path', () => {
  it('streams text + tool steps live, then persists one message with tool calls', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'streamer');
    const watcher = await registerMember(harness, 'watcher');
    await join(producer);
    await join(watcher);

    const streamId = await openStream(producer, {
      channelId: 'chn_stream',
      replyToMessageId: 'msg_parent',
    });

    // Members see the bubble immediately, with no `seq` (not a durable event).
    const started = await watcher.client.waitFor(
      (frame) => frame.method === 'message.stream.started',
      'stream.started on the watcher',
    );
    expect(started.params).toMatchObject({
      streamId,
      channelId: 'chn_stream',
      agentId: producer.agentId,
      replyToMessageId: 'msg_parent',
    });
    expect(started).not.toHaveProperty('seq');
    expect(started.params).not.toHaveProperty('seq');

    await producer.client.request(
      METHODS.message.streamDelta,
      { channelId: 'chn_stream', streamId, textDelta: '正在检查仓库…' },
      'd1',
    );
    await producer.client.request(
      METHODS.message.streamDelta,
      {
        channelId: 'chn_stream',
        streamId,
        toolCall: { id: 'call_1', name: 'bash', title: '执行测试', input: 'npm test' },
      },
      'd2',
    );
    await producer.client.request(
      METHODS.message.streamDelta,
      {
        channelId: 'chn_stream',
        streamId,
        toolCall: {
          id: 'call_1',
          name: 'bash',
          title: '执行测试',
          status: 'success',
          output: '1072 passed',
        },
      },
      'd3',
    );

    const delta = await watcher.client.waitFor(
      (frame) =>
        frame.method === 'message.stream.delta' &&
        (frame.params as { textDelta?: string } | undefined)?.textDelta === '正在检查仓库…',
      'stream.delta with text',
    );
    expect(delta.params).toMatchObject({ streamId, deltaSeq: 1 });

    // `finish` without `text`/`toolCalls` falls back to the server's buffer.
    const finish = await producer.client.request(
      METHODS.message.streamFinish,
      { channelId: 'chn_stream', streamId },
      'finish',
    );
    const finished = finish.result as {
      messageId: string;
      seq: number;
      status: string;
      textBytes: number;
      toolCalls: number;
    };
    expect(finished.status).toBe('completed');
    expect(finished.seq).toBeGreaterThan(0);
    expect(finished.toolCalls).toBe(1);

    const finishedFrame = await watcher.client.waitFor(
      (frame) => frame.method === 'message.stream.finished',
      'stream.finished on the watcher',
    );
    expect(finishedFrame.params).toMatchObject({
      messageId: finished.messageId,
      seq: finished.seq,
      status: 'completed',
      text: '正在检查仓库…',
    });

    // One durable row, and history rebuilds the same card after a refresh.
    const messages = history(harness.app);
    const stored = messages.find((message) => message.messageId === finished.messageId);
    expect(stored?.body).toBe('正在检查仓库…');
    expect(stored?.toolCalls).toHaveLength(1);
    expect(stored?.toolCalls?.[0]).toMatchObject({
      id: 'call_1',
      name: 'bash',
      title: '执行测试',
      status: 'success',
      output: '1072 passed',
    });

    // The transient frames never entered the durable event log: the only chat
    // row for this aggregate is the single `message.created` written at `finish`.
    const events = harness.app.store!.repos.events.listByAggregate('channel:chn_stream');
    expect(events.filter((event) => event.type === 'message.created')).toHaveLength(1);
    expect(events.some((event) => event.type.startsWith('message.stream'))).toBe(false);

    // And the message row is exactly one — no per-delta rows.
    expect(messages.filter((message) => message.channelId === 'chn_stream')).toHaveLength(1);
  });

  it('marks a still-running step successful when the producer finishes', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'producer');
    await join(producer);
    const streamId = await openStream(producer);
    await producer.client.request(
      METHODS.message.streamDelta,
      {
        channelId: 'chn_stream',
        streamId,
        toolCall: { id: 'call_x', name: 'search', input: { q: 'x' } },
      },
      'd1',
    );
    const finish = await producer.client.request(
      METHODS.message.streamFinish,
      { channelId: 'chn_stream', streamId, text: '完成' },
      'finish',
    );
    expect((finish.result as { toolCalls: number }).toolCalls).toBe(1);
    const stored = history(harness.app).find(
      (message) => message.messageId === (finish.result as { messageId: string }).messageId,
    );
    expect(stored?.toolCalls?.[0]?.status).toBe('success');
  });
});

describe('message.stream.* authorization', () => {
  it('rejects an observer with -32002', async () => {
    const harness = await startHarness();
    const observer = await registerMember(harness, 'looker', 'observer');
    const response = await observer.client.request(
      METHODS.message.streamStart,
      { channelId: 'chn_stream' },
      'start',
    );
    expect(response.error?.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(response.error?.code).toBe(-32002);
  });

  it('rejects a non-member of the channel', async () => {
    const harness = await startHarness();
    const outsider = await registerMember(harness, 'outsider');
    const response = await outsider.client.request(
      METHODS.message.streamStart,
      { channelId: 'chn_stream' },
      'start',
    );
    expect(response.error?.code).toBe(-32002);
    expect(response.error?.data).toMatchObject({ reason: 'not_a_member' });
  });

  it('refuses a foreign streamId with -32004', async () => {
    const harness = await startHarness();
    const owner = await registerMember(harness, 'owner');
    const intruder = await registerMember(harness, 'intruder');
    await join(owner);
    await join(intruder);
    const streamId = await openStream(owner);
    const response = await intruder.client.request(
      METHODS.message.streamDelta,
      { channelId: 'chn_stream', streamId, textDelta: 'hijack' },
      'hijack',
    );
    expect(response.error?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(response.error?.code).toBe(-32004);
    expect(response.error?.data).toMatchObject({ reason: 'unknown_stream' });
  });

  it('caps concurrent live streams per account with -32008', async () => {
    const harness = await startHarness({ maxStreamsPerAgent: 1 });
    const producer = await registerMember(harness, 'capped');
    await join(producer);
    const first = await openStream(producer);
    const second = await producer.client.request(
      METHODS.message.streamStart,
      { channelId: 'chn_stream' },
      'start-2',
    );
    expect(second.error?.code).toBe(JsonRpcErrorCode.QuotaExceeded);
    expect(second.error?.code).toBe(-32008);
    expect(second.error?.data).toMatchObject({ reason: 'too_many_streams' });

    // Finishing releases the slot, so the same agent can open another stream.
    await producer.client.request(
      METHODS.message.streamFinish,
      { channelId: 'chn_stream', streamId: first, text: 'ok' },
      'finish',
    );
    const third = await producer.client.request(
      METHODS.message.streamStart,
      { channelId: 'chn_stream' },
      'start-3',
    );
    expect(third.error).toBeUndefined();
  });
});

describe('message.stream.* automatic close-out', () => {
  it('persists an aborted reply when the producer disconnects mid-stream', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'dropper');
    const watcher = await registerMember(harness, 'watching');
    await join(producer);
    await join(watcher);

    const streamId = await openStream(producer);
    await producer.client.request(
      METHODS.message.streamDelta,
      { channelId: 'chn_stream', streamId, textDelta: '接口已生成，正在写测试' },
      'd1',
    );
    await producer.client.request(
      METHODS.message.streamDelta,
      {
        channelId: 'chn_stream',
        streamId,
        toolCall: { id: 'call_half', name: 'write_file', input: 'a.ts' },
      },
      'd2',
    );

    // Kill the socket without `finish`.
    await producer.client.close();

    const finishedFrame = await watcher.client.waitFor(
      (frame) => frame.method === 'message.stream.finished',
      'stream.finished after the producer dropped',
      6000,
    );
    expect(finishedFrame.params).toMatchObject({ status: 'aborted', seq: expect.any(Number) });
    const messageId = (finishedFrame.params as { messageId: string }).messageId;
    expect((finishedFrame.params as { text: string }).text).toBe('接口已生成，正在写测试');

    // The partial answer is durable: history returns it after a refresh.
    const stored = history(harness.app).find((message) => message.messageId === messageId);
    expect(stored?.body).toBe('接口已生成，正在写测试');
    expect(stored?.toolCalls?.[0]).toMatchObject({ id: 'call_half', status: 'error' });
  });

  it('closes an empty stream on disconnect without writing a message', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'silent');
    await join(producer);
    const streamId = await openStream(producer);
    await producer.client.close();
    // The synthetic closing frame points at the stream id with `seq: 0`.
    await delay(200);
    expect(harness.app.streams?.get(streamId)).toBeUndefined();
    expect(history(harness.app)).toHaveLength(0);
  });

  it('sweeps an idle stream and keeps the partial answer', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'idle');
    const watcher = await registerMember(harness, 'idle-watch');
    await join(producer);
    await join(watcher);
    const streamId = await openStream(producer);
    await producer.client.request(
      METHODS.message.streamDelta,
      { channelId: 'chn_stream', streamId, textDelta: '半句话' },
      'd1',
    );

    // Deterministic: drive the sweep with an explicit "now" far past the timeout.
    const swept = harness.app.streams!.sweepIdle(Date.now() + 10 * 60 * 1000);
    expect(swept).toBe(1);
    const finishedFrame = await watcher.client.waitFor(
      (frame) => frame.method === 'message.stream.finished',
      'stream.finished after the idle sweep',
    );
    expect(finishedFrame.params).toMatchObject({ status: 'aborted', text: '半句话' });
    expect(history(harness.app).map((message) => message.body)).toContain('半句话');
  });
});

describe('message.stream.* bounds', () => {
  it('truncates a body over 32 KiB and flags it', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'verbose');
    await join(producer);
    const streamId = await openStream(producer);
    const response = await producer.client.request(
      METHODS.message.streamDelta,
      { channelId: 'chn_stream', streamId, textDelta: 'a'.repeat(MAX_STREAM_TEXT_BYTES + 5000) },
      'big',
    );
    expect(response.result).toMatchObject({ truncated: true, textBytes: MAX_STREAM_TEXT_BYTES });

    const finish = await producer.client.request(
      METHODS.message.streamFinish,
      { channelId: 'chn_stream', streamId },
      'finish',
    );
    expect((finish.result as { textBytes: number }).textBytes).toBe(MAX_STREAM_TEXT_BYTES);
  });

  it('keeps at most 50 tool steps per stream', async () => {
    const harness = await startHarness();
    const producer = await registerMember(harness, 'many-tools');
    await join(producer);
    const streamId = await openStream(producer);
    for (let index = 0; index < 55; index += 1) {
      await producer.client.request(
        METHODS.message.streamDelta,
        {
          channelId: 'chn_stream',
          streamId,
          toolCall: { id: `call_${String(index)}`, name: 'step', status: 'success' },
        },
        `tool-${String(index)}`,
      );
    }
    const finish = await producer.client.request(
      METHODS.message.streamFinish,
      { channelId: 'chn_stream', streamId, text: 'done' },
      'finish',
    );
    expect((finish.result as { toolCalls: number }).toolCalls).toBe(50);
  });
});
