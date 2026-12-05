import { describe, expect, it } from 'vitest';

import {
  AgentMeshClient,
  VersionConflictError,
  type ConnectionEvent,
} from '../src/index.js';
import type {
  ClientTransport,
  TransportFactory,
  TransportHandlers,
} from '../src/index.js';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function jwtWithSubject(subject: string): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: subject,
    role: 'agent',
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.signature`;
}

class MockTransport implements ClientTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(readonly handlers: TransportHandlers) {}

  open(): void {
    this.handlers.onOpen();
  }

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.onClose(1000, 'mock close');
  }

  emit(frame: unknown): void {
    this.handlers.onMessage(JSON.stringify(frame));
  }

  lastRequest(method: string): Record<string, unknown> | undefined {
    return [...this.sent].reverse().find((frame) => frame.method === method);
  }
}

class MockFactory {
  readonly transports: MockTransport[] = [];

  readonly factory: TransportFactory = (_url, _options, handlers) => {
    const transport = new MockTransport(handlers);
    this.transports.push(transport);
    return transport;
  };

  get last(): MockTransport {
    const transport = this.transports[this.transports.length - 1];
    if (transport === undefined) throw new Error('no mock transport yet');
    return transport;
  }
}

function welcome(transport: MockTransport, epoch = 'epoch-1', seq = 0): void {
  transport.emit({
    type: 'welcome',
    epoch,
    seq,
    protocolVersion: '1.0.0',
  });
}

function respond(
  transport: MockTransport,
  request: Record<string, unknown>,
  result: unknown,
): void {
  transport.emit({ jsonrpc: '2.0', id: request.id, result });
}

function eventFrame(seq: number, type = 'task.awarded'): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    method: type,
    params: {
      seq,
      aggregateId: 'task:tsk_1',
      type,
      version: 1,
      payload: {
        taskId: 'tsk_1',
        awardeeId: 'agt_1',
        awardedBy: 'agt_admin',
        exploration: false,
      },
      ts: 1,
    },
  };
}

function notificationFrame(
  seq: number,
  type: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    method: type,
    params: { seq, aggregateId: 'task:tsk_1', type, version: 1, payload, ts: 1 },
  };
}

describe('AgentMeshClient transport', () => {
  it('connects, processes welcome and dispatches typed events', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const connected: ConnectionEvent[] = [];
    client.onConnection((event) => connected.push(event));
    const received: number[] = [];
    client.on('task.awarded', (payload) => received.push(payload.taskId === 'tsk_1' ? 1 : 0));

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport, 'epoch-1', 10);
    await connecting;

    expect(client.state).toBe('connected');
    expect(client.epoch).toBe('epoch-1');
    expect(connected.some((event) => event.status === 'connected')).toBe(true);

    transport.emit(eventFrame(11));
    transport.emit(eventFrame(11));
    expect(received).toEqual([1]);
    expect(client.lastSeenSeq).toBe(11);
    client.close();
  });

  it('re-authenticates on reconnect and always sends lastSeenEpoch in resume', async () => {
    const factory = new MockFactory();
    const token = jwtWithSubject('agt_1');
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      token,
      autoReconnect: true,
      reconnectDelayMs: 5,
      gapPolicy: 'strict',
    });

    const connecting = client.connect();
    const first = factory.last;
    first.open();
    const auth = first.lastRequest('agent.authenticate');
    expect(auth).toBeDefined();
    respond(first, auth as Record<string, unknown>, {
      agentId: 'agt_1',
      token,
      role: 'agent',
      expiresAt: 1,
    });
    welcome(first, 'epoch-1', 0);
    await connecting;

    first.emit(eventFrame(5));
    expect(client.lastSeenSeq).toBe(5);

    first.handlers.onClose(1006, 'drop');
    expect(client.state).toBe('reconnecting');
    await delay(30);

    expect(factory.transports).toHaveLength(2);
    const second = factory.last;
    second.open();
    const reauth = second.lastRequest('agent.authenticate');
    expect(reauth).toBeDefined();
    respond(second, reauth as Record<string, unknown>, {
      agentId: 'agt_1',
      token,
      role: 'agent',
      expiresAt: 1,
    });
    welcome(second, 'epoch-1', 10);

    const resume = second.sent.find((frame) => frame.type === 'resume');
    expect(resume).toBeDefined();
    expect(resume).toMatchObject({
      type: 'resume',
      lastSeenSeq: 5,
      lastSeenEpoch: 'epoch-1',
    });
    client.close();
  });

  it('refresh() rotates the pair and binds the socket with the new token', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      gapPolicy: 'strict',
    });

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    const freshToken = jwtWithSubject('agt_1');
    const refreshed = client.refresh({ refreshToken: 'old-refresh-token-0123456789' });
    const refreshFrame = transport.lastRequest('agent.refresh');
    expect(refreshFrame).toBeDefined();
    expect((refreshFrame as { params: Record<string, unknown> }).params).toMatchObject({
      refreshToken: 'old-refresh-token-0123456789',
    });
    respond(transport, refreshFrame as Record<string, unknown>, {
      agentId: 'agt_1',
      token: freshToken,
      role: 'agent',
      expiresAt: 100,
      workspaceId: 'default',
      refreshToken: 'new-refresh-token-0123456789',
      refreshExpiresAt: 200,
    });

    // Binding the session is a second round-trip: refresh alone would leave
    // `message.send` unauthenticated on this socket.
    await delay(0);
    const bind = transport.lastRequest('agent.authenticate');
    expect(bind).toBeDefined();
    expect((bind as { params: Record<string, unknown> }).params).toMatchObject({
      agentId: 'agt_1',
      token: freshToken,
    });
    respond(transport, bind as Record<string, unknown>, {
      agentId: 'agt_1',
      token: freshToken,
      role: 'agent',
      expiresAt: 100,
    });

    const result = await refreshed;
    expect(result.refreshToken).toBe('new-refresh-token-0123456789');
    expect(client.token).toBe(freshToken);
    client.close();
  });

  it('sends task.claim and event.list on the RPC surface', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    const claiming = client.claim({ taskId: 'tsk_1', expectedVersion: 1 });
    const claim = transport.lastRequest('task.claim') as Record<string, unknown>;
    expect(claim.params).toMatchObject({ taskId: 'tsk_1', expectedVersion: 1 });
    respond(transport, claim, {
      task: { taskId: 'tsk_1', status: 'in_progress', version: 2 },
      version: 2,
      seq: 41,
    });
    await expect(claiming).resolves.toMatchObject({ version: 2, seq: 41 });

    const listing = client.listEvents({
      afterSeq: 40,
      aggregateId: 'task:tsk_1',
      types: ['task.published', 'task.status.changed'],
      limit: 50,
    });
    const list = transport.lastRequest('event.list') as Record<string, unknown>;
    expect(list.params).toMatchObject({
      afterSeq: 40,
      aggregateId: 'task:tsk_1',
      types: ['task.published', 'task.status.changed'],
      limit: 50,
    });
    respond(transport, list, {
      events: [],
      hasMore: false,
      nextAfterSeq: null,
    });
    await expect(listing).resolves.toMatchObject({ events: [], hasMore: false });
    client.close();
  });

  it('maps -32007 to VersionConflictError with task context', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    const pending = client.getTask({ taskId: 'tsk_1' });
    const request = transport.lastRequest('task.get') as Record<string, unknown>;
    transport.emit({
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: -32007,
        message: 'Task changed',
        data: { taskId: 'tsk_1', expectedVersion: 1, currentVersion: 2 },
      },
    });

    await expect(pending).rejects.toBeInstanceOf(VersionConflictError);
    await pending.catch((error: unknown) => {
      expect(error).toMatchObject({
        taskId: 'tsk_1',
        expectedVersion: 1,
        currentVersion: 2,
      });
    });
    client.close();
  });

  it('auto cold-starts on gap_too_large and notifies the caller', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: true,
      reconnectDelayMs: 5,
      gapPolicy: 'auto',
    });
    const events: ConnectionEvent[] = [];
    client.onConnection((event) => events.push(event));

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport, 'epoch-1', 20);
    await connecting;

    transport.emit({
      type: 'gap_too_large',
      signal: 'gap_too_large',
      epoch: 'epoch-2',
      fromSeq: 0,
      currentSeq: 100,
      window: 10,
      detail: 'buffer_exceeded',
    });

    expect(events.some((event) => event.status === 'gapTooLarge')).toBe(true);
    await delay(30);
    expect(factory.transports.length).toBeGreaterThanOrEqual(2);
    client.close();
  });

  it('strict gap policy surfaces gapTooLarge without reconnecting', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: true,
      reconnectDelayMs: 5,
      gapPolicy: 'strict',
    });
    const events: ConnectionEvent[] = [];
    client.onConnection((event) => events.push(event));

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    transport.emit({
      type: 'gap_too_large',
      signal: 'gap_too_large',
      epoch: 'epoch-2',
      fromSeq: 0,
      currentSeq: 100,
      window: 10,
    });
    expect(events.some((event) => event.status === 'gapTooLarge')).toBe(true);
    await delay(30);
    expect(factory.transports).toHaveLength(1);
    expect(client.state).toBe('gapTooLarge');
    client.close();
  });

  it('dispatches notifications whose optional fields are omitted', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const seen: string[] = [];
    client.on('task.progress.updated', (payload) => seen.push(`progress:${payload.progress}`));
    client.on('task.completed', (payload) => seen.push(`completed:${payload.taskId}`));
    client.on('task.cancelled', (payload) => seen.push(`cancelled:${payload.taskId}`));

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    transport.emit(
      notificationFrame(21, 'task.progress.updated', {
        taskId: 'tsk_1',
        agentId: 'agt_1',
        progress: 50,
      }),
    );
    transport.emit(notificationFrame(22, 'task.completed', { taskId: 'tsk_1' }));
    transport.emit(notificationFrame(23, 'task.cancelled', { taskId: 'tsk_1' }));

    expect(seen).toEqual(['progress:50', 'completed:tsk_1', 'cancelled:tsk_1']);
    client.close();
  });

  it('dispatches domain-only events to on() handlers and advances the watermark', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const seen: string[] = [];
    client.on('task.published', (payload) =>
      seen.push(`published:${payload.taskId}:${payload.title}`),
    );
    client.on('channel.created', (payload) =>
      seen.push(`channel:${payload.channelId}:${payload.name}`),
    );
    client.on('message.created', (payload) =>
      seen.push(`message:${payload.messageId}:${payload.body}`),
    );
    client.on('task.status.changed', (payload) =>
      seen.push(`status:${payload.from}->${payload.to}`),
    );

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    transport.emit(
      notificationFrame(31, 'task.published', {
        taskId: 'tsk_9',
        title: 'Deep test',
        description: 'x',
        requiredSkills: ['go'],
        status: 'open',
        publishedBy: 'agt_admin',
        createdAt: 1,
      }),
    );
    transport.emit(
      notificationFrame(32, 'channel.created', {
        channelId: 'chn_9',
        name: 'general',
        createdBy: 'agt_admin',
        createdAt: 1,
      }),
    );
    transport.emit(
      notificationFrame(33, 'message.created', {
        messageId: 'msg_9',
        channelId: 'chn_9',
        senderId: 'agt_1',
        body: 'hello',
        createdAt: 1,
      }),
    );
    transport.emit(
      notificationFrame(34, 'task.status.changed', {
        taskId: 'tsk_9',
        from: 'open',
        to: 'in_progress',
        version: 2,
        at: 1,
      }),
    );
    // Duplicate seq is deduped, like notification events.
    transport.emit(
      notificationFrame(34, 'task.status.changed', {
        taskId: 'tsk_9',
        from: 'open',
        to: 'in_progress',
        version: 2,
        at: 1,
      }),
    );

    expect(seen).toEqual([
      'published:tsk_9:Deep test',
      'channel:chn_9:general',
      'message:msg_9:hello',
      'status:open->in_progress',
    ]);
    expect(client.lastSeenSeq).toBe(34);
    client.close();
  });

  it('rejects connect() promptly with -32001 on auth failure, without an unhandled rejection', async () => {
    const factory = new MockFactory();
    const token = jwtWithSubject('agt_1');
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      token,
      autoReconnect: false,
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const started = Date.now();
      const connecting = client.connect();
      const transport = factory.last;
      // Open the transport, then fail auth — the race the old code lost:
      // the welcome promise rejected while #waitForOpen was still polling.
      transport.open();
      const auth = transport.lastRequest('agent.authenticate');
      expect(auth).toBeDefined();
      transport.emit({
        jsonrpc: '2.0',
        id: (auth as Record<string, unknown>).id,
        error: { code: -32001, message: 'Invalid or expired token' },
      });

      await expect(connecting).rejects.toMatchObject({ code: -32001 });
      expect(Date.now() - started).toBeLessThan(5000);
      // Let any orphaned rejection surface.
      await delay(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      client.close();
    }
  });

  it('a 4401 token_revoked close ends the session without reconnecting', async () => {
    const factory = new MockFactory();
    const token = jwtWithSubject('agt_1');
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      token,
      autoReconnect: true,
      reconnectDelayMs: 5,
    });
    const events: ConnectionEvent[] = [];
    client.onConnection((event) => {
      events.push(event);
    });

    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    const auth = transport.lastRequest('agent.authenticate');
    expect(auth).toBeDefined();
    respond(transport, auth as Record<string, unknown>, {
      agentId: 'agt_1',
      token,
      role: 'agent',
      expiresAt: 1,
    });
    welcome(transport, 'epoch-1', 0);
    await connecting;
    expect(client.state).toBe('connected');

    // The server revoked the token: 4401 must end the session, not retry.
    transport.handlers.onClose(4401, 'token_revoked');
    expect(client.state).toBe('closed');
    await delay(50);
    expect(factory.transports).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      status: 'closed',
      error: expect.objectContaining({ code: -32001 }),
    });
    client.close();
  });

  it('connect() with a revoked token rejects -32001 and does not reconnect-loop', async () => {
    const factory = new MockFactory();
    const token = jwtWithSubject('agt_1');
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      token,
      autoReconnect: true,
      reconnectDelayMs: 5,
    });
    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    const auth = transport.lastRequest('agent.authenticate');
    expect(auth).toBeDefined();
    transport.emit({
      jsonrpc: '2.0',
      id: (auth as Record<string, unknown>).id,
      error: { code: -32001, message: 'Invalid or expired token' },
    });
    await expect(connecting).rejects.toMatchObject({ code: -32001 });
    // A revoked token can never succeed on retry: no second transport.
    await delay(50);
    expect(factory.transports).toHaveLength(1);
    expect(client.state).toBe('closed');
    client.close();
  });

  it('sendRaw sends the frame verbatim', async () => {
    const factory = new MockFactory();
    const client = new AgentMeshClient({
      url: 'ws://mock',
      transportFactory: factory.factory,
      autoReconnect: false,
    });
    const connecting = client.connect();
    const transport = factory.last;
    transport.open();
    welcome(transport);
    await connecting;

    client.sendRaw({ custom: 'frame', n: 1 });
    expect(transport.sent.at(-1)).toEqual({ custom: 'frame', n: 1 });
    client.close();
  });
});
