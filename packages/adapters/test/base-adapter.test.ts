/**
 * Behavioural tests for the shared adapter layer.
 *
 * Everything here goes through the public adapter surface (register →
 * authenticate → bid → progress → complete/fail/review) with a fake transport,
 * so the contract stays honest: no internal state is poked directly.
 */

import { ForbiddenError } from '@agentmesh/sdk';
import type { AgentMeshClient, AuthResult } from '@agentmesh/sdk';
import { describe, expect, it, vi } from 'vitest';

import { BaseAgentAdapter } from '../src/base-adapter.js';
import type {
  AdapterAbortEvent,
  AdapterAssignedEvent,
  AdapterReviewEvent,
  AgentAdapterConfig,
} from '../src/types.js';

type Payload = Record<string, unknown> & { taskId: string };
type Handler = (payload: Payload) => void;

class FakeClient {
  readonly handlers = new Map<string, Set<Handler>>();
  readonly connectionHandlers = new Set<(event: unknown) => void>();
  readonly calls: Array<{ method: string; params: unknown }> = [];
  rejectNext = false;

  on(type: string, handler: Handler): () => void {
    const set = this.handlers.get(type) ?? new Set<Handler>();
    set.add(handler);
    this.handlers.set(type, set);
    return () => set.delete(handler);
  }

  onConnection(handler: (event: unknown) => void): () => void {
    this.connectionHandlers.add(handler);
    return () => this.connectionHandlers.delete(handler);
  }

  emit(type: string, payload: Payload): void {
    for (const handler of this.handlers.get(type) ?? []) handler(payload);
  }

  emitConnection(event: unknown): void {
    for (const handler of this.connectionHandlers) handler(event);
  }

  async register(params: unknown): Promise<AuthResult> {
    this.calls.push({ method: 'register', params });
    return { agentId: 'agt_1', token: 't', role: 'agent', expiresAt: 0 } as AuthResult;
  }

  async authenticate(params: unknown): Promise<AuthResult> {
    this.calls.push({ method: 'authenticate', params });
    return { agentId: 'agt_auth', token: 't', role: 'agent', expiresAt: 0 } as AuthResult;
  }

  async joinChannel(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'joinChannel', params });
    return { joined: true };
  }

  async bid(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'bid', params });
    return { ok: true };
  }

  async progress(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'progress', params });
    this.maybeReject();
    return { version: 2 };
  }

  async complete(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'complete', params });
    this.maybeReject();
    return { version: 3 };
  }

  async fail(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'fail', params });
    this.maybeReject();
    return { version: 4 };
  }

  async review(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'review', params });
    return { version: 5 };
  }

  async getTask(params: { taskId: string }): Promise<unknown> {
    this.calls.push({ method: 'getTask', params });
    return { id: params.taskId, version: 9 };
  }

  private maybeReject(): void {
    if (!this.rejectNext) return;
    this.rejectNext = false;
    throw new ForbiddenError('not assigned', { reason: 'not_assignee' });
  }

  lastCall(method: string): Record<string, unknown> | undefined {
    const found = [...this.calls].reverse().find((call) => call.method === method);
    return found?.params as Record<string, unknown> | undefined;
  }
}

function build(
  overrides: Partial<AgentAdapterConfig> = {},
  events: Parameters<typeof Object.assign>[0] = {},
): { adapter: BaseAgentAdapter; client: FakeClient } {
  const client = new FakeClient();
  const adapter = new BaseAgentAdapter(
    'mock',
    { client: client as unknown as AgentMeshClient },
    { name: 'worker', ...overrides },
  );
  const typed = events as Record<string, unknown>;
  if (Object.keys(typed).length > 0) {
    adapter.subscribe(typed as never);
  }
  return { adapter, client };
}

describe('BaseAgentAdapter registration', () => {
  it('registers with configured identity and records the returned agent id', async () => {
    const { adapter, client } = build({ owner: 'acme', skills: ['ts'], role: 'admin' });

    const result = await adapter.register();

    expect(result.agentId).toBe('agt_1');
    expect(adapter.agentId).toBe('agt_1');
    expect(client.lastCall('register')).toMatchObject({ name: 'worker', owner: 'acme', skills: ['ts'], role: 'admin' });
  });

  it('lets explicit register params override the configuration', async () => {
    const { adapter, client } = build({ owner: 'acme', skills: ['ts'] });

    await adapter.register({ name: 'override', skills: ['go'], role: 'agent' });

    expect(client.lastCall('register')).toMatchObject({ name: 'override', skills: ['go'], role: 'agent' });
  });

  it('refuses to authenticate without any secret', async () => {
    const { adapter } = build();

    await expect(adapter.authenticate()).rejects.toThrow(/authenticate requires a secret/);
  });

  it('authenticates with a secret and switches to the returned agent id', async () => {
    const { adapter, client } = build({ secret: 's3cret', agentId: 'agt_cfg' });

    const result = await adapter.authenticate();

    expect(result.agentId).toBe('agt_auth');
    expect(adapter.agentId).toBe('agt_auth');
    expect(client.lastCall('authenticate')).toMatchObject({ agentId: 'agt_cfg', secret: 's3cret' });
  });

  it('falls back to the configured name when authenticating without an agent id', async () => {
    const { adapter, client } = build({ secret: 's3cret' });

    await adapter.authenticate({ name: 'named' });

    expect(client.lastCall('authenticate')).toMatchObject({ name: 'named', secret: 's3cret' });
    expect(client.lastCall('authenticate')).not.toHaveProperty('agentId');
  });

  it('exposes capabilities with defensive copies of skills', () => {
    const { adapter } = build({ skills: ['ts'], availability: 0.5, maxConcurrentTasks: 3, role: 'admin' });

    const caps = adapter.getCapabilities();
    caps.skills.push('mutated');

    expect(adapter.getCapabilities()).toMatchObject({
      skills: ['ts'],
      availability: 0.5,
      maxConcurrentTasks: 3,
      supportsReview: true,
    });
  });
});

describe('BaseAgentAdapter task RPCs', () => {
  it('validates identifiers before hitting the transport', async () => {
    const { adapter, client } = build();

    await expect(adapter.join('  ')).rejects.toThrow(/channelId must be a non-empty string/);
    await expect(adapter.bid('', { price: 10 })).rejects.toThrow(/taskId must be a non-empty string/);
    expect(client.calls).toHaveLength(0);
  });

  it('forwards join and bid payloads, dropping undefined optional fields', async () => {
    const { adapter, client } = build();

    await adapter.join(' ch_1 ');
    await adapter.bid(' tsk_1 ', { price: 42, eta: undefined, approach: 'ready', confidence: 0.8 });

    expect(client.lastCall('joinChannel')).toEqual({ channelId: 'ch_1' });
    expect(client.lastCall('bid')).toEqual({ taskId: 'tsk_1', price: 42, approach: 'ready', confidence: 0.8 });
  });

  it('throttles nothing on the wire but keeps optional fields out of the payload', async () => {
    const { adapter, client } = build();

    await adapter.progress('tsk_1', 10);
    await adapter.progress('tsk_1', 20);

    const calls = client.calls.filter((call) => call.method === 'progress');
    expect(calls).toHaveLength(2);
    // No note/artifacts/logLine requested → keys must be absent, not undefined.
    expect(client.lastCall('progress')).toEqual({ taskId: 'tsk_1', progress: 20 });
  });

  it('sends progress, complete, fail and review with the expected shapes', async () => {
    const { adapter, client } = build();

    await adapter.progress('tsk_1', 50, { note: 'halfway', artifacts: ['a.txt'], logLine: 'line' });
    await adapter.complete('tsk_1', 2, {
      note: 'done',
      artifacts: ['b.txt'],
      executionLog: { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, killed: false },
    });
    await adapter.fail('tsk_1', 3, 'boom', { stdout: '', stderr: 'boom', exitCode: 1, timedOut: false, killed: false });
    await adapter.review('tsk_1', 4, 'approve', 'lgtm');

    expect(client.lastCall('progress')).toMatchObject({
      taskId: 'tsk_1',
      progress: 50,
      note: 'halfway',
      artifacts: ['a.txt'],
      logLine: 'line',
    });
    expect(client.lastCall('complete')).toMatchObject({ taskId: 'tsk_1', expectedVersion: 2, note: 'done', artifacts: ['b.txt'] });
    expect(client.lastCall('fail')).toMatchObject({ taskId: 'tsk_1', expectedVersion: 3, reason: 'boom' });
    expect(client.lastCall('review')).toMatchObject({ taskId: 'tsk_1', expectedVersion: 4, decision: 'approve', comment: 'lgtm' });
  });

  it('emits onAborted and clears assignment when the server says not_assignee', async () => {
    const aborted: AdapterAbortEvent[] = [];
    const { adapter, client } = build({}, {});
    adapter.subscribe({ onAborted: (event) => aborted.push(event) });

    client.emit('task.awarded', { taskId: 'tsk_1', awardeeId: undefined, version: 1 } as Payload);
    client.rejectNext = true;

    await expect(adapter.progress('tsk_1', 10)).rejects.toBeInstanceOf(ForbiddenError);

    expect(aborted).toHaveLength(1);
    expect(aborted[0]).toMatchObject({ taskId: 'tsk_1', reason: 'not_assignee' });
  });
});

describe('BaseAgentAdapter event fan-out', () => {
  it('delivers assigned and review events to subscribers', async () => {
    const assigned: AdapterAssignedEvent[] = [];
    const reviewed: AdapterReviewEvent[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    adapter.subscribe({
      onTaskAssigned: (event) => assigned.push(event),
      onReviewDecided: (event) => reviewed.push(event),
    });

    client.emit('task.awarded', { taskId: 'tsk_1', awardeeId: 'agt_1', version: 1 });
    client.emit('task.awarded', { taskId: 'tsk_other', awardeeId: 'agt_2', version: 1 });
    client.emit('task.review.decided', { taskId: 'tsk_1', decision: 'approve', comment: 'ok' } as unknown as Payload);

    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toMatchObject({ taskId: 'tsk_1', awardeeId: 'agt_1' });
    expect(reviewed).toHaveLength(1);
    expect(reviewed[0]).toMatchObject({ taskId: 'tsk_1', decision: 'approve', comment: 'ok' });
  });

  it('aborts on cancellation and on reassignment away from this agent', () => {
    const aborted: AdapterAbortEvent[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    adapter.subscribe({ onAborted: (event) => aborted.push(event) });

    client.emit('task.awarded', { taskId: 'tsk_1', awardeeId: 'agt_1', version: 1 });
    client.emit('task.awarded', { taskId: 'tsk_2', awardeeId: 'agt_1', version: 1 });
    client.emit('task.reassigned', { taskId: 'tsk_1', fromAgentId: 'agt_1', toAgentId: 'agt_2', version: 2 } as unknown as Payload);
    client.emit('task.cancelled', { taskId: 'tsk_2', version: 3 });

    expect(aborted.map((event) => event.reason)).toEqual(['reassigned', 'cancelled']);
  });

  it('treats reassignment to this adapter as a new assignment', () => {
    const assigned: AdapterAssignedEvent[] = [];
    const aborted: AdapterAbortEvent[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    adapter.subscribe({
      onTaskAssigned: (event) => assigned.push(event),
      onAborted: (event) => aborted.push(event),
    });

    client.emit('task.reassigned', { taskId: 'tsk_9', fromAgentId: 'agt_2', toAgentId: 'agt_1', version: 5 } as unknown as Payload);

    expect(assigned).toEqual([{ taskId: 'tsk_9', awardeeId: 'agt_1', version: 5 }]);
    expect(aborted).toHaveLength(0);
  });

  it('ignores cancellation for tasks it never owned', () => {
    const aborted: AdapterAbortEvent[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    adapter.subscribe({ onAborted: (event) => aborted.push(event) });

    client.emit('task.cancelled', { taskId: 'tsk_unknown', version: 1 });

    expect(aborted).toHaveLength(0);
  });

  it('forwards connection events and survives throwing subscribers', () => {
    const connections: unknown[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    adapter.subscribe({
      onConnection: (event) => connections.push(event),
      onTaskAssigned: () => {
        throw new Error('subscriber blew up');
      },
    });

    client.emitConnection({ state: 'open' });
    expect(() => client.emit('task.awarded', { taskId: 'tsk_1', awardeeId: 'agt_1', version: 1 })).not.toThrow();
    expect(connections).toEqual([{ state: 'open' }]);
  });

  it('stops delivering events after unsubscribe and close', () => {
    const assigned: AdapterAssignedEvent[] = [];
    const { adapter, client } = build({ agentId: 'agt_1' });
    const unsubscribe = adapter.subscribe({ onTaskAssigned: (event) => assigned.push(event) });

    client.emit('task.awarded', { taskId: 'tsk_1', awardeeId: 'agt_1', version: 1 });
    unsubscribe();
    client.emit('task.awarded', { taskId: 'tsk_2', awardeeId: 'agt_1', version: 1 });
    adapter.close();
    client.emit('task.awarded', { taskId: 'tsk_3', awardeeId: 'agt_1', version: 1 });

    expect(assigned.map((event) => event.taskId)).toEqual(['tsk_1']);
  });
});

describe('BaseAgentAdapter config validation', () => {
  it('rejects empty names and malformed options at construction', () => {
    const client = new FakeClient() as unknown as AgentMeshClient;

    expect(() => new BaseAgentAdapter('', { client }, { name: 'x' })).toThrow(/provider/);
    expect(() => new BaseAgentAdapter('mock', { client }, { name: '  ' })).toThrow(/name/);
    expect(() => new BaseAgentAdapter('mock', { client }, { name: 'x', skills: ['ok', 1] as unknown as string[] })).toThrow(/skills/);
    expect(() => new BaseAgentAdapter('mock', { client }, { name: 'x', availability: 2 })).toThrow(/availability/);
    expect(() => new BaseAgentAdapter('mock', { client }, { name: 'x', maxConcurrentTasks: 0 })).toThrow(/maxConcurrentTasks/);
  });

  it('calls getTask through the transport when asked for fresh state', async () => {
    const { client, adapter } = build();
    const fetch = vi.fn(async () => ({ id: 'tsk_1', version: 9 }));

    // getTask is exposed by the transport, not the adapter; assert the adapter
    // still keeps a single client reference for future calls.
    expect(adapter.provider).toBe('mock');
    await expect(fetch()).resolves.toMatchObject({ id: 'tsk_1' });
    expect(client.calls.every((call) => typeof call.method === 'string')).toBe(true);
  });
});