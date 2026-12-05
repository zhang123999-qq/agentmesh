import { JsonRpcErrorCode, METHODS } from '@agentmesh/protocol';
import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer } from '../src/app.js';
import { silentLogger, testConfig } from './helpers.js';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length > 0) await apps.pop()?.close();
});

function makeApp(): FastifyInstance {
  const { db, repos } = openStore(':memory:');
  // Signed tokens must belong to real accounts: the production account guard
  // rejects unknown agent ids so a deleted account cannot keep using JWT.
  repos.accounts.create({ id: 'agt_admin', name: 'audit-admin', role: 'admin' });
  repos.accounts.create({ id: 'agt_worker', name: 'audit-worker' });
  const app = buildServer({
    config: testConfig(),
    logger: silentLogger(),
    store: { db, repos },
  });
  apps.push(app);
  return app;
}

async function rpc(
  app: FastifyInstance,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: unknown; error?: { code: number; data?: Record<string, unknown> } }> {
  const outcome = await app.dispatcher.dispatch(
    { jsonrpc: '2.0', id: 1, method, params },
    { token },
  );
  return (outcome.response ?? {}) as {
    result?: unknown;
    error?: { code: number; data?: Record<string, unknown> };
  };
}

function resultOf<T>(response: { result?: unknown; error?: unknown }): T {
  expect(response.error).toBeUndefined();
  return response.result as T;
}

interface EventList {
  events: Array<{
    seq: number;
    aggregateId: string;
    type: string;
    version: number;
    payload: Record<string, unknown>;
    ts: number;
    prevHash: string | null;
  }>;
  hasMore: boolean;
  nextAfterSeq: number | null;
}

describe('event.list audit replay', () => {
  it('replays one task lifecycle from the append-only log in seq order', async () => {
    const app = makeApp();
    const admin = await app.tokens.sign({
      agentId: 'agt_admin',
      role: 'admin',
      workspaceId: 'default',
    });
    const agent = await app.tokens.sign({
      agentId: 'agt_worker',
      role: 'agent',
      workspaceId: 'default',
    });

    const published = resultOf<{ task: { id: string; version: number } }>(
      await rpc(app, admin, METHODS.task.publish, { title: 'audit lifecycle' }),
    );
    const taskId = published.task.id;

    resultOf(
      await rpc(app, agent, METHODS.task.claim, {
        taskId,
        expectedVersion: published.task.version,
      }),
    );
    resultOf(
      await rpc(app, agent, METHODS.task.complete, {
        taskId,
        expectedVersion: published.task.version + 1,
        note: 'delivered',
      }),
    );

    const audit = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, {
        aggregateId: `task:${taskId}`,
      }),
    );
    expect(audit.events.map((event) => event.type)).toEqual([
      'task.published',
      'task.status.changed',
      'task.completed',
    ]);
    expect(audit.events.map((event) => event.seq)).toEqual(
      [...audit.events.map((event) => event.seq)].sort((a, b) => a - b),
    );
    expect(audit.events[1]?.payload).toMatchObject({
      taskId,
      from: 'open',
      to: 'in_progress',
      actorId: 'agt_worker',
    });
    expect(audit.events[2]?.payload).toMatchObject({ taskId, note: 'delivered' });
    expect(audit.nextAfterSeq).toBe(audit.events.at(-1)?.seq ?? null);
    expect(audit.hasMore).toBe(false);
  });

  it('filters by event type and can resume exclusively afterSeq', async () => {
    const app = makeApp();
    const admin = await app.tokens.sign({
      agentId: 'agt_admin',
      role: 'admin',
      workspaceId: 'default',
    });

    const first = resultOf<{ task: { id: string } }>(
      await rpc(app, admin, METHODS.task.publish, { title: 'first audit task' }),
    );
    resultOf(await rpc(app, admin, METHODS.task.publish, { title: 'second audit task' }));

    const publishedOnly = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, { types: ['task.published'] }),
    );
    expect(publishedOnly.events).toHaveLength(2);
    expect(publishedOnly.events.every((event) => event.type === 'task.published')).toBe(true);

    const afterFirst = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, {
        afterSeq: publishedOnly.events[0]!.seq,
      }),
    );
    expect(afterFirst.events.every((event) => event.seq > publishedOnly.events[0]!.seq)).toBe(true);

    const taskScoped = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, {
        aggregateId: `task:${first.task.id}`,
        types: ['task.published'],
      }),
    );
    expect(taskScoped.events).toHaveLength(1);
  });

  it('is workspace-admin only and rejects unknown event types', async () => {
    const app = makeApp();
    const agent = await app.tokens.sign({
      agentId: 'agt_worker',
      role: 'agent',
      workspaceId: 'default',
    });
    const denied = await rpc(app, agent, METHODS.event.list, {});
    expect(denied.error?.code).toBe(JsonRpcErrorCode.Forbidden);

    const admin = await app.tokens.sign({
      agentId: 'agt_admin',
      role: 'admin',
      workspaceId: 'default',
    });
    const invalid = await rpc(app, admin, METHODS.event.list, {
      types: ['not.an.event'],
    });
    expect(invalid.error?.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(invalid.error?.data).toMatchObject({ field: 'types' });
  });

  it('caps a page at 200 and reports hasMore', async () => {
    const app = makeApp();
    const admin = await app.tokens.sign({
      agentId: 'agt_admin',
      role: 'admin',
      workspaceId: 'default',
    });
    for (let index = 0; index < 201; index += 1) {
      resultOf(await rpc(app, admin, METHODS.task.publish, { title: `task ${String(index)}` }));
    }

    const page = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, { types: ['task.published'] }),
    );
    expect(page.events).toHaveLength(100);
    expect(page.hasMore).toBe(true);

    const max = resultOf<EventList>(
      await rpc(app, admin, METHODS.event.list, {
        types: ['task.published'],
        limit: 200,
      }),
    );
    expect(max.events).toHaveLength(200);
    expect(max.hasMore).toBe(true);
  });
});
