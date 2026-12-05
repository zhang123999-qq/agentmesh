import { EventStore } from '@agentmesh/core';
import { JsonRpcErrorCode, METHODS, ProtocolError } from '@agentmesh/protocol';
import { openStore, type Repositories } from '@agentmesh/store';
import { describe, expect, it } from 'vitest';

import { createTokenService, type TokenService } from '../src/auth/token.js';
import type { DispatchContext, DispatchOutcome } from '../src/dispatcher.js';
import { RpcDispatcher } from '../src/dispatcher.js';
import type { AccountsService } from '../src/modules/accounts.js';
import { registerAccountsModule } from '../src/modules/accounts.js';
import { createHandlerRegistry } from '../src/registry.js';
import { silentLogger } from './helpers.js';

const SECRET = 'test-secret-value-1234567890';
const CLOCK = 1_700_000_000_000;

interface Harness {
  repos: Repositories;
  events: EventStore;
  tokens: TokenService;
  accounts: AccountsService;
  call: (method: string, params?: unknown, ctx?: DispatchContext) => Promise<DispatchOutcome>;
}

function makeHarness(): Harness {
  const { db, repos } = openStore(':memory:');
  const events = new EventStore(db, { clock: () => CLOCK });
  const tokens = createTokenService({ secret: SECRET, clock: () => CLOCK });
  const registry = createHandlerRegistry();
  let counter = 0;
  const accounts = registerAccountsModule(registry, {
    db,
    accounts: repos.accounts,
    events,
    tokens,
    refreshTokens: repos.refreshTokens,
    members: repos.channelMembers,
    tasks: repos.tasks,
    allowAdminSelfRegister: true,
    clock: () => CLOCK,
    idFactory: () => {
      counter += 1;
      return `agt_${counter}`;
    },
  });
  const dispatcher = new RpcDispatcher({
    registry,
    logger: silentLogger(),
    tokenVerifier: (token) => tokens.verify(token),
    accountGuard: (auth) => {
      const account = repos.accounts.get(auth.agentId, auth.workspaceId);
      if (account === undefined) {
        throw new ProtocolError(JsonRpcErrorCode.Forbidden, 'account no longer exists', {
          reason: 'account_not_found',
        });
      }
      if (account.disabledAt !== null) {
        throw new ProtocolError(JsonRpcErrorCode.Forbidden, 'account is disabled', {
          reason: 'account_disabled',
        });
      }
    },
  });

  return {
    repos,
    events,
    tokens,
    accounts,
    call: (method, params = {}, ctx = {}) =>
      dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method, params }, ctx),
  };
}

function resultOf<T>(outcome: DispatchOutcome): T {
  expect(outcome.response?.error).toBeUndefined();
  return outcome.response?.result as T;
}

function errorOf(outcome: DispatchOutcome): { code: number; message: string; data?: unknown } {
  const error = outcome.response?.error;
  expect(error).toBeDefined();
  return error as { code: number; message: string; data?: unknown };
}

function tokenCtx(token: string): DispatchContext {
  return { token };
}

async function adminToken(h: Harness): Promise<{ agentId: string; token: string }> {
  const seeded = h.accounts.seedAdmin({ name: 'root' });
  const auth = await h.accounts.authenticate({
    agentId: seeded.agentId,
    secret: seeded.secret ?? '',
  });
  return { agentId: seeded.agentId, token: auth.token };
}

describe('agent.delete', () => {
  it('rejects a non-admin caller', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const worker = await h.accounts.register({ name: 'worker' }, {});
    const caller = await h.accounts.register({ name: 'caller' }, {});
    await h.call(
      METHODS.agent.disable,
      { agentId: worker.agentId },
      tokenCtx(admin.token),
    );
    const error = errorOf(
      await h.call(METHODS.agent.delete, { agentId: worker.agentId }, tokenCtx(caller.token)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
  });

  it('refuses self-delete and enabled accounts', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const worker = await h.accounts.register({ name: 'worker' }, {});

    const self = errorOf(
      await h.call(METHODS.agent.delete, { agentId: admin.agentId }, tokenCtx(admin.token)),
    );
    expect(self.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(self.data).toMatchObject({ reason: 'cannot_delete_self' });

    const enabled = errorOf(
      await h.call(METHODS.agent.delete, { agentId: worker.agentId }, tokenCtx(admin.token)),
    );
    expect(enabled.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(enabled.data).toMatchObject({
      agentId: worker.agentId,
      reason: 'agent_not_disabled',
    });
    expect(h.repos.accounts.get(worker.agentId, 'default')).toBeDefined();
  });

  it('cascades memberships/tokens/tasks, keeps messages, and writes agent.deleted', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const worker = await h.accounts.register({ name: 'retired-worker' }, {});
    const workerAuth = await h.accounts.authenticate({
      agentId: worker.agentId,
      secret: worker.secret ?? '',
    });
    h.repos.channels.create({ id: 'chn_1', name: 'general', createdBy: admin.agentId });
    h.repos.channelMembers.add({ channelId: 'chn_1', agentId: worker.agentId });
    h.repos.refreshTokens.create({
      tokenHash: 'refresh-hash',
      agentId: worker.agentId,
      expiresAt: Math.floor(CLOCK / 1000) + 3600,
    });
    h.repos.tasks.create({
      id: 'tsk_open',
      title: 'unfinished',
      status: 'open',
      assignee: worker.agentId,
    });
    h.repos.tasks.create({
      id: 'tsk_done',
      title: 'finished',
      status: 'done',
      assignee: worker.agentId,
    });
    h.repos.messages.create({
      id: 'msg_1',
      channelId: 'chn_1',
      senderId: worker.agentId,
      seq: 1,
      body: 'historical message',
    });

    resultOf(
      await h.call(
        METHODS.agent.disable,
        { agentId: worker.agentId },
        tokenCtx(admin.token),
      ),
    );
    const deleted = resultOf<{
      deleted: true;
      agentId: string;
      agentName: string;
      channelMembershipsRemoved: number;
      refreshTokensRemoved: number;
      tasksUnassigned: number;
      seq: number;
    }>(
      await h.call(
        METHODS.agent.delete,
        { agentId: worker.agentId },
        tokenCtx(admin.token),
      ),
    );

    expect(deleted).toMatchObject({
      deleted: true,
      agentId: worker.agentId,
      agentName: 'retired-worker',
      channelMembershipsRemoved: 1,
      tasksUnassigned: 1,
    });
    // One row from `authenticate` plus the manually seeded row above.
    expect(deleted.refreshTokensRemoved).toBeGreaterThanOrEqual(1);
    expect(h.repos.accounts.get(worker.agentId, 'default')).toBeUndefined();
    expect(h.repos.channelMembers.count('chn_1')).toBe(0);
    expect(h.repos.refreshTokens.countActive(worker.agentId)).toBe(0);
    expect(h.repos.tasks.get('tsk_open', 'default')?.assignee).toBeNull();
    // Completed work is historical: its assignee is intentionally preserved.
    expect(h.repos.tasks.get('tsk_done', 'default')?.assignee).toBe(worker.agentId);
    // Messages are never deleted with the account.
    expect(h.repos.messages.count('chn_1')).toBe(1);

    const event = h.events.loadAggregate(`account:${worker.agentId}`).at(-1);
    expect(event?.type).toBe('agent.deleted');
    expect(event?.seq).toBe(deleted.seq);
    expect(event?.payload).toMatchObject({
      agentId: worker.agentId,
      agentName: 'retired-worker',
      deletedBy: admin.agentId,
      deletedAt: CLOCK,
    });

    const missing = errorOf(
      await h.call(METHODS.agent.delete, { agentId: worker.agentId }, tokenCtx(admin.token)),
    );
    expect(missing.code).toBe(JsonRpcErrorCode.NotFound);

    // The deleted account's still-unexpired access JWT must not pass the
    // production account guard.
    const staleToken = errorOf(
      await h.call(METHODS.agent.list, {}, tokenCtx(workerAuth.token)),
    );
    expect(staleToken.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(staleToken.data).toMatchObject({ reason: 'account_not_found' });
  });

  it('isolates workspaces: another tenant id is NotFound', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const foreign = h.repos.accounts.create({
      id: 'agt_foreign',
      name: 'foreign',
      workspaceId: 'other',
    });
    h.repos.accounts.disable(foreign.id, CLOCK, 'other');
    const error = errorOf(
      await h.call(METHODS.agent.delete, { agentId: foreign.id }, tokenCtx(admin.token)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });
});
