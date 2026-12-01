import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { ForbiddenError } from '@agentmesh/sdk';
import type { AgentMeshClient, AuthResult } from '@agentmesh/sdk';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import {
  CodexAdapter,
  GrokAdapter,
  HermesAdapter,
  MuseAdapter,
  OpenclawAdapter,
  OpenAIAdapter,
  type AdapterAbortEvent,
  type AdapterAssignedEvent,
  type AdapterReviewEvent,
} from '../src/index.js';

import nock from 'nock';

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Helper to mock global fetch for OpenAI API tests
function mockFetch(replies: ReadonlyArray<{ status: number; body: unknown }>) {
  let callIndex = 0;
  const originalFetch = global.fetch;
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const reply = replies[callIndex] ?? replies[replies.length - 1];
    callIndex++;
    if (!reply) {
      throw new Error('Unexpected fetch call - no mock reply available');
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }));
  return () => {
    vi.unstubAllGlobals();
    global.fetch = originalFetch;
  };
}

type Handler = (payload: unknown, envelope?: unknown) => void;

class MockClient {
  readonly handlers = new Map<string, Set<Handler>>();
  readonly connectionHandlers = new Set<Handler>();
  readonly calls: Array<{ method: string; params: unknown }> = [];
  failNextProgress = false;
  agentIdForRegister?: string;

  on(type: string, handler: Handler): () => void {
    let set = this.handlers.get(type);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  onConnection(handler: Handler): () => void {
    this.connectionHandlers.add(handler);
    return () => this.connectionHandlers.delete(handler);
  }

  emit(type: string, payload: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) handler(payload);
  }

  async register(params: unknown): Promise<AuthResult> {
    this.calls.push({ method: 'register', params });
    return { agentId: this.agentIdForRegister ?? 'agt_1', token: 'token-1', role: 'agent', expiresAt: 1 };
  }

  async authenticate(params: unknown): Promise<AuthResult> {
    this.calls.push({ method: 'authenticate', params });
    return { agentId: this.agentIdForRegister ?? 'agt_1', token: 'token-1', role: 'agent', expiresAt: 1 };
  }

  async joinChannel(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'join', params });
    return { joined: true };
  }

  async bid(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'bid', params });
    return { bid: {} };
  }

  async progress(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'progress', params });
    if (this.failNextProgress) {
      this.failNextProgress = false;
      throw new ForbiddenError('not assigned', { reason: 'not_assignee' });
    }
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

  async review(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'review', params });
    return { task: {}, version: 1, seq: 1 };
  }

  async getTask(params: { taskId: string }): Promise<{ id: string; title: string; description: string; requiredSkills: string[]; budget: number; status: string; version: number }> {
    this.calls.push({ method: 'getTask', params });
    return { 
      id: params.taskId, 
      title: 'Write a function', 
      description: 'Implement a TypeScript function', 
      requiredSkills: ['typescript', 'testing'], 
      budget: 500, 
      status: 'awarded', 
      version: 1 
    };
  }
}

function clientOf(mock: MockClient): AgentMeshClient {
  return mock as unknown as AgentMeshClient;
}

const base = {
  name: 'agent-a',
  skills: ['typescript'],
  role: 'admin' as const,
  availability: 0.5,
  maxConcurrentTasks: 2,
};

describe('adapter templates', () => {
  it('constructs all five templates with capabilities', () => {
    const mock = new MockClient();
    const deps = { client: clientOf(mock) };
    const adapters = [
      new GrokAdapter(deps, { ...base, provider: 'mock' }),
      new MuseAdapter(deps, { ...base, workspaceId: 'ws-1' }),
      new HermesAdapter(deps, { ...base, endpoint: 'https://hermes.example' }),
      new OpenclawAdapter(deps, { ...base, gatewayUrl: 'https://gateway.example' }),
      new CodexAdapter(deps, { ...base, sandboxId: 'sbx-1' }),
    ];

    expect(adapters.map((adapter) => adapter.provider)).toEqual([
      'grok',
      'muse',
      'hermes',
      'openclaw',
      'codex',
    ]);
    for (const adapter of adapters) {
      expect(adapter.getCapabilities()).toMatchObject({
        skills: ['typescript'],
        availability: 0.5,
        maxConcurrentTasks: 2,
        supportsReview: true,
      });
    }
  });

  it('validates template-specific config', () => {
    const deps = { client: clientOf(new MockClient()) };
    expect(
      () =>
        new GrokAdapter(deps, {
          ...base,
          provider: 'invalid' as unknown as 'mock',
        }),
    ).toThrow(/provider/);
    expect(
      () =>
        new MuseAdapter(deps, {
          ...base,
          workspaceId: '  ',
        }),
    ).toThrow(/workspaceId/);
    expect(
      () =>
        new HermesAdapter(deps, {
          ...base,
          endpoint: '',
        }),
    ).toThrow(/endpoint/);
    expect(
      () =>
        new OpenclawAdapter(deps, {
          ...base,
          gatewayUrl: '',
        }),
    ).toThrow(/gatewayUrl/);
    expect(
      () =>
        new CodexAdapter(deps, {
          ...base,
          sandboxId: '',
        }),
    ).toThrow(/sandboxId/);
  });

  it('registers through the injected SDK client', async () => {
    const mock = new MockClient();
    const adapter = new GrokAdapter({ client: clientOf(mock) }, { ...base, provider: 'mock' });
    const auth = await adapter.register();
    expect(auth.agentId).toBe('agt_1');
    expect(adapter.agentId).toBe('agt_1');
    expect(mock.calls[0]).toMatchObject({
      method: 'register',
      params: { name: 'agent-a', skills: ['typescript'], role: 'admin' },
    });
  });
});

describe('adapter abort / review contract', () => {
  it('fires onAborted on reassignment away from this agent', async () => {
    const mock = new MockClient();
    const aborts: AdapterAbortEvent[] = [];
    const assigned: AdapterAssignedEvent[] = [];
    const adapter = new GrokAdapter(
      {
        client: clientOf(mock),
        events: {
          onAborted: (event) => aborts.push(event),
          onTaskAssigned: (event) => assigned.push(event),
        },
      },
      { ...base, provider: 'mock' },
    );
    await adapter.register();

    mock.emit('task.awarded', {
      taskId: 'tsk_1',
      awardeeId: 'agt_1',
      awardedBy: 'admin',
      exploration: false,
    });
    expect(assigned.map((event) => event.taskId)).toEqual(['tsk_1']);

    mock.emit('task.reassigned', {
      taskId: 'tsk_1',
      fromAgentId: 'agt_1',
      toAgentId: 'agt_2',
      reassignedBy: 'admin',
    });
    expect(aborts).toEqual([
      expect.objectContaining({ taskId: 'tsk_1', reason: 'reassigned' }),
    ]);
  });

  it('fires onAborted on cancellation and on not_assignee', async () => {
    const mock = new MockClient();
    const aborts: AdapterAbortEvent[] = [];
    const adapter = new GrokAdapter(
      { client: clientOf(mock), events: { onAborted: (event) => aborts.push(event) } },
      { ...base, provider: 'mock' },
    );
    await adapter.register();

    mock.emit('task.awarded', {
      taskId: 'tsk_cancel',
      awardeeId: 'agt_1',
      awardedBy: 'admin',
      exploration: false,
    });
    mock.emit('task.cancelled', { taskId: 'tsk_cancel', reason: 'admin' });
    expect(aborts[0]).toMatchObject({ taskId: 'tsk_cancel', reason: 'cancelled' });

    mock.emit('task.awarded', {
      taskId: 'tsk_lost',
      awardeeId: 'agt_1',
      awardedBy: 'admin',
      exploration: false,
    });
    mock.failNextProgress = true;
    await expect(adapter.progress('tsk_lost', 50)).rejects.toBeInstanceOf(ForbiddenError);
    expect(aborts[1]).toMatchObject({ taskId: 'tsk_lost', reason: 'not_assignee' });
  });

  it('forwards review decisions', async () => {
    const mock = new MockClient();
    const reviews: AdapterReviewEvent[] = [];
    const adapter = new MuseAdapter(
      { client: clientOf(mock), events: { onReviewDecided: (event) => reviews.push(event) } },
      { ...base, workspaceId: 'ws-1' },
    );
    mock.emit('task.review.decided', {
      taskId: 'tsk_1',
      reviewerId: 'agt_admin',
      decision: 'approve',
      comment: 'ok',
      version: 3,
    });
    expect(reviews[0]).toMatchObject({
      taskId: 'tsk_1',
      decision: 'approve',
      comment: 'ok',
    });
    expect(adapter.getCapabilities().supportsReview).toBe(true);
  });

  it('reassigning to this agent emits onTaskAssigned', async () => {
    const mock = new MockClient();
    const assigned: AdapterAssignedEvent[] = [];
    // agentId is not set until register/authenticate; set it via config.
    const adapter = new GrokAdapter(
      { client: clientOf(mock), events: { onTaskAssigned: (event) => assigned.push(event) } },
      { ...base, provider: 'mock', agentId: 'agt_1' },
    );
    expect(adapter.agentId).toBe('agt_1');
    mock.emit('task.reassigned', {
      taskId: 'tsk_2',
      fromAgentId: 'agt_x',
      toAgentId: 'agt_1',
      reassignedBy: 'admin',
      humanTakeover: true,
    });
    expect(assigned.some((event) => event.taskId === 'tsk_2')).toBe(true);
  });
});

describe('OpenAIAdapter', () => {
  let mockClient: MockClient;
  const baseConfig = {
    name: 'openai-agent',
    skills: ['typescript', 'coding'],
    role: 'agent' as const,
    availability: 1.0,
    maxConcurrentTasks: 1,
  };

  beforeEach(() => {
    mockClient = new MockClient();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  afterEach(() => {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  async function createRegisteredAdapter(
    apiKey = 'test-key',
    overrides: Record<string, unknown> = {},
  ): Promise<{ adapter: OpenAIAdapter; host: string }> {
    // 固定测试域名，避免 nock 匹配不稳定
    const testHost = `test-api.openai.com`;
    mockClient.agentIdForRegister = 'openai-agent';
    const adapter = new OpenAIAdapter(
      {
        client: mockClient as unknown as AgentMeshClient,
        events: {},
      },
      {
        ...baseConfig,
        provider: 'openai',
        apiKey,
        model: 'gpt-4o-mini',
        baseUrl: `https://${testHost}`,
        timeoutMs: 5000,
        maxRetries: 2,
        temperature: 0.3,
        retryBaseDelayMs: 1,
        ...overrides,
      },
    );
    await adapter.register();
    return { adapter, host: testHost };
  }

  it('validates config: throws on missing apiKey', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'openai', apiKey: undefined },
        ),
    ).toThrow(/OPENAI_API_KEY is required/);
  });

  it('validates config: throws on invalid provider', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'invalid' as unknown as 'openai' },
        ),
    ).toThrow(/provider must be 'openai'/);
  });

  it('validates config: throws on empty baseUrl', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'openai', baseUrl: '  ' },
        ),
    ).toThrow(/baseUrl/);
  });

  it('validates config: throws on timeoutMs too low', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'openai', timeoutMs: 500 },
        ),
    ).toThrow(/timeoutMs must be a positive integer/);
  });

  it('validates config: throws on maxRetries out of range', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'openai', maxRetries: 15 },
        ),
    ).toThrow(/maxRetries must be an integer between 0 and 10/);
  });

  it('validates config: throws on temperature out of range', () => {
    const mock = new MockClient();
    expect(
      () =>
        new OpenAIAdapter(
          { client: mock as unknown as AgentMeshClient, events: {} },
          { ...baseConfig, provider: 'openai', temperature: 2.5 },
        ),
    ).toThrow(/temperature must be a number between 0 and 2/);
  });

  it('constructs with defaults from env when config omitted', async () => {
    const originalEnv = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'env-key';
    process.env.OPENAI_MODEL = 'gpt-4o';
    process.env.OPENAI_BASE_URL = 'https://custom.example.com/v1';
    process.env.OPENAI_TIMEOUT_MS = '30000';
    process.env.OPENAI_SYSTEM_PROMPT = 'custom prompt';

    const mock = new MockClient();
    mock.agentIdForRegister = 'openai-agent';
    const adapter = new OpenAIAdapter(
      { client: mock as unknown as AgentMeshClient, events: {} },
      { ...baseConfig, provider: 'openai' },
    );

    await adapter.register();

    expect(adapter.provider).toBe('openai');
    expect(adapter.agentId).toBe('openai-agent');

    if (originalEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalEnv;
    delete process.env.OPENAI_MODEL;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_TIMEOUT_MS;
    delete process.env.OPENAI_SYSTEM_PROMPT;
  });

  it('subscribes to task.awarded and triggers execution for assigned tasks', async () => {
    const { adapter, host: _host } = await createRegisteredAdapter();

    const taskId = 'tsk_openai_1';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    const restoreFetch = mockFetch([
      { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'LLM generated response for the task.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } } }
    ]);

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 200));
    restoreFetch();

    const progressCalls = mockClient.calls.filter((c) => c.method === 'progress');
    expect(progressCalls.length).toBeGreaterThanOrEqual(2);
    expect(progressCalls[0]!.params).toMatchObject({ taskId, progress: 0 });

    const completeCalls = mockClient.calls.filter((c) => c.method === 'complete');
    expect(completeCalls.length).toBe(1);
    expect(completeCalls[0]!.params).toMatchObject({
      taskId,
      note: 'Completed by gpt-4o-mini',
    });
    expect((completeCalls[0]!.params as Record<string, unknown>).artifacts).toContain(
      'artifact://llm-output/' + taskId,
    );
  });

  it('handles LLM API error and calls task.fail', async () => {
    const { adapter, host: _host } = await createRegisteredAdapter();

    const taskId = 'tsk_fail_500';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    const restoreFetch = mockFetch([
      { status: 500, body: { error: { message: 'Internal Server Error' } } }
    ]);

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 500));
    restoreFetch();

    const failCalls = mockClient.calls.filter((c) => c.method === 'fail');
    expect(failCalls.length).toBe(1);
    expect(failCalls[0]!.params).toMatchObject({ taskId });
    expect(typeof (failCalls[0]!.params as Record<string, unknown>).reason).toBe('string');
    expect((failCalls[0]!.params as Record<string, unknown>).reason).toContain('LLM API error');
  });

  it('retries on transient network errors (maxRetries times)', async () => {
    const { adapter, host: _host } = await createRegisteredAdapter('retry-key');

    const taskId = 'tsk_retry';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    const restoreFetch = mockFetch([
      { status: 502, body: { error: { message: 'Bad Gateway' } } },
      { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'OK after retry' }, finish_reason: 'stop' }] } }
    ]);

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 200));
    restoreFetch();

    const completeCalls = mockClient.calls.filter((c) => c.method === 'complete');
    expect(completeCalls.length).toBe(1);
  });

  it('writes artifact file when artifactDir is configured', async () => {
    const tmpDir = resolve(tmpdir(), 'agentmesh-test-artifacts-' + Date.now());
    const { adapter, host: _host } = await createRegisteredAdapter('artifact-key', { artifactDir: tmpDir });

    const taskId = 'tsk_artifact';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    const restoreFetch = mockFetch([
      { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'FILE CONTENT FOR TEST' }, finish_reason: 'stop' }] } }
    ]);

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 100));
    restoreFetch();

    const completeCalls = mockClient.calls.filter((c) => c.method === 'complete');
    expect(completeCalls.length).toBe(1);

    const firstCall = completeCalls[0];
    expect(firstCall).toBeDefined();

    const artifacts = (completeCalls[0]!.params as Record<string, unknown>).artifacts as string[];
    expect(artifacts.length).toBe(1);
    expect(artifacts[0]).toContain('file://');

    const filePath = artifacts[0]!.replace('file://', '');
    const { readFileSync } = await import('node:fs');
    const content = readFileSync(filePath, 'utf8');
    expect(content).toBe('FILE CONTENT FOR TEST');
  });

  it('aborts completion when task is cancelled during execution', async () => {
    const { adapter, host: _host } = await createRegisteredAdapter();

    const taskId = 'tsk_cancelled';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    // Return a delayed response to allow cancellation to be processed
    let resolveFetch!: (value: Response) => void;
    const fetchPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return fetchPromise;
    });

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    // Wait a bit, then cancel
    await delay(50);
    mockClient.emit('task.cancelled', { taskId, reason: 'user cancelled', cancelledBy: 'admin' });

    // Resolve fetch after cancellation
    resolveFetch(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Should not complete' }, finish_reason: 'stop' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    // Wait for the delayed fetch to fail/return
    await delay(300);
    global.fetch = originalFetch;

    const completeCalls = mockClient.calls.filter((c) => c.method === 'complete');
    // Should NOT have completed due to cancellation
    expect(completeCalls.length).toBe(0);
  });

  it('does not execute task if awardeeId does not match', async () => {
    const { adapter: _adapter, host: _host } = await createRegisteredAdapter();

    const awardedPayload = {
      taskId: 'tsk_other',
      awardeeId: 'other-agent',
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    const restoreFetch = mockFetch([
      { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'Should not be called' }, finish_reason: 'stop' }] } }
    ]);

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 200));
    restoreFetch();

    // No progress/complete/fail calls should be made
    expect(mockClient.calls.filter((c) => ['progress', 'complete', 'fail'].includes(c.method))).toHaveLength(0);
  });

  it('properly builds prompt with task details', async () => {
    const { adapter, host } = await createRegisteredAdapter();

    const taskId = 'tsk_prompt';
    const awardedPayload = {
      taskId,
      awardeeId: adapter.agentId,
      awardedBy: 'admin',
      exploration: false,
      strategy: 'auto',
    };

    let capturedPrompt = '';
    nock(`https://${host}`)
      .post('/chat/completions', (body: { messages: Array<{ role: string; content: string }> }) => {
        // Verify the prompt was built correctly by checking the messages sent
        const messages = body.messages;
        const userMessage = messages.find((m) => m.role === 'user')?.content ?? '';
        capturedPrompt = userMessage;
        return true;
      })
      .reply(200, {
        choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      });

    mockClient.calls.length = 0;
    mockClient.emit('task.awarded', awardedPayload);

    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(capturedPrompt).toContain('## Task: Write a function');
    expect(capturedPrompt).toContain('Description: Implement a TypeScript function');
    expect(capturedPrompt).toContain('Required Skills: typescript, testing');
    expect(capturedPrompt).toContain('Budget: 500');
    expect(nock.pendingMocks()).toHaveLength(0);
  });
});