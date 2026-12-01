/**
 * Tests for SandboxedOpenAIAdapter and related modules.
 */

import { describe, expect, it, beforeEach } from 'vitest';

import { LocalExecutor } from '../src/executor.js';
import { parseMarkdownCodeBlocks, writeFilesToDir } from '../src/markdown-parser.js';

import type { TaskView, AuthResult } from '@agentmesh/sdk';

type Handler = (payload: unknown, envelope?: unknown) => void;

class MockClient {
  readonly handlers = new Map<string, Set<Handler>>();
  readonly calls: Array<{ method: string; params: unknown }> = [];
  failNextProgress = false;

  on(type: string, handler: Handler): () => void {
    let set = this.handlers.get(type);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  onConnection(_handler: Handler): () => void {
    // Mock implementation for connection events
    return () => {};
  }

  emit(type: string, payload: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) handler(payload);
  }

  async register(_params: unknown): Promise<AuthResult> {
    return { agentId: 'sandbox-agent', token: 'token-1', role: 'agent', expiresAt: 1 };
  }

  async getTask(params: { taskId: string }): Promise<TaskView> {
    return {
      id: params.taskId,
      title: 'Test Task',
      description: 'Write a function that adds two numbers',
      requiredSkills: ['typescript'],
      budget: 100,
      status: 'awarded',
      assignee: 'sandbox-agent',
      version: 1,
      parentId: null,
      deadline: null,
      progress: 0,
      completedAt: null,
      biddingDeadline: null,
      blockedBy: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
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

  async authenticate(params: unknown): Promise<AuthResult> {
    this.calls.push({ method: 'authenticate', params });
    return { agentId: 'sandbox-agent', token: 'token-1', role: 'agent', expiresAt: 1 };
  }

  async joinChannel(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'join', params });
    return { joined: true };
  }

  async bid(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'bid', params });
    return { bid: {} };
  }

  async review(params: unknown): Promise<unknown> {
    this.calls.push({ method: 'review', params });
    return { task: {}, version: 1, seq: 1 };
  }
}

describe('Executor', () => {
  it('rejects disallowed commands', async () => {
    const executor = new LocalExecutor({
      allowedCommands: ['npm'],
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });

    const result = await executor.execute('/tmp', 'ls', ['-la'], {
      allowedCommands: ['npm'],
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });

    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBe(0);
    expect(result.stderr).toContain('not allowed');
  });

  it('rejects paths outside temp directory', async () => {
    const executor = new LocalExecutor({
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
      allowedCommands: ['npm'],
    });
    
    const result = await executor.execute('/etc', 'npm', ['test'], {
      allowedCommands: ['npm'],
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });

    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBe(0);
    expect(result.stderr).toContain('outside allowed temp directory');
  });
});

describe('Markdown Parser', () => {
  it('parses valid multi-file markdown', () => {
    const markdown = `
\`\`\`typescript file=src/index.ts
export function add(a: number, b: number): number {
  return a + b;
}
\`\`\`

\`\`\`typescript file=src/index.test.ts
import { add } from './index';
test('add works', () => {
  expect(add(1, 2)).toBe(3);
});
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.errors).toHaveLength(0);
    expect(result.files).toHaveLength(2);
    expect(result.files[0]!.path).toBe('src/index.ts');
    expect(result.files[0]!.content).toContain('export function add');
    expect(result.files[1]!.path).toBe('src/index.test.ts');
    expect(result.files[1]!.content).toContain('expect(add(1, 2)).toBe(3)');
  });

  it('rejects blocks without language', () => {
    const markdown = `
\`\`\` file=src/index.ts
console.log('hello');
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('MISSING_LANGUAGE');
  });

  it('rejects blocks without file attribute', () => {
    const markdown = `
\`\`\`typescript
console.log('hello');
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('MISSING_FILE_ATTR');
  });

  it('rejects unclosed code blocks', () => {
    const markdown = `
\`\`\`typescript file=src/index.ts
console.log('hello');
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('UNCLOSED_BLOCK');
  });

  it('rejects directory traversal paths', () => {
    const markdown = `
\`\`\`typescript file=../../etc/passwd
console.log('hack');
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('INVALID_PATH');
  });

  it('rejects absolute paths', () => {
    const markdown = `
\`\`\`typescript file=/etc/passwd
console.log('hack');
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('INVALID_PATH');
  });

  it('rejects duplicate file paths', () => {
    const markdown = `
\`\`\`typescript file=src/index.ts
console.log('first');
\`\`\`

\`\`\`typescript file=src/index.ts
console.log('second');
\`\`\`
`;

    const result = parseMarkdownCodeBlocks(markdown);
    
    expect(result.files).toHaveLength(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('INVALID_PATH');
  });

  it('writes files to directory', async () => {
    const { tmpdir: tmpdirFn } = await import('node:os');
    const { resolve, join } = await import('node:path');
    
    const tmpDir = resolve(tmpdirFn(), 'agentmesh-test-parser-' + Date.now());
    
    const files = [
      { path: 'src/index.ts', content: 'export const x = 1;', language: 'typescript' },
      { path: 'src/test.ts', content: 'test', language: 'typescript' },
    ];

    await writeFilesToDir(files, tmpDir);
    
    const { promises: fs } = await import('node:fs');
    
    const content1 = await fs.readFile(join(tmpDir, 'src/index.ts'), 'utf8');
    expect(content1).toBe('export const x = 1;');
    
    const content2 = await fs.readFile(join(tmpDir, 'src/test.ts'), 'utf8');
    expect(content2).toBe('test');
    
    // Cleanup
    const { rm } = await import('node:fs/promises');
    await rm(tmpDir, { recursive: true, force: true });
  });
});

describe('SandboxedOpenAIAdapter', () => {
  let mockClient: MockClient;

  beforeEach(() => {
    mockClient = new MockClient();
  });

  it('constructs with valid config', async () => {
    const { createSandboxedOpenAIAdapter } = await import('../src/sandboxed-openai-adapter.js');
    const adapter = createSandboxedOpenAIAdapter(
      { client: mockClient as any /* eslint-disable-line @typescript-eslint/no-explicit-any */, events: {} },
      { apiKey: 'test-key', name: 'test-agent', skills: ['typescript'] }
    );
    
    expect(adapter).toBeDefined();
    expect(adapter.provider).toBe('openai');
  });

  it('rejects invalid provider', async () => {
    const { SandboxedOpenAIAdapter } = await import('../src/sandboxed-openai-adapter.js');
    const invalidConfig = { provider: 'invalid' as any /* eslint-disable-line @typescript-eslint/no-explicit-any */, apiKey: 'test', name: 'test' };
    expect(() => new SandboxedOpenAIAdapter(
      { client: new MockClient() as any /* eslint-disable-line @typescript-eslint/no-explicit-any */, events: {} },
      invalidConfig
    )).toThrow(/provider must be 'openai'/);
  });

  it('requires apiKey', async () => {
    const { createSandboxedOpenAIAdapter } = await import('../src/sandboxed-openai-adapter.js');
    expect(() => createSandboxedOpenAIAdapter(
      { client: new MockClient() as any /* eslint-disable-line @typescript-eslint/no-explicit-any */, events: {} },
      { name: 'test' }
    )).toThrow(/OPENAI_API_KEY is required/);
  });
});