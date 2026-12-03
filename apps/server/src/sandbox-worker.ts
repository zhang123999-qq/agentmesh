#!/usr/bin/env node
/**
 * Sandbox worker entrypoint — a separate process from the API server.
 *
 *   REDIS_URL=redis://127.0.0.1:6379 SANDBOX_MODE=docker \
 *   DOCKER_HOST=tcp://socket-proxy:2375 \
 *   node apps/server/dist/sandbox-worker.js
 *
 * It only consumes the `agentmesh-sandbox` queue: it never accepts RPC traffic
 * and never touches the SQLite database, so it can be scaled, restarted or
 * killed independently of the API process without disturbing connected agents.
 *
 * Jobs carry the generated files inline; the worker materialises them in its
 * own temp dir, runs the selected executor (container by default), and returns
 * stdout/stderr plus produced files. If the worker dies mid-job, BullMQ marks
 * the job failed (attempts=1, no silent retry) and the adapter reports the
 * failure instead of hanging forever.
 */

import { createExecutor, resolveSandboxMode } from '@agentmesh/adapters';

import { createSandboxWorker, parseRedisConnection } from './sandbox-queue.js';
import { prepareSandboxWorkDir } from './sandbox-workdir.js';

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  on(event: string, listener: () => void): void;
  exit(code?: number): never;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};

function log(message: string): void {
  process.stdout.write(`[sandbox-worker] ${message}\n`);
}

export interface WorkerRuntimeConfig {
  readonly redisUrl: string;
  readonly concurrency: number;
  readonly sandboxMode: 'local' | 'docker';
  readonly queueName: string;
}

/** Pure env parsing so the entrypoint stays testable. */
export function loadWorkerConfig(env: Record<string, string | undefined>): WorkerRuntimeConfig {
  const redisUrl = (env.SANDBOX_QUEUE_URL ?? env.REDIS_URL ?? '').trim();
  if (redisUrl === '') {
    throw new TypeError('REDIS_URL (or SANDBOX_QUEUE_URL) is required to run the sandbox worker');
  }
  // Fail fast on a malformed URL instead of retrying forever inside ioredis.
  parseRedisConnection(redisUrl);

  const rawConcurrency = (env.SANDBOX_CONCURRENCY ?? '2').trim();
  const concurrency = Number(rawConcurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new TypeError(`SANDBOX_CONCURRENCY must be an integer between 1 and 32, received "${rawConcurrency}"`);
  }

  const sandboxMode = resolveSandboxMode(env.SANDBOX_MODE);
  if (sandboxMode !== 'docker') {
    // A worker on another host cannot reach the agent's filesystem, and a
    // host-executing worker is exactly the thing the sandbox exists to avoid.
    log(`WARNING: SANDBOX_MODE=${sandboxMode}; generated code will run directly on this host`);
  }

  return { redisUrl, concurrency, sandboxMode, queueName: 'agentmesh-sandbox' };
}

async function main(): Promise<void> {
  const config = loadWorkerConfig(process.env);
  // When the worker itself runs in a container but the Docker daemon is on the
  // host, the bind-mount source must be a host path. Point SANDBOX_TMP_DIR at a
  // host directory that is also mounted at the same path inside this container.
  const tmpDir = (process.env.SANDBOX_TMP_DIR ?? '').trim();
  if (tmpDir !== '') {
    // Fail here, with a fixable message, rather than EACCES inside the first job.
    const report = await prepareSandboxWorkDir(tmpDir);
    log(
      `workspace root ${report.path} ready` +
        `${report.created ? ' (created)' : ''}${report.relaxed ? ' (permissions relaxed to 1777)' : ''}`,
    );
  }
  const executor = createExecutor({
    mode: config.sandboxMode,
    tmpDir: tmpDir === '' ? undefined : tmpDir,
    allowedCommands: ['npm', 'python', 'python3', 'bash'],
  });
  const handle = createSandboxWorker({
    redisUrl: config.redisUrl,
    concurrency: config.concurrency,
    executor,
    ...(tmpDir === '' ? {} : { workRoot: tmpDir }),
    onLogLine: (taskId, line) => log(`${taskId}: ${line}`),
  });

  log(`consuming ${config.queueName} (mode=${config.sandboxMode}, concurrency=${config.concurrency})`);

  handle.worker.on('failed', (job, error) => {
    log(`job ${job?.id ?? 'unknown'} failed: ${error.message}`);
  });

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    log(`received ${signal}, draining...`);
    await handle.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

// Only auto-start when executed directly (tests import loadWorkerConfig).
if (process.argv[1]?.endsWith('sandbox-worker.js') === true || process.argv[1]?.endsWith('sandbox-worker.ts') === true) {
  main().catch((error: unknown) => {
    process.stderr.write(`[sandbox-worker] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}