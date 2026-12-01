/**
 * OpenAIAdapter - implements AgentAdapter using OpenAI-compatible LLM APIs.
 * 
 * Execution model:
 * 1. Register/authenticate with the AgentMesh server (WebSocket + JSON-RPC)
 * 2. Subscribe to `task.awarded` events for this agent
 * 3. On award: fetch task details, build prompt, call LLM, persist output, report completion
 * 4. Handle `task.cancelled` to abort in-flight work
 * 5. All state changes go through the SDK client (progress, complete, fail)
 * 
 * Retry policy:
 * - Up to `maxRetries` attempts with exponential backoff (base: `retryBaseDelayMs`)
 * - Per-attempt timeout controlled by `timeoutMs`
 * - Cancellation via `task.cancelled` event aborts immediately
 */

import type { AgentMeshClient, TaskView } from '@agentmesh/sdk';

import type { AdapterDependencies, AgentAdapterConfig } from './types.js';
import { BaseAgentAdapter } from './base-adapter.js';

export interface OpenAIAdapterConfig extends AgentAdapterConfig {
  readonly provider: 'openai';
  /** Default `https://api.openai.com/v1` or `OPENAI_BASE_URL`. */
  readonly baseUrl?: string;
  /** Default `gpt-4o-mini` or `OPENAI_MODEL`. */
  readonly model?: string;
  /** Per-attempt timeout; default `OPENAI_TIMEOUT_MS` or 60000. */
  readonly timeoutMs?: number;
  /** Retries after the first attempt (0–10, default 3). */
  readonly maxRetries?: number;
  /**
   * First backoff delay in ms; doubles per retry (default 1000). Exposed so
   * tests can exercise the retry path without real multi-second waits.
   */
  readonly retryBaseDelayMs?: number;
  /** Default `OPENAI_API_KEY`. Required either way. */
  readonly apiKey?: string;
  readonly systemPrompt?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  /**
   * When set, the model's full text is written to `<dir>/<taskId>.md` and the
   * artifact reference points at that file. Unset ⇒ reference only
   * (`artifact://llm-output/<taskId>`).
   */
  readonly artifactDir?: string;
}

/** Default built-in prompt; overridable via `OPENAI_SYSTEM_PROMPT`. */
const DEFAULT_SYSTEM_PROMPT =
  'You are an AI agent working in a collaborative task system. ' +
  'You will be given a task with specific requirements. ' +
  'Complete the task and return your work as a clear, well-structured response. ' +
  'Focus on practical, actionable output.';

/** Env reader that also works where `process` is not a Node global. */
function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  const value = env?.[name];
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function validateConfig(config: OpenAIAdapterConfig): void {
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

export class OpenAIAdapter extends BaseAgentAdapter {
  readonly #baseUrl: string;
  readonly #model: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryBaseDelayMs: number;
  readonly #systemPrompt: string;
  readonly #temperature: number;
  readonly #maxTokens: number;
  readonly #apiKey: string;
  readonly #artifactDir: string | undefined;
  readonly #client: AgentMeshClient;
  readonly #unsubscribers: Array<() => void> = [];
  /** Tasks cancelled while we were generating: skip the completion RPC. */
  readonly #cancelled = new Set<string>();

  constructor(deps: AdapterDependencies, config: OpenAIAdapterConfig) {
    validateConfig(config);
    super('openai', deps, config);

    this.#client = deps.client;
    this.#baseUrl = (config.baseUrl ?? readEnv('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1').replace(
      /\/+$/,
      '',
    );
    this.#model = config.model ?? readEnv('OPENAI_MODEL') ?? 'gpt-4o-mini';
    this.#timeoutMs = config.timeoutMs ?? Number.parseInt(readEnv('OPENAI_TIMEOUT_MS') ?? '60000', 10);
    this.#maxRetries = config.maxRetries ?? 3;
    this.#retryBaseDelayMs = config.retryBaseDelayMs ?? 1000;
    this.#systemPrompt = config.systemPrompt ?? readEnv('OPENAI_SYSTEM_PROMPT') ?? DEFAULT_SYSTEM_PROMPT;
    this.#temperature = config.temperature ?? 0.3;
    this.#maxTokens = config.maxTokens ?? 4096;
    this.#artifactDir = config.artifactDir;

    const apiKey = config.apiKey ?? readEnv('OPENAI_API_KEY');
    if (apiKey === undefined) {
      throw new TypeError('OPENAI_API_KEY is required (env or config)');
    }
    this.#apiKey = apiKey;

    this.#unsubscribers.push(
      deps.client.on('task.awarded', (payload) => {
        if (payload.awardeeId !== this.agentId) return;
        void this.executeTask(payload.taskId);
      }),
      deps.client.on('task.cancelled', (payload) => {
        this.#cancelled.add(payload.taskId);
      }),
    );
  }

  override close(): void {
    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    this.#cancelled.clear();
    super.close();
  }

  /**
   * Check if a task has been cancelled.
   * Protected getter for subclasses to access the cancelled set.
   */
  protected isCancelled(taskId: string): boolean {
    return this.#cancelled.has(taskId);
  }

  /**
   * Mark a task as cancelled.
   */
  protected cancelTask(taskId: string): void {
    this.#cancelled.add(taskId);
  }

  /**
   * Mark a task as no longer cancelled (e.g., when it completes).
   * Returns true if the task was previously cancelled.
   */
  protected completeTask(taskId: string): boolean {
    return this.#cancelled.delete(taskId);
  }

  // Protected getters for subclass access to private fields
  protected get model(): string { return this.#model; }
  protected get systemPrompt(): string { return this.#systemPrompt; }
  protected get temperature(): number { return this.#temperature; }
  protected get maxTokens(): number { return this.#maxTokens; }
  protected get maxRetries(): number { return this.#maxRetries; }
  protected get timeoutMs(): number { return this.#timeoutMs; }
  protected get baseUrl(): string { return this.#baseUrl; }
  protected get apiKey(): string { return this.#apiKey; }
  protected get client(): AgentMeshClient { return this.#client; }
  protected get artifactDir(): string | undefined { return this.#artifactDir; }
  protected get retryBaseDelayMs(): number { return this.#retryBaseDelayMs; }

  // ------------------------------------------------------------- execution

  /**
   * Execute a task. Override this method in subclasses to customize task execution.
   */
  protected async executeTask(taskId: string): Promise<void> {
    try {
      // The first progress report is the `awarded → in_progress` CAS.
      await this.progress(taskId, 0, { note: 'LLM execution started' });

      const task = await this.#client.getTask({ taskId });
      const output = await this.#callLLM(this.#buildPrompt(task));
      const artifacts = await this.#persistOutput(taskId, output);

      if (this.#cancelled.delete(taskId)) return;

      await this.progress(taskId, 100, { note: 'LLM execution finished' });
      const latest = await this.#client.getTask({ taskId });
      await this.complete(taskId, latest.version, {
        note: `Completed by ${this.#model}`,
        artifacts,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      try {
        const latest = await this.#client.getTask({ taskId });
        await this.fail(taskId, latest.version, reason);
      } catch {
        // If fail also fails, the error is logged in base class
      }
    }
  }

  /**
   * Build prompt for LLM from task details.
   */
  #buildPrompt(task: TaskView): string {
    return `## Task: ${task.title}

Description: ${task.description.length === 0 ? '(none)' : task.description}
Required Skills: ${task.requiredSkills.length === 0 ? '(none)' : task.requiredSkills.join(', ')}
Budget: ${task.budget}

Please implement the solution following the requirements above.
Output your solution as markdown code blocks with file paths.`;
  }

  /**
   * Call LLM API with prompt.
   */
  async #callLLM(prompt: string): Promise<string> {
    const body = JSON.stringify({
      model: this.#model,
      messages: [
        { role: 'system', content: this.#systemPrompt },
        { role: 'user', content: prompt },
      ],
      temperature: this.#temperature,
      max_tokens: this.#maxTokens,
    });

    let lastError: Error = new Error('LLM call was never attempted');

    for (let attempt = 1; attempt <= this.#maxRetries + 1; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
      try {
        const response = await fetch(`${this.#baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.#apiKey}`,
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
        if (attempt <= this.#maxRetries) {
          await new Promise((resolveDelay) => {
            setTimeout(resolveDelay, this.#retryBaseDelayMs * 2 ** (attempt - 1));
          });
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  /**
   * Persist LLM output as artifact and return artifact references.
   */
  async #persistOutput(taskId: string, output: string): Promise<string[]> {
    if (!this.#artifactDir) {
      return [`artifact://llm-output/${taskId}`];
    }
    const { promises: fs } = await import('node:fs');
    const { mkdir } = await import('node:fs/promises');
    const { join } = await import('node:path');
    
    await mkdir(this.#artifactDir, { recursive: true });
    const filePath = join(this.#artifactDir, `${taskId}.md`);
    await fs.writeFile(filePath, output, 'utf8');
    return [`file://${filePath}`];
  }
}

/** Convenience factory that fills in `provider: 'openai'`. */
export function createOpenAIAdapter(
  deps: AdapterDependencies,
  config: Omit<OpenAIAdapterConfig, 'provider'>,
): OpenAIAdapter {
  return new OpenAIAdapter(deps, { ...config, provider: 'openai' });
}