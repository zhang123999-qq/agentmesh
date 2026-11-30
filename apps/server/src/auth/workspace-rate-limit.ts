/**
 * Per-workspace RPC rate limiter (M3).
 *
 * Prevents a single noisy workspace from exhausting server resources by
 * limiting the total RPC request rate per workspace. Uses a bounded LRU
 * TokenBucket per workspace ID. Platform admin is exempt.
 *
 * The limiter is a *soft* rejection: returns `{ allowed: false, retryAfterMs }`
 * which the dispatcher maps onto JSON-RPC `-32005 RateLimited` with
 * `retryAfterMs`, keeping the socket open.
 */

export interface WorkspaceRateLimitConfig {
  readonly ratePerSecond: number;
  readonly burst: number;
}

export const DEFAULT_WORKSPACE_RATE_LIMIT: Readonly<WorkspaceRateLimitConfig> = Object.freeze({
  ratePerSecond: 1000,
  burst: 2000,
});

export type RateLimitDecision =
  | { readonly allowed: true; readonly retryAfterMs: 0 }
  | { readonly allowed: false; readonly retryAfterMs: number };

interface BucketState {
  tokens: number;
  lastRefill: number;
}

/**
 * Per-workspace token bucket registry with LRU eviction.
 * Workspace ID is the key; buckets are created on demand and evicted when
 * the map grows past `maxEntries`.
 */
export class WorkspaceRateLimiter {
  readonly #ratePerSecond: number;
  readonly #burst: number;
  readonly #maxEntries: number;
  readonly #buckets = new Map<string, BucketState>();

  constructor(
    ratePerSecond: number,
    burst: number,
    maxEntries = 10_000,
  ) {
    this.#ratePerSecond = Math.max(1, ratePerSecond);
    this.#burst = Math.max(1, burst);
    this.#maxEntries = Math.max(1, maxEntries);
  }

  /** Configured rate limit (requests per second). */
  get ratePerSecond(): number {
    return this.#ratePerSecond;
  }

  /** Configured burst capacity. */
  get burst(): number {
    return this.#burst;
  }

  /** Current number of tracked workspaces. */
  get size(): number {
    return this.#buckets.size;
  }

  /** May `workspaceId` make a request now? Never mutates the bucket. */
  check(workspaceId: string): RateLimitDecision {
    const bucket = this.#buckets.get(workspaceId);
    if (bucket === undefined) return { allowed: true, retryAfterMs: 0 };

    // LRU touch: active workspaces survive a flood of one-shot IDs.
    this.#buckets.delete(workspaceId);
    this.#buckets.set(workspaceId, bucket);

    if (bucket.tokens >= 1) {
      return { allowed: true, retryAfterMs: 0 };
    }
    return {
      allowed: false,
      retryAfterMs: Math.max(1, Math.ceil((1 - bucket.tokens) / this.#ratePerSecond * 1000)),
    };
  }

  /** Consume one token for `workspaceId`. Returns decision and mutates state. */
  tryConsume(workspaceId: string): RateLimitDecision {
    const now = Date.now();
    this.#sweepIfNeeded(now);

    let bucket = this.#buckets.get(workspaceId);
    if (bucket === undefined) {
      bucket = { tokens: this.#burst, lastRefill: now };
      this.#buckets.set(workspaceId, bucket);
    }

    // Refill tokens based on elapsed time
    const elapsedMs = Math.max(0, now - bucket.lastRefill);
    if (elapsedMs > 0) {
      const refill = (elapsedMs / 1000) * this.#ratePerSecond;
      bucket.tokens = Math.min(this.#burst, bucket.tokens + refill);
      bucket.lastRefill = now;
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: 0 };
    }

    return {
      allowed: false,
      retryAfterMs: Math.max(1, Math.ceil((1 - bucket.tokens) / this.#ratePerSecond * 1000)),
    };
  }

  /** Remove stale buckets when map grows past `maxEntries`. */
  #sweepIfNeeded(now: number): void {
    if (this.#buckets.size < this.#maxEntries) return;

    // Drop idle buckets first (no tokens used recently).
    for (const [key, bucket] of this.#buckets) {
      const idle = bucket.tokens === this.#burst && now - bucket.lastRefill > 60_000;
      if (idle) this.#buckets.delete(key);
    }

    // Strict bound: evict oldest (LRU) if still over limit.
    while (this.#buckets.size >= this.#maxEntries) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest === undefined) break;
      this.#buckets.delete(oldest);
    }
  }
}

/**
 * Convenience factory for building a limiter from config values.
 */
export function createWorkspaceRateLimiter(
  ratePerSecond: number,
  burst: number,
  maxEntries = 10_000,
): WorkspaceRateLimiter {
  return new WorkspaceRateLimiter(ratePerSecond, burst, maxEntries);
}