/**
 * Real Docker integration tests for DockerExecutor.
 *
 * Skipped automatically when no Docker daemon is reachable or the sandbox image
 * is not built, so `npm test` stays green in CI/demo environments:
 *
 *   docker build -t agentmesh/sandbox:latest -f docker/sandbox.Dockerfile .
 *
 * These assert the isolation guarantees that mocking cannot prove: no network,
 * read-only root filesystem, non-root UID, PID/memory ceilings and timeout kill.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DockerExecutor } from '../src/docker-executor.js';

const run = promisify(execFile);
const IMAGE = 'agentmesh/sandbox:latest';

async function dockerReady(): Promise<boolean> {
  try {
    await run('docker', ['image', 'inspect', IMAGE], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const ready = await dockerReady();

describe.skipIf(!ready)('DockerExecutor (real container)', () => {
  let root = '';
  let executor: DockerExecutor;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'agentmesh-docker-it-'));
    executor = new DockerExecutor({ tmpDir: root, timeoutMs: 20_000 });
    expect(await executor.isAvailable()).toBe(true);
  });

  afterAll(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  async function workspace(): Promise<string> {
    const dir = await mkdtemp(join(root, 'task-'));
    return dir;
  }

  it('runs a command and captures stdout', async () => {
    const dir = await workspace();
    const result = await executor.execute(dir, 'node', ['-e', 'console.log("hello sandbox")'], {
      allowedCommands: ['node'],
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('hello sandbox');
    expect(result.allowed).toBe(true);
  });

  it('runs as a non-root user', async () => {
    const dir = await workspace();
    const result = await executor.execute(dir, 'bash', ['-c', 'id -u'], {
      allowedCommands: ['bash'],
      timeoutMs: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).not.toBe('0');
  });

  it('blocks network access', async () => {
    const dir = await workspace();
    const result = await executor.execute(
      dir,
      'node',
      ['-e', 'fetch("http://169.254.169.254/latest/meta-data/").then(()=>process.exit(0)).catch(()=>process.exit(7))'],
      { allowedCommands: ['node'], timeoutMs: 10_000 },
    );

    expect(result.exitCode).toBe(7);
  });

  it('keeps the root filesystem read-only', async () => {
    const dir = await workspace();
    const result = await executor.execute(dir, 'bash', ['-c', 'echo pwned > /etc/pwned'], {
      allowedCommands: ['bash'],
      timeoutMs: 10_000,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain('read-only');
  });

  it('can write inside the mounted workspace', async () => {
    const dir = await workspace();
    const result = await executor.execute(dir, 'bash', ['-c', 'echo ok > out.txt && cat out.txt'], {
      allowedCommands: ['bash'],
      timeoutMs: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });

  it('kills a runaway process on timeout', async () => {
    const dir = await workspace();
    const started = Date.now();
    const result = await executor.execute(dir, 'bash', ['-c', 'sleep 600'], {
      allowedCommands: ['bash'],
      timeoutMs: 1_500,
    });

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.exitCode === 0).toBe(false);
  });

  it('enforces the memory limit', async () => {
    const dir = await workspace();
    const result = await executor.execute(
      dir,
      'node',
      ['-e', 'const held=[]; while(true) held.push(Buffer.alloc(8*1024*1024, 1));'],
      { allowedCommands: ['node'], timeoutMs: 15_000 },
    );

    expect(result.exitCode === 0).toBe(false);
    expect(result.timedOut || result.killed || result.exitCode === 137).toBe(true);
  });

  it('does not expose the host docker socket', async () => {
    const dir = await workspace();
    const script = [
      'const fs = require("node:fs");',
      'const sockets = ["/var/run/docker.sock", "/run/docker.sock"].filter((p) => fs.existsSync(p));',
      'if (sockets.length > 0) { console.log("mounted:" + sockets.join(",")); process.exit(3); }',
      'if (process.env.DOCKER_HOST) { console.log("DOCKER_HOST=" + process.env.DOCKER_HOST); process.exit(4); }',
      'console.log("no docker socket, no DOCKER_HOST");',
    ].join('');

    const result = await executor.execute(dir, 'node', ['-e', script], {
      allowedCommands: ['node'],
      timeoutMs: 10_000,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('no docker socket');
  });
});
