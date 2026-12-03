import { loadWorkerConfig } from '../src/sandbox-worker.js';
import { describe, expect, it } from 'vitest';

describe('loadWorkerConfig', () => {
  it('requires a Redis URL', () => {
    expect(() => loadWorkerConfig({})).toThrow(/REDIS_URL/);
    expect(() => loadWorkerConfig({ REDIS_URL: '  ' })).toThrow(/REDIS_URL/);
  });

  it('rejects a malformed Redis URL instead of retrying forever', () => {
    expect(() => loadWorkerConfig({ REDIS_URL: 'http://127.0.0.1:6379' })).toThrow(/Unsupported REDIS_URL protocol/);
  });

  it('defaults concurrency to 2 and mode to local', () => {
    expect(loadWorkerConfig({ REDIS_URL: 'redis://127.0.0.1:6379' })).toEqual({
      redisUrl: 'redis://127.0.0.1:6379',
      concurrency: 2,
      sandboxMode: 'local',
      queueName: 'agentmesh-sandbox',
    });
  });

  it('honours SANDBOX_CONCURRENCY and SANDBOX_MODE', () => {
    expect(
      loadWorkerConfig({ SANDBOX_QUEUE_URL: 'redis://cache:6380/1', SANDBOX_CONCURRENCY: '8', SANDBOX_MODE: 'docker' }),
    ).toMatchObject({ redisUrl: 'redis://cache:6380/1', concurrency: 8, sandboxMode: 'docker' });
  });

  it('rejects out-of-range or non-integer concurrency', () => {
    expect(() => loadWorkerConfig({ REDIS_URL: 'redis://x', SANDBOX_CONCURRENCY: '0' })).toThrow(/SANDBOX_CONCURRENCY/);
    expect(() => loadWorkerConfig({ REDIS_URL: 'redis://x', SANDBOX_CONCURRENCY: '99' })).toThrow(/SANDBOX_CONCURRENCY/);
    expect(() => loadWorkerConfig({ REDIS_URL: 'redis://x', SANDBOX_CONCURRENCY: '1.5' })).toThrow(/SANDBOX_CONCURRENCY/);
  });

  it('rejects an unknown sandbox mode', () => {
    expect(() => loadWorkerConfig({ REDIS_URL: 'redis://x', SANDBOX_MODE: 'firecracker' })).toThrow(/Invalid SANDBOX_MODE/);
  });
});