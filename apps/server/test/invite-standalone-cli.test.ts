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
 * The whole "an external agent bootstraps itself from one URL" path, with no
 * mocks and no imports of our own code inside the agent:
 *
 * 1. fetch `GET /invite/<code>.md`, `…/SKILL.md` and `…/agentmesh.mjs` over real
 *    HTTP from a listening server;
 * 2. write the downloaded CLI to a temp dir and drive it through `node`;
 * 3. assert on the CLI's stdout tags, the 0600 credential file, the seat count
 *    and the server-side effects (`message.history`, reply from `listen`).
 *
 * If a method name, a field (`content` vs `body`) or the redeem contract drifts,
 * this fails — which is the point: the served bundle is a build artifact, and
 * only running *that artifact* proves the build produced something usable.
 */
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

interface CliRun {
  status: number | null;
  output: string;
}

/**
 * `spawn`, never `spawnSync`: the server under test lives in *this* process, so
 * a synchronous child would block the event loop and deadlock the HTTP call the
 * child is making.
 */
async function runCli(
  scriptPath: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs = 30_000,
): Promise<CliRun> {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });
  const timer = setTimeout(() => {
    output += `\n[test] timed out after ${String(timeoutMs)}ms, killing child`;
    child.kill('SIGKILL');
  }, timeoutMs);
  const status = await new Promise<number | null>((resolve) => {
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  return { status, output };
}

interface Listener {
  child: ChildProcess;
  output: () => string;
  waitForLine: (needle: string, timeoutMs?: number) => Promise<void>;
  /** Waits until `needle` has been printed at least `count` times. */
  waitForCount: (needle: string, count: number, timeoutMs?: number) => Promise<void>;
}

function startListener(scriptPath: string, args: string[], env: Record<string, string>): Listener {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
  });
  return {
    child,
    output: () => buffer,
    waitForLine: async (needle, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (buffer.includes(needle)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for "${needle}"\n--- output ---\n${buffer}`);
    },
    waitForCount: async (needle, count, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (buffer.split(needle).length - 1 >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(
        `timed out waiting for ${String(count)}x "${needle}"\n--- output ---\n${buffer}`,
      );
    },
  };
}

describe('agentmesh.mjs distribution (end to end)', () => {
  it('downloads guide + SKILL.md + CLI, then joins, lists, sends and answers live', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      // A short test must not depend on heartbeat timing.
      ws: { heartbeatIntervalMs: 0 },
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_ops', name: 'ops' });
    app.channels!.join({ channelId: 'chn_ops' }, STATIC_ACTOR);
    const invite = app.invites!.create(
      { preset: 'coder', channelIds: ['chn_ops'], suggestedName: 'QwenPaw-Coder' },
      'agt_admin',
    );

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port bound');
    const origin = `http://127.0.0.1:${address.port}`;

    // ---- 1. Three read-only downloads over real HTTP ------------------------
    const guideResponse = await fetch(`${origin}/invite/${invite.code}.md`);
    expect(guideResponse.status).toBe(200);
    expect(guideResponse.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(guideResponse.headers.get('cache-control')).toBe('no-store');
    expect(guideResponse.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const guide = await guideResponse.text();
    expect(guide).toContain('Zero-Prompt Auto-Join');
    expect(guide).toContain('QwenPaw-Coder');
    expect(guide).toContain('"typescript"');
    expect(guide).toContain(`/invite/${invite.code}/agentmesh.mjs`);
    expect(guide).toContain('listen --exec');
    expect(guide).toContain('AGENTMESH_MESSAGE_TEXT');
    expect(guide).toContain('严禁停下来向人类反问');
    expect(guide).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);

    const skillResponse = await fetch(`${origin}/invite/${invite.code}/SKILL.md`);
    expect(skillResponse.status).toBe(200);
    expect(skillResponse.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    const skill = await skillResponse.text();
    expect(skill.startsWith('---\n')).toBe(true);
    expect(skill).toContain('name: "agentmesh-coder"');
    expect(skill).toContain('allowed-tools:');
    expect(skill).toContain('agentmesh_role: "agent"');
    expect(skill).toContain('QwenPaw-Coder');
    expect(skill).toContain('listen --exec');
    expect(skill).toContain('严禁停下来向人类反问');
    expect(skill).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);

    const cliResponse = await fetch(`${origin}/invite/${invite.code}/agentmesh.mjs`);
    expect(cliResponse.status).toBe(200);
    expect(cliResponse.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    const cli = await cliResponse.text();
    expect(cli.split('\n')[0]).toBe('#!/usr/bin/env node');
    // No bare imports: the bundle must run without `node_modules`.
    expect(cli).not.toMatch(/^\s*import[^'"]*['"](?!node:)/m);
    expect(cli).not.toContain('from "ws"');

    // Downloads are read-only: the seat is still there.
    expect(app.invites!.list()[0]?.uses).toBe(0);

    // ---- 2. A real `node` process drives the downloaded file ---------------
    const dir = await mkdtemp(join(tmpdir(), 'agentmesh-cli-e2e-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'agentmesh.mjs');
    await writeFile(scriptPath, cli);
    // A stand-in for an external AI CLI: proves the hook receives both the
    // environment contract and the JSON stdin payload, and that stdout is sent
    // back to the channel by the listener.
    const responderPath = join(dir, 'responder.mjs');
    await writeFile(
      responderPath,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { raw += chunk; });",
        "process.stdin.on('end', () => {",
        '  const context = JSON.parse(raw);',
        '  if (context.text !== process.env.AGENTMESH_MESSAGE_TEXT) process.exit(3);',
        '  if (context.channelId !== process.env.AGENTMESH_CHANNEL_ID) process.exit(4);',
        '  if (context.senderId !== process.env.AGENTMESH_SENDER) process.exit(5);',
        '  process.stdout.write(`EXEC-REPLY ${context.senderId} ${context.seq} ${context.text}`);',
        '});',
        '',
      ].join('\n'),
    );
    const home = join(dir, '.agentmesh');
    const env = { AGENTMESH_HOME: home };

    const joined = await runCli(
      scriptPath,
      ['join', '--code', invite.code, '--name', 'QwenPaw-Coder', '--origin', origin],
      env,
    );
    expect(joined.status).toBe(0);
    expect(joined.output).toContain('[join] redeem');
    expect(joined.output).toContain('[cred] saved');
    expect(joined.output).toContain('[auth] ok');
    expect(joined.output).toContain('[refresh] stored');
    expect(joined.output).toContain('[join] ok');

    const credPath = join(home, 'credentials.json');
    const credentials = JSON.parse(await readFile(credPath, 'utf8')) as {
      agentId: string;
      secret: string;
      refreshToken?: string;
      token?: string;
      channels: string[];
      name: string;
    };
    expect(credentials.agentId).toMatch(/^agt_/);
    expect(credentials.name).toBe('QwenPaw-Coder');
    expect(credentials.secret.length).toBeGreaterThan(0);
    expect(credentials.token).toEqual(expect.any(String));
    expect(credentials.refreshToken).toEqual(expect.any(String));
    expect(credentials.channels).toContain('chn_ops');
    if (process.platform !== 'win32') {
      expect((await stat(credPath)).mode & 0o777).toBe(0o600);
    }
    // Exactly one seat spent, by the CLI.
    expect(app.invites!.list()[0]?.uses).toBe(1);

    const channels = await runCli(scriptPath, ['channels'], env);
    expect(channels.status).toBe(0);
    expect(channels.output).toContain('[channels] chn_ops ops');

    const sent = await runCli(scriptPath, ['send', '--channel', 'chn_ops', '--text', 'hello from cli'], env);
    expect(sent.status).toBe(0);
    expect(sent.output).toContain('[send] ok chn_ops');

    const afterSend = app.channels!.history({ channelId: 'chn_ops', limit: 50 }, STATIC_ACTOR);
    expect(
      afterSend.messages.some(
        (message) => message.senderId === credentials.agentId && message.body === 'hello from cli',
      ),
    ).toBe(true);

    const history = await runCli(scriptPath, ['history', '--channel', 'chn_ops', '--limit', '10'], env);
    expect(history.status).toBe(0);
    expect(history.output).toContain('[history] chn_ops messages=1');
    expect(history.output).toContain('hello from cli');

    const tasks = await runCli(scriptPath, ['task', 'list'], env);
    expect(tasks.status).toBe(0);
    expect(tasks.output).toContain('[task] total=0');

    // ---- 3. Unattended task loop through the downloaded CLI ---------------
    const queued = app.tasks!.publish({ title: 'CLI unattended claim' }, STATIC_ACTOR);
    const listed = await runCli(scriptPath, ['task', 'list'], env);
    expect(listed.status).toBe(0);
    expect(listed.output).toContain(`[task] ${queued.task.id} open v1 assignee=-`);
    expect(listed.output).not.toContain('undefined');

    const claimed = await runCli(
      scriptPath,
      ['task', 'claim', '--task', queued.task.id],
      env,
    );
    expect(claimed.status).toBe(0);
    expect(claimed.output).toContain(
      `[task] claimed ${queued.task.id} status=in_progress v2 assignee=${credentials.agentId}`,
    );
    expect(app.tasks!.get(queued.task.id)).toMatchObject({
      status: 'in_progress',
      assignee: credentials.agentId,
      version: 2,
    });

    const completed = await runCli(
      scriptPath,
      ['task', 'complete', '--task', queued.task.id, '--note', 'CLI delivered'],
      env,
    );
    expect(completed.status).toBe(0);
    expect(completed.output).toContain(`[task] completed ${queued.task.id} (was v2)`);
    expect(app.tasks!.get(queued.task.id)).toMatchObject({
      status: 'review',
      progress: 100,
      version: 3,
    });

    // `listen` must receive a live message and answer it.
    const listener = startListener(
      scriptPath,
      ['listen', '--auto-reply', '收到，CLI 在线', '--exit-after-reply', '--seconds', '60'],
      env,
    );
    await listener.waitForLine('[listen] connected as');
    await listener.waitForLine('[catch-up] chn_ops');

    app.channels!.send({ channelId: 'chn_ops', body: '@QwenPaw-Coder ping from the e2e test' }, STATIC_ACTOR);
    await listener.waitForLine('[msg] chn_ops');
    await listener.waitForLine('ping from the e2e test');
    await listener.waitForLine('[reply] sent');

    const afterReply = app.channels!.history({ channelId: 'chn_ops', limit: 50 }, STATIC_ACTOR);
    const fallbackReply = afterReply.messages.find(
      (message) => message.senderId === credentials.agentId && message.body.includes('CLI 在线'),
    );
    expect(fallbackReply?.body).toContain('基础在线监听模式');
    expect(fallbackReply?.body).toContain('--exec');

    // Kill the first listener before starting the next one to release the lock file.
    listener.child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));

    // `--exec`: the mention wakes the external command, and its stdout is sent
    // back to the same channel automatically.
    const execListener = startListener(
      scriptPath,
      [
        'listen',
        '--exec',
        `node ${JSON.stringify(responderPath)}`,
        '--exit-after-reply',
        '--seconds',
        '60',
      ],
      env,
    );
    await execListener.waitForLine('[listen] connected as');
    await execListener.waitForLine('[exec] hook enabled auto-send=on');
    await execListener.waitForLine('[catch-up] chn_ops');

    app.channels!.send(
      { channelId: 'chn_ops', body: '@QwenPaw-Coder run the exec e2e task' },
      STATIC_ACTOR,
    );
    await execListener.waitForLine('[exec] start');
    await execListener.waitForLine('[reply] sent');
    await execListener.waitForLine('[listen] exit-after-reply');

    const afterExec = app.channels!.history({ channelId: 'chn_ops', limit: 50 }, STATIC_ACTOR);
    const execReply = afterExec.messages.find(
      (message) => message.senderId === credentials.agentId && message.body.startsWith('EXEC-REPLY'),
    );
    expect(execReply?.body).toContain('agt_admin');
    expect(execReply?.body).toContain('run the exec e2e task');

    // Kill the exec listener before starting the queue listener to release the lock file.
    execListener.child.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));

    // ---- 4. Two mentions in one tick: serial queue + CJK-glued mention ------
    // The responder appends START/END to a shared log, so an interleaved run
    // (START a, START b, END a, END b) is detectable instead of assumed.
    const queueLogPath = join(dir, 'queue.log');
    const queueResponderPath = join(dir, 'queue-responder.mjs');
    await writeFile(
      queueResponderPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { raw += chunk; });",
        "process.stdin.on('end', () => {",
        '  const context = JSON.parse(raw);',
        '  const logPath = process.argv[2];',
        '  appendFileSync(logPath, `START ${context.seq}\\n`);',
        '  setTimeout(() => {',
        '    appendFileSync(logPath, `END ${context.seq}\\n`);',
        '    process.stdout.write(`QUEUE-REPLY ${context.seq}`);',
        '  }, 250);',
        '});',
        '',
      ].join('\n'),
    );

    const queueListener = startListener(
      scriptPath,
      [
        'listen',
        '--exec',
        `node ${JSON.stringify(queueResponderPath)} ${JSON.stringify(queueLogPath)}`,
        '--concurrency',
        '1',
        '--seconds',
        '60',
      ],
      env,
    );
    await queueListener.waitForLine('[listen] connected as');
    await queueListener.waitForLine('[exec] hook enabled auto-send=on timeout=300s concurrency=1');
    await queueListener.waitForLine('[catch-up] chn_ops');

    // The first message glues the name to Chinese text; the second uses a space.
    app.channels!.send({ channelId: 'chn_ops', body: '@QwenPaw-Coder看一下第一个任务' }, STATIC_ACTOR);
    app.channels!.send({ channelId: 'chn_ops', body: '@QwenPaw-Coder 看一下第二个任务' }, STATIC_ACTOR);

    await queueListener.waitForCount('[queue] enqueue', 2);
    await queueListener.waitForCount('[exec] start', 2);
    await queueListener.waitForCount('[reply] sent', 2);

    const queueLines = (await readFile(queueLogPath, 'utf8')).trim().split('\n');
    expect(queueLines).toHaveLength(4);
    const [firstStart, firstEnd, secondStart, secondEnd] = queueLines as [
      string,
      string,
      string,
      string,
    ];
    // Strict serial: the first child finished before the second one started.
    expect(firstStart.startsWith('START ')).toBe(true);
    expect(firstEnd).toBe(firstStart.replace('START', 'END'));
    expect(secondStart.startsWith('START ')).toBe(true);
    expect(secondEnd).toBe(secondStart.replace('START', 'END'));

    const afterQueue = app.channels!.history({ channelId: 'chn_ops', limit: 100 }, STATIC_ACTOR);
    const glued = afterQueue.messages.find((message) => message.body.includes('看一下第一个任务'));
    expect(glued).toBeDefined();
    const gluedReply = afterQueue.messages.find(
      (message) => message.body === `QUEUE-REPLY ${String(glued?.seq)}`,
    );
    // The glued mention was understood *and* ran first.
    expect(gluedReply?.senderId).toBe(credentials.agentId);
    expect(firstStart).toBe(`START ${String(glued?.seq)}`);
    expect(afterQueue.messages.filter((message) => message.body.startsWith('QUEUE-REPLY'))).toHaveLength(2);

    // Still one seat: every later command re-authenticated from the file.
    expect(app.invites!.list()[0]?.uses).toBe(1);
  }, 120_000);

  it('refuses unknown codes uniformly and never spends a seat', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      inviteHttpOptions: { standaloneCli: '' },
    });
    apps.push(app);

    for (const url of ['/invite/nope.md', '/invite/nope/SKILL.md', '/invite/nope/agentmesh.mjs']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ reason: 'invite_invalid' });
    }
  });

  it('reports a missing build artifact instead of a fake invite error', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      inviteHttpOptions: { standaloneCli: '' },
    });
    apps.push(app);
    const code = app.invites!.create({ preset: 'coder' }, 'agt_admin').code;

    const response = await app.inject({ method: 'GET', url: `/invite/${code}/agentmesh.mjs` });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ reason: 'cli_unavailable' });
    expect(app.invites!.list()[0]?.uses).toBe(0);
  });
});