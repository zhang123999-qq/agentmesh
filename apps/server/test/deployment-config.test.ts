/**
 * Deployment contract tests.
 *
 * These read the real compose file and container entrypoint and assert the two
 * invariants that are invisible to unit tests but decide whether the first job
 * succeeds or dies with EACCES:
 *
 *   1. the worker and the sandbox container share one writable workspace root;
 *   2. the entrypoint prepares that root as root, before dropping privileges.
 *
 * They are deliberately textual: a YAML parser would add a dependency for a
 * handful of assertions, and the failure mode (someone deletes the chmod line)
 * is exactly a text change.
 */

import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const composeUrl = new URL('../../../docker/compose.yaml', import.meta.url);
const entrypointUrl = new URL('../../../docker/entrypoint.sh', import.meta.url);

async function readCompose(): Promise<string> {
  return readFile(composeUrl, 'utf8');
}

/** Body of one top-level compose service, without its trailing siblings. */
function serviceBlock(compose: string, name: string): string {
  const lines = compose.split('\n');
  const start = lines.findIndex((line) => line.trim() === `${name}:`);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[a-z][\w-]*:\s*$/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

describe('docker compose: sandbox workspace contract', () => {
  it('mounts one shared host workspace root into the worker', async () => {
    const worker = serviceBlock(await readCompose(), 'sandbox-worker');

    expect(worker).toMatch(/SANDBOX_TMP_DIR:\s*\/work/);
    expect(worker).toMatch(/-\s*\$\{SANDBOX_WORK_DIR:-[^}]+\}:\/work/);
  });

  it('never exposes the raw docker socket to the worker', async () => {
    const worker = serviceBlock(await readCompose(), 'sandbox-worker');

    // A comment may mention the socket; a volume must not mount it.
    expect(worker).not.toMatch(/-\s*\/var\/run\/docker\.sock:/);
    expect(worker).toContain('tcp://socket-proxy:2375');
  });

  it('keeps the socket proxy read-only and loopback-bound', async () => {
    const proxy = serviceBlock(await readCompose(), 'socket-proxy');

    expect(proxy).toMatch(/\/var\/run\/docker\.sock:\/var\/run\/docker\.sock:ro/);
    expect(proxy).toMatch(/"127\.0\.0\.1:2375:2375"/);
    expect(proxy).toContain('EXEC: "0"');
  });
});

describe('container entrypoint: workspace preparation', () => {
  it('creates SANDBOX_TMP_DIR and makes it world-writable before dropping privileges', async () => {
    const script = await readFile(entrypointUrl, 'utf8');

    const prepareIndex = script.indexOf('chmod 1777 "$SANDBOX_TMP_DIR"');
    const dropIndex = script.indexOf('runuser -u app');

    expect(prepareIndex).toBeGreaterThan(-1);
    // Order matters: as `app` the chmod would fail.
    expect(prepareIndex).toBeLessThan(dropIndex);
    expect(script).toMatch(/mkdir -p "\$SANDBOX_TMP_DIR"/);
  });

  it('is idempotent, so a restart reuses the existing directory', async () => {
    const script = await readFile(entrypointUrl, 'utf8');

    // No `[ ! -d ]` guard, no unconditional rm: re-running must be harmless.
    expect(script).not.toMatch(/rm -rf "\$SANDBOX_TMP_DIR"/);
    expect(script).toMatch(/chown app:app "\$SANDBOX_TMP_DIR"/);
  });
});