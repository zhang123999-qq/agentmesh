/**
 * BullMQ-backed sandbox queue: producer side (server / agent process) plus the
 * worker factory (separate process, see `sandbox-worker.ts`).
 *
 * Why a queue at all: a container run takes up to `SANDBOX_TIMEOUT_MS`, and
 * holding the agent's request/WS loop open for that long couples unrelated
 * work to a single slow task. Enqueueing lets the worker pool absorb it and
 * lets the adapter resume later (task state already survives reconnects via
 * `resume`, so closing the browser does not lose the task).
 *
 * Contract notes:
 * - `jobId = taskId`, so a retried award cannot start two containers for the
 *   same task — BullMQ returns the existing job instead of adding a duplicate.
 * - The payload carries the generated files inline; the worker never needs the
 *   agent's filesystem (`tmpDir` would not exist on another host).
 * - Domain failures (tests failed, timeout) travel **inside** the job's return
 *   value as `{ ok: false, message, result }`, so the adapter can still report
 *   stdout/stderr to `task.fail`. A BullMQ job in the `failed` state means the
 *   worker itself crashed or the job was lost — retry/park it there.
 */

import { Worker, Queue, QueueEvents, type ConnectionOptions, type JobsOptions } from 'bullmq';

import {
  createExecutor,
  resolveSandboxMode,
  runSandboxJob,
  SandboxJobError,
  type Executor,
  type SandboxJobHandlers,
  type SandboxJobQueue,
  type SandboxJobRequest,
  type SandboxJobResult,
  type SandboxJobRunOptions,
} from '@agentmesh/adapters';

export const SANDBOX_QUEUE_NAME = 'agentmesh-sandbox';
export const SANDBOX_JOB_NAME = 'run';
/** Extra slack on top of the in-container timeout before the producer gives up. */
export const DEFAULT_QUEUE_WAIT_SLACK_MS = 60_000;

/** What the worker returns; never throws for a domain failure. */
export type SandboxJobOutcome =
  | { readonly ok: true; readonly result: SandboxJobResult }
  | { readonly ok: false; readonly message: string; readonly result: SandboxJobResult };

export interface SandboxWorkerOptions {
  readonly redisUrl: string;
  readonly concurrency?: number;
  /** Defaults to `createExecutor()` driven by `SANDBOX_MODE`. */
  readonly executor?: Executor;
  readonly onLogLine?: (taskId: string, line: string) => void;
  /**
   * Workspace root the job directory is created in. Set it to `SANDBOX_TMP_DIR`
   * when docker mode is on: the daemon resolves the path on the host, so the
   * worker must write where it has a shared mount, not into its own /tmp.
   */
  readonly workRoot?: string;
}

/**
 * Parse a Redis URL into BullMQ/ioredis connection options.
 * Only plain and TLS Redis are accepted; anything else is a config error, not
 * a silent fallback to localhost.
 */
export function parseRedisConnection(redisUrl: string): ConnectionOptions {
  let url: URL;
  try {
    url = new URL(redisUrl);
  } catch {
    throw new TypeError(`Invalid REDIS_URL "${redisUrl}"`);
  }

  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new TypeError(`Unsupported REDIS_URL protocol "${url.protocol}". Use redis:// or rediss://`);
  }

  // `new URL()` already rejects ports outside 1-65535, so only the default
  // fallback and the db index need validation here.
  const port = url.port === '' ? 6379 : Number(url.port);

  const dbPath = url.pathname.replace(/^\//, '');
  const db = dbPath === '' ? 0 : Number(dbPath);
  if (!Number.isInteger(db) || db < 0) {
    throw new TypeError(`Invalid database index in REDIS_URL "${redisUrl}"`);
  }

  const connection: ConnectionOptions = {
    host: url.hostname === '' ? '127.0.0.1' : url.hostname,
    port,
    db,
  };
  const password = decodeURIComponent(url.password);
  if (url.username !== '') connection.username = decodeURIComponent(url.username);
  if (password !== '') connection.password = password;
  if (url.protocol === 'rediss:') connection.tls = {};
  return connection;
}

/** Job options; exported so tests can assert the idempotency guarantees. */
export function sandboxJobOptions(taskId: string): JobsOptions {
  return {
    jobId: taskId,
    attempts: 1,
    removeOnComplete: { age: 3_600, count: 1_000 },
    removeOnFail: { age: 86_400 },
  };
}

/**
 * Run one job. Shared by the in-process queue and the BullMQ worker so both
 * paths execute exactly the same code.
 */
export async function handleSandboxJob(
  request: SandboxJobRequest,
  executor: Executor,
  handlers: SandboxJobHandlers = {},
  runOptions: SandboxJobRunOptions = {},
): Promise<SandboxJobOutcome> {
  try {
    return { ok: true, result: await runSandboxJob(executor, request, handlers, runOptions) };
  } catch (error) {
    if (error instanceof SandboxJobError) {
      return { ok: false, message: error.message, result: error.result };
    }
    throw error;
  }
}

export interface SandboxWorkerHandle {
  readonly worker: Worker<SandboxJobRequest, SandboxJobOutcome>;
  close(): Promise<void>;
}

/** Create (but do not start logging) the BullMQ worker. */
export function createSandboxWorker(options: SandboxWorkerOptions): SandboxWorkerHandle {
  const executor = options.executor ?? createExecutor({ mode: resolveSandboxMode() });
  const worker = new Worker<SandboxJobRequest, SandboxJobOutcome>(
    SANDBOX_QUEUE_NAME,
    async (job) => {
      const request = job.data;
      return handleSandboxJob(
        request,
        executor,
        {
          onLogLine: (line) => {
            // Progress is best effort: a dropped update must never fail the job.
            void job.updateProgress({ line }).catch(() => undefined);
            options.onLogLine?.(request.taskId, line);
          },
        },
        options.workRoot === undefined ? {} : { baseDir: options.workRoot },
      );
    },
    {
      connection: parseRedisConnection(options.redisUrl),
      concurrency: options.concurrency ?? 2,
    },
  );
  return {
    worker,
    close: async () => {
      await worker.close();
    },
  };
}

export interface SandboxQueueOptions {
  readonly redisUrl: string;
  /** Producer wait ceiling; defaults to the request timeout plus slack. */
  readonly waitTimeoutMs?: number;
  /** Test seams. Production uses the real BullMQ classes. */
  readonly queueFactory?: (name: string, connection: ConnectionOptions) => Queue<SandboxJobRequest, SandboxJobOutcome>;
  readonly eventsFactory?: (name: string, connection: ConnectionOptions) => QueueEvents;
}

/**
 * Producer used by `SandboxedOpenAIAdapter` (`config.queue`).
 * `enqueue()` resolves with the worker's result, rejects on timeout or worker
 * crash, and re-throws domain failures as {@link SandboxJobError} so the
 * adapter's `task.fail` payload keeps stdout/stderr.
 */
export class BullMqSandboxQueue implements SandboxJobQueue {
  readonly #queue: Queue<SandboxJobRequest, SandboxJobOutcome>;
  readonly #events: QueueEvents;
  readonly #waitTimeoutMs: number | undefined;

  constructor(options: SandboxQueueOptions) {
    const connection = parseRedisConnection(options.redisUrl);
    this.#queue = options.queueFactory
      ? options.queueFactory(SANDBOX_QUEUE_NAME, connection)
      : new Queue<SandboxJobRequest, SandboxJobOutcome>(SANDBOX_QUEUE_NAME, { connection });
    this.#events = options.eventsFactory
      ? options.eventsFactory(SANDBOX_QUEUE_NAME, connection)
      : new QueueEvents(SANDBOX_QUEUE_NAME, { connection });
    this.#waitTimeoutMs = options.waitTimeoutMs;
  }

  async enqueue(request: SandboxJobRequest, handlers: SandboxJobHandlers = {}): Promise<SandboxJobResult> {
    const job = await this.#queue.add(SANDBOX_JOB_NAME, request, sandboxJobOptions(request.taskId));

    const onProgress = ({ jobId, data }: { jobId: string; data: unknown }): void => {
      if (jobId !== request.taskId) return;
      const line = (data as { line?: unknown } | undefined)?.line;
      if (typeof line === 'string') handlers.onLogLine?.(line);
    };
    this.#events.on('progress', onProgress);

    const waitMs = this.#waitTimeoutMs ?? request.timeoutMs + DEFAULT_QUEUE_WAIT_SLACK_MS;
    try {
      const outcome = await job.waitUntilFinished(this.#events, waitMs);
      if (!outcome.ok) throw new SandboxJobError(outcome.message, outcome.result);
      return outcome.result;
    } catch (error) {
      if (error instanceof SandboxJobError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Sandbox job ${request.taskId} did not finish: ${reason}`, { cause: error });
    } finally {
      this.#events.off('progress', onProgress);
    }
  }

  async close(): Promise<void> {
    await this.#events.close();
    await this.#queue.close();
  }
}

/** Read the queue configuration from the environment; `undefined` = in-process. */
export function resolveSandboxQueueUrl(env: Record<string, string | undefined>): string | undefined {
  const value = env.SANDBOX_QUEUE_URL ?? env.REDIS_URL;
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'none') return undefined;
  return trimmed;
}

export function createSandboxQueueFromEnv(env: Record<string, string | undefined>): BullMqSandboxQueue | undefined {
  const redisUrl = resolveSandboxQueueUrl(env);
  if (redisUrl === undefined) return undefined;
  return new BullMqSandboxQueue({ redisUrl });
}