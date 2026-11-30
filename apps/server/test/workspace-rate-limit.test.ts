/**
 * Per-workspace RPC rate limiter (M3).
 *
 * Ensures a single workspace cannot exhaust server resources with a burst
 * of RPCs. Uses a TokenBucket per workspaceId with LRU eviction.
 * Platform admin (role === 'admin') is exempt.
 */

import { describe, expect, it } from 'vitest';

import { WorkspaceRateLimiter } from '../src/auth/workspace-rate-limit.js';

describe('Workspace Rate Limiter (M3)', () => {
  it('allows requests within the burst limit', async () => {
    const limiter = new WorkspaceRateLimiter(10, 5);
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    }
    // 6th request should be rejected
    const sixth = limiter.tryConsume('ws-1');
    expect(sixth.allowed).toBe(false);
    expect(sixth.retryAfterMs).toBeGreaterThan(0);
  });

  it('refills tokens over time', async () => {
    const limiter = new WorkspaceRateLimiter(10, 5);
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    }
    // Wait for one token to refill (100ms at 10/sec)
    await new Promise((resolve) => setTimeout(resolve, 110));
    expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
  });

  it('different workspaces are isolated', async () => {
    const limiter = new WorkspaceRateLimiter(10, 2);
    // ws-1 uses its burst
    expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-1').allowed).toBe(false);
    // ws-2 has its own bucket
    expect(limiter.tryConsume('ws-2')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-2')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-2').allowed).toBe(false);
  });

  it('check does not consume tokens', () => {
    const limiter = new WorkspaceRateLimiter(10, 2);
    expect(limiter.check('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.check('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    // Two checks consumed nothing; actual consume still works twice
    expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-1')).toEqual({ allowed: true, retryAfterMs: 0 });
    expect(limiter.tryConsume('ws-1').allowed).toBe(false);
  });

  it('evicts oldest buckets when maxEntries is reached', () => {
    const limiter = new WorkspaceRateLimiter(10, 5, 3);
    for (let i = 0; i < 5; i += 1) {
      limiter.tryConsume(`ws-${i}`);
    }
    // The map size should be bounded by maxEntries
    // We can't directly inspect private #buckets, but we can verify
    // the map doesn't grow unbounded by checking the size property
    expect(limiter.size).toBeLessThanOrEqual(3);
  });
});