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

describe('Executor Multi-language Support', () => {
  // Skip Python test if Python/pytest is not available
  function checkPython(): boolean {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { execSync } = require('node:child_process');
      execSync('python --version', { stdio: 'ignore' });
      execSync('pytest --version', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  const hasPython = checkPython();

  // Skip Bash test if not on Linux/macOS (Bash test requires proper Unix-like filesystem)
  function checkBash(): boolean {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { execSync } = require('node:child_process');
      // On Windows, even with Git Bash, chmod might not work properly
      if (process.platform === 'win32') return false;
      execSync('bash --version', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  const hasBash = checkBash();

  const itIf = (condition: boolean) => condition ? it : it.skip;

  itIf(hasPython)('detects Python strategy and executes pytest', async () => {
    const { tmpdir: tmpdirFn } = await import('node:os');
    const { resolve, join } = await import('node:path');
    const { promises: fs } = await import('node:fs');

    const tmpDir = resolve(tmpdirFn(), 'agentmesh-test-python-' + Date.now());
    
    // Create a Python file with a test
    await fs.mkdir(join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(join(tmpDir, 'src', 'calculator.py'), `
def add(a: int, b: int) -> int:
    return a + b

def multiply(a: int, b: int) -> int:
    return a * b
`, 'utf8');
    
    await fs.writeFile(join(tmpDir, 'src', 'test_calculator.py'), `
import pytest
from calculator import add, multiply

def test_add():
    assert add(1, 2) == 3
    assert add(-1, 1) == 0
    assert add(0, 0) == 0

def test_multiply():
    assert multiply(2, 3) == 6
    assert multiply(-1, 5) == -5
    assert multiply(0, 100) == 0
`, 'utf8');
    
    // Create a minimal pyproject.toml for pytest
    await fs.writeFile(join(tmpDir, 'pyproject.toml'), `
[build-system]
requires = ["setuptools>=61.0"]
build-backend = "setuptools.build_meta"

[project]
name = "test-project"
version = "0.1.0"
dependencies = []

[tool.pytest.ini_options]
testpaths = ["src"]
python_files = ["test_*.py"]
python_functions = ["test_*"]
`, 'utf8');

    const executor = new LocalExecutor({
      allowedCommands: ['python', 'pytest'],
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024,
    });

    const result = await executor.execute(tmpDir, '', [], {
      allowedCommands: ['python', 'pytest'],
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024,
    });

    // Cleanup
    const { rm } = await import('node:fs/promises');
    await rm(tmpDir, { recursive: true, force: true });

    // The executor should auto-detect Python strategy and run pytest
    expect(result.allowed).not.toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('passed');
  });

  itIf(hasBash)('detects Bash strategy and executes bash script', async () => {
    const { tmpdir: tmpdirFn } = await import('node:os');
    const { resolve, join } = await import('node:path');
    const { promises: fs } = await import('node:fs');

    const tmpDir = resolve(tmpdirFn(), 'agentmesh-test-bash-' + Date.now());

    await fs.mkdir(tmpDir, { recursive: true });
    await fs.writeFile(join(tmpDir, 'script.sh'), '#!/bin/bash\necho "Hello from Bash"\necho "Test passed"', 'utf8');
    await fs.chmod(join(tmpDir, 'script.sh'), 0o755);

    const executor = new LocalExecutor({
      allowedCommands: ['bash'],
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });

    const result = await executor.execute(tmpDir, '', [], {
      allowedCommands: ['bash'],
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });

    // Cleanup
    const { rm } = await import('node:fs/promises');
    await rm(tmpDir, { recursive: true, force: true });

    expect(result.allowed).not.toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Hello from Bash');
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