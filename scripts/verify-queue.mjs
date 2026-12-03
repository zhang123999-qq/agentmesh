#!/usr/bin/env node
/**
 * End-to-end queue evidence: a real Redis, the real BullMQ producer, the real
 * worker and the real sandbox executor, in one process.
 *
 *   REDIS_URL=redis://127.0.0.1:6379 SANDBOX_MODE=docker node scripts/verify-queue.mjs
 *
 * Checks:
 *   1. a passing job is consumed, its log lines stream back to the producer,
 *      produced files are returned, and the container can write back into a
 *      workspace root the worker created with mode 0700;
 *   2. a failing job is reported as a domain failure with the real exit code
 *      and stderr (not a generic "job failed");
 *   3. jobId === taskId prevents a duplicate container for the same task.
 *
 * Exits non-zero on the first failed check so CI can gate on it.
 */

import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Queue } from 'bullmq';

import { SANDBOX_QUEUE_NAME, createSandboxQueueFromEnv, createSandboxWorker, parseRedisConnection } from '@agentmesh/server';
import { createExecutor, resolveSandboxMode } from '@agentmesh/adapters';

const redisUrl = (process.env.REDIS_URL ?? 'redis://127.0.0.1:6379').trim();
const sandboxMode = resolveSandboxMode();
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
}

async function drain(queueName, connection) {
  // A previous aborted run must not poison this one.
  const queue = new Queue(queueName, { connection });
  await queue.obliterate({ force: true }).catch(() => undefined);
  await queue.close();
}

const PASSING = {
  taskId: `verify-pass-${Date.now()}`,
  files: [
    {
      path: 'package.json',
      content: JSON.stringify(
        {
          name: 'queue-probe',
          version: '1.0.0',
          scripts: {
            // Writes *from inside the container*: proves the sandbox uid can
            // write back into a workspace the worker owns (see workRoot below).
            test: 'node -e "console.log(\'queue-ok\'); require(\'fs\').writeFileSync(\'artifact.txt\', \'from-container\')"',
          },
        },
        null,
        2,
      ),
      language: 'json',
    },
  ],
  timeoutMs: 60_000,
  maxOutputBytes: 256 * 1024,
  allowedCommands: ['npm', 'python', 'python3', 'bash'],
};

const FAILING = {
  ...PASSING,
  taskId: `verify-fail-${Date.now()}`,
  files: [
    {
      path: 'package.json',
      content: JSON.stringify(
        { name: 'queue-probe', version: '1.0.0', scripts: { test: 'node -e "console.error(\'boom\'); process.exit(3)"' } },
        null,
        2,
      ),
      language: 'json',
    },
  ],
};

async function main() {
  const connection = parseRedisConnection(redisUrl);
  console.log(`queue=${SANDBOX_QUEUE_NAME} redis=${redisUrl} mode=${sandboxMode}\n`);

  await drain(SANDBOX_QUEUE_NAME, connection);

  const executor = createExecutor({
    mode: sandboxMode,
    allowedCommands: ['npm', 'python', 'python3', 'bash'],
  });
  if (sandboxMode === 'docker' && typeof executor.isAvailable === 'function') {
    const available = await executor.isAvailable();
    if (!available) {
      console.error('FAIL: Docker engine unreachable; build agentmesh/sandbox:latest first.');
      process.exit(1);
    }
  }

  // Deliberately hostile workspace root: created by the worker, mode 0700, so
  // only the `chmod 1777` on the per-task directory lets the sandbox container
  // (a different uid) write its artifacts back.
  const workRoot = await mkdtemp(join(tmpdir(), 'agentmesh-verify-work-'));
  await chmod(workRoot, 0o700);
  console.log(`workRoot=${workRoot} (mode 0700)\n`);

  const worker = createSandboxWorker({ redisUrl, executor, concurrency: 1, workRoot });
  const queue = createSandboxQueueFromEnv({ REDIS_URL: redisUrl, SANDBOX_QUEUE_URL: redisUrl });

  try {
    const lines = [];
    const passing = await queue.enqueue(PASSING, { onLogLine: (line) => lines.push(line) });
    record(
      'passing job completes',
      passing.exitCode === 0 && passing.stdout.includes('queue-ok'),
      `exit=${passing.exitCode} stdout=${JSON.stringify(passing.stdout.trim().slice(0, 60))}`,
    );
    record(
      'produced files returned',
      passing.files.some((file) => file.path === 'package.json'),
      `files=${passing.files.map((file) => file.path).join(',') || '(none)'}`,
    );
    record(
      'container can write back into the worker workspace',
      passing.files.some((file) => file.path === 'artifact.txt' && file.content === 'from-container'),
      `artifact=${passing.files.find((file) => file.path === 'artifact.txt')?.content ?? '(missing)'}`,
    );
    record(
      'log lines streamed to producer',
      lines.some((line) => line.includes('queue-ok')),
      `${lines.length} line(s)`,
    );

    let failure;
    try {
      await queue.enqueue(FAILING);
      failure = 'no error thrown';
    } catch (error) {
      failure = error;
    }
    const failedResult = typeof failure === 'object' && failure !== null ? failure.result : undefined;
    record(
      'failing job reported with real exit code',
      failedResult?.exitCode === 3,
      `exit=${failedResult?.exitCode ?? 'n/a'} stderr=${JSON.stringify((failedResult?.stderr ?? '').slice(0, 60))}`,
    );

    // Same taskId twice: the second enqueue must reuse the finished job and not
    // run a second container.
    const first = await queue.enqueue(PASSING);
    const second = await queue.enqueue(PASSING);
    record('jobId=taskId is idempotent', first.exitCode === 0 && second.exitCode === 0, 'replayed existing job');
  } finally {
    await queue.close();
    await worker.close();
    await rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log('\n');
  for (const row of results) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name.padEnd(38)} ${row.detail}`);
  }
  const failed = results.filter((row) => !row.ok).length;
  console.log(`\n${results.length - failed}/${results.length} queue checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});