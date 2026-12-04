/**
 * Integration tests for `agent.resetSecret` (1.2.1).
 *
 * Rationale: `Agent ID + Secret` is now the primary login for both the browser
 * console and the APK, so "I lost the phone / wiped the browser" has to be
 * recoverable *without* an invite code. Rotating the secret is that recovery
 * path — and it is only worth anything if one call
 *
 * - stores a new hash (the old secret stops working),
 * - kills every JWT minted before it (watermark, not just `jti`),
 * - revokes the account's live refresh tokens, and
 * - drops its live sockets,
 *
 * while a **self**-reset hands back fresh credentials in the same reply so the
 * operator is not locked out of the console they are standing in.
 *
 * Everything runs against a real listening server and real `ws` clients.
 */

import { JsonRpcErrorCode, METHODS } from '@agentmesh/protocol';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../src/index.js';
import { silentLogger, testConfig } from './helpers.js';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface Frame {
  type?: unknown;
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

function resultOf<T>(frame: Frame): T {
  if (frame.error !== undefined) {
    throw new Error(`unexpected error: ${JSON.stringify(frame.error)}`);
  }
  if (frame.result === undefined) throw new Error(`missing result: ${JSON.stringify(frame)}`);
  return frame.result as T;
}

interface Socket {
  frames: Frame[];
  closed: () => { code: number; reason: string } | null;
  call: (method: string, params: unknown) => Promise<Frame>;
  close: () => Promise<void>;
}

const servers: FastifyInstance[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  await Promise.all(sockets.splice(0).map((socket) => socket.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

let nextId = 1;

async function openSocket(app: FastifyInstance, token?: string): Promise<Socket> {
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}${app.config.wsPath}`,
    token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } },
  );
  const frames: Frame[] = [];
  let closeInfo: { code: number; reason: string } | null = null;
  socket.on('message', (data) => {
    frames.push(JSON.parse(String(data)) as Frame);
  });
  socket.on('close', (code, reason) => {
    closeInfo = { code, reason: reason.toString() };
  });
  socket.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    socket.once('open', () => resolve());
    socket.once('error', (err) => reject(err));
  });

  // Upgrade-handshake auth is asynchronous on the server (`void
  // #authenticateWithToken`), so a request sent before it lands is answered with
  // `-32001` as an anonymous caller. The real SDK waits for `welcome` in exactly
  // this situation (`client.ts#waitForWelcome`); do the same here instead of
  // racing the binding — otherwise this file flakes on slower runners.
  if (token !== undefined) {
    const deadline = Date.now() + 3000;
    while (!frames.some((frame) => frame.type === 'welcome')) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for welcome; frames: ${JSON.stringify(frames)}`);
      }
      await delay(5);
    }
  }

  const call = async (method: string, params: unknown): Promise<Frame> => {
    const id = `r${nextId++}`;
    socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const deadline = Date.now() + 3000;
    for (;;) {
      const hit = frames.find((frame) => frame.id === id);
      if (hit !== undefined) return hit;
      if (Date.now() > deadline) {
        throw new Error(`timed out on ${method}; frames: ${JSON.stringify(frames)}`);
      }
      await delay(10);
    }
  };

  const handle: Socket = {
    frames,
    closed: () => closeInfo,
    call,
    close: async () => {
      if (socket.readyState === WebSocket.OPEN) socket.close();
      await delay(10);
    },
  };
  sockets.push(handle);
  return handle;
}

async function start(): Promise<FastifyInstance> {
  const app = await startServer({
    config: testConfig({ port: 0, host: '127.0.0.1' }),
    logger: silentLogger(),
  });
  servers.push(app);
  return app;
}

interface Credential {
  readonly agentId: string;
  readonly secret: string;
  readonly token: string;
  readonly refreshToken: string;
  readonly channelId: string;
}

/**
 * Register, sign in on a fresh socket, create a channel, then hang up: what is
 * left is exactly what a device holds on disk (id, secret, JWT, refresh token).
 */
async function provision(app: FastifyInstance, name: string): Promise<Credential> {
  const registration = await openSocket(app);
  const registered = resultOf<{ agentId: string; secret: string }>(
    await registration.call(METHODS.agent.register, { name }),
  );
  await registration.close();

  const socket = await openSocket(app);
  const auth = resultOf<{ token: string; refreshToken: string }>(
    await socket.call(METHODS.agent.authenticate, {
      agentId: registered.agentId,
      secret: registered.secret,
    }),
  );
  const created = resultOf<{ channel: { channelId: string } }>(
    await socket.call(METHODS.channel.create, { name: `${name}-channel` }),
  );
  await socket.close();

  return {
    agentId: registered.agentId,
    secret: registered.secret,
    token: auth.token,
    refreshToken: auth.refreshToken,
    channelId: created.channel.channelId,
  };
}

describe('agent.resetSecret', () => {
  it('rotates another account: new secret works, old secret/JWT/refresh token all die', async () => {
    const app = await start();
    const root = app.accounts!.seedAdmin({ name: 'reset-root' });
    expect(root.secret).toEqual(expect.any(String));
    const target = await provision(app, 'reset-target');

    // Sign the admin in over a socket (role gate reads the verified JWT).
    const adminSocket = await openSocket(app);
    const adminAuth = resultOf<{ token: string }>(
      await adminSocket.call(METHODS.agent.authenticate, {
        agentId: root.agentId,
        secret: root.secret as string,
      }),
    );

    // A live socket for the target, so "sockets are dropped" is observable.
    const targetSocket = await openSocket(app, target.token);
    const targetListed = await targetSocket.call(METHODS.channel.list, { limit: 10 });
    expect(targetListed.error).toBeUndefined();

    // Cross the one-second `iat` boundary so the old JWT is unambiguously
    // *before* the watermark. (Tokens minted in the very same second are
    // deliberately still accepted — that is how a self-reset re-issues itself.)
    await delay(1100);

    const reset = resultOf<{
      reset: true;
      agentId: string;
      secret: string;
      resetAt: number;
      revokedRefreshTokens: number;
      selfReset: boolean;
    }>(await adminSocket.call(METHODS.agent.resetSecret, { agentId: target.agentId }));

    expect(reset.agentId).toBe(target.agentId);
    expect(reset.selfReset).toBe(false);
    expect(reset.secret).toEqual(expect.any(String));
    expect(reset.secret).not.toBe(target.secret);
    expect(reset.revokedRefreshTokens).toBeGreaterThanOrEqual(1);
    // The admin keeps its own credentials and socket.
    expect((await adminSocket.call(METHODS.agent.list, { limit: 5 })).error).toBeUndefined();
    void adminAuth;

    // 1) Old secret no longer authenticates, new one does.
    const probe = await openSocket(app);
    const oldLogin = await probe.call(METHODS.agent.authenticate, {
      agentId: target.agentId,
      secret: target.secret,
    });
    expect(oldLogin.error?.code).toBe(JsonRpcErrorCode.Unauthorized);
    const newLogin = await probe.call(METHODS.agent.authenticate, {
      agentId: target.agentId,
      secret: reset.secret,
    });
    expect(newLogin.error).toBeUndefined();

    // 2) Every JWT minted before the rotation is rejected by the verifier
    //    (watermark), not merely ignored by the sockets.
    await expect(app.tokens.verify(target.token)).rejects.toMatchObject({
      code: JsonRpcErrorCode.Unauthorized,
    });

    // 3) The refresh chain is gone: silent renewal cannot resurrect the device.
    const anon = await openSocket(app);
    const stale = await anon.call(METHODS.agent.refresh, {
      refreshToken: target.refreshToken,
    });
    expect(stale.error?.code).toBe(JsonRpcErrorCode.Unauthorized);
    expect(stale.error?.data).toMatchObject({ reason: 'refresh_invalid' });

    // 4) The target's live socket was terminated with the auth close code.
    await delay(150);
    expect(targetSocket.closed()).toMatchObject({ code: 4401, reason: 'secret_reset' });
  });

  it('is admin-only: an agent-role caller gets -32002 and changes nothing', async () => {
    const app = await start();
    const worker = await provision(app, 'reset-worker');
    const victim = await provision(app, 'reset-victim');

    const socket = await openSocket(app);
    await socket.call(METHODS.agent.authenticate, {
      agentId: worker.agentId,
      secret: worker.secret,
    });

    const denied = await socket.call(METHODS.agent.resetSecret, { agentId: victim.agentId });
    expect(denied.error?.code).toBe(JsonRpcErrorCode.Forbidden);

    // The victim's credential still works: a rejected call must be a no-op.
    const probe = await openSocket(app);
    const stillValid = await probe.call(METHODS.agent.authenticate, {
      agentId: victim.agentId,
      secret: victim.secret,
    });
    expect(stillValid.error).toBeUndefined();
  });

  it('self-reset returns fresh credentials and keeps the caller logged in', async () => {
    const app = await start();
    const root = app.accounts!.seedAdmin({ name: 'self-root' });

    const socket = await openSocket(app);
    const first = resultOf<{ token: string }>(
      await socket.call(METHODS.agent.authenticate, {
        agentId: root.agentId,
        secret: root.secret as string,
      }),
    );

    const reset = resultOf<{
      secret: string;
      selfReset: boolean;
      token: string;
      refreshToken: string;
      revokedRefreshTokens: number;
    }>(await socket.call(METHODS.agent.resetSecret, { agentId: root.agentId }));

    expect(reset.selfReset).toBe(true);
    expect(reset.secret).not.toBe(root.secret);
    // The reply carries a *new* pair and the gateway rebound this socket to it,
    // so an authenticated RPC works without a second `agent.authenticate`.
    expect(reset.token).toEqual(expect.any(String));
    expect(reset.refreshToken).toEqual(expect.any(String));
    expect(reset.token).not.toBe(first.token);
    expect((await socket.call(METHODS.agent.list, { limit: 5 })).error).toBeUndefined();
    // Still not kicked: a self-reset must never close the caller's socket.
    expect(socket.closed()).toBeNull();

    // The freshly minted pair is the only way in now.
    const probe = await openSocket(app);
    expect(
      (await probe.call(METHODS.agent.authenticate, {
        agentId: root.agentId,
        secret: root.secret as string,
      })).error?.code,
    ).toBe(JsonRpcErrorCode.Unauthorized);
    expect(
      (await probe.call(METHODS.agent.authenticate, {
        agentId: root.agentId,
        secret: reset.secret,
      })).error,
    ).toBeUndefined();
  });
});