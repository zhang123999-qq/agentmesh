/**
 * Workspace-root preparation for the sandbox worker.
 *
 * Why this exists: in docker mode the workspace directory is bind-mounted into
 * the sandbox container, which runs as a *different* uid (1000) than the worker
 * (10001). Docker creates a missing bind source as `root:root 0755`, so without
 * an explicit step the worker starts fine and then every job fails with EACCES
 * deep inside a job — the worst possible failure mode to debug.
 *
 * So the worker checks (and, when it can, repairs) the directory at startup and
 * fails fast with an actionable message instead.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

/** Mode shared with the sandbox images: writable by any uid, sticky. */
export const WORK_DIR_MODE = 0o1777;
const PROBE_FILE = '.agentmesh-write-probe';

export interface SandboxWorkDirOptions {
  /** Test seam: replace the write probe. */
  readonly probe?: (dir: string) => Promise<void>;
  /** Test seam: replace the permission repair. */
  readonly relax?: (dir: string) => Promise<void>;
}

export interface SandboxWorkDirReport {
  readonly path: string;
  /** The directory did not exist and was created by this call. */
  readonly created: boolean;
  /** The directory was not writable and had its mode relaxed to 1777. */
  readonly relaxed: boolean;
}

async function defaultProbe(dir: string): Promise<void> {
  const probe = join(dir, PROBE_FILE);
  await fs.writeFile(probe, 'ok', 'utf8');
  await fs.rm(probe, { force: true });
}

/**
 * Ensure `dir` exists, is a directory, and is writable by the sandbox uid.
 * Throws with a deploy-actionable message when it cannot be made usable.
 */
export async function prepareSandboxWorkDir(
  dir: string,
  options: SandboxWorkDirOptions = {},
): Promise<SandboxWorkDirReport> {
  const probe = options.probe ?? defaultProbe;
  const relax = options.relax ?? ((target: string) => fs.chmod(target, WORK_DIR_MODE));

  const existed = await fs.stat(dir).then(
    (stats) => {
      if (!stats.isDirectory()) {
        throw new TypeError(`Sandbox work dir ${dir} exists but is not a directory`);
      }
      return true;
    },
    () => false,
  );
  if (!existed) await fs.mkdir(dir, { recursive: true });

  try {
    await probe(dir);
    return { path: dir, created: !existed, relaxed: false };
  } catch {
    // Fall through: the worker may be root (entrypoint) or the dir may have
    // been created by Docker as root before this process started.
  }

  try {
    await relax(dir);
    await probe(dir);
    return { path: dir, created: !existed, relaxed: true };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Sandbox work dir ${dir} is not writable by this process (${detail}). ` +
        'It must be writable by the worker uid and by the sandbox uid (1000). ' +
        'Run the container through docker/entrypoint.sh, which prepares SANDBOX_TMP_DIR as root, ' +
        'or pre-create the host directory with: mkdir -p <dir> && chmod 1777 <dir>',
      { cause: error },
    );
  }
}