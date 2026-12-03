import { EventStore } from '@agentmesh/core';
import { JsonRpcErrorCode, METHODS } from '@agentmesh/protocol';
import { openStore, type Repositories } from '@agentmesh/store';
import { describe, expect, it } from 'vitest';

import { createTokenService, type TokenService } from '../src/auth/token.js';
import type { DispatchContext, DispatchOutcome } from '../src/dispatcher.js';
import { RpcDispatcher } from '../src/dispatcher.js';
import { registerAccountsModule } from '../src/modules/accounts.js';
import {
  registerTasksModule,
  type AwardResult,
  type PlaceBidResult,
  type TasksService,
  type TaskView,
} from '../src/modules/tasks.js';
import {
  type ExplorationPolicy,
  type ScoringWeights,
} from '../src/modules/task-scoring.js';
import { createHandlerRegistry } from '../src/registry.js';
import { silentLogger } from './helpers.js';

const SECRET = 'test-secret-value-1234567890';
const CLOCK = 1_700_000_000_000;

interface Harness {
  db: ReturnType<typeof openStore>['db'];
  repos: Repositories;
  events: EventStore;
  tokens: TokenService;
  service: TasksService;
  clock: { now: number };
  call: (method: string, params?: unknown, ctx?: DispatchContext) => Promise<DispatchOutcome>;
  register: (
    name: string,
    role?: 'admin' | 'agent' | 'observer',
    skills?: string[],
  ) => Promise<{ agentId: string; token: string }>;
  publish: (token: string, params?: Record<string, unknown>) => Promise<DispatchOutcome>;
  bid: (token: string, params: Record<string, unknown>) => Promise<DispatchOutcome>;
  award: (token: string, params: Record<string, unknown>) => Promise<DispatchOutcome>;
  progress: (token: string, params: Record<string, unknown>) => Promise<DispatchOutcome>;
  complete: (token: string, params: Record<string, unknown>) => Promise<DispatchOutcome>;
  approve: (token: string, params: Record<string, unknown>) => Promise<DispatchOutcome>;
  taskVersion: (taskId: string, token: string) => Promise<number>;
  taskLog: (taskId: string) => ReturnType<EventStore['loadAggregate']>;
}

function makeHarness(options: {
  demoMode?: boolean;
  explorationPolicy?: ExplorationPolicy;
  bidRateLimit?: { ratePerSecond: number; burst: number };
  scoringWeights?: Partial<ScoringWeights>;
  historyConfidenceThreshold?: number;
} = {}): Harness {
  const { db, repos } = openStore(':memory:');
  const clock = { now: CLOCK };
  const events = new EventStore(db, { clock: () => clock.now });
  const tokens = createTokenService({ secret: SECRET, clock: () => clock.now });
  const registry = createHandlerRegistry();
  let agentCounter = 0;
  let taskCounter = 0;

  registerAccountsModule(registry, {
    db,
    accounts: repos.accounts,
    events,
    tokens,
    allowAdminSelfRegister: true,
    idFactory: () => {
      agentCounter += 1;
      return `agt_${agentCounter}`;
    },
    clock: () => clock.now,
  });

  const service = registerTasksModule(registry, {
    db,
    tasks: repos.tasks,
    taskBids: repos.taskBids,
    accounts: repos.accounts,
    events,
    demoMode: options.demoMode ?? false,
    ...(options.explorationPolicy === undefined
      ? {}
      : { explorationPolicy: options.explorationPolicy }),
    ...(options.bidRateLimit === undefined
      ? {}
      : { bidRateLimit: options.bidRateLimit }),
    ...(options.scoringWeights === undefined
      ? {}
      : { scoringWeights: options.scoringWeights }),
    ...(options.historyConfidenceThreshold === undefined
      ? {}
      : { historyConfidenceThreshold: options.historyConfidenceThreshold }),
    idFactory: () => {
      taskCounter += 1;
      return `tsk_${taskCounter}`;
    },
    clock: () => clock.now,
  });

  const dispatcher = new RpcDispatcher({
    registry,
    logger: silentLogger(),
    tokenVerifier: (token) => tokens.verify(token),
  });
  const call: Harness['call'] = (method, params = {}, ctx = {}) =>
    dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method, params }, ctx);

  const register: Harness['register'] = async (name, role = 'agent', skills = []) => {
    const outcome = await call(
      METHODS.agent.register,
      { name, role, skills },
      {},
    );
    const result = resultOf<{ agentId: string; token: string }>(outcome);
    return result;
  };

  const publish: Harness['publish'] = (token, params = {}) =>
    call(
      METHODS.task.publish,
      {
        title: 'task',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        ...params,
      },
      { token },
    );
  const bid: Harness['bid'] = (token, params) =>
    call(METHODS.task.bid, params, { token });
  const award: Harness['award'] = (token, params) =>
    call(METHODS.task.award, params, { token });
  const progress: Harness['progress'] = (token, params) =>
    call(METHODS.task.progress, params, { token });
  const complete: Harness['complete'] = (token, params) =>
    call(METHODS.task.complete, params, { token });
  const approve: Harness['approve'] = (token, params) =>
    call(METHODS.task.review, { ...params, decision: 'approve' }, { token });
  const taskVersion: Harness['taskVersion'] = async (taskId, token) => {
    const view = resultOf<TaskView>(
      await call(METHODS.task.get, { taskId }, { token }),
    );
    return view.version;
  };
  const taskLog: Harness['taskLog'] = (taskId) =>
    events.loadAggregate(`task:${taskId}`);

  return {
    db,
    repos,
    events,
    tokens,
    service,
    clock,
    call,
    register,
    publish,
    bid,
    award,
    progress,
    complete,
    approve,
    taskVersion,
    taskLog,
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

describe('DAG dependency blocking', () => {
  it('parent cannot be completed while child exists and is not done', async () => {
    const h = makeHarness();
    
    const admin = await h.register('admin', 'admin');
    const coder1 = await h.register('coder-1', 'agent', ['typescript']);
    
    // Create parent task A
    const taskA = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task A',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
      }),
    ).task;
    
    // Create child task B (parentId = A)
    const taskB = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task B',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
        parentId: taskA.id,
      }),
    ).task;
    
    // Child task should NOT have blockedBy set from parentId
    expect(taskB.blockedBy).toEqual([]);
    expect(taskB.parentId).toBe(taskA.id);
    
    // Both tasks should be in bidding status
    expect(taskA.status).toBe('bidding');
    expect(taskB.status).toBe('bidding');
    
    // Award both to coder1 (child can be awarded independently, no blockedBy from parent)
    await h.bid(coder1.token, { taskId: taskA.id, price: 100, eta: 60 });
    await h.bid(coder1.token, { taskId: taskB.id, price: 100, eta: 60 });
    
    const versionA = await h.taskVersion(taskA.id, admin.token);
    await h.award(admin.token, { taskId: taskA.id, expectedVersion: versionA, awardeeId: coder1.agentId });
    const versionB = await h.taskVersion(taskB.id, admin.token);
    await h.award(admin.token, { taskId: taskB.id, expectedVersion: versionB, awardeeId: coder1.agentId });
    
    // Progress task B to in_progress (required for complete)
    const versionBProgress = await h.taskVersion(taskB.id, coder1.token);
    await h.progress(coder1.token, {
      taskId: taskB.id,
      expectedVersion: versionBProgress,
      progress: 10,
      note: 'Start work on B',
    });
    
    // Complete task B
    const versionBAfterProgress = await h.taskVersion(taskB.id, coder1.token);
    const completeB = resultOf<{ task: TaskView }>(
      await h.complete(coder1.token, {
        taskId: taskB.id,
        expectedVersion: versionBAfterProgress,
        note: 'Completed B',
      }),
    );
    expect(completeB.task.status).toBe('review');
    
    // Progress task A to in_progress (required for complete)
    const versionAProgress = await h.taskVersion(taskA.id, coder1.token);
    await h.progress(coder1.token, {
      taskId: taskA.id,
      expectedVersion: versionAProgress,
      progress: 50,
      note: 'Working on A',
    });
    
    // Try to complete task A - should FAIL because subtask B is not done (parent waits for children)
    const versionAComplete = await h.taskVersion(taskA.id, coder1.token);
    const completeAOutcome = await h.complete(coder1.token, {
      taskId: taskA.id,
      expectedVersion: versionAComplete,
      note: 'Completed A before B is done',
    });
    const completeAError = errorOf(completeAOutcome);
    expect(completeAError.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(completeAError.message).toContain('incomplete subtask');
    
    // Approve task B
    const reviewVersionB = await h.taskVersion(taskB.id, admin.token);
    const approveB = resultOf<{ task: TaskView }>(
      await h.approve(admin.token, {
        taskId: taskB.id,
        expectedVersion: reviewVersionB,
        decision: 'approve',
      }),
    );
    expect(approveB.task.status).toBe('done');
    
    // Now try to complete task A - should succeed since child B is done
    const versionAComplete2 = await h.taskVersion(taskA.id, coder1.token);
    const completeA = resultOf<{ task: TaskView }>(
      await h.complete(coder1.token, {
        taskId: taskA.id,
        expectedVersion: versionAComplete2,
        note: 'Completed A after B is done',
      }),
    );
    expect(completeA.task.status).toBe('review');
    
    // Approve A
    const reviewVersionA = await h.taskVersion(taskA.id, admin.token);
    const approveA = resultOf<{ task: TaskView }>(
      await h.approve(admin.token, {
        taskId: taskA.id,
        expectedVersion: reviewVersionA,
        decision: 'approve',
      }),
    );
    expect(approveA.task.status).toBe('done');
  });
  
  it('child can be completed before parent is done (parent waits for child)', async () => {
    const h = makeHarness();
    
    const admin = await h.register('admin', 'admin');
    const coder = await h.register('coder', 'agent', ['typescript']);
    
    // Create parent task A
    const taskA = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task A',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
      }),
    ).task;
    
    // Create child task B
    const taskB = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task B',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
        parentId: taskA.id,
      }),
    ).task;
    
    // Child task should NOT have blockedBy set from parentId
    expect(taskB.blockedBy).toEqual([]);
    expect(taskB.parentId).toBe(taskA.id);
    
    // Award both to coder (child can be awarded independently)
    await h.bid(coder.token, { taskId: taskA.id, price: 100, eta: 60 });
    await h.bid(coder.token, { taskId: taskB.id, price: 100, eta: 60 });
    
    const versionA = await h.taskVersion(taskA.id, admin.token);
    await h.award(admin.token, { taskId: taskA.id, expectedVersion: versionA, awardeeId: coder.agentId });
    const versionB = await h.taskVersion(taskB.id, admin.token);
    await h.award(admin.token, { taskId: taskB.id, expectedVersion: versionB, awardeeId: coder.agentId });
    
    // Progress task B to in_progress (required for complete)
    const versionBProgress = await h.taskVersion(taskB.id, coder.token);
    await h.progress(coder.token, {
      taskId: taskB.id,
      expectedVersion: versionBProgress,
      progress: 10,
      note: 'Start work on B',
    });
    
    // Child CAN be completed before parent is done (parent waits for child)
    const versionBAfterProgress = await h.taskVersion(taskB.id, coder.token);
    const completeB = resultOf<{ task: TaskView }>(
      await h.complete(coder.token, {
        taskId: taskB.id,
        expectedVersion: versionBAfterProgress,
        note: 'Completed B before A',
      }),
    );
    expect(completeB.task.status).toBe('review');
    
    // Approve task B
    const reviewVersionB = await h.taskVersion(taskB.id, admin.token);
    const approveB = resultOf<{ task: TaskView }>(
      await h.approve(admin.token, {
        taskId: taskB.id,
        expectedVersion: reviewVersionB,
        decision: 'approve',
      }),
    );
    expect(approveB.task.status).toBe('done');
    
    // Progress task A to in_progress (required for complete)
    const versionAProgress = await h.taskVersion(taskA.id, coder.token);
    await h.progress(coder.token, {
      taskId: taskA.id,
      expectedVersion: versionAProgress,
      progress: 50,
      note: 'Working on A',
    });
    
    // Now try to complete task A - should succeed since child B is done
    const versionAComplete = await h.taskVersion(taskA.id, coder.token);
    const completeA = resultOf<{ task: TaskView }>(
      await h.complete(coder.token, {
        taskId: taskA.id,
        expectedVersion: versionAComplete,
        note: 'Completed A after B is done',
      }),
    );
    expect(completeA.task.status).toBe('review');
    
    // Approve A
    const reviewVersionA = await h.taskVersion(taskA.id, admin.token);
    const approveA = resultOf<{ task: TaskView }>(
      await h.approve(admin.token, {
        taskId: taskA.id,
        expectedVersion: reviewVersionA,
        decision: 'approve',
      }),
    );
    expect(approveA.task.status).toBe('done');
  });
  
  it('explicit blockedBy dependencies still block bidding/award/complete', async () => {
    const h = makeHarness({ bidRateLimit: { ratePerSecond: 100, burst: 100 } });
    
    const admin = await h.register('admin', 'admin');
    const coder1 = await h.register('coder-1', 'agent', ['typescript']);
    const coder2 = await h.register('coder-2', 'agent', ['typescript']);
    
    // Publish task A
    const taskA = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task A',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
      }),
    ).task;
    
    // Publish task B with explicit blockedBy dependency on A
    const taskB = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task B - depends on A',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
        blockedBy: [taskA.id], // Explicit dependency, not parentId
      }),
    ).task;
    
    // Verify task B has explicit blockedBy set
    expect(taskB.blockedBy).toEqual([taskA.id]);
    expect(taskB.parentId).toBeNull();
    
    // Both tasks in bidding
    expect(taskA.status).toBe('bidding');
    expect(taskB.status).toBe('bidding');
    
    // Coder 1 bids on task A (no dependencies) - should succeed
    const bidA = resultOf<PlaceBidResult>(
      await h.bid(coder1.token, {
        taskId: taskA.id,
        price: 100,
        eta: 60,
      }),
    );
    expect(bidA.status).toBe('bidding');
    
    // Coder 2 tries to bid on task B (explicit blockedBy A) - should fail
    const bidBOutcome = await h.bid(coder2.token, {
      taskId: taskB.id,
      price: 100,
      eta: 60,
    });
    const bidBError = errorOf(bidBOutcome);
    expect(bidBError.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(bidBError.message).toContain('unmet dependencies');
    expect(bidBError.data).toMatchObject({
      taskId: taskB.id,
      blockedBy: [taskA.id],
    });
    
    // Award task A to coder1
    const versionA = await h.taskVersion(taskA.id, admin.token);
    const awardA = resultOf<AwardResult>(
      await h.award(admin.token, {
        taskId: taskA.id,
        expectedVersion: versionA,
        awardeeId: coder1.agentId,
      }),
    );
    expect(awardA.task.status).toBe('awarded');
    
    // Progress task A to in_progress
    const versionAProgress = await h.taskVersion(taskA.id, coder1.token);
    await h.progress(coder1.token, {
      taskId: taskA.id,
      expectedVersion: versionAProgress,
      progress: 50,
      note: 'Working on A',
    });
    
    // Try to award task B (still blocked by A not done) - should fail
    const versionB = await h.taskVersion(taskB.id, admin.token);
    const awardBOutcome = await h.award(admin.token, {
      taskId: taskB.id,
      expectedVersion: versionB,
      awardeeId: coder2.agentId,
    });
    const awardBError = errorOf(awardBOutcome);
    expect(awardBError.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(awardBError.message).toContain('unmet dependencies');
    
    // Complete and approve task A
    const versionAComplete = await h.taskVersion(taskA.id, coder1.token);
    const completeA = resultOf<{ task: TaskView }>(
      await h.complete(coder1.token, {
        taskId: taskA.id,
        expectedVersion: versionAComplete,
        note: 'Completed A',
      }),
    );
    expect(completeA.task.status).toBe('review');
    
    const reviewVersionA = await h.taskVersion(taskA.id, admin.token);
    await h.approve(admin.token, {
      taskId: taskA.id,
      expectedVersion: reviewVersionA,
      decision: 'approve',
    });
    
    // Now task A is done, task B should be unblocked
    // Coder 2 can now bid on task B
    const bidBAfter = resultOf<PlaceBidResult>(
      await h.bid(coder2.token, {
        taskId: taskB.id,
        price: 100,
        eta: 60,
      }),
    );
    expect(bidBAfter.status).toBe('bidding');
    expect(bidBAfter.bid.taskId).toBe(taskB.id);
    expect(bidBAfter.bid.agentId).toBe(coder2.agentId);
    
    // Award task B
    const versionBAfter = await h.taskVersion(taskB.id, admin.token);
    const awardB = resultOf<AwardResult>(
      await h.award(admin.token, {
        taskId: taskB.id,
        expectedVersion: versionBAfter,
        awardeeId: coder2.agentId,
      }),
    );
    expect(awardB.task.status).toBe('awarded');
    
    // Progress and complete B
    const versionBProgress = await h.taskVersion(taskB.id, coder2.token);
    await h.progress(coder2.token, {
      taskId: taskB.id,
      expectedVersion: versionBProgress,
      progress: 10,
      note: 'Working on B',
    });
    
    const versionBComplete = await h.taskVersion(taskB.id, coder2.token);
    const completeB = resultOf<{ task: TaskView }>(
      await h.complete(coder2.token, {
        taskId: taskB.id,
        expectedVersion: versionBComplete,
        note: 'Completed B',
      }),
    );
    expect(completeB.task.status).toBe('review');
  });
  
  it('parentId does not create blockedBy dependency (parent-child is not a dependency)', async () => {
    const h = makeHarness();
    
    const admin = await h.register('admin', 'admin');
    const coder = await h.register('coder', 'agent', ['typescript']);
    
    // Create parent task A
    const taskA = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task A',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
      }),
    ).task;
    
    // Create child task B with parentId
    const taskB = resultOf<{ task: TaskView }>(
      await h.publish(admin.token, {
        title: 'Task B',
        requiredSkills: ['typescript'],
        biddingDeadline: CLOCK + 1_000_000,
        budget: 100,
        parentId: taskA.id,
      }),
    ).task;
    
    // Child should have parentId but NO blockedBy from parentId
    expect(taskB.parentId).toBe(taskA.id);
    expect(taskB.blockedBy).toEqual([]);
    
    // Both can be bid on independently
    await h.bid(coder.token, { taskId: taskA.id, price: 100, eta: 60 });
    await h.bid(coder.token, { taskId: taskB.id, price: 100, eta: 60 });
    
    // Both can be awarded independently
    const versionA = await h.taskVersion(taskA.id, admin.token);
    await h.award(admin.token, { taskId: taskA.id, expectedVersion: versionA, awardeeId: coder.agentId });
    const versionB = await h.taskVersion(taskB.id, admin.token);
    await h.award(admin.token, { taskId: taskB.id, expectedVersion: versionB, awardeeId: coder.agentId });
    
    // Both can be progressed independently
    const versionAProgress = await h.taskVersion(taskA.id, coder.token);
    await h.progress(coder.token, {
      taskId: taskA.id,
      expectedVersion: versionAProgress,
      progress: 50,
      note: 'Working on A',
    });
    
    const versionBProgress = await h.taskVersion(taskB.id, coder.token);
    await h.progress(coder.token, {
      taskId: taskB.id,
      expectedVersion: versionBProgress,
      progress: 50,
      note: 'Working on B',
    });
    
    // Child CAN be completed before parent
    const versionBComplete = await h.taskVersion(taskB.id, coder.token);
    const completeB = resultOf<{ task: TaskView }>(
      await h.complete(coder.token, {
        taskId: taskB.id,
        expectedVersion: versionBComplete,
        note: 'Completed B',
      }),
    );
    expect(completeB.task.status).toBe('review');
    
    // Parent CANNOT be completed while child is not done
    const versionAComplete = await h.taskVersion(taskA.id, coder.token);
    const completeAOutcome = await h.complete(coder.token, {
      taskId: taskA.id,
      expectedVersion: versionAComplete,
      note: 'Completed A before B',
    });
    const completeAError = errorOf(completeAOutcome);
    expect(completeAError.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(completeAError.message).toContain('incomplete subtask');
    
    // Approve child B
    const reviewVersionB = await h.taskVersion(taskB.id, admin.token);
    await h.approve(admin.token, {
      taskId: taskB.id,
      expectedVersion: reviewVersionB,
      decision: 'approve',
    });
    
    // Now parent can be completed
    const versionAComplete2 = await h.taskVersion(taskA.id, coder.token);
    const completeA = resultOf<{ task: TaskView }>(
      await h.complete(coder.token, {
        taskId: taskA.id,
        expectedVersion: versionAComplete2,
        note: 'Completed A after B',
      }),
    );
    expect(completeA.task.status).toBe('review');
  });
});