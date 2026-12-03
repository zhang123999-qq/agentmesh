#!/usr/bin/env node
/**
 * Sandbox isolation evidence: runs DockerExecutor against a real daemon and
 * prints a PASS/FAIL table for every guarantee we claim.
 *
 *   npm run sandbox:build     # once, or pass --build
 *   npm run verify:sandbox
 *
 * Exits non-zero if the daemon/image is missing or any check fails.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DockerExecutor } from '../packages/adapters/dist/docker-executor.js';

const run = promisify(execFile);
const IMAGE = 'agentmesh/sandbox:latest';

async function buildImage() {
  process.stdout.write(`Building ${IMAGE} ...\n`);
  await run('docker', ['build', '-f', 'docker/sandbox.Dockerfile', '-t', IMAGE, '.'], {
    timeout: 600_000,
  });
}

async function main() {
  if (process.argv.includes('--build')) await buildImage();

  const root = await mkdtemp(join(tmpdir(), 'agentmesh-verify-'));
  const executor = new DockerExecutor({ tmpDir: root, timeoutMs: 20_000 });
  const rows = [];

  const check = async (name, fn) => {
    try {
      const detail = await fn();
      rows.push({ name, ok: true, detail: detail ?? '' });
    } catch (error) {
      rows.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  if (!(await executor.isAvailable())) {
    console.error('FAIL: Docker daemon is not reachable (SANDBOX_MODE=docker needs a working engine).');
    process.exit(1);
  }

  const info = await executor.getInfo();
  console.log(`Docker ${info.version}, ${info.cpus} CPU, ${(info.memoryBytes / 1024 ** 3).toFixed(1)} GiB\n`);

  const workspace = await mkdtemp(join(root, 'task-'));
  await writeFile(join(workspace, 'package.json'), '{"name":"probe"}', 'utf8');

  await check('non-root uid', async () => {
    const r = await executor.execute(workspace, 'bash', ['-c', 'id -u'], { allowedCommands: ['bash'] });
    const uid = r.stdout.trim();
    if (r.exitCode !== 0 || uid === '0' || uid === '') throw new Error(`uid=${uid || 'unknown'} exit=${r.exitCode}`);
    return `uid=${uid}`;
  });

  await check('read-only rootfs', async () => {
    const r = await executor.execute(workspace, 'bash', ['-c', 'echo pwned > /etc/pwned'], {
      allowedCommands: ['bash'],
    });
    if (r.exitCode === 0) throw new Error('write to /etc succeeded');
    return `exit=${r.exitCode}`;
  });

  await check('workspace writable', async () => {
    const r = await executor.execute(workspace, 'bash', ['-c', 'echo ok > out.txt && cat out.txt'], {
      allowedCommands: ['bash'],
    });
    if (r.exitCode !== 0 || r.stdout.trim() !== 'ok') throw new Error(`exit=${r.exitCode} stdout=${r.stdout.trim()}`);
    return 'out.txt written';
  });

  await check('network isolated', async () => {
    const r = await executor.execute(
      workspace,
      'node',
      ['-e', 'fetch("http://169.254.169.254/latest/meta-data/").then(()=>process.exit(0)).catch(()=>process.exit(7))'],
      { allowedCommands: ['node'], timeoutMs: 10_000 },
    );
    if (r.exitCode !== 7) throw new Error(`expected network failure, exit=${r.exitCode}`);
    return 'metadata endpoint unreachable';
  });

  await check('memory capped at 256 MiB', async () => {
    const r = await executor.execute(
      workspace,
      'node',
      ['-e', 'const held=[]; while(true) held.push(Buffer.alloc(8*1024*1024, 1));'],
      { allowedCommands: ['node'], timeoutMs: 15_000 },
    );
    if (r.exitCode !== 137 && !r.killed) throw new Error(`expected OOM kill, exit=${r.exitCode}`);
    return `exit=${r.exitCode}`;
  });

  await check('no host docker socket', async () => {
    const script = [
      'const fs = require("node:fs");',
      'const sockets = ["/var/run/docker.sock", "/run/docker.sock"].filter((p) => fs.existsSync(p));',
      'if (sockets.length > 0) { console.log("mounted:" + sockets.join(",")); process.exit(3); }',
      'if (process.env.DOCKER_HOST) { console.log("DOCKER_HOST=" + process.env.DOCKER_HOST); process.exit(4); }',
      'console.log("absent");',
    ].join('');
    const r = await executor.execute(workspace, 'node', ['-e', script], {
      allowedCommands: ['node'],
      timeoutMs: 10_000,
    });
    if (r.exitCode !== 0) throw new Error(r.stdout.trim() || `exit=${r.exitCode}`);
    return 'no /var/run/docker.sock, no DOCKER_HOST';
  });

  await check('timeout kills runaway process', async () => {
    const started = Date.now();
    const r = await executor.execute(workspace, 'bash', ['-c', 'sleep 600'], {
      allowedCommands: ['bash'],
      timeoutMs: 1_500,
    });
    const elapsed = Date.now() - started;
    if (!r.timedOut) throw new Error(`timedOut=false exit=${r.exitCode}`);
    if (elapsed > 15_000) throw new Error(`took ${elapsed}ms to kill`);
    return `killed after ${elapsed}ms`;
  });

  await rm(root, { recursive: true, force: true });

  console.log('');
  for (const row of rows) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name.padEnd(34)} ${row.detail}`);
  }
  const failed = rows.filter((row) => !row.ok).length;
  console.log(`\n${rows.length - failed}/${rows.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});