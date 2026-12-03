import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { detectTestCommand } from '../src/execution-strategy.js';

describe('detectTestCommand', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs.length = 0;
  });

  async function makeDir(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'agentmesh-strategy-'));
    dirs.push(dir);
    for (const [path, content] of Object.entries(files)) {
      await writeFile(join(dir, path), content, 'utf8');
    }
    return dir;
  }

  it('runs the detected bash script instead of a bare shell', async () => {
    const dir = await makeDir({ 'script.sh': 'echo hi', 'notes.txt': 'x' });

    expect(await detectTestCommand(dir)).toEqual({ command: 'bash', args: ['script.sh'] });
  });

  it('picks the alphabetically first script when several exist', async () => {
    const dir = await makeDir({ 'b.sh': 'echo b', 'a.sh': 'echo a' });

    expect(await detectTestCommand(dir)).toEqual({ command: 'bash', args: ['a.sh'] });
  });

  it('uses pytest for python projects', async () => {
    const dir = await makeDir({ 'test_app.py': 'def test_x(): pass' });

    expect(await detectTestCommand(dir)).toEqual({ command: 'python', args: ['-m', 'pytest', '-v'] });
  });

  it('falls back to npm test for node projects', async () => {
    const dir = await makeDir({ 'package.json': '{}' });

    expect(await detectTestCommand(dir)).toEqual({ command: 'npm', args: ['test'] });
  });

  it('returns undefined for an empty directory', async () => {
    const dir = await makeDir({});

    expect(await detectTestCommand(dir)).toBeUndefined();
  });
});