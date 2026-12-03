/**
 * Sandbox job contract shared by the producer (agent process) and the consumer
 * (sandbox worker).
 *
 * The job payload carries the generated files **inline** instead of a path.
 * That is the only way the worker can run on a different machine than the
 * agent: a `tmpDir` path would be meaningless there. The price is a size cap
 * (files we generate are small; artifacts are capped separately).
 *
 * Both the in-process queue (demo / `SANDBOX_QUEUE=none`) and the BullMQ-backed
 * queue (production) execute through {@link runSandboxJob}, so local and remote
 * runs behave identically.
 */

import { promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { cleanupTempDir, createTempTaskDir, type ExecutionResult, type Executor } from './executor.js';
import { writeFilesToDir, type FileEntry } from './markdown-parser.js';

/** Per-file artifact ceiling (unchanged from the pre-queue implementation). */
export const MAX_ARTIFACT_FILE_BYTES = 100 * 1024;
/** Total artifact ceiling across the whole workspace. */
export const MAX_ARTIFACT_TOTAL_BYTES = 1024 * 1024;

export interface SandboxJobRequest {
  readonly taskId: string;
  readonly files: readonly FileEntry[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly allowedCommands: readonly string[];
}

export interface SandboxArtifactFile {
  /** Path relative to the job workspace. */
  readonly path: string;
  readonly content: string;
}

export interface SandboxJobResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly killed: boolean;
  /** Files produced inside the workspace, subject to the artifact caps. */
  readonly files: readonly SandboxArtifactFile[];
}

export interface SandboxJobHandlers {
  /** Streamed log lines (already throttled by the executor). */
  readonly onLogLine?: (line: string) => void;
}

export interface SandboxJobRunOptions {
  /**
   * Root under which the per-task workspace is created. Must be the path the
   * Docker daemon can resolve (inside the worker it is the bind-mounted
   * workspace root); defaults to `os.tmpdir()`.
   */
  readonly baseDir?: string;
}

/**
 * Producer-side queue contract. Implementations: {@link InMemorySandboxQueue}
 * (same process) and the BullMQ-backed queue in `apps/server`.
 */
export interface SandboxJobQueue {
  enqueue(request: SandboxJobRequest, handlers?: SandboxJobHandlers): Promise<SandboxJobResult>;
  close?(): Promise<void>;
}

/** Failure that still carries the executor result, so callers can report logs. */
export class SandboxJobError extends Error {
  readonly result: SandboxJobResult;

  constructor(message: string, result: SandboxJobResult) {
    super(message);
    this.name = 'SandboxJobError';
    this.result = result;
  }
}

function toResult(execution: ExecutionResult, files: readonly SandboxArtifactFile[]): SandboxJobResult {
  return {
    exitCode: execution.exitCode,
    stdout: execution.stdout,
    stderr: execution.stderr,
    timedOut: execution.timedOut,
    killed: execution.killed,
    files,
  };
}

/** Read produced files with the same caps the adapter always applied. */
export async function collectWorkspaceFiles(root: string): Promise<readonly SandboxArtifactFile[]> {
  const collected: SandboxArtifactFile[] = [];
  let totalBytes = 0;

  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const stats = await fs.stat(fullPath);
      if (stats.size > MAX_ARTIFACT_FILE_BYTES) continue;

      const content = await fs.readFile(fullPath, 'utf8');
      const size = Buffer.byteLength(content, 'utf8');
      if (totalBytes + size > MAX_ARTIFACT_TOTAL_BYTES) continue;

      totalBytes += size;
      collected.push({ path: relative(root, fullPath).split(sep).join('/'), content });
    }
  };

  await walk(root);
  return collected;
}

/**
 * Materialise the job, run the executor, collect produced files, always clean up.
 * Throws {@link SandboxJobError} on timeout / non-zero exit so the caller can
 * report `task.fail` with the real stdout/stderr instead of a bare message.
 */
export async function runSandboxJob(
  executor: Executor,
  request: SandboxJobRequest,
  handlers: SandboxJobHandlers = {},
  options: SandboxJobRunOptions = {},
): Promise<SandboxJobResult> {
  // In docker mode the daemon resolves this path on the *host*, so the worker
  // must materialise the job inside the directory it bind-mounts (`/work`),
  // never in its own private /tmp.
  const tmpDir = await createTempTaskDir(request.taskId, options.baseDir);
  try {
    await writeFilesToDir(request.files, tmpDir);

    const execution = await executor.execute(tmpDir, '', [], {
      timeoutMs: request.timeoutMs,
      maxOutputBytes: request.maxOutputBytes,
      allowedCommands: request.allowedCommands,
      onLogLine: handlers.onLogLine,
    });

    if (execution.timedOut) {
      throw new SandboxJobError(
        `Test execution timed out after ${request.timeoutMs}ms`,
        toResult(execution, []),
      );
    }
    if (execution.exitCode !== 0) {
      throw new SandboxJobError(
        `Tests failed with exit code ${execution.exitCode}: ${execution.stderr || execution.stdout}`,
        toResult(execution, []),
      );
    }

    return toResult(execution, await collectWorkspaceFiles(tmpDir));
  } finally {
    await cleanupTempDir(tmpDir);
  }
}

/**
 * Runs jobs in the current process. Used when no remote queue is configured and
 * by unit tests; keeps the pre-queue behaviour byte-for-byte.
 */
export class InMemorySandboxQueue implements SandboxJobQueue {
  readonly #executor: Executor;

  constructor(executor: Executor) {
    this.#executor = executor;
  }

  enqueue(request: SandboxJobRequest, handlers: SandboxJobHandlers = {}): Promise<SandboxJobResult> {
    return runSandboxJob(this.#executor, request, handlers);
  }
}