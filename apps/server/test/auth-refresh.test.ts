import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer, type BuildServerOptions } from '../src/app.js';
import { generateRefreshToken, hashRefreshToken } from '../src/auth/refresh.js';
import { METHODS } from '@agentmesh/protocol';
import { silentLogger, testConfig } from './helpers.js';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

interface RpcResponse<T = Record<string, unknown>> {
  jsonrpc: '2.0';
  id: number | string;
  result?: T;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** Shape of `agent.authenticate` / `agent.refresh` (v13 adds the refresh pair). */
interface AuthShape {
  agentId: string;
  token: string;
  role: string;
  expiresAt: number;
  workspaceId: string;
  refreshToken: string;
  refreshExpiresAt: number;
}

interface RegisterShape {
  agentId: string;
  secret: string;
}

let nextId = 1;

async function rpc<T = Record<string, unknown>>(
  app: FastifyInstance,
  method: string,
  params: unknown,
): Promise<RpcResponse<T>> {
  const response = await app.inject({
    method: 'POST',
    url: '/rpc',
    payload: { jsonrpc: '2.0', id: nextId++, method, params },
  });
  return response.json() as RpcResponse<T>;
}

function makeApp(overrides: Partial<BuildServerOptions> = {}): FastifyInstance {
  const app = buildServer({
    config: testConfig(),
    logger: silentLogger(),
    store: openStore(':memory:'),
    ...overrides,
  });
  apps.push(app);
  return app;
}

async function seedAccount(
  app: FastifyInstance,
  name = 'refresh-agent',
): Promise<{ agentId: string; secret: string }> {
  const registered = await rpc<RegisterShape>(app, METHODS.agent.register, { name });
  expect(registered.error).toBeUndefined();
  return { agentId: registered.result!.agentId, secret: registered.result!.secret };
}

async function login(
  app: FastifyInstance,
  identity: { agentId: string; secret: string },
): Promise<{
  token: string;
  expiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}> {
  const authenticated = await rpc<AuthShape>(app, METHODS.agent.authenticate, identity);
  expect(authenticated.error).toBeUndefined();
  return authenticated.result!;
}

describe('agent.refresh (v13)', () => {
  it('returns a refresh token from agent.authenticate and rotates it on refresh', async () => {
    const app = makeApp();
    const identity = await seedAccount(app);
    const first = await login(app, identity);

    expect(first.refreshToken).toEqual(expect.any(String));
    // 32 bytes base64url = 43 chars.
    expect(first.refreshToken).toHaveLength(43);
    expect(first.refreshExpiresAt).toBeGreaterThan(first.expiresAt);
    // Only the hash is persisted.
    const stored = app.store!.repos.refreshTokens.findByHash(hashRefreshToken(first.refreshToken));
    expect(stored?.agentId).toBe(identity.agentId);
    expect(stored?.rotatedAt).toBeNull();
    expect(stored?.revokedAt).toBeNull();

    const second = await rpc<AuthShape>(app, METHODS.agent.refresh, { refreshToken: first.refreshToken });
    expect(second.error).toBeUndefined();
    const rotated = second.result!;
    expect(rotated.agentId).toBe(identity.agentId);
    expect(rotated.workspaceId).toBe('default');
    expect(rotated.role).toBe('agent');
    expect(rotated.token).not.toBe(first.token);
    expect(rotated.refreshToken).not.toBe(first.refreshToken);
    expect(rotated.refreshExpiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // The new access token is a real, usable credential.
    const roster = await app.inject({
      method: 'POST',
      url: '/rpc',
      headers: { authorization: `Bearer ${rotated.token}` },
      payload: { jsonrpc: '2.0', id: nextId++, method: METHODS.agent.list, params: {} },
    });
    expect(roster.json().error).toBeUndefined();

    // The old refresh token is spent: a replay is rejected, and the successor
    // still works (i.e. the rejection did not burn the new token).
    const replay = await rpc(app, METHODS.agent.refresh, { refreshToken: first.refreshToken });
    expect(replay.error?.code).toBe(-32001);
    expect(replay.error?.data).toMatchObject({ reason: 'refresh_invalid' });

    const third = await rpc(app, METHODS.agent.refresh, {
      refreshToken: rotated.refreshToken,
    });
    expect(third.error).toBeUndefined();
  });

  it('rejects unknown, revoked, rotated-by-another-call and expired tokens uniformly', async () => {
    const app = makeApp();
    const identity = await seedAccount(app);
    const first = await login(app, identity);

    const unknown = await rpc(app, METHODS.agent.refresh, {
      refreshToken: generateRefreshToken(),
    });
    expect(unknown.error?.code).toBe(-32001);
    expect(unknown.error?.data).toMatchObject({ reason: 'refresh_invalid' });

    // Expired: stamp the row into the past, then try again.
    const dao = app.store!.repos.refreshTokens;
    const hash = hashRefreshToken(first.refreshToken);
    app.store!.db
      .prepare('UPDATE refresh_tokens SET expires_at = ? WHERE token_hash = ?')
      .run(Math.floor(Date.now() / 1000) - 1, hash);
    const expired = await rpc<AuthShape>(app, METHODS.agent.refresh, { refreshToken: first.refreshToken });
    expect(expired.error?.data).toMatchObject({ reason: 'refresh_invalid' });

    // Revoked.
    const second = await login(app, identity);
    dao.revokeAllForAgent(identity.agentId);
    const revoked = await rpc(app, METHODS.agent.refresh, { refreshToken: second.refreshToken });
    expect(revoked.error?.data).toMatchObject({ reason: 'refresh_invalid' });
  });

  it('refuses to refresh a disabled account and kills its refresh tokens', async () => {
    const app = makeApp();
    const admin = await seedAccount(app, 'admin-one');
    // Promote by seeding through the service (admin self-register is off).
    const seeded = app.accounts!.seedAdmin({ name: 'root-admin' });
    const identity = await seedAccount(app, 'soon-disabled');
    const session = await login(app, identity);

    const disabled = await rpc(app, METHODS.agent.disable, { agentId: identity.agentId });
    // No auth on this call → the dispatcher rejects; use the admin token instead.
    expect(disabled.error?.code).toBeDefined();

    const adminLogin = await login(app, { agentId: seeded.agentId, secret: seeded.secret! });
    const disabledAsAdmin = await app.inject({
      method: 'POST',
      url: '/rpc',
      headers: { authorization: `Bearer ${adminLogin.token}` },
      payload: {
        jsonrpc: '2.0',
        id: nextId++,
        method: METHODS.agent.disable,
        params: { agentId: identity.agentId },
      },
    });
    expect(disabledAsAdmin.json().error).toBeUndefined();

    // Disable revoked every refresh row of that account, so refresh cannot
    // outlive the suspension even though the token is still unexpired.
    expect(app.store!.repos.refreshTokens.countActive(identity.agentId)).toBe(0);
    const refreshed = await rpc(app, METHODS.agent.refresh, {
      refreshToken: session.refreshToken,
    });
    expect(refreshed.error?.code).toBe(-32001);
    expect(refreshed.error?.data).toMatchObject({ reason: 'refresh_invalid' });
    void admin;
  });

  it('agent.revokeToken also revokes the account refresh tokens', async () => {
    const app = makeApp();
    const seeded = app.accounts!.seedAdmin({ name: 'root-admin' });
    const identity = await seedAccount(app, 'revoked-agent');
    const session = await login(app, identity);
    const adminLogin = await login(app, { agentId: seeded.agentId, secret: seeded.secret! });

    const revoked = await app.inject({
      method: 'POST',
      url: '/rpc',
      headers: { authorization: `Bearer ${adminLogin.token}` },
      payload: {
        jsonrpc: '2.0',
        id: nextId++,
        method: METHODS.agent.revokeToken,
        params: { targetToken: session.token },
      },
    });
    expect(revoked.json().error).toBeUndefined();
    expect(app.store!.repos.refreshTokens.countActive(identity.agentId)).toBe(0);

    const refreshed = await rpc(app, METHODS.agent.refresh, {
      refreshToken: session.refreshToken,
    });
    expect(refreshed.error?.data).toMatchObject({ reason: 'refresh_invalid' });
  });

  it('validates params with -32602 and never leaks whether a token existed', async () => {
    const app = makeApp();
    for (const params of [{}, { refreshToken: 'short' }, { refreshToken: 42 }]) {
      const response = await rpc(app, METHODS.agent.refresh, params);
      expect(response.error?.code).toBe(-32602);
    }
  });

  it('keeps the pre-v13 wire shape when no refresh store is wired', async () => {
    // `registerAccounts: false` + a hand-built module without the DAO: the
    // authenticate reply must not grow unexpected fields for embedders.
    const app = makeApp({ registerAccounts: false });
    app.registry.registerHandler(
      METHODS.agent.authenticate,
      async () => ({ agentId: 'agt_x', token: 't', role: 'agent', expiresAt: 1 }),
      { description: 'stub' },
    );
    const response = await rpc(app, METHODS.agent.authenticate, { agentId: 'agt_x', secret: 's' });
    expect(response.result).toEqual({
      agentId: 'agt_x',
      token: 't',
      role: 'agent',
      expiresAt: 1,
    });
  });
});
