/**
 * Unit tests for DockerExecutor.
 *
 * dockerode is mocked: these tests verify the container *spec* (isolation
 * flags), stream demultiplexing, log streaming, timeout/overflow kill paths and
 * cleanup. Real container behaviour is covered by the (skippable) integration
 * test file.
 */

import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type DataHandler = (chunk: Buffer) => void;

  const state: {
    containers: FakeContainer[];
    started: FakeContainer[];
    createError: Error | null;
    waitError: Error | null;
    pingError: Error | null;
    info: Record<string, unknown>;
    killResolvesWait: boolean;
  } = {
    containers: [],
    started: [],
    createError: null,
    waitError: null,
    pingError: null,
    info: {
      ServerVersion: '27.0.0',
      ContainersRunning: 2,
      Images: 9,
      MemTotal: 8 * 1024 * 1024 * 1024,
      NCPU: 4,
    },
    killResolvesWait: true,
  };

  class FakeContainer {
    readonly id: string;
    readonly spec: Record<string, unknown>;
    started = false;
    removed = false;
    removedForce = false;
    killed = false;
    readonly handlers: DataHandler[] = [];
    #resolveWait: ((status: { StatusCode: number }) => void) | null = null;

    constructor(spec: Record<string, unknown>) {
      this.id = `container-${state.containers.length + 1}`;
      this.spec = spec;
    }

    async start(): Promise<void> {
      this.started = true;
      state.started.push(this);
    }

    attach(): { on: (event: string, cb: DataHandler) => void } {
      return {
        on: (event: string, cb: DataHandler) => {
          if (event === 'data') this.handlers.push(cb);
        },
      };
    }

    emit(chunk: Buffer): void {
      for (const handler of this.handlers) handler(chunk);
    }

    async wait(): Promise<{ StatusCode: number }> {
      if (state.waitError !== null) throw state.waitError;
      return new Promise((resolve) => {
        this.#resolveWait = resolve;
      });
    }

    finish(code = 0): void {
      const resolve = this.#resolveWait;
      this.#resolveWait = null;
      if (resolve === null) {
        setTimeout(() => this.finish(code), 0);
        return;
      }
      resolve({ StatusCode: code });
    }

    async kill(): Promise<void> {
      this.killed = true;
      if (state.killResolvesWait) this.finish(137);
    }

    async remove(options?: { force?: boolean }): Promise<void> {
      this.removed = true;
      this.removedForce = options?.force === true;
    }
  }

  class FakeDocker {
    constructor(_options?: unknown) {}

    async ping(): Promise<void> {
      if (state.pingError !== null) throw state.pingError;
    }

    async info(): Promise<Record<string, unknown>> {
      return state.info;
    }

    async createContainer(spec: Record<string, unknown>): Promise<FakeContainer> {
      if (state.createError !== null) throw state.createError;
      const container = new FakeContainer(spec);
      state.containers.push(container);
      return container;
    }
  }

  return { state, FakeDocker };
});

vi.mock('dockerode', () => ({ default: h.FakeDocker }));

import {
  DockerExecutor,
  createExecutor,
  parseDockerEndpoint,
  resolveDockerEndpoint,
  resolveSandboxMode,
  type DockerExecutorOptions,
} from '../src/docker-executor.js';
import { LocalExecutor } from '../src/executor.js';

/** Build one Docker multiplexed frame (8-byte header + payload). */
function frame(stream: 1 | 2, payload: string): Buffer {
  const body = Buffer.from(payload, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt8(stream, 0);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

async function waitForContainer(index = 0): Promise<(typeof h.state.containers)[number]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const container = h.state.containers[index];
    if (container !== undefined) return container;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('container was never created');
}

async function waitForStarted(): Promise<(typeof h.state.started)[number]> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const container = h.state.started[0];
    if (container !== undefined) return container;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('container was never started');
}

describe('DockerExecutor', () => {
  let sandboxRoot: string;
  let workspace: string;

  beforeEach(async () => {
    h.state.containers.length = 0;
    h.state.started.length = 0;
    h.state.createError = null;
    h.state.waitError = null;
    h.state.pingError = null;
    h.state.killResolvesWait = true;

    sandboxRoot = await mkdtemp(join(tmpdir(), 'agentmesh-sandbox-'));
    workspace = join(sandboxRoot, 'task-1');
    await mkdir(workspace, { recursive: true });
  });

  afterEach(async () => {
    await rm(sandboxRoot, { recursive: true, force: true });
  });

  function executor(overrides: DockerExecutorOptions = {}): DockerExecutor {
    return new DockerExecutor({ ...overrides, tmpDir: sandboxRoot });
  }

  it('creates a hardened container spec', async () => {
    const exec = executor({ user: '1000:1000' });
    const pending = exec.execute(workspace, 'npm', ['test'], {
      allowedCommands: ['npm'],
      timeoutMs: 5_000,
    });

    const container = await waitForContainer();
    const host = container.spec.HostConfig as Record<string, unknown>;

    expect(container.spec.Image).toBe('agentmesh/sandbox:latest');
    expect(container.spec.Cmd).toEqual(['npm', 'test']);
    expect(container.spec.WorkingDir).toBe('/workspace');
    expect(container.spec.User).toBe('1000:1000');
    expect(container.spec.NetworkDisabled).toBe(true);
    expect(container.spec.Tty).toBe(false);

    expect(host.NetworkMode).toBe('none');
    expect(host.ReadonlyRootfs).toBe(true);
    expect(host.Privileged).toBe(false);
    expect(host.CapDrop).toEqual(['ALL']);
    expect(host.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(host.Memory).toBe(256 * 1024 * 1024);
    expect(host.MemorySwap).toBe(host.Memory);
    expect(host.CpuQuota).toBe(50_000);
    expect(host.PidsLimit).toBe(64);
    expect(host.Mounts).toEqual([
      { Type: 'bind', Source: workspace, Target: '/workspace', ReadOnly: false },
    ]);
    expect(host.Tmpfs).toHaveProperty('/tmp');

    container.finish(0);
    const result = await pending;
    expect(result.allowed).toBe(true);
    expect(container.removed).toBe(true);
    expect(container.removedForce).toBe(true);
  });

  it('streams demultiplexed stdout/stderr lines through onLogLine', async () => {
    const lines: string[] = [];
    const exec = executor();
    const pending = exec.execute(workspace, 'npm', ['test'], {
      allowedCommands: ['npm'],
      onLogLine: (line) => lines.push(line),
    });

    const container = await waitForStarted();

    // Two stdout frames split across chunk boundaries, plus stderr.
    const first = frame(1, 'line one\nline ');
    const second = frame(1, 'two\n');
    const both = Buffer.concat([first, second]);
    container.emit(both.subarray(0, 5));
    container.emit(both.subarray(5, 17));
    container.emit(both.subarray(17));
    container.emit(frame(2, 'boom\n'));
    container.finish(3);

    const result = await pending;

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('line one\nline two\n');
    expect(result.stderr).toBe('boom\n');
    expect(lines).toEqual(['line one', 'line two', '[stderr] boom']);
  });

  it('kills the container on timeout', async () => {
    const exec = executor();
    const result = await exec.execute(workspace, 'npm', ['test'], {
      allowedCommands: ['npm'],
      timeoutMs: 60,
    });

    const container = h.state.containers[0];
    expect(container?.killed).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.stderr).toContain('Timed out after 60ms');
    expect(container?.removed).toBe(true);
  });

  it('kills the container when output exceeds the budget', async () => {
    const exec = executor({ maxOutputBytes: 64 });
    const pending = exec.execute(workspace, 'npm', ['test'], { allowedCommands: ['npm'] });
    const container = await waitForStarted();

    container.emit(frame(1, 'x'.repeat(200)));
    const result = await pending;

    expect(container.killed).toBe(true);
    expect(result.killed).toBe(true);
    expect(result.stderr).toContain('Output exceeded 64 bytes');
    expect(result.stdout.length).toBeLessThan(200);
  });

  it('rejects commands outside the allow-list without creating a container', async () => {
    const exec = executor();
    const result = await exec.execute(workspace, 'sh', ['-c', 'rm -rf /'], {
      allowedCommands: ['npm'],
    });

    expect(result.allowed).toBe(false);
    expect(result.stderr).toContain('not allowed');
    expect(h.state.containers).toHaveLength(0);
  });

  it('rejects a workspace outside the sandbox root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'agentmesh-outside-'));
    try {
      const exec = executor();
      const result = await exec.execute(outside, 'npm', ['test'], { allowedCommands: ['npm'] });

      expect(result.allowed).toBe(false);
      expect(result.stderr).toContain('outside allowed temp directory');
      expect(h.state.containers).toHaveLength(0);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a missing workspace', async () => {
    const exec = executor();
    const result = await exec.execute(join(sandboxRoot, 'nope'), 'npm', ['test'], {
      allowedCommands: ['npm'],
    });

    expect(result.allowed).toBe(false);
    expect(result.stderr).toContain('does not exist');
    expect(h.state.containers).toHaveLength(0);
  });

  it('auto-detects the strategy when command is empty', async () => {
    await writeFile(join(workspace, 'package.json'), '{"name":"t"}', 'utf8');
    const exec = executor();
    const pending = exec.execute(workspace, '', [], { allowedCommands: ['npm', 'python', 'bash'] });

    const container = await waitForContainer();
    expect(container.spec.Cmd).toEqual(['npm', 'test']);

    container.finish(0);
    const result = await pending;
    expect(result.exitCode).toBe(0);
  });

  it('reports unavailable docker instead of throwing', async () => {
    h.state.createError = new Error('connect ENOENT //./pipe/docker_engine');
    const exec = executor();

    const result = await exec.execute(workspace, 'npm', ['test'], { allowedCommands: ['npm'] });

    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('Docker sandbox unavailable');
    expect(result.stderr).toContain('ENOENT');
  });

  it('surfaces runtime failures and still removes the container', async () => {
    h.state.waitError = new Error('container died');
    const exec = executor();

    const result = await exec.execute(workspace, 'npm', ['test'], { allowedCommands: ['npm'] });

    const created = h.state.containers[0];
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('Docker execution error: container died');
    expect(created?.removed).toBe(true);
  });

  it('reports availability and engine info', async () => {
    const exec = executor();
    await expect(exec.isAvailable()).resolves.toBe(true);

    h.state.pingError = new Error('no daemon');
    await expect(exec.isAvailable()).resolves.toBe(false);

    await expect(exec.getInfo()).resolves.toEqual({
      version: '27.0.0',
      containersRunning: 2,
      images: 9,
      memoryBytes: 8 * 1024 * 1024 * 1024,
      cpus: 4,
    });
  });

  it('never runs as root when the host user is root', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
    Object.defineProperty(process, 'getuid', { value: () => 0, configurable: true });
    try {
      const exec = new DockerExecutor({ tmpDir: sandboxRoot });
      expect(exec.config.user).toBe('1000:1000');
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(process, 'getuid');
      else Object.defineProperty(process, 'getuid', descriptor);
    }
  });
});

describe('docker endpoint resolution', () => {
  it('parses tcp endpoints for the socket proxy', () => {
    const endpoint = parseDockerEndpoint('tcp://socket-proxy:2375');
    expect(endpoint.display).toBe('tcp://socket-proxy:2375');
    expect(endpoint.options).toEqual({ host: 'socket-proxy', port: 2375, protocol: 'http' });
  });

  it('defaults the proxy port to 2375', () => {
    expect(parseDockerEndpoint('tcp://socket-proxy').options).toEqual({
      host: 'socket-proxy',
      port: 2375,
      protocol: 'http',
    });
  });

  it('parses unix, bare path and named pipe endpoints', () => {
    expect(parseDockerEndpoint('unix:///var/run/docker.sock').options).toEqual({
      socketPath: '/var/run/docker.sock',
    });
    expect(parseDockerEndpoint('/var/run/docker.sock').display).toBe('unix:///var/run/docker.sock');
    expect(parseDockerEndpoint('npipe:////./pipe/docker_engine').options).toEqual({
      socketPath: '//./pipe/docker_engine',
    });
  });

  it('rejects malformed or unsupported endpoints', () => {
    expect(() => parseDockerEndpoint('')).toThrow(/must not be empty/);
    expect(() => parseDockerEndpoint('ssh://docker@host')).toThrow(/Unsupported Docker endpoint/);
    expect(() => parseDockerEndpoint('unix://var/run/docker.sock')).toThrow(/Invalid unix socket/);
    expect(() => parseDockerEndpoint('npipe://./pipe/docker_engine')).toThrow(/Invalid named pipe/);
    expect(() => parseDockerEndpoint('tcp://host:99999')).toThrow(/Invalid Docker endpoint/);
  });

  it('prefers explicit configuration over DOCKER_HOST', () => {
    const previous = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = 'tcp://from-env:2375';
    try {
      expect(resolveDockerEndpoint(undefined, 'tcp://from-option:2376').display).toBe('tcp://from-option:2376');
      expect(resolveDockerEndpoint(undefined, undefined).display).toBe('tcp://from-env:2375');
      expect(resolveDockerEndpoint('/tmp/docker.sock').display).toBe('unix:///tmp/docker.sock');
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'DOCKER_HOST');
      else process.env.DOCKER_HOST = previous;
    }
  });

  it('exposes the resolved endpoint on the executor', () => {
    const exec = new DockerExecutor({ tmpDir: tmpdir(), dockerHost: 'tcp://socket-proxy:2375' });
    expect(exec.config.dockerEndpoint).toBe('tcp://socket-proxy:2375');
  });
});

describe('sandbox mode selection', () => {
  it('defaults to local and accepts docker', () => {
    expect(resolveSandboxMode(undefined)).toBe('local');
    expect(resolveSandboxMode('')).toBe('local');
    expect(resolveSandboxMode('LOCAL')).toBe('local');
    expect(resolveSandboxMode('docker')).toBe('docker');
  });

  it('fails fast on an unknown mode', () => {
    expect(() => resolveSandboxMode('k8s')).toThrow(/Invalid SANDBOX_MODE/);
  });

  it('builds the executor for the selected mode', () => {
    const local = createExecutor({ mode: 'local' });
    expect(local).toBeInstanceOf(LocalExecutor);

    const docker = createExecutor({ mode: 'docker' });
    expect(docker).toBeInstanceOf(DockerExecutor);
  });
});
