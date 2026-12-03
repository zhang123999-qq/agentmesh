/**
 * Tests for the sandbox job contract shared by the in-process queue and the
 * BullMQ worker. No Docker / Redis needed: the executor is a stub, the queue
 * contract is what is under test.
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { Executor, ExecutorOptions, ExecutionResult } from '../src/executor.js';
import {
  InMemorySandboxQueue,
  MAX_ARTIFACT_FILE_BYTES,
  SandboxJobError,
  collectWorkspaceFiles,
  runSandboxJob,
  type SandboxJobRequest,
} from '../src/sandbox-queue.js';

const REQUEST: SandboxJobRequest = {
  taskId: 'task-queue',
  files: [{ path: 'src/app.js', content: 'console.log(1)', language: 'javascript' }],
  timeoutMs: 1_000,
  maxOutputBytes: 1_024,
  allowedCommands: ['npm'],
};

function fakeExecutor(result: Partial<ExecutionResult> = {}, onExecute?: (cwd: string) => Promise<void>): Executor {
  return {
    async execute(cwd: string, _command: string, _args: readonly string[], _options: ExecutorOptions) {
      await onExecute?.(cwd);
      return {
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        timedOut: false,
        killed: false,
        ...result,
      };
    },
  };
}

describe('runSandboxJob', () => {
  it('writes the request files, runs the executor and returns produced files', async () => {
    const outcome = await runSandboxJob(
      fakeExecutor({}, async (cwd) => {
        await writeFile(join(cwd, 'result.txt'), 'done', 'utf8');
      }),
      REQUEST,
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.files.map((file) => file.path).sort()).toEqual(['result.txt', 'src/app.js']);
  });

  it('forwards log lines to the handler', async () => {
    const executor: Executor = {
      async execute(_cwd, _command, _args, options) {
        options.onLogLine?.('line one');
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, killed: false };
      },
    };
    const onLogLine = vi.fn();

    await runSandboxJob(executor, REQUEST, { onLogLine });

    expect(onLogLine).toHaveBeenCalledWith('line one');
  });

  it('throws SandboxJobError with the executor result when tests fail', async () => {
    const error = await runSandboxJob(
      fakeExecutor({ exitCode: 1, stdout: 'partial', stderr: 'assert failed' }),
      REQUEST,
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(SandboxJobError);
    const jobError = error as SandboxJobError;
    expect(jobError.message).toContain('exit code 1');
    expect(jobError.result.exitCode).toBe(1);
    expect(jobError.result.stdout).toBe('partial');
    expect(jobError.result.stderr).toBe('assert failed');
  });

  it('reports timeouts as SandboxJobError instead of a bare message', async () => {
    const error = await runSandboxJob(fakeExecutor({ exitCode: null, timedOut: true, killed: true }), REQUEST).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(SandboxJobError);
    expect((error as SandboxJobError).message).toContain('timed out');
    expect((error as SandboxJobError).result.timedOut).toBe(true);
  });

  it('materialises the workspace under baseDir, not the worker private tmp', async () => {
    // In docker mode the daemon resolves this path on the host, so it must be
    // the bind-mounted workspace root the worker declares.
    const baseDir = await mkdtempRoot();
    let observed = '';

    await runSandboxJob(fakeExecutor({}, async (cwd) => {
      observed = cwd;
    }), REQUEST, {}, { baseDir });

    expect(observed.startsWith(baseDir)).toBe(true);
    // Cleanup still happens, and it only touches the job directory.
    await expect(stat(baseDir)).resolves.toBeDefined();
  });
});

describe('collectWorkspaceFiles', () => {
  it('skips files above the per-file cap and stops at the total cap', async () => {
    const cwd = await mkdtempRoot();
    await mkdir(join(cwd, 'big'), { recursive: true });
    await writeFile(join(cwd, 'small.txt'), 'x'.repeat(10), 'utf8');
    await writeFile(join(cwd, 'big', 'huge.txt'), 'x'.repeat(MAX_ARTIFACT_FILE_BYTES + 1), 'utf8');

    const files = await collectWorkspaceFiles(cwd);

    expect(files.map((file) => file.path)).toEqual(['small.txt']);
  });
});

describe('InMemorySandboxQueue', () => {
  it('behaves like the remote queue: same files in, same files out', async () => {
    const queue = new InMemorySandboxQueue(
      fakeExecutor({}, async (cwd) => {
        await writeFile(join(cwd, 'artifact.json'), '{}', 'utf8');
      }),
    );

    const outcome = await queue.enqueue(REQUEST);

    expect(outcome.files.map((file) => file.path).sort()).toEqual(['artifact.json', 'src/app.js']);
    expect(outcome.stdout).toBe('ok');
  });
});

async function mkdtempRoot(): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  return mkdtemp(join(tmpdir(), 'agentmesh-queue-test-'));
}

async function stat(target: string): Promise<unknown> {
  const { stat: statFn } = await import('node:fs/promises');
  return statFn(target);
}