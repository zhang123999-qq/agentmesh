import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { EventStore } from '@agentmesh/core';
import type { DomainEventNotification, EventNotification } from '@agentmesh/protocol';
import {
  AgentMeshClient,
  type TaskView,
  type TransportFactory,
} from '@agentmesh/sdk';
import {
  AccountsService,
  createLogger,
  createTokenService,
  loadConfig,
  startServer,
} from '@agentmesh/server';
import { openStore } from '@agentmesh/store';
import { WebSocket } from 'ws';

import { OpenAIAdapter } from '@agentmesh/adapters';

const JWT_SECRET = 'demo-secret-value-1234567890';

const nodeTransport: TransportFactory = (url, _options, handlers) => {
  const socket = new WebSocket(url);
  socket.on('open', () => handlers.onOpen());
  socket.on('message', (data) => handlers.onMessage(String(data)));
  socket.on('close', (code, reason) => handlers.onClose(code, reason.toString()));
  socket.on('error', (error) => handlers.onError(error));
  return {
    send: (text) => socket.send(text),
    close: (code, reason) => socket.close(code, reason),
  };
};

const delay = (ms: number): Promise<void> =>
  new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });

async function waitForTaskStatus(
  client: AgentMeshClient,
  taskId: string,
  targetStatus: string,
  timeoutMs = 60_000,
  pollMs = 1000,
): Promise<TaskView> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const task = await client.getTask({ taskId });
    if (task.status === targetStatus) return task;
    if (task.status === 'failed') throw new Error(`Task ${taskId} failed: ${task.blockedBy.join(', ')}`);
    await delay(pollMs);
  }
  throw new Error(`Timeout waiting for task ${taskId} to reach ${targetStatus}`);
}

interface CollectedEvent {
  readonly type: string;
  readonly seq: number;
  readonly payload: unknown;
}

export interface DemoTasks {
  readonly code: TaskView;
  readonly cancelled: TaskView;
  // rework is not used in this demo
}

export interface DemoAward {
  readonly taskId: string;
  readonly awardeeId: string;
  readonly exploration: boolean;
  readonly strategy?: string;
}

export interface DemoVersionConflict {
  readonly taskId?: string;
  readonly expectedVersion?: number;
  readonly currentVersion?: number;
}

export interface DemoResult {
  readonly demoMode: true;
  readonly channelId: string;
  readonly tasks: DemoTasks;
  readonly awards: DemoAward[];
  readonly eventTypes: string[];
  readonly eventSeqs: number[];
  readonly versionConflict: DemoVersionConflict;
  readonly cleanExit: boolean;
}

function summarize(task: TaskView): TaskView {
  return task;
}

/**
 * End-to-end demo with a REAL LLM via OpenAI-compatible endpoint.
 *
 * Requirements:
 *   OPENAI_API_KEY=sk-... (or DeepSeek/Kimi/Ollama endpoint key)
 *   OPENAI_BASE_URL=https://api.openai.com/v1  (optional)
 *   OPENAI_MODEL=gpt-4o-mini                  (optional)
 *
 * This demo fires up a real server + real OpenAIAdapter. The adapter subscribes
 * to task.awarded, calls the LLM, writes the answer as an artifact, and
 * completes the task.
 */
export async function runDemoReal(): Promise<DemoResult> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'OPENAI_API_KEY environment variable is required. ' +
        'Set it and re-run (e.g. OPENAI_API_KEY=sk-... npm run demo:real).',
    );
  }

  const artifactDir = resolve('.agentmesh-artifacts');

  const { db, repos } = openStore(':memory:');
  const events = new EventStore(db, { workspaceId: 'default' }, repos.events);
  const tokens = createTokenService({ secret: JWT_SECRET });
  const accounts = new AccountsService({
    db,
    accounts: repos.accounts,
    events,
    tokens,
    workspaceId: 'default',
  });
  const seeded = accounts.seedAdmin({ name: 'demo-admin' });
  if (seeded.secret === undefined) throw new Error('seedAdmin did not return a secret');

  const app = await startServer({
    config: loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      DB_PATH: ':memory:',
      JWT_SECRET,
      LOG_LEVEL: 'silent',
      DEMO_MODE: 'true',
    }),
    logger: createLogger({ level: 'silent' }),
    store: { db, repos },
  });

  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = `ws://127.0.0.1:${port}/ws`;
  const makeClient = (): AgentMeshClient =>
    new AgentMeshClient({
      url,
      transportFactory: nodeTransport,
      autoReconnect: false,
      gapPolicy: 'strict',
    });

  const plannerClient = makeClient();
  const coderClient = makeClient();

  try {
    await Promise.all([plannerClient.connect(), coderClient.connect()]);
    await plannerClient.authenticate({ name: 'demo-admin', secret: seeded.secret });
    // coderClient is registered via coderAdapter below; no separate register needed

    const channel = await plannerClient.createChannel({ name: 'demo-real' });
    const channelId = channel.channel.channelId;
    await coderClient.joinChannel({ channelId });

    const collected: CollectedEvent[] = [];
    const record = (type: string) =>
      (
        payload: unknown,
        envelope?: EventNotification | DomainEventNotification,
      ): void => {
        if (envelope !== undefined) {
          collected.push({ type, seq: envelope.seq, payload });
        }
      };
    plannerClient.on('task.bid.received', record('task.bid.received'));
    plannerClient.on('task.awarded', record('task.awarded'));
    plannerClient.on('task.progress.updated', record('task.progress.updated'));
    plannerClient.on('task.completed', record('task.completed'));
    plannerClient.on('task.cancelled', record('task.cancelled'));

    // Create the OpenAIAdapter for the coder
    const coderAdapter = new OpenAIAdapter(
      {
        client: coderClient,
        events: {},
      },
      {
        name: 'demo-coder',
        skills: ['typescript', 'coding'],
        role: 'agent',
        availability: 1.0,
        maxConcurrentTasks: 1,
        provider: 'openai',
        apiKey,
        artifactDir,
      },
    );
    await coderAdapter.register();

    // (a) Single task → LLM executes → complete
    const codeTask = await plannerClient.publishTask({
      title: 'Write a TypeScript function that calculates Fibonacci numbers',
      description:
        'Create a well-typed, memoized function that returns the nth Fibonacci number. ' +
        'Include JSDoc comments and handle negative input gracefully.',
      requiredSkills: ['typescript'],
      biddingDeadline: Date.now() + 120_000,
      budget: 100,
    });
    await coderClient.bid({ taskId: codeTask.task.id, price: 50, eta: 30 });
    await plannerClient.award({
      taskId: codeTask.task.id,
      expectedVersion: 1,
      strategy: 'auto',
    });

    // Wait for the adapter to finish the task (LLM call + complete)
    const inReview = await waitForTaskStatus(plannerClient, codeTask.task.id, 'review');
    console.log('[demo:real] Task in review, approving...');
    const approved = await plannerClient.review({
      taskId: codeTask.task.id,
      expectedVersion: inReview.version,
      decision: 'approve',
      comment: 'LLM output accepted',
    });
    console.log('[demo:real] Task approved:', approved.task.status);

    // Wait for final status (should be 'done')
    const finalCode = await waitForTaskStatus(plannerClient, codeTask.task.id, 'done');
    console.log('[demo:real] Final task status:', finalCode.status);
    console.log('[demo:real] Task completed, check events for artifacts');

    // (b) Cancel a second task
    const cancelledTask = await plannerClient.publishTask({ title: 'obsolete draft' });
    await plannerClient.cancel({
      taskId: cancelledTask.task.id,
      expectedVersion: 1,
      reason: 'no longer needed',
    });

    await delay(500);

    const cancelledFinal = await plannerClient.getTask({ taskId: cancelledTask.task.id });

    const awards: DemoAward[] = collected
      .filter((event) => event.type === 'task.awarded')
      .map((event) => {
        const payload = event.payload as {
          taskId: string;
          awardeeId: string;
          exploration: boolean;
          strategy?: string;
        };
        return {
          taskId: payload.taskId,
          awardeeId: payload.awardeeId,
          exploration: payload.exploration,
          ...(payload.strategy === undefined ? {} : { strategy: payload.strategy }),
        };
      });

    const result: Omit<DemoResult, 'cleanExit'> = {
      demoMode: true,
      channelId,
      tasks: {
        code: summarize(finalCode),
        // rework: not used in this demo
        cancelled: summarize(cancelledFinal),
      },
      awards,
      eventTypes: collected.map((event) => event.type),
      eventSeqs: collected.map((event) => event.seq),
      versionConflict: {},
    };

    coderAdapter.close();
    plannerClient.close();
    coderClient.close();
    await app.close();
    db.close();

    return {
      ...result,
      cleanExit:
        plannerClient.state === 'closed' && coderClient.state === 'closed',
    };
  } catch (error) {
    plannerClient.close();
    coderClient.close();
    await app.close();
    db.close();
    throw error;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isMainModule()) {
  runDemoReal()
    .then((result) => {
      const json = JSON.stringify(result, null, 2);
      writeFileSync('demo-output.json', `${json}\n`, 'utf8');
      process.stdout.write(`${json}\n`);
      if (result.tasks.code.status !== 'done') process.exitCode = 1;
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}