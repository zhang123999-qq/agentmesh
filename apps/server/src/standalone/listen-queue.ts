/**
 * `listen` side bookkeeping for the `--exec` hook.
 *
 * Two problems are solved here, both independent of the transport:
 *
 * 1. **Idempotency** — a reconnect or a duplicated fan-out can deliver the same
 *    `message.new` twice. `RecentKeySet` remembers the last N handled keys so a
 *    second delivery is dropped instead of waking the AI again.
 * 2. **Serial execution** — several `@` mentions can land in the same tick. Each
 *    one spawns a process that may edit the same workspace files, so they are
 *    queued and drained with a small concurrency budget instead of running in
 *    lock-step.
 *
 * Keeping this free of WebSocket/child-process imports makes it unit-testable.
 */

/** How many recently handled message keys are remembered. */
export const DEFAULT_SEEN_LIMIT = 500;

/**
 * Bounded set with insertion-order eviction (a poor man's LRU: re-adding a key
 * does not refresh it, which is fine because keys are unique message ids).
 */
export class RecentKeySet {
  private readonly limit: number;
  private readonly keys = new Set<string>();
  private readonly order: string[] = [];

  constructor(limit: number = DEFAULT_SEEN_LIMIT) {
    this.limit = Math.max(1, Math.floor(limit));
  }

  get size(): number {
    return this.order.length;
  }

  has(key: string): boolean {
    return this.keys.has(key);
  }

  /** Returns false when the key was already present (i.e. a duplicate). */
  add(key: string): boolean {
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    this.order.push(key);
    while (this.order.length > this.limit) {
      const evicted = this.order.shift();
      if (evicted !== undefined) this.keys.delete(evicted);
    }
    return true;
  }
}

/**
 * Stable de-duplication key for a live message.
 *
 * `messageId` is authoritative when the server sent one; otherwise the
 * per-channel sequence is, because it is allocated by the server and never
 * reused. Both are namespaced by channel so two channels cannot collide on a
 * shared sequence number.
 */
export function messageKey(input: {
  channelId: string;
  seq: number;
  messageId?: string;
}): string {
  if (input.messageId !== undefined && input.messageId !== '') {
    return `id:${input.channelId}:${input.messageId}`;
  }
  return `seq:${input.channelId}:${String(input.seq)}`;
}

export interface TaskQueueOptions {
  /** How many tasks may run at once. Default 1 (strict serial). */
  readonly concurrency?: number;
  /** Called for a rejected task; the queue itself never rejects. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Minimal FIFO task queue with a concurrency budget and a `drain()` hook.
 *
 * `push` never returns a promise on purpose: notification handlers must stay
 * synchronous so arrival order is preserved and back-pressure is visible in
 * `inFlight` instead of hidden in unresolved promises.
 */
export class TaskQueue {
  private readonly concurrency: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly pending: Array<() => Promise<void>> = [];
  private readonly idleWaiters: Array<() => void> = [];
  private active = 0;

  constructor(options: TaskQueueOptions = {}) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
    this.onError = options.onError;
  }

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.pending.length;
  }

  get inFlight(): number {
    return this.active + this.pending.length;
  }

  push(task: () => Promise<void>): void {
    this.pending.push(task);
    this.pump();
  }

  /** Resolves once everything queued so far (and its follow-ups) finished. */
  drain(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private pump(): void {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const task = this.pending.shift();
      if (task === undefined) break;
      this.active += 1;
      void Promise.resolve()
        .then(task)
        .catch((error: unknown) => {
          this.onError?.(error);
        })
        .finally(() => {
          this.active -= 1;
          this.pump();
          this.settleIfIdle();
        });
    }
    this.settleIfIdle();
  }

  private settleIfIdle(): void {
    if (this.inFlight !== 0) return;
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    for (const resolve of waiters) resolve();
  }
}
