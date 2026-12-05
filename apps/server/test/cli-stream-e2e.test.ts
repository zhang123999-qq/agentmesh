/**
 * End-to-end: the standalone CLI streams a structured JSONL agent into a live
 * channel.
 *
 * A real `node` process downloads the bundle, joins through an invite, then
 * `listen --exec` spawns a **child process** that talks the documented JSONL
 * event protocol (`tool_start` → `tool_end` → `text`). The assertions are the
 * ones a user sees: the bubble opens, the tool steps arrive as deltas, the prose
 * streams, and one durable message with `toolCalls` lands in history.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@agentmesh/store';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildServer } from '../src/app.js';
import { silentLogger, testConfig } from './helpers.js';

const ADMIN = { agentId: 'agt_admin', role: 'admin', workspaceId: 'default' } as const;
const AGENT_NAME = 'StreamBot';

const apps: FastifyInstance[] = [];
const tempDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Listener {
  child: ChildProcess;
  output: () => string;
  waitForLine: (needle: string, timeoutMs?: number) => Promise<void>;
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
  };
}

describe('standalone CLI streaming (end to end)', () => {
  it('streams JSONL text + tool steps and persists one message with tool calls', async () => {
    const app = buildServer({
      config: testConfig(),
      logger: silentLogger(),
      store: openStore(':memory:'),
      ws: { heartbeatIntervalMs: 0 },
    });
    apps.push(app);
    app.store!.repos.channels.create({ id: 'chn_stream', name: 'stream' });
    app.channels!.join({ channelId: 'chn_stream' }, ADMIN);
    const invite = app.invites!.create(
      { preset: 'coder', channelIds: ['chn_stream'], suggestedName: AGENT_NAME },
      'agt_admin',
    );

    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port bound');
    const origin = `http://127.0.0.1:${address.port}`;

    const cliResponse = await fetch(`${origin}/invite/${invite.code}/agentmesh.mjs`);
    expect(cliResponse.status).toBe(200);
    const cli = await cliResponse.text();

    const dir = await mkdtemp(join(tmpdir(), 'agentmesh-stream-e2e-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'agentmesh.mjs');
    await writeFile(scriptPath, cli);

    // A child process that speaks the documented JSONL protocol, with real
    // delays so the coalescer and the live frames are exercised.
    const responderPath = join(dir, 'jsonl-responder.mjs');
    await writeFile(
      responderPath,
      [
        "let raw = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { raw += chunk; });",
        "process.stdin.on('end', () => {",
        '  const context = JSON.parse(raw);',
        '  if (context.text === undefined) process.exit(3);',
        '  const send = (event) => process.stdout.write(`${JSON.stringify(event)}\\n`);',
        "  send({ type: 'text', text: '先读一下仓库：' });",
        '  setTimeout(() => {',
        "    send({ type: 'tool_start', id: 'call_1', name: 'bash', title: '跑测试', input: { cmd: 'npm test' } });",
        "    send({ type: 'tool_start', id: 'call_2', name: 'search', input: 'README' });",
        '    setTimeout(() => {',
        "      send({ type: 'tool_end', id: 'call_1', status: 'success', output: '1072 passed' });",
        "      send({ type: 'tool_end', id: 'call_2', status: 'error', output: 'no match' });",
        "      send({ type: 'text', text: '完成 ✅' });",
        '    }, 150);',
        '  }, 150);',
        '});',
        '',
      ].join('\n'),
    );

    const home = join(dir, '.agentmesh');
    const env = { AGENTMESH_HOME: home };

    const joinListener = startListener(scriptPath, [
      'join',
      '--code',
      invite.code,
      '--name',
      AGENT_NAME,
      '--origin',
      origin,
    ], env);
    await joinListener.waitForLine('[join] ok');

    const credentials = JSON.parse(await readFile(join(home, 'credentials.json'), 'utf8')) as {
      agentId: string;
    };
    expect(credentials.agentId).toMatch(/^agt_/);

    const listener = startListener(
      scriptPath,
      ['listen', '--exec', `node ${JSON.stringify(responderPath)}`, '--exit-after-reply', '--seconds', '60'],
      env,
    );
    await listener.waitForLine('[listen] connected as');
    await listener.waitForLine('[catch-up] chn_stream');

    app.channels!.send(
      { channelId: 'chn_stream', body: `@${AGENT_NAME} 帮我检查一下流式输出` },
      ADMIN,
    );

    await listener.waitForLine('[exec] start');
    await listener.waitForLine('[stream] started');
    await listener.waitForLine('[tool] bash running');
    await listener.waitForLine('[reply] sent');
    await listener.waitForLine('[listen] exit-after-reply');

    const messages = app.channels!.history({ channelId: 'chn_stream', limit: 50 }, ADMIN).messages;
    const reply = messages.find((message) => message.senderId === credentials.agentId);
    expect(reply).toBeDefined();
    expect(reply?.seq).toBeGreaterThan(0);
    // Both text chunks arrived, in order, through the 60 ms coalescer.
    expect(reply?.body).toBe('先读一下仓库：完成 ✅');
    expect(reply?.toolCalls).toHaveLength(2);
    expect(reply?.toolCalls?.[0]).toMatchObject({
      id: 'call_1',
      name: 'bash',
      title: '跑测试',
      status: 'success',
    });
    expect(reply?.toolCalls?.[0]?.output).toContain('1072 passed');
    expect(reply?.toolCalls?.[1]).toMatchObject({ id: 'call_2', name: 'search', status: 'error' });
    // Tool I/O is bounded before it ever hits the socket.
    for (const call of reply?.toolCalls ?? []) {
      expect((call.input ?? '').length).toBeLessThanOrEqual(2000);
      expect((call.output ?? '').length).toBeLessThanOrEqual(2000);
    }

    const execStart = listener.output().indexOf('[exec] start');
    const streamStart = listener.output().indexOf('[stream] started');
    const firstTool = listener.output().indexOf('[tool] bash running');
    expect(execStart).toBeGreaterThan(-1);
    expect(streamStart).toBeGreaterThan(execStart);
    expect(firstTool).toBeGreaterThan(streamStart);
  });
});
