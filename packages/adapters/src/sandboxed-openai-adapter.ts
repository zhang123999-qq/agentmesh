/**
 * SandboxedOpenAIAdapter - extends OpenAIAdapter with real code execution capabilities.
 * 
 * Execution flow:
 * 1. Receive task.awarded event
 * 2. Fetch task details (build prompt from task description, skills, etc.)
 * 3. Call LLM with prompt requesting code in markdown format
 * 4. Parse markdown to extract files
 * 5. Enqueue the files (in-process, or to a sandbox worker via BullMQ)
 * 6. Worker writes them to a throwaway workspace and runs the detected tests
 * 7. On success: turn produced files into artifacts, report task.complete
 * 8. On failure/timeout: report task.fail with the executor's stdout/stderr
 * 9. The worker always removes the temporary directory
 */

import type { AgentMeshClient, TaskView } from '@agentmesh/sdk';

import type { AdapterDependencies } from './types.js';
import { OpenAIAdapter, type OpenAIAdapterConfig } from './openai-adapter.js';
import { type Executor } from './executor.js';
import { createExecutor, resolveSandboxMode, type SandboxMode } from './docker-executor.js';
import { parseMarkdownCodeBlocks } from './markdown-parser.js';
import {
  InMemorySandboxQueue,
  SandboxJobError,
  type SandboxJobQueue,
  type SandboxJobResult,
} from './sandbox-queue.js';

declare const process: {
  env: Record<string, string | undefined>;
};

export interface SandboxedOpenAIAdapterConfig extends OpenAIAdapterConfig {
  /** Sandbox execution options */
  readonly executorOptions?: {
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
  };
  /** Prompt template for code generation tasks */
  readonly codeGenerationPrompt?: string;
  /**
   * Sandbox backend override. Defaults to `SANDBOX_MODE` (`local` when unset).
   * `local` runs on the host (demo only); `docker` uses container isolation.
   */
  readonly sandboxMode?: SandboxMode;
  /**
   * Remote execution queue. When set, the generated files are sent to a sandbox
   * worker (BullMQ in production) instead of running in-process; the task is
   * only completed after the worker reports a result. When omitted, execution
   * stays in-process through an {@link InMemorySandboxQueue}.
   */
  readonly queue?: SandboxJobQueue;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function validateConfig(config: SandboxedOpenAIAdapterConfig): void {
  if (config.provider !== 'openai') {
    throw new TypeError("provider must be 'openai'");
  }
  if (config.baseUrl !== undefined) requireNonEmpty(config.baseUrl, 'baseUrl');
  if (config.model !== undefined) requireNonEmpty(config.model, 'model');
  if (config.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1000) {
      throw new TypeError('timeoutMs must be a positive integer >= 1000');
    }
  }
  if (config.maxRetries !== undefined) {
    if (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 10) {
      throw new TypeError('maxRetries must be an integer between 0 and 10');
    }
  }
  if (config.temperature !== undefined) {
    if (typeof config.temperature !== 'number' || config.temperature < 0 || config.temperature > 2) {
      throw new TypeError('temperature must be a number between 0 and 2');
    }
  }
  if (config.maxTokens !== undefined) {
    if (!Number.isSafeInteger(config.maxTokens) || config.maxTokens < 1) {
      throw new TypeError('maxTokens must be a positive integer');
    }
  }
}

const DEFAULT_CODE_GEN_PROMPT = 
  '## Task: {title}\n\n' +
  'Description: {description}\n' +
  'Required Skills: {skills}\n' +
  'Budget: {budget}\n\n' +
  'Please implement the solution following the requirements above.\n' +
  'Output your solution as markdown code blocks with file paths.';

export class SandboxedOpenAIAdapter extends OpenAIAdapter {
  #executor: Executor;
  #queue: SandboxJobQueue;
  readonly #remoteQueue: SandboxJobQueue | undefined;
  readonly #allowedCommands: readonly string[] = ['npm', 'python', 'python3', 'bash'];
  readonly #codeGenPrompt: string;
  readonly #executorOptions: { timeoutMs: number; maxOutputBytes: number };
  readonly #sandboxMode: SandboxMode;
  readonly #client: AgentMeshClient;

  constructor(deps: AdapterDependencies, config: SandboxedOpenAIAdapterConfig) {
    validateConfig(config);
    super(deps, config);

    this.#client = deps.client;
    this.#executorOptions = {
      timeoutMs: config.executorOptions?.timeoutMs ?? 30_000,
      maxOutputBytes: config.executorOptions?.maxOutputBytes ?? 1024 * 1024, // 1 MB
    };
    this.#sandboxMode = config.sandboxMode ?? resolveSandboxMode();
    if (this.#sandboxMode !== 'local' && this.#sandboxMode !== 'docker') {
      throw new TypeError(`sandboxMode must be 'local' or 'docker', received "${String(this.#sandboxMode)}"`);
    }
    this.#executor = this.#createSandboxExecutor();
    this.#remoteQueue = config.queue;
    this.#queue = this.#remoteQueue ?? new InMemorySandboxQueue(this.#executor);
    this.#codeGenPrompt = config.codeGenerationPrompt ?? process.env.SANDBOX_CODE_GEN_PROMPT ?? DEFAULT_CODE_GEN_PROMPT;
  }

  #createSandboxExecutor(): Executor {
    return createExecutor({
      mode: this.#sandboxMode,
      timeoutMs: this.#executorOptions.timeoutMs,
      maxOutputBytes: this.#executorOptions.maxOutputBytes,
      allowedCommands: this.#allowedCommands,
    });
  }

  /**
   * Main execution loop - called when task.awarded event is received.
   * Overrides the base class executeTask to add sandbox execution.
   */
  protected override async executeTask(taskId: string): Promise<void> {
    try {
      // First progress report (awarded -> in_progress CAS)
      await this.progress(taskId, 0, { note: 'Sandbox execution started' });

      // Fetch task details for prompt building
      const task = await this.#client.getTask({ taskId });
      const prompt = this.#buildPrompt(task);
      
      // Call LLM
      const output = await this.#callLLM(prompt);
      
      // Parse LLM output to extract files
      const { files, errors } = parseMarkdownCodeBlocks(output);
      
      if (errors.length > 0) {
        const errorMsg = errors.map(e => `${e.code}: ${e.message} (line ${e.line})`).join('; ');
        throw new Error(`LLM output parsing failed: ${errorMsg}`);
      }
      
      if (files.length === 0) {
        throw new Error('LLM returned no valid code blocks');
      }

      // Hand the files to the sandbox queue. Local runs execute immediately in
      // this process; a BullMQ queue ships the same payload to a worker and
      // resolves only after the container finishes.
      await this.progress(taskId, 50, { note: 'Running tests in sandbox' });

      let result: SandboxJobResult;
      try {
        result = await this.#queue.enqueue(
          {
            taskId,
            files,
            timeoutMs: this.#executorOptions.timeoutMs,
            maxOutputBytes: this.#executorOptions.maxOutputBytes,
            allowedCommands: [...this.#allowedCommands],
          },
          {
            onLogLine: (line: string) => {
              // Throttle progress updates to max 10 per second
              this._throttledProgress(taskId, 50, { note: 'Running tests in sandbox', logLine: line });
            },
          },
        );
      } catch (error) {
        if (this.isCancelled(taskId)) return;
        throw error;
      }

      // Check if cancelled while the job was queued/running
      if (this.isCancelled(taskId)) return;

      // Progress: complete
      await this.progress(taskId, 100, { note: 'Tests passed, completing task' });

      // Get latest task version for complete
      const latestTask = await this.#client.getTask({ taskId });

      // Files produced by the job become the task artifacts
      const artifacts = result.files.map(
        (file) => `data:text/plain;base64,${Buffer.from(file.content, 'utf8').toString('base64')}`,
      );

      await this.complete(taskId, latestTask.version, {
        note: `Sandbox execution completed successfully. Tests passed.`,
        artifacts,
        executionLog: {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          killed: result.killed,
        },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        const latestTask = await this.#client.getTask({ taskId });
        // Get the executor result if available (attached to error)
        const executionLog = error instanceof SandboxJobError ? error.result : undefined;
        await this.fail(taskId, latestTask.version, reason, {
          stdout: executionLog?.stdout ?? '',
          stderr: executionLog?.stderr ?? reason,
          exitCode: executionLog?.exitCode ?? null,
          timedOut: executionLog?.timedOut ?? false,
          killed: executionLog?.killed ?? false,
        });
      } catch {
        // If fail also fails, the error is logged in base class
        this.#emitError(taskId, error);
      }
    }
  }

  /**
   * Build prompt for LLM from task details.
   */
  #buildPrompt(task: TaskView): string {
    return this.#codeGenPrompt
      .replace('{title}', task.title)
      .replace('{description}', task.description.length === 0 ? '(none)' : task.description)
      .replace('{skills}', task.requiredSkills.length === 0 ? '(none)' : task.requiredSkills.join(', '))
      .replace('{budget}', String(task.budget));
  }

  /**
   * Call LLM API with prompt.
   */
  async #callLLM(prompt: string): Promise<string> {
    const body = JSON.stringify({
      model: this.model,
      messages: [
        { role: 'system', content: this.systemPrompt },
        { role: 'user', content: prompt },
      ],
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    });

    let lastError: Error = new Error('LLM call was never attempted');

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 500);
          throw new Error(`LLM API error: ${response.status} ${response.statusText} ${detail}`.trim());
        }
        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
        };
        const content = data.choices?.[0]?.message?.content?.trim() ?? '';
        if (content.length === 0) throw new Error('LLM returned an empty response');
        return content;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt <= this.maxRetries) {
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, 1000 * 2 ** (attempt - 1));
          });
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
    }

  /**
   * Collect generated artifacts from the sandbox directory.
   * Reads all files and returns them with their content for the complete payload.
   */
  #emitError(taskId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[SandboxedOpenAIAdapter] task ${taskId} failed: ${message}`);
  }

  override close(): void {
    super.close();
    this.#executor = this.#createSandboxExecutor();
    // A remote queue survives close() (it is shared infrastructure); only the
    // in-process queue is rebuilt around the new executor.
    this.#queue = this.#remoteQueue ?? new InMemorySandboxQueue(this.#executor);
  }
}

/** Convenience factory that fills in `provider: 'openai'`. */
export function createSandboxedOpenAIAdapter(
  deps: AdapterDependencies,
  config: Omit<SandboxedOpenAIAdapterConfig, 'provider'>,
): SandboxedOpenAIAdapter {
  return new SandboxedOpenAIAdapter(deps, { ...config, provider: 'openai' });
}