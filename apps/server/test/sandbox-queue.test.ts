import { EventEmitter } from 'node:events';
import { writeFile, mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BullMqSandboxQueue,
  SANDBOX_JOB_NAME,
  SANDBOX_QUEUE_NAME,
  handleSandboxJob,
  parseRedisConnection,
  resolveSandboxQueueUrl,
  sandboxJobOptions,
} from '@agentmesh/server';
import type { Executor, SandboxJobRequest, SandboxJobResult } from '@agentmesh/adapters';
import type { ConnectionOptions, Queue, QueueEvents } from 'bullmq';
import type { SandboxJobOutcome } from '@agentmesh/server';
import { describe, expect, it, vi } from 'vitest';

const REQUEST: SandboxJobRequest = {
  taskId: 'task-1',
  files: [{ path: 'index.js', content: 'console.log(1)', language: 'javascript' }],
  timeoutMs: 5_000,
  maxOutputBytes: 4_096,
  allowedCommands: ['npm'],
};

function result(overrides: Partial<SandboxJobResult> = {}): SandboxJobResult {
  return {
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    timedOut: false,
    killed: false,
    files: [],
    ...overrides,
  };
}

/** Executor that never spawns anything: proves the job wiring only. */
function fakeExecutor(
  behaviour: (cwd: string) => { exitCode: number | null; stdout?: string; stderr?: string },
): Executor {
  return {
    async execute(cwd: string) {
      const outcome = behaviour(cwd);
      return {
        exitCode: outcome.exitCode,
        stdout: outcome.stdout ?? '',
        stderr: outcome.stderr ?? '',
        timedOut: false,
        killed: false,
      };
    },
  };
}

describe('parseRedisConnection', () => {
  it('parses host, port and db', () => {
    expect(parseRedisConnection('redis://cache.internal:6380/3')).toMatchObject({
      host: 'cache.internal',
      port: 6380,
      db: 3,
    });
  });

  it('defaults port 6379, db 0 and enables TLS for rediss', () => {
    expect(parseRedisConnection('rediss://redis.local')).toMatchObject({ host: 'redis.local', port: 6379, db: 0 });
    expect((parseRedisConnection('rediss://redis.local') as { tls?: unknown }).tls).toEqual({});
  });

  it('reads username and password', () => {
    expect(parseRedisConnection('redis://user:p%40ss@127.0.0.1:6379/0')).toMatchObject({
      username: 'user',
      password: 'p@ss',
    });
  });

  it('rejects non-redis protocols, bad ports and bad db indexes', () => {
    expect(() => parseRedisConnection('http://127.0.0.1:6379')).toThrow(/Unsupported REDIS_URL protocol/);
    expect(() => parseRedisConnection('::not-a-url::')).toThrow(/Invalid REDIS_URL/);
    expect(() => parseRedisConnection('redis://host:70000')).toThrow(/Invalid REDIS_URL/);
    expect(() => parseRedisConnection('redis://host/abc')).toThrow(/Invalid database index/);
  });
});

describe('resolveSandboxQueueUrl', () => {
  it('prefers SANDBOX_QUEUE_URL, falls back to REDIS_URL, treats empty/none as disabled', () => {
    expect(resolveSandboxQueueUrl({ SANDBOX_QUEUE_URL: 'redis://a:1', REDIS_URL: 'redis://b:2' })).toBe('redis://a:1');
    expect(resolveSandboxQueueUrl({ REDIS_URL: 'redis://b:2' })).toBe('redis://b:2');
    expect(resolveSandboxQueueUrl({})).toBeUndefined();
    expect(resolveSandboxQueueUrl({ REDIS_URL: 'none' })).toBeUndefined();
    expect(resolveSandboxQueueUrl({ REDIS_URL: '   ' })).toBeUndefined();
  });
});

describe('sandboxJobOptions', () => {
  it('uses taskId as jobId so duplicate awards cannot start two containers', () => {
    expect(sandboxJobOptions('task-9').jobId).toBe('task-9');
    expect(sandboxJobOptions('task-9').attempts).toBe(1);
  });
});

describe('handleSandboxJob', () => {
  it('materialises files, runs in a task temp dir and returns the result', async () => {
    const seen: string[] = [];
    const outcome = await handleSandboxJob(
      REQUEST,
      fakeExecutor((cwd) => {
        seen.push(cwd);
        return { exitCode: 0, stdout: 'tests passed' };
      }),
    );

    expect(outcome.ok).toBe(true);
    expect(seen[0]).toContain('agentmesh-task-1-');
    if (outcome.ok) {
      expect(outcome.result.exitCode).toBe(0);
      expect(outcome.result.stdout).toBe('tests passed');
    }
  });

  it('returns produced workspace files as artifacts', async () => {
    const outcome = await handleSandboxJob(REQUEST, {
      async execute(cwd: string) {
        await writeFile(join(cwd, 'out.txt'), 'artifact', 'utf8');
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, killed: false };
      },
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // Input files and produced files are both returned; the adapter turns
      // them into data-URL artifacts exactly as before the queue existed.
      expect(outcome.result.files.map((file) => file.path)).toEqual(['index.js', 'out.txt']);
    }
  });

  it('creates the job workspace under the worker work root (shared host path)', async () => {
    // docker mode: the daemon resolves the bind source on the host, so the job
    // must land in the mounted work root rather than the worker's private /tmp.
    const workRoot = await mkdtempRoot();
    const seen: string[] = [];

    const outcome = await handleSandboxJob(
      REQUEST,
      fakeExecutor((cwd) => {
        seen.push(cwd);
        return { exitCode: 0, stdout: '' };
      }),
      {},
      { baseDir: workRoot },
    );

    expect(outcome.ok).toBe(true);
    expect(seen[0]?.startsWith(workRoot)).toBe(true);
    // Only the job directory is cleaned up; the shared root survives.
    expect(await readdir(workRoot)).toEqual([]);
  });

  async function mkdtempRoot(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'agentmesh-server-queue-test-'));
  }

  it('returns domain failures instead of throwing, keeping stdout/stderr', async () => {
    const outcome = await handleSandboxJob(
      REQUEST,
      fakeExecutor(() => ({ exitCode: 2, stdout: 'partial', stderr: 'boom' })),
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain('exit code 2');
      expect(outcome.result.exitCode).toBe(2);
      expect(outcome.result.stdout).toBe('partial');
      expect(outcome.result.stderr).toBe('boom');
    }
  });
});

interface FakeJob {
  readonly id: string;
  waitUntilFinished(events: QueueEvents, ttl?: number): Promise<unknown>;
}

function fakeQueue(add: (name: string, data: SandboxJobRequest, opts: unknown) => Promise<FakeJob>) {
  return { add: vi.fn(add) } as unknown as Queue<SandboxJobRequest, SandboxJobOutcome>;
}

function fakeEvents(): QueueEvents & { emitProgress(jobId: string, data: unknown): void } {
  const emitter = new EventEmitter() as unknown as QueueEvents & { emitProgress(jobId: string, data: unknown): void };
  (emitter as unknown as { close: () => Promise<void> }).close = async () => undefined;
  emitter.emitProgress = (jobId, data) => {
    (emitter as unknown as EventEmitter).emit('progress', { jobId, data });
  };
  return emitter;
}

describe('BullMqSandboxQueue (injected fakes)', () => {
  it('adds the job with jobId=taskId and resolves with the worker result', async () => {
    const add = vi.fn(async () => ({
      id: 'task-1',
      waitUntilFinished: async () => ({ ok: true, result: result({ stdout: 'done' }) }),
    }));
    const queue = new BullMqSandboxQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      queueFactory: () => fakeQueue(add),
      eventsFactory: () => fakeEvents(),
    });

    const outcome = await queue.enqueue(REQUEST);

    expect(outcome.stdout).toBe('done');
    expect(add).toHaveBeenCalledWith(SANDBOX_JOB_NAME, REQUEST, expect.objectContaining({ jobId: 'task-1' }));
    expect(SANDBOX_QUEUE_NAME).toBe('agentmesh-sandbox');
  });

  it('forwards progress lines only for its own job', async () => {
    const events = fakeEvents();
    let resolveJob: (value: unknown) => void = () => undefined;
    const finished = new Promise<unknown>((resolve) => {
      resolveJob = resolve;
    });
    const queue = new BullMqSandboxQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      queueFactory: () =>
        fakeQueue(async () => ({
          id: 'task-1',
          waitUntilFinished: () => finished,
        })),
      eventsFactory: () => events,
    });

    const lines: string[] = [];
    const pending = queue.enqueue(REQUEST, { onLogLine: (line) => lines.push(line) });
    await Promise.resolve();
    events.emitProgress('other-task', { line: 'ignore me' });
    events.emitProgress('task-1', { line: 'from worker' });
    events.emitProgress('task-1', { line: 42 });
    resolveJob({ ok: true, result: result() });
    await pending;

    expect(lines).toEqual(['from worker']);
  });

  it('re-throws domain failures as SandboxJobError with the executor result', async () => {
    const queue = new BullMqSandboxQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      queueFactory: () =>
        fakeQueue(async () => ({
          id: 'task-1',
          waitUntilFinished: async () => ({
            ok: false,
            message: 'Tests failed with exit code 1: nope',
            result: result({ exitCode: 1, stderr: 'nope' }),
          }),
        })),
      eventsFactory: () => fakeEvents(),
    });

    await expect(queue.enqueue(REQUEST)).rejects.toMatchObject({
      name: 'SandboxJobError',
      message: expect.stringContaining('exit code 1'),
      result: expect.objectContaining({ exitCode: 1, stderr: 'nope' }),
    });
  });

  it('wraps worker crashes and timeouts in a plain error', async () => {
    const queue = new BullMqSandboxQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      queueFactory: () =>
        fakeQueue(async () => ({
          id: 'task-1',
          waitUntilFinished: async () => {
            throw new Error('job stalled more than allowable limit');
          },
        })),
      eventsFactory: () => fakeEvents(),
    });

    await expect(queue.enqueue(REQUEST)).rejects.toThrow(/did not finish: job stalled/);
  });

  it('closes events then queue', async () => {
    const closeEvents = vi.fn(async () => undefined);
    const closeQueue = vi.fn(async () => undefined);
    const events = fakeEvents();
    (events as unknown as { close: () => Promise<void> }).close = closeEvents;
    const queue = new BullMqSandboxQueue({
      redisUrl: 'redis://127.0.0.1:6379',
      queueFactory: () => ({ add: vi.fn(), close: closeQueue }) as unknown as Queue<SandboxJobRequest, SandboxJobOutcome>,
      eventsFactory: () => events,
    });

    await queue.close();

    expect(closeEvents).toHaveBeenCalledOnce();
    expect(closeQueue).toHaveBeenCalledOnce();
  });

  it('passes the parsed connection to both factories', () => {
    let captured: ConnectionOptions | undefined;
    new BullMqSandboxQueue({
      redisUrl: 'redis://cache:6380/2',
      queueFactory: (_name, connection) => {
        captured = connection;
        return { add: vi.fn() } as unknown as Queue<SandboxJobRequest, SandboxJobOutcome>;
      },
      eventsFactory: () => fakeEvents(),
    });

    expect(captured).toMatchObject({ host: 'cache', port: 6380, db: 2 });
  });
});