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

import { OrchestratorAgent, DEFAULT_EPIC_PROMPT } from '@agentmesh/adapters';
import { CoderAgent } from './agents.js';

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
  timeoutMs = 120_000,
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

export interface DemoTeamResult {
  readonly demoMode: true;
  readonly channelId: string;
  readonly epicTaskId: string;
  readonly subtaskIds: string[];
  readonly eventTypes: string[];
  readonly eventSeqs: number[];
  readonly cleanExit: boolean;
}

/**
 * Team Orchestration Demo
 * 
 * This demo demonstrates multi-agent team orchestration with DAG dependencies:
 * 1. Orchestrator receives an epic task
 * 2. Orchestrator decomposes it into subtasks with dependencies
 * 3. Subtasks are published with parentId and blockedBy relationships
 * 4. Multiple coder agents bid on and execute subtasks
 * 5. Dependencies are respected (blocked tasks wait for dependencies to complete)
 * 6. Epic completes when all subtasks are done
 */
export async function runDemoTeam(): Promise<DemoTeamResult> {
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

  const adminClient = makeClient();
  const coderAClient = makeClient();
  const coderBClient = makeClient();
  const coderCClient = makeClient();

  let orchestratorAdapter: OrchestratorAgent | undefined;
  let coderA: CoderAgent | undefined;
  let coderB: CoderAgent | undefined;
  let coderC: CoderAgent | undefined;

  try {
    await Promise.all([
      adminClient.connect(),
      coderAClient.connect(),
      coderBClient.connect(),
      coderCClient.connect(),
    ]);
    await adminClient.authenticate({ name: 'demo-admin', secret: seeded.secret });

    const channel = await adminClient.createChannel({ name: 'demo-team' });
    const channelId = channel.channel.channelId;
    await Promise.all([
      coderAClient.joinChannel({ channelId }),
      coderBClient.joinChannel({ channelId }),
      coderCClient.joinChannel({ channelId }),
    ]);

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
    adminClient.on('task.bid.received', record('task.bid.received'));
    adminClient.on('task.awarded', record('task.awarded'));
    adminClient.on('task.progress.updated', record('task.progress.updated'));
    adminClient.on('task.completed', record('task.completed'));
    adminClient.on('task.failed', record('task.failed'));

    // Create the OrchestratorAgent
    orchestratorAdapter = OrchestratorAgent.create(
      {
        client: adminClient,
        events: {},
      },
      {
        name: 'orchestrator',
        skills: ['orchestration', 'planning'],
        role: 'admin',
        availability: 1.0,
        maxConcurrentTasks: 1,
      },
      DEFAULT_EPIC_PROMPT,
    );
    await orchestratorAdapter.register();

    // Create coder agents with different skills
    coderA = new CoderAgent(coderAClient, {
      name: 'coder-a',
      skills: ['api-design', 'typescript', 'backend', 'database'],
    });
    await coderA.register();

    coderB = new CoderAgent(coderBClient, {
      name: 'coder-b',
      skills: ['typescript', 'frontend', 'react'],
    });
    await coderB.register();

    coderC = new CoderAgent(coderCClient, {
      name: 'coder-c',
      skills: ['testing', 'typescript'],
    });
    await coderC.register();

    console.log('[demo:team] Publishing epic task: "Build a Full-Stack Todo App"');
    
    // Publish the epic task
    const epicTask = await adminClient.publishTask({
      title: 'Build a Full-Stack Todo App',
      description: `
Build a complete full-stack todo application with:
- REST API for CRUD operations on todos
- Frontend UI with React
- Database integration
- Comprehensive tests
      `.trim(),
      requiredSkills: ['orchestration', 'planning'],
      biddingDeadline: Date.now() + 24 * 60 * 60 * 1000,
      budget: 1100,
    });

    console.log('[demo:team] Epic task published:', epicTask.task.id);
    console.log('[demo:team] Waiting for orchestrator to decompose and publish subtasks...');

    // The orchestrator will decompose the task and publish subtasks
    // Wait for the epic to progress (triggering decomposition)
    await adminClient.progress({ taskId: epicTask.task.id, progress: 10 });

    // Wait for subtasks to be published
    await delay(3000);

    // Get all tasks to find subtasks
    const allTasks = await adminClient.listTasks({});
    const subtasks = allTasks.tasks.filter(t => t.parentId === epicTask.task.id);
    const subtaskIds = subtasks.map(t => t.id);

    console.log('[demo:team] Subtasks published:');
    for (const st of subtasks) {
      console.log(`  - ${st.title} (${st.id}) blockedBy: ${st.blockedBy.join(', ') || 'none'}`);
    }

    // Have coder agents bid on subtasks
    console.log('[demo:team] Coders bidding on subtasks...');
    
    for (const subtask of subtasks) {
      // Coder A bids on backend tasks
      if (subtask.title.includes('Backend') || subtask.title.includes('API')) {
        await coderAClient.bid({ taskId: subtask.id, price: 100, eta: 60 });
        console.log(`[demo:team] Coder A bid on ${subtask.title}`);
      }
      // Coder B bids on frontend tasks
      else if (subtask.title.includes('Frontend') || subtask.title.includes('UI')) {
        await coderBClient.bid({ taskId: subtask.id, price: 100, eta: 60 });
        console.log(`[demo:team] Coder B bid on ${subtask.title}`);
      }
      // Coder C bids on testing tasks
      else if (subtask.title.includes('Test')) {
        await coderCClient.bid({ taskId: subtask.id, price: 80, eta: 45 });
        console.log(`[demo:team] Coder C bid on ${subtask.title}`);
      }
      // Design task - Coder A
      else if (subtask.title.includes('Design')) {
        await coderAClient.bid({ taskId: subtask.id, price: 80, eta: 30 });
        console.log(`[demo:team] Coder A bid on ${subtask.title}`);
      }
    }

    // Auto-award tasks
    for (const subtask of subtasks) {
      await adminClient.award({
        taskId: subtask.id,
        expectedVersion: 1,
        strategy: 'auto',
      });
    }

    console.log('[demo:team] All subtasks awarded, waiting for completion...');

    // Wait for all subtasks to complete
    let allDone = false;
    let attempts = 0;
    while (!allDone && attempts < 60) {
      await delay(5000);
      const currentTasks = await adminClient.listTasks({});
      const currentSubtasks = currentTasks.tasks.filter(t => t.parentId === epicTask.task.id);
      
      const doneCount = currentSubtasks.filter(t => t.status === 'done').length;
      const failedCount = currentSubtasks.filter(t => t.status === 'failed').length;
      
      console.log(`[demo:team] Progress: ${doneCount}/${currentSubtasks.length} done, ${failedCount} failed`);
      
      if (failedCount > 0) {
        throw new Error('Some subtasks failed');
      }
      
      if (doneCount === currentSubtasks.length && currentSubtasks.length > 0) {
        allDone = true;
      }
      attempts++;
    }

    if (!allDone) {
      throw new Error('Timeout waiting for subtasks to complete');
    }

    console.log('[demo:team] All subtasks completed!');

    // Wait for epic to complete
    const finalEpic = await waitForTaskStatus(adminClient, epicTask.task.id, 'done', 60_000);
    console.log('[demo:team] Epic task completed:', finalEpic.status);

    const result: Omit<DemoTeamResult, 'cleanExit'> = {
      demoMode: true,
      channelId,
      epicTaskId: epicTask.task.id,
      subtaskIds,
      eventTypes: collected.map((event) => event.type),
      eventSeqs: collected.map((event) => event.seq),
    };

    orchestratorAdapter.close();
    coderA.close();
    coderB.close();
    coderC.close();
    adminClient.close();
    coderAClient.close();
    coderBClient.close();
    coderCClient.close();
    await app.close();
    db.close();

    return {
      ...result,
      cleanExit:
        adminClient.state === 'closed' &&
        coderAClient.state === 'closed' &&
        coderBClient.state === 'closed' &&
        coderCClient.state === 'closed',
    };
  } catch (error) {
    orchestratorAdapter?.close();
    coderA?.close();
    coderB?.close();
    coderC?.close();
    adminClient.close();
    coderAClient.close();
    coderBClient.close();
    coderCClient.close();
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
  runDemoTeam()
    .then((result) => {
      const json = JSON.stringify(result, null, 2);
      writeFileSync('demo-team-output.json', `${json}\n`, 'utf8');
      process.stdout.write(`${json}\n`);
      process.exitCode = result.cleanExit ? 0 : 1;
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
}