/**
 * LocalExecutor process-level tests.
 *
 * These run on every platform: instead of assuming `bash`/`python` exist, they
 * drive the executor with the Node binary that is already running the tests.
 * They cover the spawn path that the sandbox relies on in production:
 * output capture, log-line streaming, timeout kill, output cap, spawn errors
 * and temp-dir lifecycle.
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalExecutor, createTempTaskDir, cleanupTempDir } from '../src/executor.js';

const NODE = process.execPath;

let workDir: string;

beforeEach(async () => {
  workDir = await fs.mkdtemp(join(tmpdir(), 'agentmesh-exec-test-'));
});

afterEach(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

describe('LocalExecutor', () => {
  it('captures stdout and streams complete lines to onLogLine', async () => {
    const lines: string[] = [];
    const executor = new LocalExecutor({
      tmpDir: workDir,
      allowedCommands: [NODE],
      onLogLine: (line) => lines.push(line),
    });

    const result = await executor.execute(
      workDir,
      NODE,
      ['-e', "console.log('alpha'); console.log('beta'); console.error('oops')"],
      {},
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('alpha');
    expect(result.stdout).toContain('beta');
    expect(result.stderr).toContain('oops');
    expect(result.timedOut).toBe(false);
    expect(result.killed).toBe(false);

    // Log lines are flushed on close, stderr is prefixed.
    expect(lines).toContain('alpha');
    expect(lines).toContain('[stderr] oops');
  });

  it('reports the exit code of a failing command without throwing', async () => {
    const executor = new LocalExecutor({ tmpDir: workDir, allowedCommands: [NODE] });

    const result = await executor.execute(workDir, NODE, ['-e', 'process.exit(7)'], {});

    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
  });

  it('rejects commands that are not on the allowlist', async () => {
    const executor = new LocalExecutor({ tmpDir: workDir, allowedCommands: ['npm'] });

    const result = await executor.execute(workDir, 'curl', ['http://example.com'], {});

    expect(result.allowed).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('not allowed');
  });

  it('rejects a cwd outside the configured temp directory', async () => {
    const executor = new LocalExecutor({ tmpDir: workDir, allowedCommands: [NODE] });

    const result = await executor.execute(tmpdir(), NODE, ['-e', '0'], {});

    expect(result.allowed).toBe(false);
    expect(result.stderr).toContain('outside allowed temp directory');
  });

  it('kills the child and flags timedOut when the deadline passes', async () => {
    const executor = new LocalExecutor({ tmpDir: workDir, allowedCommands: [NODE] });

    const result = await executor.execute(
      workDir,
      NODE,
      ['-e', 'setTimeout(() => {}, 10000)'],
      { timeoutMs: 150 },
    );

    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.stderr).toContain('Timed out after 150ms');
  });

  it('kills the child when output exceeds maxOutputBytes', async () => {
    const executor = new LocalExecutor({
      tmpDir: workDir,
      allowedCommands: [NODE],
      maxOutputBytes: 256,
    });

    const result = await executor.execute(
      workDir,
      NODE,
      ['-e', "process.stdout.write('x'.repeat(200000)); setInterval(() => {}, 1000)"],
      {},
    );

    expect(result.killed).toBe(true);
    expect(result.timedOut).toBe(false);
    // Output is truncated to roughly half the cap plus a marker.
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(1024);
  });

  it('kills and caps buffered stderr instead of buffering it unbounded', async () => {
    const executor = new LocalExecutor({
      tmpDir: workDir,
      allowedCommands: [NODE],
      maxOutputBytes: 100,
    });

    const result = await executor.execute(
      workDir,
      NODE,
      ['-e', "process.stderr.write('y'.repeat(50000))"],
      {},
    );

    // Over-cap output kills the child, and whatever was captured stays bounded
    // instead of growing to 50 KB in memory.
    expect(result.killed).toBe(true);
    expect(result.stderr).toContain('Killed by signal');
    expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThan(1024);
  });

  it('surfaces a spawn error instead of throwing', async () => {
    const missing = join(workDir, 'does-not-exist-binary');
    const executor = new LocalExecutor({ tmpDir: workDir, allowedCommands: [missing] });

    const result = await executor.execute(workDir, missing, [], {});

    expect(result.exitCode).toBeNull();
    expect(result.stderr).toMatch(/Spawn error|ENOENT/);
  });
});

describe('temp task dirs', () => {
  it('creates a unique directory per invocation and removes it', async () => {
    const first = await createTempTaskDir('task-1', workDir);
    const second = await createTempTaskDir('task-1', workDir);

    expect(first).not.toBe(second);
    await expect(fs.access(first)).resolves.toBeUndefined();

    await cleanupTempDir(first);
    await expect(fs.access(first)).rejects.toThrow();

    await cleanupTempDir(second);
  });

  it('ignores cleanup failures for paths that are already gone', async () => {
    await expect(cleanupTempDir(join(workDir, 'never-existed'))).resolves.toBeUndefined();
  });
});