/**
 * Tests for the sandbox workspace-root guard.
 *
 * The guard exists because a missing/unwritable bind-mount source is invisible
 * until the first job fails with EACCES inside a container. These tests pin the
 * three behaviours that matter: create, repair, and fail loudly.
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prepareSandboxWorkDir, WORK_DIR_MODE } from '../src/sandbox-workdir.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'agentmesh-workdir-test-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('prepareSandboxWorkDir', () => {
  it('creates a missing directory, including parents', async () => {
    const target = join(root, 'nested', 'work');

    const report = await prepareSandboxWorkDir(target);

    expect(report).toMatchObject({ path: target, created: true, relaxed: false });
    await expect(fs.stat(target)).resolves.toBeDefined();
  });

  it('leaves an existing writable directory alone', async () => {
    const target = join(root, 'work');
    await fs.mkdir(target);

    const report = await prepareSandboxWorkDir(target);

    expect(report.created).toBe(false);
    expect(report.relaxed).toBe(false);
  });

  it('repairs permissions with mode 1777 when the probe fails once', async () => {
    const target = join(root, 'readonly');
    await fs.mkdir(target);

    let attempts = 0;
    const probe = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('EACCES');
    });
    const relax = vi.fn(async (dir: string) => {
      expect(dir).toBe(target);
    });

    const report = await prepareSandboxWorkDir(target, { probe, relax });

    expect(relax).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(report.relaxed).toBe(true);
    expect(WORK_DIR_MODE).toBe(0o1777);
  });

  it('fails with an actionable message when the directory stays unwritable', async () => {
    const target = join(root, 'locked');
    await fs.mkdir(target);

    const probe = vi.fn(async () => {
      throw new Error('EACCES');
    });
    const relax = vi.fn(async () => undefined);

    await expect(prepareSandboxWorkDir(target, { probe, relax })).rejects.toThrow(
      /not writable by this process[\s\S]*chmod 1777/,
    );
  });

  it('refuses a path that is a regular file', async () => {
    const target = join(root, 'not-a-dir');
    await fs.writeFile(target, 'x', 'utf8');

    await expect(prepareSandboxWorkDir(target)).rejects.toThrow(/not a directory/);
  });

  it('really writes and cleans its probe file in the target directory', async () => {
    const target = join(root, 'probe');
    await prepareSandboxWorkDir(target);

    expect(await fs.readdir(target)).toEqual([]);
  });
});