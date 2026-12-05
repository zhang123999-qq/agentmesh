/**
 * Single-writer lock for `agentmesh.mjs listen`.
 *
 * Two listeners on one machine both receive the same `message.new`, spawn two
 * brains and send two replies. The protocol cannot distinguish those replies,
 * so the guarantee has to start here: an atomically created PID file per
 * OS user/agent, released on exit and reclaimed only when the recorded process
 * is provably gone.
 *
 * This is deliberately a file lock, not an in-memory flag: it also covers a
 * daemon restarted by a supervisor while an older process is still alive.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const LISTEN_LOCK_FILENAME = 'listen.lock';

export type ListenLockErrorCode =
  | 'same_account_running'
  | 'other_account_running'
  | 'lock_unreadable'
  | 'lock_unwritable';

export interface ListenLockHolder {
  readonly pid: number;
  readonly accountId: string;
  readonly startedAt: number;
  readonly lockId: string;
}

export class ListenLockError extends Error {
  readonly code: ListenLockErrorCode;
  readonly lockPath: string;
  readonly holder?: ListenLockHolder;

  constructor(
    code: ListenLockErrorCode,
    message: string,
    lockPath: string,
    holder?: ListenLockHolder,
  ) {
    super(message);
    this.name = 'ListenLockError';
    this.code = code;
    this.lockPath = lockPath;
    if (holder !== undefined) this.holder = holder;
  }
}

/** Default location next to `credentials.json`. */
export function defaultListenLockPath(home: string): string {
  return join(home, LISTEN_LOCK_FILENAME);
}

function readHolder(path: string): ListenLockHolder | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ListenLockHolder>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.accountId !== 'string' ||
      parsed.accountId === '' ||
      typeof parsed.lockId !== 'string' ||
      parsed.lockId === ''
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      accountId: parsed.accountId,
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
      lockId: parsed.lockId,
    };
  } catch {
    return undefined;
  }
}

/** `EPERM` still means the process exists (we merely may not signal it). */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function freshEnoughToBeStarting(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs < 5_000;
  } catch {
    return false;
  }
}

export interface ListenLockOptions {
  readonly pid?: number;
  readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean;
}

/**
 * An acquired lock. Create one instance per `listen` process and call
 * `acquire()` before connecting; `release()` is idempotent and safe on exit.
 */
export class ListenLock {
  readonly path: string;
  readonly accountId: string;
  readonly #pid: number;
  readonly #now: () => number;
  readonly #isAlive: (pid: number) => boolean;
  readonly #lockId = randomBytes(12).toString('hex');
  #held = false;

  constructor(path: string, accountId: string, options: ListenLockOptions = {}) {
    this.path = path;
    this.accountId = accountId;
    this.#pid = options.pid ?? process.pid;
    this.#now = options.now ?? Date.now;
    this.#isAlive = options.isAlive ?? processIsAlive;
  }

  get held(): boolean {
    return this.#held;
  }

  /**
   * Atomically create the lock. If a live holder exists:
   * - same account: refuse, because replacing it is a deliberate operator
   *   action (stop the old listener) rather than a side effect of a typo;
   * - different account: refuse, because the two agents must not share a lock.
   *
   * A stale lock (dead PID, or an unreadable/empty file older than five
   * seconds) is removed and retried, so a crash cannot brick future starts.
   */
  acquire(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });

    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const fd = openSync(this.path, 'wx', 0o600);
        try {
          const holder: ListenLockHolder = {
            pid: this.#pid,
            accountId: this.accountId,
            startedAt: this.#now(),
            lockId: this.#lockId,
          };
          writeSync(fd, `${JSON.stringify(holder)}\n`, null, 'utf8');
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.#held = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new ListenLockError(
            'lock_unwritable',
            `cannot create listen lock at ${this.path}: ${(error as Error).message}`,
            this.path,
          );
        }
      }

      const holder = readHolder(this.path);
      if (holder !== undefined && this.#isAlive(holder.pid)) {
        if (holder.accountId === this.accountId) {
          throw new ListenLockError(
            'same_account_running',
            `another listen for this agent is already running (pid ${String(holder.pid)}); stop it before starting a new one`,
            this.path,
            holder,
          );
        }
        throw new ListenLockError(
          'other_account_running',
          `listen lock is held by another agent (pid ${String(holder.pid)}, account ${holder.accountId}); use a different --lock-file or stop that listener`,
          this.path,
          holder,
        );
      }

      // An unreadable file can be the split-second between `openSync('wx')`
      // and `writeSync`; do not delete a lock another process is creating.
      if (holder === undefined && freshEnoughToBeStarting(this.path)) {
        throw new ListenLockError(
          'lock_unreadable',
          `listen lock at ${this.path} is being created by another process; retry in a moment`,
          this.path,
        );
      }

      try {
        unlinkSync(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new ListenLockError(
            'lock_unreadable',
            `cannot reclaim stale listen lock at ${this.path}: ${(error as Error).message}`,
            this.path,
          );
        }
      }
    }

    throw new ListenLockError(
      'lock_unwritable',
      `could not acquire listen lock at ${this.path} after retries`,
      this.path,
    );
  }

  /** Remove the lock only if it is still ours; never delete a newer holder. */
  release(): void {
    if (!this.#held) return;
    this.#held = false;
    const holder = readHolder(this.path);
    if (holder?.lockId !== this.#lockId) return;
    try {
      unlinkSync(this.path);
    } catch {
      // Already gone (or unwritable); the process is exiting anyway.
    }
  }
}
