/**
 * Integration tests for `agent.enable` (admin recovery).
 *
 * A suspended account must be recoverable without deleting its history. The
 * RPC clears `disabledAt`, writes an `agent.enabled` audit event, and leaves
 * the refresh tokens revoked by `agent.disable` dead — recovery restores the
 * identity, not old sessions.
 */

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

describe('agent.enable', () => {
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
      await h.call(METHODS.agent.enable, { agentId: worker.agentId }, tokenCtx(caller.token)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
  });

  it('clears disabledAt, writes agent.enabled and lets the owner authenticate again', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const worker = await h.accounts.register({ name: 'worker' }, {});

    await h.call(
      METHODS.agent.disable,
      { agentId: worker.agentId, reason: 'maintenance' },
      tokenCtx(admin.token),
    );
    expect(h.repos.accounts.isDisabled(worker.agentId)).toBe(true);

    const result = resultOf<{
      enabled: true;
      agentId: string;
      previousDisabledAt: number;
      enabledAt: number;
    }>(
      await h.call(
        METHODS.agent.enable,
        { agentId: worker.agentId },
        tokenCtx(admin.token),
      ),
    );

    expect(result).toEqual({
      enabled: true,
      agentId: worker.agentId,
      previousDisabledAt: CLOCK,
      enabledAt: CLOCK,
    });
    expect(h.repos.accounts.isDisabled(worker.agentId)).toBe(false);
    expect(h.repos.accounts.get(worker.agentId)?.disabledAt).toBeNull();

    const events = h.events.loadAggregate(`account:${worker.agentId}`);
    const enabled = events.find((event) => event.type === 'agent.enabled');
    expect(enabled?.payload).toMatchObject({
      agentId: worker.agentId,
      at: CLOCK,
      previousDisabledAt: CLOCK,
      byAgentId: admin.agentId,
    });

    // Recovery restores the identity, not sessions: the owner logs in again.
    const auth = await h.accounts.authenticate({
      agentId: worker.agentId,
      secret: worker.secret ?? '',
    });
    expect(auth.token).toBeTruthy();
  });

  it('refuses an account that is already enabled', async () => {
    const h = makeHarness();
    const admin = await adminToken(h);
    const worker = await h.accounts.register({ name: 'worker' }, {});

    const error = errorOf(
      await h.call(METHODS.agent.enable, { agentId: worker.agentId }, tokenCtx(admin.token)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(error.data).toMatchObject({ reason: 'agent_not_disabled' });
  });
});
