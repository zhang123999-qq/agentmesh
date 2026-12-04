/**
 * Integration tests for the anonymous-socket `agent.refresh` contract (v13 → 1.2.1).
 *
 * The renewal story is: a client comes back from the background with a dead JWT,
 * opens a **fresh, unauthenticated** socket, and swaps its refresh token for a
 * new pair. That is only possible if the gateway lets an anonymous socket call
 * `agent.refresh` — which it did not, so every cross-expiry resume died with
 * `-32001 unauthenticated` and the app fell back to the login screen.
 *
 * These tests pin the whole path on a real listening server + real `ws` client:
 * - an anonymous socket can refresh, and the socket is **bound** by that call,
 *   so the very next `channel.list` / `message.send` needs no re-authentication;
 * - the old refresh token is dead immediately (single-use rotation survives);
 * - a disabled account is refused with `-32002 account_disabled`;
 * - the per-IP budget stops refresh grinding with `-32005`, socket still open.
 */

import { JsonRpcErrorCode, METHODS } from '@agentmesh/protocol';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { startServer } from '../src/index.js';
import { generateRefreshToken } from '../src/auth/refresh.js';
import { silentLogger, testConfig } from './helpers.js';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface Frame {
  id?: unknown;
  type?: string;
  result?: unknown;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

/** Narrow a successful frame to the shape the protocol promises. */
function resultOf<T>(frame: Frame): T {
  if (frame.error !== undefined) {
    throw new Error(`unexpected error: ${JSON.stringify(frame.error)}`);
  }
  if (frame.result === undefined) throw new Error(`missing result: ${JSON.stringify(frame)}`);
  return frame.result as T;
}

interface Socket {
  frames: Frame[];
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

/** Open a socket with **no** credentials unless a token is explicitly given. */
async function openSocket(app: FastifyInstance, token?: string): Promise<Socket> {
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}${app.config.wsPath}`,
    token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } },
  );
  const frames: Frame[] = [];
  socket.on('message', (data) => {
    frames.push(JSON.parse(String(data)) as Frame);
  });
  socket.on('error', () => undefined); // surfaced as close in tests that care
  await new Promise<void>((resolve, reject) => {
    if (socket.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    socket.once('open', () => resolve());
    socket.once('error', (err) => reject(err));
  });

  const call = async (method: string, params: unknown): Promise<Frame> => {
    const id = `t${nextId++}`;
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

interface Identity {
  readonly agentId: string;
  readonly secret: string;
  readonly token: string;
  readonly refreshToken: string;
  readonly channelId: string;
}

/**
 * Register + authenticate + create a channel over authenticated sockets, then
 * close them: everything the anonymous refresh test needs is now credentials on
 * paper, which is exactly the state a backgrounded phone wakes up in.
 */
async function seedSession(app: FastifyInstance, name: string): Promise<Identity> {
  const registration = await openSocket(app);
  const registered = await registration.call(METHODS.agent.register, { name });
  const registeredResult = resultOf<{ agentId: string; secret: string }>(registered);
  const agentId = registeredResult.agentId;
  const secret = registeredResult.secret;
  await registration.close();

  // Sign in on a *fresh* socket, like a real client: `agent.register` already
  // bound the previous one, and a token-bearing re-auth deliberately does not
  // mint a second refresh row (it would be an unpersisted credential).
  const socket = await openSocket(app);
  const authenticated = await socket.call(METHODS.agent.authenticate, { agentId, secret });
  const auth = resultOf<{ token: string; refreshToken: string }>(authenticated);
  const token = auth.token;
  const refreshToken = auth.refreshToken;
  expect(refreshToken).toEqual(expect.any(String));

  const created = await socket.call(METHODS.channel.create, { name: '主会话' });
  const channelId = resultOf<{ channel: { channelId: string } }>(created).channel.channelId;

  await socket.close();
  return { agentId, secret, token, refreshToken, channelId };
}

describe('anonymous agent.refresh (跨过期窗口续期契约)', () => {
  it('refreshes on a completely unauthenticated socket and binds it for the next RPCs', async () => {
    const app = await start();
    const identity = await seedSession(app, 'anon-refresh');

    // A brand-new socket with no Authorization header: the refresh token in
    // `params` is the only credential, exactly like the mobile client's resume.
    const anon = await openSocket(app);
    const refreshed = await anon.call(METHODS.agent.refresh, {
      refreshToken: identity.refreshToken,
    });
    const renewed = resultOf<{ agentId: string; token: string; refreshToken: string }>(refreshed);
    expect(renewed.agentId).toBe(identity.agentId);
    expect(renewed.token).toEqual(expect.any(String));
    expect(renewed.token).not.toBe(identity.token);
    expect(renewed.refreshToken).toEqual(expect.any(String));
    expect(renewed.refreshToken).not.toBe(identity.refreshToken);

    // The same socket is now bound to that agent: no second `agent.authenticate`.
    const listed = await anon.call(METHODS.channel.list, { limit: 100 });
    const listResult = resultOf<{ channels: Array<{ channelId: string }> }>(listed);
    expect(listResult.channels.map((channel) => channel.channelId)).toContain(identity.channelId);

    const sent = await anon.call(METHODS.message.send, {
      channelId: identity.channelId,
      body: '跨过期窗口之后的第一条消息',
    });
    expect(sent.error).toBeUndefined();

    // Single-use rotation is unchanged by the anonymous path: the spent token is
    // rejected from any socket, and the successor still works.
    const replaySocket = await openSocket(app);
    const replay = await replaySocket.call(METHODS.agent.refresh, {
      refreshToken: identity.refreshToken,
    });
    expect(replay.error?.code).toBe(JsonRpcErrorCode.Unauthorized);
    expect(replay.error?.data).toMatchObject({ reason: 'refresh_invalid' });

    const chained = await replaySocket.call(METHODS.agent.refresh, {
      refreshToken: renewed.refreshToken,
    });
    expect(chained.error).toBeUndefined();
  });

  it('refuses a suspended account with -32002 on the anonymous path', async () => {
    const app = await start();
    const identity = await seedSession(app, 'anon-disabled');

    // `agent.disable` also revokes every refresh row (that path is covered by
    // auth-refresh.test.ts and answers `-32001 refresh_invalid`). The state this
    // test needs is the other one: the flag is set but a live row remains — an
    // operator flipping `disabled_at`, a restore, or a disable that races an
    // in-flight refresh. That is the only way the `account_disabled` branch is
    // reachable, and it must not mint a JWT.
    app.store!.db
      .prepare('UPDATE accounts SET disabled_at = ? WHERE id = ?')
      .run(Math.floor(Date.now() / 1000), identity.agentId);

    const anon = await openSocket(app);
    const denied = await anon.call(METHODS.agent.refresh, {
      refreshToken: identity.refreshToken,
    });
    expect(denied.error?.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(denied.error?.data).toMatchObject({ reason: 'account_disabled' });
    expect(denied.result).toBeUndefined();
  });

  it('rate-limits anonymous refresh per remote address with -32005 and stays open', async () => {
    const app = await startServer({
      config: testConfig({ port: 0, host: '127.0.0.1' }),
      logger: silentLogger(),
      ws: { refreshAttemptLimit: { max: 2, windowMs: 60_000 } },
    });
    servers.push(app);

    const anon = await openSocket(app);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rejected = await anon.call(METHODS.agent.refresh, {
        refreshToken: generateRefreshToken(),
      });
      // Unknown token, but the attempt is inside budget.
      expect(rejected.error?.code).toBe(JsonRpcErrorCode.Unauthorized);
    }

    const limited = await anon.call(METHODS.agent.refresh, {
      refreshToken: generateRefreshToken(),
    });
    expect(limited.error?.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(limited.error?.data).toMatchObject({ scope: 'refresh' });
    expect(typeof limited.error?.data?.retryAfterMs).toBe('number');

    // Soft failure: the socket survives, so a throttled client can back off.
    expect(anon.frames.some((frame) => frame.type === 'welcome')).toBe(false);
    const stillAlive = await anon.call(METHODS.agent.register, { name: 'after-limit' });
    expect(stillAlive.error).toBeUndefined();
  });
});