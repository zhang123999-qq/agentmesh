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

import { NodeExecutionStrategy, detectTestCommand } from './execution-strategy.js';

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
  /** Optional callback for streaming log lines (throttled by caller) */
  readonly onLogLine?: (line: string) => void;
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
    onLogLine?: (line: string) => void;
  }>;
  readonly #tmpDir: string;
  readonly #defaultStrategy: ExecutionStrategy;

  constructor(options: LocalExecutorOptions = {}) {
    const opts = options ?? {};
    this.#options = {
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1024 * 1024,
      allowedCommands: opts.allowedCommands ?? ['npm'],
      ...(opts.onLogLine === undefined ? {} : { onLogLine: opts.onLogLine }),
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
      const detected = await detectTestCommand(cwd);
      const fallback = this.#defaultStrategy.getTestCommand();
      const { command: detectedCommand, args: detectedArgs } = detected ?? fallback;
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
    // Constructor-level callback must keep working: call sites that pass only
    // { timeoutMs } would otherwise silently lose log streaming.
    const onLogLine = options.onLogLine ?? this.#options.onLogLine;

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let killed = false;
      let truncated = false;
      let outputBytes = 0;
      
      // Buffers for line-based streaming
      let stdoutBuffer = '';
      let stderrBuffer = '';
      
      // Throttle log line callbacks (max 10 per second, batch up to 10 lines)
      let logLineBuffer: string[] = [];
      let logLineTimer: ReturnType<typeof setTimeout> | null = null;
      const flushLogBuffer = () => {
        if (logLineBuffer.length > 0 && onLogLine) {
          for (const line of logLineBuffer) {
            onLogLine(line);
          }
          logLineBuffer = [];
        }
      };

      const child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CI: 'true' }, // Ensure non-interactive mode
      });

      // Prefix-append that keeps the buffer inside the byte budget. Once the
      // budget is gone the child is killed and `truncated` records why, so the
      // final output can say so instead of silently losing the tail.
      const appendOutput = (buffer: Buffer, target: 'stdout' | 'stderr') => {
        const remaining = maxOutputBytes - outputBytes;
        let chunk = buffer;
        if (buffer.length > remaining) {
          truncated = true;
          chunk = buffer.subarray(0, Math.max(remaining, 0));
          if (!killed) {
            killed = true;
            child.kill('SIGKILL');
          }
        }
        if (chunk.length === 0) return;
        outputBytes += chunk.length;

        const text = chunk.toString();
        if (target === 'stdout') {
          stdout += text;
          stdoutBuffer += text;
          // Process complete lines
          const lines = stdoutBuffer.split('\n');
          stdoutBuffer = lines.pop() || ''; // Keep incomplete line in buffer
          for (const line of lines) {
            if (line.trim()) {
              logLineBuffer.push(line);
            }
          }
        } else {
          stderr += text;
          stderrBuffer += text;
          const lines = stderrBuffer.split('\n');
          stderrBuffer = lines.pop() || '';
          for (const line of lines) {
            if (line.trim()) {
              logLineBuffer.push(`[stderr] ${line}`);
            }
          }
        }

        // Flush log buffer periodically (max 10 lines or 100ms)
        if (logLineBuffer.length >= 10 && !logLineTimer) {
          logLineTimer = setTimeout(() => {
            logLineTimer = null;
            flushLogBuffer();
          }, 100);
        } else if (!logLineTimer) {
          logLineTimer = setTimeout(() => {
            logLineTimer = null;
            flushLogBuffer();
          }, 100);
        }
      };

      // Single place that turns buffered text into the reported output, so the
      // truncation marker cannot drift between the success and failure paths.
      const finalize = (text: string, suffix?: string): string => {
        const body = suffix === undefined ? text : text.length === 0 ? suffix : `${text}\n${suffix}`;
        return truncated ? `${body}\n... [output truncated, exceeded ${maxOutputBytes} bytes]` : body;
      };

      const timeoutId = setTimeout(() => {
        timedOut = true;
        killed = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk) => appendOutput(chunk, 'stdout'));
      child.stderr.on('data', (chunk) => appendOutput(chunk, 'stderr'));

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
        // Flush any remaining log lines
        if (logLineTimer) {
          clearTimeout(logLineTimer);
          logLineTimer = null;
          flushLogBuffer();
        }
        
        if (timedOut) {
          resolve({
            exitCode: code,
            stdout: finalize(stdout),
            stderr: finalize(stderr, `[Timed out after ${timeoutMs}ms]`),
            timedOut: true,
            killed: true,
          });
        } else if (killed) {
          resolve({
            exitCode: code,
            stdout: finalize(stdout),
            stderr: finalize(stderr, signal ? `[Killed by signal: ${signal}]` : undefined),
            timedOut: false,
            killed: true,
          });
        } else {
          resolve({
            exitCode: code,
            stdout: finalize(stdout),
            stderr: finalize(stderr),
            timedOut: false,
            killed: false,
          });
        }
      });
    });
  }
}

/**
 * Create a unique temporary directory for a task execution.
 *
 * The directory is made world-writable with the sticky bit (1777) because the
 * sandbox container runs as a *different* uid than the worker that creates it:
 * without this the container can read the generated files but cannot write the
 * artifacts back. chmod is a no-op on Windows, where the mode is emulated.
 */
export async function createTempTaskDir(taskId: string, baseDir?: string): Promise<string> {
  const base = baseDir ?? tmpdir();
  const dirName = `agentmesh-${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const dirPath = join(base, dirName);
  await fs.mkdir(dirPath, { recursive: true });
  try {
    await fs.chmod(dirPath, 0o1777);
  } catch (err) {
    // Never fail the job over a permission hint we cannot apply (e.g. Windows).
    console.warn(`[Executor] Could not relax permissions on ${dirPath}:`, err);
  }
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