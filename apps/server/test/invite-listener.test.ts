import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer } from '../src/app.js';
import { silentLogger, testConfig } from './helpers.js';

/**
 * End-to-end proof that the **served** listener script still matches the
 * protocol: download it from `GET /invite/<code>/agentmesh-listener.mjs`,
 * write it to a temp dir, spawn it with `node` against a real listening server,
 * and assert on the `[tag]` lines it prints.
 *
 * This is the test that keeps the guide's code from drifting: if a method name,
 * a field (`content` vs `body`) or the redeem contract changes, this fails.
 */
const TOKEN = 'script-e2e';
const STATIC_ACTOR = { agentId: 'agt_admin', role: 'admin', workspaceId: 'default' } as const;

const apps: FastifyInstance[] = [];
const children: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Poll `predicate` until it holds or the budget runs out (CI-safe, no sleeps). */
async function waitFor(
  predicate: () => boolean,
  { timeoutMs = 20_000, label = 'condition' }: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface Listener {
  child: ChildProcess;
  /** Everything printed so far (stdout + stderr). */
  output: () => string;
  waitForLine: (needle: string, timeoutMs?: number) => Promise<void>;
}

function startListener(
  scriptPath: string,
  env: Record<string, string>,
): Listener {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let buffer = '';
  let exitInfo = `\n[pid] ${String(child.pid)} script=${scriptPath} cwd=${process.cwd()}`;
  const append = (chunk: Buffer): void => {
    buffer += chunk.toString('utf8');
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', (err) => {
    exitInfo += `\n[spawn error] ${err.message}`;
  });
  child.on('exit', (code, signal) => {
    exitInfo += `\n[exit] code=${String(code)} signal=${String(signal)}`;
  });
  return {
    child,
    output: () => buffer + exitInfo,
    waitForLine: async (needle, timeoutMs = 20_000) => {
      await waitFor(() => buffer.includes(needle), { timeoutMs, label: `line ${needle}` }).catch(
        (err: Error) => {
          // Build the diagnostic lazily: the buffer keeps filling while we poll.
          throw new Error(`${err.message}\n--- output so far ---\n${buffer}${exitInfo}`);
        },
      );
    },
  };
}

describe('GET /invite/<code>/agentmesh-listener.mjs (end to end)', () => {
  it('redeems, persists 0600 credentials, auths, replies and catches up after a restart', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      // No heartbeats: a short test should not depend on ping timing.
      ws: { heartbeatIntervalMs: 0 },
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    // The sender is a plain member of the channel; `send` fans out to members.
    app.channels!.join({ channelId: 'chn_ops' }, STATIC_ACTOR);
    const invite = app.invites!.create({ preset: 'coder', channelIds: ['chn_ops'] }, 'agt_admin');

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port bound');
    const origin = `http://127.0.0.1:${address.port}`;

    // 1. Download exactly what the invite link hands out.
    const download = await app.inject({
      method: 'GET',
      url: `/invite/${invite.code}/agentmesh-listener.mjs`,
    });
    expect(download.statusCode).toBe(200);

    const dir = await mkdtemp(join(tmpdir(), `agentmesh-listener-${TOKEN}-`));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'agentmesh-listener.mjs');
    await writeFile(scriptPath, download.body);
    const home = join(dir, '.agentmesh');

    const env = {
      AGENTMESH_ORIGIN: origin,
      AGENTMESH_WS_URL: `ws://127.0.0.1:${address.port}/ws`,
      AGENTMESH_INVITE_CODE: invite.code,
      AGENTMESH_HOME: home,
      AGENT_NAME: 'script-agent',
      AGENTMESH_RUN_SECONDS: '120',
    };

    // 2. First run: env check → redeem → 0600 credentials → auth → live message → reply.
    const first = startListener(scriptPath, { ...env, AUTO_REPLY: '1' });
    await first.waitForLine('[env] ok');
    await first.waitForLine('[env] health 200');
    await first.waitForLine('[redeem] http 200');
    await first.waitForLine('[cred] saved');

    const credPath = join(home, `${invite.code}.json`);
    const cred = JSON.parse(await readFile(credPath, 'utf8')) as {
      agentId: string;
      secret: string;
      channels: string[];
    };
    expect(cred.agentId).toMatch(/^agt_/);
    expect(cred.secret.length).toBeGreaterThan(0);
    expect(cred.channels).toContain('chn_ops');
    if (process.platform !== 'win32') {
      // Windows has no POSIX mode bits; the script still calls chmod best-effort.
      expect((await stat(credPath)).mode & 0o777).toBe(0o600);
    }

    await first.waitForLine('[auth] ok');
    await first.waitForLine('[welcome]');

    app.channels!.send({ channelId: 'chn_ops', body: 'ping from the e2e test' }, STATIC_ACTOR);
    await first.waitForLine('[msg] chn_ops');
    await first.waitForLine('ping from the e2e test');
    await first.waitForLine('[reply] sent');

    const afterReply = app.channels!.history({ channelId: 'chn_ops', limit: 50 }, STATIC_ACTOR);
    expect(
      afterReply.messages.some(
        (message) => message.senderId === cred.agentId && message.body.includes('收到'),
      ),
    ).toBe(true);

    // 3. Restart: credentials are reused, and a message sent while offline is
    //    delivered from `message.history` (resume never replays chat messages).
    first.child.kill('SIGKILL');
    await waitFor(() => first.child.exitCode !== null || first.child.signalCode !== null, {
      label: 'first listener to exit',
    });

    app.channels!.send({ channelId: 'chn_ops', body: 'sent while the listener slept' }, STATIC_ACTOR);

    const second = startListener(scriptPath, env);
    await second.waitForLine('[cred] reused');
    await second.waitForLine('[auth] ok');
    await second.waitForLine('[catch-up] chn_ops');
    await second.waitForLine('sent while the listener slept');
    // No second redemption: the seat is still spent exactly once.
    expect(app.invites!.list()[0]?.uses).toBe(1);
  }, 60_000);

  it('falls back to WebSocket redeem when the HTTP endpoint is absent', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      ws: { heartbeatIntervalMs: 0 },
      inviteHttp: false, // no /invite/* at all: only the JSON-RPC path exists
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    const invite = app.invites!.create({ preset: 'qa', channelIds: ['chn_ops'] }, 'agt_admin');

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port bound');
    const origin = `http://127.0.0.1:${address.port}`;

    // Read the script from disk: the HTTP route is intentionally off here.
    const { loadListenerScript } = await import('../src/http/invite-listener.js');
    const script = loadListenerScript();
    expect(script).toBeDefined();

    const dir = await mkdtemp(join(tmpdir(), `agentmesh-listener-fallback-${TOKEN}-`));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'agentmesh-listener.mjs');
    await writeFile(scriptPath, script ?? '');

    const listener = startListener(scriptPath, {
      AGENTMESH_ORIGIN: origin,
      AGENTMESH_WS_URL: `ws://127.0.0.1:${address.port}/ws`,
      AGENTMESH_INVITE_CODE: invite.code,
      AGENTMESH_HOME: join(dir, '.agentmesh'),
      AGENT_NAME: 'fallback-agent',
      AGENTMESH_RUN_SECONDS: '120',
    });

    await listener.waitForLine('[redeem] http endpoint absent');
    await listener.waitForLine('[redeem] ws ok');
    await listener.waitForLine('[auth] ok');
    expect(app.invites!.list()[0]?.uses).toBe(1);
  }, 60_000);
});
