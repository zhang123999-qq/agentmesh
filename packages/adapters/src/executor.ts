/**
 * Executor interface and local implementation for Agent sandbox execution.
 * 
 * MVP: LocalExecutor uses Node.js child_process with os.tmpdir().
 * Future: DockerExecutor for distributed sandbox.
 */

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promises as fs } from 'node:fs';

import type {
  ExecutionStrategy,
} from './execution-strategy.js';

import { NodeExecutionStrategy, detectExecutionStrategy } from './execution-strategy.js';

export interface ExecutionResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly killed: boolean;
  /** Present when validation fails before execution */
  readonly allowed?: boolean;
  readonly retryAfterMs?: number;
}

export interface ExecutorOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly allowedCommands?: readonly string[];
}

export interface Executor {
  execute(
    cwd: string,
    command: string,
    args: readonly string[],
    options: ExecutorOptions
  ): Promise<ExecutionResult>;
}

export interface LocalExecutorOptions extends ExecutorOptions {
  readonly tmpDir?: string;
  /** Optional custom execution strategy */
  readonly strategy?: ExecutionStrategy;
}

/**
 * LocalExecutor executes commands in a temporary directory using Node's child_process.
 * Safety features:
 * - Only allows commands in `allowedCommands` (default: ['npm'])
 * - Enforces timeout with SIGKILL
 * - Limits stdout/stderr size to prevent memory exhaustion
 * - Validates cwd is within temp directory (path traversal protection)
 * - Supports multi-language execution strategies (Node, Python, Bash)
 */
export class LocalExecutor {
  readonly #options: Readonly<{
    timeoutMs: number;
    maxOutputBytes: number;
    allowedCommands: readonly string[];
  }>;
  readonly #tmpDir: string;
  readonly #defaultStrategy: ExecutionStrategy;

  constructor(options: LocalExecutorOptions = {}) {
    const opts = options ?? {};
    this.#options = {
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1024 * 1024,
      allowedCommands: opts.allowedCommands ?? ['npm'],
    };
    this.#tmpDir = opts.tmpDir ?? tmpdir();
    this.#defaultStrategy = opts.strategy ?? new NodeExecutionStrategy();
  }

  /**
   * Execute a command with automatic strategy detection
   * If no command is provided, auto-detects the strategy based on files in cwd
   */
  async execute(
    cwd: string,
    command: string,
    args: readonly string[],
    options: ExecutorOptions = {}
  ): Promise<ExecutionResult> {
    // If no command provided, auto-detect strategy
    if (!command) {
      const strategy = await detectExecutionStrategy(cwd) ?? this.#defaultStrategy;
      const { command: detectedCommand, args: detectedArgs } = strategy.getTestCommand();
      command = detectedCommand;
      args = detectedArgs;
    }
    
    const mergedOptions = {
      timeoutMs: options.timeoutMs ?? this.#options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? this.#options.maxOutputBytes,
      allowedCommands: options.allowedCommands ?? this.#options.allowedCommands,
    };
    
    // Validate command is allowed
    if (!mergedOptions.allowedCommands.includes(command)) {
      return {
        exitCode: null,
        stdout: '',
        stderr: `Command "${command}" not allowed. Allowed: ${mergedOptions.allowedCommands.join(', ')}`,
        timedOut: false,
        killed: false,
        allowed: false,
        retryAfterMs: 0,
      };
    }

    // Validate cwd is within tmpDir (path traversal protection)
    const resolvedCwd = resolve(cwd);
    const resolvedTmpDir = resolve(this.#tmpDir);
    if (!resolvedCwd.startsWith(resolvedTmpDir)) {
      return {
        exitCode: null,
        stdout: '',
        stderr: `Working directory "${cwd}" is outside allowed temp directory "${this.#tmpDir}"`,
        timedOut: false,
        killed: false,
        allowed: false,
        retryAfterMs: 0,
      };
    }

    const maxOutputBytes = options.maxOutputBytes ?? this.#options.maxOutputBytes;
    const timeoutMs = options.timeoutMs ?? this.#options.timeoutMs;

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let killed = false;
      let outputBytes = 0;

      const child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: 'true' }, // Ensure non-interactive mode
      });

      const appendOutput = (buffer: Buffer, target: 'stdout' | 'stderr') => {
        outputBytes += buffer.length;
        if (outputBytes > maxOutputBytes) {
          if (!killed) {
            killed = true;
            child.kill('SIGKILL');
          }
          return;
        }
        if (target === 'stdout') {
          stdout += buffer.toString();
        } else {
          stderr += buffer.toString();
        }
      };

      child.stdout.on('data', (chunk) => appendOutput(chunk, 'stdout'));
      child.stderr.on('data', (chunk) => appendOutput(chunk, 'stderr'));

      const timeoutId = setTimeout(() => {
        timedOut = true;
        killed = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timeoutId);
        if (!killed && !timedOut) {
          resolve({
            exitCode: null,
            stdout,
            stderr: `Spawn error: ${err.message}`,
            timedOut: false,
            killed: false,
          });
        }
      });

      child.on('close', (code, signal) => {
        clearTimeout(timeoutId);
        if (timedOut) {
          resolve({
            exitCode: code,
            stdout: this.#truncate(stdout, maxOutputBytes),
            stderr: this.#truncate(stderr + '\n[Timed out after ' + timeoutMs + 'ms]', maxOutputBytes),
            timedOut: true,
            killed: true,
          });
        } else if (killed) {
          resolve({
            exitCode: code,
            stdout: this.#truncate(stdout, maxOutputBytes),
            stderr: this.#truncate(stderr + (signal ? `\n[Killed by signal: ${signal}]` : ''), maxOutputBytes),
            timedOut: false,
            killed: true,
          });
        } else {
          resolve({
            exitCode: code,
            stdout: this.#truncate(stdout, maxOutputBytes),
            stderr: this.#truncate(stderr, maxOutputBytes),
            timedOut: false,
            killed: false,
          });
        }
      });
    });
  }

  #truncate(text: string, maxBytes: number): string {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= maxBytes) return text;
    const truncated = text.slice(0, Math.floor(maxBytes / 2)); // Rough cut
    return truncated + '\n... [output truncated, exceeded ' + maxBytes + ' bytes]';
  }
}

/**
 * Create a unique temporary directory for a task execution.
 */
export async function createTempTaskDir(taskId: string, baseDir?: string): Promise<string> {
  const base = baseDir ?? tmpdir();
  const dirName = `agentmesh-${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dirPath = join(base, dirName);
  await fs.mkdir(dirPath, { recursive: true });
  return dirPath;
}

/**
 * Clean up a temporary directory recursively.
 * Best effort - logs but doesn't throw on failure.
 */
export async function cleanupTempDir(dirPath: string): Promise<void> {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
  } catch (err) {
    // Best effort - log but don't throw
    console.warn(`[Executor] Failed to cleanup temp dir ${dirPath}:`, err);
  }
}