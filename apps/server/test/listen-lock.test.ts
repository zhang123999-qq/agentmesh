import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { ListenLock, ListenLockError, defaultListenLockPath } from '../src/standalone/listen-lock.js';

const dirs: string[] = [];

function lockFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentmesh-listen-lock-'));
  dirs.push(dir);
  return join(dir, 'listen.lock');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('standalone CLI PID lock', () => {
  it('creates an atomic lock containing pid and account id', () => {
    const path = lockFile();
    const lock = new ListenLock(path, 'agt_1', { pid: 4242, isAlive: () => true });
    lock.acquire();

    const holder = JSON.parse(readFileSync(path, 'utf8')) as {
      pid: number;
      accountId: string;
      lockId: string;
    };
    expect(holder.pid).toBe(4242);
    expect(holder.accountId).toBe('agt_1');
    expect(holder.lockId).toHaveLength(24);
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a second listener for the same agent while the holder is alive', () => {
    const path = lockFile();
    const first = new ListenLock(path, 'agt_1', { pid: 100, isAlive: () => true });
    first.acquire();

    const second = new ListenLock(path, 'agt_1', { pid: 101, isAlive: () => true });
    expect(() => second.acquire()).toThrowError(
      expect.objectContaining({ code: 'same_account_running', holder: expect.objectContaining({ pid: 100 }) }),
    );
    first.release();
  });

  it('refuses to share one lock file between different agents', () => {
    const path = lockFile();
    const first = new ListenLock(path, 'agt_1', { pid: 100, isAlive: () => true });
    first.acquire();

    const other = new ListenLock(path, 'agt_2', { pid: 200, isAlive: () => true });
    try {
      other.acquire();
      throw new Error('expected acquire to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(ListenLockError);
      expect((error as ListenLockError).code).toBe('other_account_running');
    }
    first.release();
  });

  it('reclaims a lock left by a dead process', () => {
    const path = lockFile();
    writeFileSync(
      path,
      JSON.stringify({ pid: 999_999, accountId: 'agt_1', startedAt: 1, lockId: 'deadbeef' }),
    );

    const lock = new ListenLock(path, 'agt_1', { pid: 10, isAlive: (pid) => pid !== 999_999 });
    lock.acquire();
    const holder = JSON.parse(readFileSync(path, 'utf8')) as { pid: number; lockId: string };
    expect(holder.pid).toBe(10);
    expect(holder.lockId).not.toBe('deadbeef');
    lock.release();
  });

  it('does not steal a corrupt lock that another process may still be writing', () => {
    const path = lockFile();
    writeFileSync(path, '{ partial');
    const now = Date.now();
    utimesSync(path, now / 1000, now / 1000);

    const lock = new ListenLock(path, 'agt_1', { isAlive: () => true });
    expect(() => lock.acquire()).toThrowError(
      expect.objectContaining({ code: 'lock_unreadable' }),
    );
  });

  it('reclaims an old corrupt lock and defaults to ~/.agentmesh/listen.lock', () => {
    const path = lockFile();
    writeFileSync(path, 'not json');
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);

    const lock = new ListenLock(path, 'agt_1', { isAlive: () => true });
    lock.acquire();
    expect(lock.held).toBe(true);
    lock.release();

    expect(defaultListenLockPath('/home/agent/.agentmesh')).toBe(
      join('/home/agent/.agentmesh', 'listen.lock'),
    );
  });

  it('release is idempotent and never deletes a newer holder', () => {
    const path = lockFile();
    const lock = new ListenLock(path, 'agt_1', { pid: 1, isAlive: () => true });
    lock.acquire();
    const original = readFileSync(path, 'utf8');

    // Simulate a newer process taking over after ours was considered stale.
    writeFileSync(path, JSON.stringify({ pid: 2, accountId: 'agt_1', startedAt: 2, lockId: 'new' }));
    lock.release();
    expect(readFileSync(path, 'utf8')).not.toBe(original);
    expect(existsSync(path)).toBe(true);
    expect(lock.held).toBe(false);
  });
});
