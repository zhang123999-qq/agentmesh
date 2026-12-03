/**
 * DockerExecutor — container-isolated sandbox execution.
 *
 * Isolation model (defense in depth):
 * - Network disabled (`NetworkMode: 'none'` + `NetworkDisabled: true`)
 * - Read-only root filesystem; only the bind-mounted task directory is writable
 * - Non-root user; host UID/GID is reused so bind-mounted files stay readable
 * - All Linux capabilities dropped, `no-new-privileges`, never privileged
 * - CPU quota, memory hard limit (swap disabled), PID ceiling, tmpfs size cap
 * - Wall-clock timeout enforced by killing the container
 *
 * The task directory is the only host path exposed to the container, and it is
 * validated to live under `tmpDir` (symlinks resolved) before the mount.
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { platform } from 'node:os';
import { resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import Docker from 'dockerode';

import type { ExecutionResult, Executor, ExecutorOptions } from './executor.js';
import { LocalExecutor } from './executor.js';
import { NodeExecutionStrategy, detectExecutionStrategy } from './execution-strategy.js';

export type SandboxMode = 'local' | 'docker';

export interface DockerExecutorOptions extends ExecutorOptions {
  /** Sandbox image containing node + python + bash. */
  readonly image?: string;
  /** CPU quota in microseconds per 100ms period (50_000 = 0.5 core). */
  readonly cpuQuota?: number;
  /** Hard memory limit in bytes (swap is disabled by setting MemorySwap = Memory). */
  readonly memoryBytes?: number;
  /** Maximum number of processes/threads inside the container. */
  readonly pidsLimit?: number;
  /** `none` isolates the sandbox from any network. */
  readonly networkMode?: 'none' | 'bridge';
  /** Mount the root filesystem read-only. */
  readonly readonlyRootfs?: boolean;
  /** Size of the in-container `/tmp` tmpfs, in bytes. */
  readonly tmpfsBytes?: number;
  /** Host directory that task workspaces must live under. */
  readonly tmpDir?: string;
  /** Docker Engine socket / named pipe. */
  readonly dockerSocketPath?: string;
  /** Container user, `uid:gid`. Defaults to the host user, never root. */
  readonly user?: string;
  /** Container path the task directory is mounted at. */
  readonly mountPath?: string;
  /**
   * Docker API endpoint: `tcp://host:port`, `unix:///path` or `npipe:////./pipe/name`.
   * Falls back to `DOCKER_HOST`, then the platform default socket. In production
   * point this at a socket proxy instead of the raw daemon socket.
   */
  readonly dockerHost?: string;
}

export interface DockerInfo {
  readonly version: string;
  readonly containersRunning: number;
  readonly images: number;
  readonly memoryBytes: number;
  readonly cpus: number;
}

const MiB = 1024 * 1024;

const DEFAULT_ALLOWED_COMMANDS = ['npm', 'python3', 'python', 'bash', 'node'] as const;

const DEFAULTS = {
  image: 'agentmesh/sandbox:latest',
  cpuQuota: 50_000, // 0.5 CPU (period is 100_000µs)
  cpuPeriod: 100_000,
  memoryBytes: 256 * MiB,
  pidsLimit: 64,
  networkMode: 'none' as const,
  readonlyRootfs: true,
  tmpfsBytes: 16 * MiB,
  mountPath: '/workspace',
  timeoutMs: 120_000,
  maxOutputBytes: MiB,
};

export interface DockerExecutorConfig {
  readonly image: string;
  readonly cpuQuota: number;
  readonly memoryBytes: number;
  readonly pidsLimit: number;
  readonly networkMode: 'none' | 'bridge';
  readonly readonlyRootfs: boolean;
  readonly tmpfsBytes: number;
  readonly tmpDir: string;
  readonly mountPath: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly allowedCommands: readonly string[];
  readonly user: string;
  /** Resolved endpoint, for logs/health output (never contains credentials). */
  readonly dockerEndpoint: string;
  readonly onLogLine: ((line: string) => void) | undefined;
}

type Rejection = { readonly ok: false; readonly reason: string };
type Accepted = { readonly ok: true; readonly path: string };

export interface DockerEndpoint {
  /** Human-readable endpoint (`tcp://socket-proxy:2375`, `unix:///var/run/docker.sock`). */
  readonly display: string;
  readonly options: Docker.DockerOptions;
}

function platformDefaultHost(): string {
  return platform() === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
}

/**
 * Resolve a Docker endpoint without ever falling back to a broader transport.
 * Priority: explicit socket path > explicit host > `DOCKER_HOST` > platform default.
 */
export function resolveDockerEndpoint(explicitSocketPath?: string, explicitHost?: string): DockerEndpoint {
  const raw = explicitSocketPath ?? explicitHost ?? process.env.DOCKER_HOST ?? platformDefaultHost();
  return parseDockerEndpoint(raw);
}

export function parseDockerEndpoint(raw: string): DockerEndpoint {
  const value = raw.trim();
  if (value === '') throw new TypeError('Docker endpoint must not be empty');

  if (value.startsWith('unix://')) {
    const socketPath = value.slice('unix://'.length);
    if (!socketPath.startsWith('/')) throw new TypeError(`Invalid unix socket path "${value}"`);
    return { display: value, options: { socketPath } };
  }

  if (value.startsWith('npipe://')) {
    const socketPath = value.slice('npipe://'.length);
    if (!socketPath.startsWith('//')) throw new TypeError(`Invalid named pipe "${value}"`);
    return { display: value, options: { socketPath } };
  }

  if (value.startsWith('tcp://') || value.startsWith('http://')) {
    let url: URL;
    try {
      url = new URL(value.replace(/^tcp:\/\//, 'http://'));
    } catch {
      throw new TypeError(`Invalid Docker endpoint "${value}"`);
    }
    const port = url.port === '' ? 2375 : Number(url.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      throw new TypeError(`Invalid Docker endpoint port in "${value}"`);
    }
    // The socket proxy speaks plain HTTP on an internal network; TLS endpoints
    // are expected to be terminated elsewhere and are intentionally unsupported.
    return { display: value, options: { host: url.hostname, port, protocol: 'http' } };
  }

  if (value.startsWith('/')) return { display: `unix://${value}`, options: { socketPath: value } };

  throw new TypeError(`Unsupported Docker endpoint "${value}". Use tcp://, unix:// or npipe://`);
}

function defaultUser(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  // Never run untrusted code as root, even if the server itself runs as root.
  if (uid === 0) return '1000:1000';
  return `${uid}:${gid}`;
}

function isInside(root: string, candidate: string): boolean {
  const caseFold = platform() === 'win32' ? (value: string) => value.toLowerCase() : (value: string) => value;
  const normalRoot = caseFold(root).replace(/[\\/]+$/, '');
  const normalCandidate = caseFold(candidate);
  return normalCandidate === normalRoot || normalCandidate.startsWith(normalRoot + sep);
}

function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  return text.slice(0, Math.floor(maxBytes / 2)) + `\n... [output truncated, exceeded ${maxBytes} bytes]`;
}

function rejected(stderr: string): ExecutionResult {
  return { exitCode: null, stdout: '', stderr, timedOut: false, killed: false, allowed: false, retryAfterMs: 0 };
}

/**
 * Collects a multiplexed Docker log stream (`Tty: false`), enforces the output
 * budget and turns complete lines into `onLogLine` callbacks (batched, max 10
 * lines or 100ms, mirroring LocalExecutor's throttling).
 */
class OutputCollector {
  #frames: Buffer = Buffer.alloc(0);
  readonly #stdoutDecoder = new StringDecoder('utf8');
  readonly #stderrDecoder = new StringDecoder('utf8');
  readonly #stdout: string[] = [];
  readonly #stderr: string[] = [];
  readonly #pending: string[] = [];
  readonly #maxBytes: number;
  readonly #onLine: ((line: string) => void) | undefined;
  readonly #onExceeded: () => void;
  #bytes = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  truncated = false;
  exceeded = false;

  constructor(maxBytes: number, onLine: ((line: string) => void) | undefined, onExceeded: () => void) {
    this.#maxBytes = maxBytes;
    this.#onLine = onLine;
    this.#onExceeded = onExceeded;
  }

  push(chunk: Buffer): void {
    this.#frames = this.#frames.length === 0 ? chunk : Buffer.concat([this.#frames, chunk]);
    while (this.#frames.length >= 8) {
      const streamType = this.#frames.readUInt8(0);
      const size = this.#frames.readUInt32BE(4);
      if (this.#frames.length < 8 + size) break;
      const payload = this.#frames.subarray(8, 8 + size);
      this.#frames = this.#frames.subarray(8 + size);
      if (streamType === 1) this.#append(payload, 'stdout');
      else if (streamType === 2) this.#append(payload, 'stderr');
    }
  }

  #append(payload: Buffer, target: 'stdout' | 'stderr'): void {
    if (this.exceeded) return;
    this.#bytes += payload.length;
    if (this.#bytes > this.#maxBytes) {
      this.exceeded = true;
      this.truncated = true;
      this.#onExceeded();
      return;
    }

    const decoder = target === 'stdout' ? this.#stdoutDecoder : this.#stderrDecoder;
    const text = decoder.write(payload);
    if (text.length === 0) return;
    (target === 'stdout' ? this.#stdout : this.#stderr).push(text);

    if (target === 'stdout') {
      this.#splitLines(text, '');
    } else {
      this.#splitLines(text, '[stderr] ');
    }
  }

  #rest: { stdout: string; stderr: string } = { stdout: '', stderr: '' };

  #splitLines(text: string, prefix: string): void {
    const streamName = prefix === '' ? 'stdout' : 'stderr';
    const buffered = this.#rest[streamName] + text;
    const lines = buffered.split('\n');
    this.#rest[streamName] = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim().length > 0) this.#pending.push(prefix + line);
    }
    this.#scheduleFlush();
  }

  #scheduleFlush(): void {
    if (this.#onLine === undefined) return;
    if (this.#pending.length >= 10) {
      this.flushLines();
      return;
    }
    if (this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.flushLines();
      }, 100);
    }
  }

  flushLines(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#pending.length === 0 || this.#onLine === undefined) {
      this.#pending.length = 0;
      return;
    }
    for (const line of this.#pending) this.#onLine(line);
    this.#pending.length = 0;
  }

  /** Flush decoders, emit the trailing partial line, and stop the timer. */
  finish(): void {
    const stdoutTail = this.#stdoutDecoder.end();
    const stderrTail = this.#stderrDecoder.end();
    if (stdoutTail.length > 0) {
      this.#stdout.push(stdoutTail);
      this.#rest.stdout += stdoutTail;
    }
    if (stderrTail.length > 0) {
      this.#stderr.push(stderrTail);
      this.#rest.stderr += stderrTail;
    }
    if (this.#rest.stdout.trim().length > 0) this.#pending.push(this.#rest.stdout);
    if (this.#rest.stderr.trim().length > 0) this.#pending.push(`[stderr] ${this.#rest.stderr}`);
    this.#rest = { stdout: '', stderr: '' };
    this.flushLines();
  }

  get stdout(): string {
    return this.#stdout.join('');
  }

  get stderr(): string {
    return this.#stderr.join('');
  }
}

interface ContainerRunRequest {
  readonly workspace: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly onLogLine: ((line: string) => void) | undefined;
}

export class DockerExecutor implements Executor {
  readonly #docker: Docker;
  readonly #config: DockerExecutorConfig;

  constructor(options: DockerExecutorOptions = {}) {
    const endpoint = resolveDockerEndpoint(options.dockerSocketPath, options.dockerHost);
    this.#config = {
      image: options.image ?? DEFAULTS.image,
      cpuQuota: options.cpuQuota ?? DEFAULTS.cpuQuota,
      memoryBytes: options.memoryBytes ?? DEFAULTS.memoryBytes,
      pidsLimit: options.pidsLimit ?? DEFAULTS.pidsLimit,
      networkMode: options.networkMode ?? DEFAULTS.networkMode,
      readonlyRootfs: options.readonlyRootfs ?? DEFAULTS.readonlyRootfs,
      tmpfsBytes: options.tmpfsBytes ?? DEFAULTS.tmpfsBytes,
      tmpDir: resolve(options.tmpDir ?? tmpdir()),
      mountPath: options.mountPath ?? DEFAULTS.mountPath,
      timeoutMs: options.timeoutMs ?? DEFAULTS.timeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULTS.maxOutputBytes,
      allowedCommands: options.allowedCommands ?? DEFAULT_ALLOWED_COMMANDS,
      user: options.user ?? defaultUser(),
      dockerEndpoint: endpoint.display,
      onLogLine: options.onLogLine,
    };

    this.#docker = new Docker(endpoint.options);
  }

  get config(): Readonly<DockerExecutorConfig> {
    return this.#config;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.#docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async getInfo(): Promise<DockerInfo> {
    const info = await this.#docker.info();
    return {
      version: String(info.ServerVersion ?? ''),
      containersRunning: Number(info.ContainersRunning ?? 0),
      images: Number(info.Images ?? 0),
      memoryBytes: Number(info.MemTotal ?? 0),
      cpus: Number(info.NCPU ?? 0),
    };
  }

  async execute(
    cwd: string,
    command: string,
    args: readonly string[],
    options: ExecutorOptions = {},
  ): Promise<ExecutionResult> {
    const allowedCommands = options.allowedCommands ?? this.#config.allowedCommands;

    let resolvedCommand = command;
    let resolvedArgs: readonly string[] = args;
    if (resolvedCommand.length === 0) {
      const strategy = (await detectExecutionStrategy(cwd)) ?? new NodeExecutionStrategy();
      const detected = strategy.getTestCommand();
      resolvedCommand = detected.command;
      resolvedArgs = detected.args;
    }

    if (!allowedCommands.includes(resolvedCommand)) {
      return rejected(
        `Command "${resolvedCommand}" not allowed. Allowed: ${allowedCommands.join(', ')}`,
      );
    }

    const workspace = await this.#resolveWorkspace(cwd);
    if (!workspace.ok) return rejected(workspace.reason);

    return this.#runContainer({
      workspace: workspace.path,
      command: resolvedCommand,
      args: resolvedArgs,
      timeoutMs: options.timeoutMs ?? this.#config.timeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? this.#config.maxOutputBytes,
      onLogLine: options.onLogLine ?? this.#config.onLogLine,
    });
  }

  /** Reject anything outside the sandbox root, after resolving symlinks. */
  async #resolveWorkspace(cwd: string): Promise<Accepted | Rejection> {
    let real: string;
    try {
      real = await fs.realpath(resolve(cwd));
    } catch {
      return { ok: false, reason: `Working directory "${cwd}" does not exist` };
    }

    let root: string;
    try {
      root = await fs.realpath(this.#config.tmpDir);
    } catch {
      return { ok: false, reason: `Sandbox root "${this.#config.tmpDir}" does not exist` };
    }

    if (!isInside(root, real)) {
      return {
        ok: false,
        reason: `Working directory "${cwd}" is outside allowed temp directory "${this.#config.tmpDir}"`,
      };
    }

    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      return { ok: false, reason: `Working directory "${cwd}" is not a directory` };
    }

    return { ok: true, path: real };
  }

  async #runContainer(request: ContainerRunRequest): Promise<ExecutionResult> {
    const { timeoutMs, maxOutputBytes } = request;

    let container: Docker.Container;
    try {
      container = await this.#docker.createContainer(this.#containerSpec(request));
    } catch (error) {
      return {
        exitCode: null,
        stdout: '',
        stderr: `Docker sandbox unavailable: ${describeError(error)}`,
        timedOut: false,
        killed: false,
        allowed: true,
      };
    }

    let timedOut = false;
    let killed = false;
    let exitCode: number | null = null;
    let failure: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const collector = new OutputCollector(maxOutputBytes, request.onLogLine, () => {
      killed = true;
      void container.kill().catch(() => undefined);
    });

    try {
      // Attach before start so early output is not lost.
      const stream = await container.attach({ stream: true, stdout: true, stderr: true });
      stream.on('data', (chunk: Buffer) => collector.push(chunk));
      stream.on('error', () => undefined);

      await container.start();

      timer = setTimeout(() => {
        timedOut = true;
        killed = true;
        void container.kill().catch(() => undefined);
      }, timeoutMs);

      const status = await container.wait();
      exitCode = typeof status?.StatusCode === 'number' ? status.StatusCode : null;
    } catch (error) {
      failure = describeError(error);
    } finally {
      if (timer !== null) clearTimeout(timer);
      collector.finish();
      await container.remove({ force: true }).catch(() => undefined);
    }

    let stdout = truncate(collector.stdout, maxOutputBytes);
    let stderr = collector.stderr;

    if (failure !== null) {
      return {
        exitCode: null,
        stdout,
        stderr: truncate(`${stderr}${stderr.length > 0 ? '\n' : ''}Docker execution error: ${failure}`, maxOutputBytes),
        timedOut,
        killed,
        allowed: true,
      };
    }

    if (timedOut) {
      stderr += `${stderr.length > 0 ? '\n' : ''}[Timed out after ${timeoutMs}ms]`;
    } else if (collector.exceeded) {
      stderr += `${stderr.length > 0 ? '\n' : ''}[Output exceeded ${maxOutputBytes} bytes, container killed]`;
    }

    // Keep the head of stdout within budget even before the final truncation.
    stdout = truncate(stdout, maxOutputBytes);

    return { exitCode, stdout, stderr: truncate(stderr, maxOutputBytes), timedOut, killed, allowed: true };
  }

  #containerSpec(request: ContainerRunRequest): Docker.ContainerCreateOptions {
    const config = this.#config;
    const tmpfsFlags = `rw,nosuid,nodev,size=${config.tmpfsBytes}`;

    return {
      Image: config.image,
      Cmd: [request.command, ...request.args],
      WorkingDir: config.mountPath,
      User: config.user,
      Tty: false,
      OpenStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      NetworkDisabled: config.networkMode === 'none',
      StopTimeout: 1,
      Env: [
        'CI=true',
        'TERM=dumb',
        'HOME=/tmp',
        'TMPDIR=/tmp',
        'npm_config_cache=/tmp/.npm',
        'PYTHONDONTWRITEBYTECODE=1',
      ],
      HostConfig: {
        Mounts: [
          {
            Type: 'bind',
            Source: request.workspace,
            Target: config.mountPath,
            ReadOnly: false,
          },
        ],
        CpuQuota: config.cpuQuota,
        CpuPeriod: DEFAULTS.cpuPeriod,
        Memory: config.memoryBytes,
        MemorySwap: config.memoryBytes, // equal to Memory => swap disabled
        PidsLimit: config.pidsLimit,
        NetworkMode: config.networkMode,
        ReadonlyRootfs: config.readonlyRootfs,
        Privileged: false,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        Tmpfs: { '/tmp': tmpfsFlags },
        AutoRemove: false,
      },
    };
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Resolve the executor mode from `SANDBOX_MODE` (`local` | `docker`).
 * Unknown values fail fast instead of silently downgrading isolation.
 */
export function resolveSandboxMode(value: string | undefined = process.env.SANDBOX_MODE): SandboxMode {
  const mode = (value ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'local') return 'local';
  if (mode === 'docker') return 'docker';
  throw new TypeError(`Invalid SANDBOX_MODE "${value}". Expected "local" or "docker".`);
}

export interface SandboxExecutorConfig extends DockerExecutorOptions {
  readonly mode?: SandboxMode;
}

/**
 * Build the executor selected by `SANDBOX_MODE` (default: local).
 * Local keeps demo/dev behaviour; docker is the production-safe path.
 */
export function createExecutor(config: SandboxExecutorConfig = {}): Executor {
  const mode = config.mode ?? resolveSandboxMode();
  if (mode === 'docker') return new DockerExecutor(config);

  return new LocalExecutor({
    tmpDir: config.tmpDir,
    timeoutMs: config.timeoutMs,
    maxOutputBytes: config.maxOutputBytes,
    allowedCommands: config.allowedCommands,
    onLogLine: config.onLogLine,
  });
}
