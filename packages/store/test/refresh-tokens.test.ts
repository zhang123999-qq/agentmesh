import { describe, expect, it } from 'vitest';

import { createRepositories, openDatabase, openStore, runMigrations } from '../src/index.js';
import { CURRENT_SCHEMA_VERSION } from '../src/migrations.js';

const HOUR = 60 * 60;
const DAY_MS = 24 * HOUR * 1000;

function repo() {
  const { db, repos } = openStore(':memory:');
  return { db, dao: repos.refreshTokens };
}

describe('migrations', () => {
  it('reaches v16 with the refresh_tokens table and the token watermark', () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    expect(CURRENT_SCHEMA_VERSION).toBe(16);
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='refresh_tokens'")
      .get() as { name: string } | undefined;
    expect(row?.name).toBe('refresh_tokens');
    const repos = createRepositories(db);
    expect(repos.refreshTokens).toBeDefined();
  });
});

describe('RefreshTokensDao', () => {
  it('rotates exactly once: the second attempt on the same hash fails', () => {
    const { dao } = repo();
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    dao.create({ tokenHash: 'h1', agentId: 'agt_1', expiresAt: now / 1000 + 30 * 24 * HOUR, createdAt: now });

    expect(
      dao.rotate('h1', { tokenHash: 'h2', agentId: 'agt_1', expiresAt: now / 1000 + 30 * 24 * HOUR }, now),
    ).toBe(true);
    expect(
      dao.rotate('h1', { tokenHash: 'h3', agentId: 'agt_1', expiresAt: now / 1000 + 30 * 24 * HOUR }, now),
    ).toBe(false);

    expect(dao.findByHash('h1')?.rotatedAt).toBe(now);
    expect(dao.findByHash('h2')?.rotatedAt).toBeNull();
    expect(dao.findByHash('h3')).toBeUndefined();
  });

  it('refuses to rotate revoked or expired rows', () => {
    const { dao } = repo();
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    dao.create({ tokenHash: 'revoked', agentId: 'agt_1', expiresAt: now / 1000 + HOUR, createdAt: now });
    dao.revokeAllForAgent('agt_1', now);
    expect(
      dao.rotate('revoked', { tokenHash: 'x', agentId: 'agt_1', expiresAt: now / 1000 + HOUR }, now),
    ).toBe(false);

    dao.create({ tokenHash: 'old', agentId: 'agt_2', expiresAt: now / 1000 - 1, createdAt: now - DAY_MS });
    expect(
      dao.rotate('old', { tokenHash: 'y', agentId: 'agt_2', expiresAt: now / 1000 + HOUR }, now),
    ).toBe(false);
  });

  it('counts live rows in seconds and prunes expired ones', () => {
    const { dao } = repo();
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    const future = now / 1000 + HOUR;
    dao.create({ tokenHash: 'a', agentId: 'agt_1', expiresAt: future, createdAt: now });
    dao.create({ tokenHash: 'b', agentId: 'agt_1', expiresAt: future, createdAt: now });
    dao.create({ tokenHash: 'c', agentId: 'agt_1', expiresAt: now / 1000 - 1, createdAt: now - DAY_MS });

    expect(dao.countActive('agt_1', now)).toBe(2);
    expect(dao.pruneExpired(now)).toBe(1);
    expect(dao.findByHash('c')).toBeUndefined();
    expect(dao.countActive('agt_1', now)).toBe(2);
  });

  it('revokes only live rows and is idempotent', () => {
    const { dao } = repo();
    const now = Date.UTC(2026, 11, 4, 12, 0, 0);
    dao.create({ tokenHash: 'a', agentId: 'agt_1', expiresAt: now / 1000 + HOUR, createdAt: now });
    expect(dao.revokeAllForAgent('agt_1', now)).toBe(1);
    expect(dao.revokeAllForAgent('agt_1', now)).toBe(0);
    expect(dao.countActive('agt_1', now)).toBe(0);
  });

  it('defaults every optional argument to the current time and tenant', () => {
    const { dao } = repo();
    // No createdAt / workspaceId: both fall back to "now" and 'default'.
    const created = dao.create({ tokenHash: 'live', agentId: 'agt_9', expiresAt: Date.now() / 1000 + HOUR });
    expect(created.workspaceId).toBe('default');
    expect(Math.abs(created.createdAt - Date.now())).toBeLessThan(5_000);

    // No explicit `at`: the DAO clock is used, so these must agree with reality.
    expect(dao.countActive('agt_9')).toBe(1);
    expect(dao.rotate('live', { tokenHash: 'next', agentId: 'agt_9', expiresAt: Date.now() / 1000 + HOUR })).toBe(true);
    expect(dao.countActive('agt_9')).toBe(1);
    // Both rows carry no revoked_at (the rotated parent included), so both are
    // stamped — revocation is about the account, not about spendability.
    expect(dao.revokeAllForAgent('agt_9')).toBe(2);
    expect(dao.countActive('agt_9')).toBe(0);

    // An already-expired row is pruned by the default clock.
    dao.create({ tokenHash: 'stale', agentId: 'agt_9', expiresAt: Date.now() / 1000 - 10 });
    expect(dao.pruneExpired()).toBe(1);
    expect(dao.findByHash('stale')).toBeUndefined();
  });
});