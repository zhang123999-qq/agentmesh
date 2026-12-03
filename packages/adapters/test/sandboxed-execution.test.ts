/**
 * Execution-path tests for SandboxedOpenAIAdapter: the queue handoff, the
 * in-process fallback, and how failures are reported to task.fail.
 *
 * The LLM is mocked with nock, the AgentMesh client is a stub, and the queue is
 * a fake — no network, no Docker, no Redis.
 */

import nock from 'nock';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AuthResult, TaskView } from '@agentmesh/sdk';

import type { SandboxJobQueue, SandboxJobRequest, SandboxJobResult } from '../src/sandbox-queue.js';
import { SandboxJobError } from '../src/sandbox-queue.js';
import { SandboxedOpenAIAdapter } from '../src/sandboxed-openai-adapter.js';

const BASE_URL = 'http://llm.local/v1';

const MARKDOWN = '```json file=package.json\n{"name":"probe","version":"1.0.0"}\n```';

class StubClient {
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly handlers = new Map<string, Array<(payload: Record<string, unknown>) => void>>();

  on(type: string, handler: (payload: Record<string, unknown>) => void): () => void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
    return () => undefined;
  }

  onConnection(): () => void {
    return () => undefined;
  }

  emit(type: string, payload: Record<string, unknown>): void {
    for (const handler of this.handlers.get(type) ?? []) handler(payload);
  }

  async register(): Promise<AuthResult> {
    return { agentId: 'agent-1', token: 't', role: 'agent', expiresAt: 1 };
  }

  async authenticate(): Promise<AuthResult> {
    return { agentId: 'agent-1', token: 't', role: 'agent', expiresAt: 1 };
  }

  async getTask(params: { taskId: string }): Promise<TaskView> {
    return {
      id: params.taskId,
      title: 'Add numbers',
      description: 'Write add(a,b) with tests',
      requiredSkills: ['typescript'],
      budget: 10,
      status: 'awarded',
      assignee: 'agent-1',
      version: 1,
      parentId: null,
      deadline: null,
      progress: 0,
      completedAt: null,
      biddingDeadline: null,
      blockedBy: [],
      createdAt: 0,
      updatedAt: 0,
    };
  }

  async progress(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'progress', params });
    return { task: {}, version: 1, seq: 1 };
  }

  async complete(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'complete', params });
    return { task: {}, version: 1, seq: 1 };
  }

  async fail(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'fail', params });
    return { task: {}, version: 1, seq: 1 };
  }
}

function makeAdapter(queue?: SandboxJobQueue): { adapter: SandboxedOpenAIAdapter; client: StubClient } {
  const client = new StubClient();
  // The adapter only uses the handful of client methods the stub implements.
  const adapter = new SandboxedOpenAIAdapter(
    { client: client as never, events: {} },
    {
      name: 'sandbox-coder',
      skills: ['typescript'],
      role: 'agent',
      provider: 'openai',
      apiKey: 'sk-test',
      baseUrl: BASE_URL,
      model: 'test-model',
      maxRetries: 0,
      sandboxMode: 'local',
      executorOptions: { timeoutMs: 10_000, maxOutputBytes: 4_096 },
      ...(queue === undefined ? {} : { queue }),
    },
  );
  return { adapter, client };
}

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for side effect');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function mockLlm(content = MARKDOWN): void {
  nock(BASE_URL).post('/chat/completions').reply(200, {
    choices: [{ message: { content } }],
  });
}

describe('SandboxedOpenAIAdapter execution', () => {
  afterEach(() => {
    nock.cleanAll();
  });

  it('hands files to the queue and completes only after the job returns', async () => {
    mockLlm();
    const enqueue = vi.fn(async (_request: SandboxJobRequest): Promise<SandboxJobResult> => ({
      exitCode: 0,
      stdout: 'all tests passed',
      stderr: '',
      timedOut: false,
      killed: false,
      files: [{ path: 'package.json', content: '{"name":"probe"}' }],
    }));
    const { adapter, client } = makeAdapter({ enqueue });

    await adapter.register();
    client.emit('task.awarded', { taskId: 'task-q1', awardeeId: 'agent-1' });
    await waitFor(() => client.calls.some((call) => call.method === 'complete'));

    const request = enqueue.mock.calls[0]?.[0];
    expect(request?.taskId).toBe('task-q1');
    expect(request?.files.map((file) => file.path)).toEqual(['package.json']);

    const complete = client.calls.find((call) => call.method === 'complete')?.params as {
      artifacts: string[];
      executionLog: { stdout: string; exitCode: number };
    };
    expect(complete.executionLog.stdout).toBe('all tests passed');
    expect(complete.artifacts).toHaveLength(1);
    expect(Buffer.from(complete.artifacts[0]!.split(',')[1]!, 'base64').toString('utf8')).toBe('{"name":"probe"}');
    expect(client.calls.some((call) => call.method === 'fail')).toBe(false);
  });

  it('reports a failed job through task.fail with the real stdout/stderr', async () => {
    mockLlm();
    const enqueue = vi.fn(async (): Promise<SandboxJobResult> => {
      throw new SandboxJobError('Tests failed with exit code 1: boom', {
        exitCode: 1,
        stdout: 'partial output',
        stderr: 'boom',
        timedOut: false,
        killed: false,
        files: [],
      });
    });
    const { adapter, client } = makeAdapter({ enqueue });

    await adapter.register();
    client.emit('task.awarded', { taskId: 'task-q2', awardeeId: 'agent-1' });
    await waitFor(() => client.calls.some((call) => call.method === 'fail'));

    const failure = client.calls.find((call) => call.method === 'fail')?.params as {
      reason: string;
      executionLog: { stdout: string; stderr: string; exitCode: number };
    };
    expect(failure.reason).toContain('exit code 1');
    expect(failure.executionLog.exitCode).toBe(1);
    expect(failure.executionLog.stdout).toBe('partial output');
    expect(failure.executionLog.stderr).toBe('boom');
  });

  it('fails the task when the LLM output has no usable code blocks', async () => {
    mockLlm('no code blocks here');
    const { adapter, client } = makeAdapter();

    await adapter.register();
    client.emit('task.awarded', { taskId: 'task-q3', awardeeId: 'agent-1' });
    await waitFor(() => client.calls.some((call) => call.method === 'fail'));

    const failure = client.calls.find((call) => call.method === 'fail')?.params as { reason: string };
    expect(failure.reason).toContain('no valid code blocks');
  });

  it('runs in-process when no queue is configured', async () => {
    // A package.json without a test script keeps this deterministic: npm test
    // exits non-zero, which must surface as task.fail rather than a hang.
    mockLlm('```json file=package.json\n{"name":"probe","version":"1.0.0"}\n```');
    const { adapter, client } = makeAdapter();

    await adapter.register();
    client.emit('task.awarded', { taskId: 'task-q4', awardeeId: 'agent-1' });
    await waitFor(() => client.calls.some((call) => call.method === 'fail' || call.method === 'complete'), 30_000);

    // Either way the adapter must finish the task; it must never leave it open.
    expect(client.calls.some((call) => call.method === 'fail' || call.method === 'complete')).toBe(true);
  });
});