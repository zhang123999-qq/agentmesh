/**
 * `OpenAIAdapter` — an adapter that actually executes work through an
 * OpenAI-compatible chat-completions endpoint (OpenAI, DeepSeek, Kimi, Ollama…).
 *
 * Execution loop (one award → one deliverable):
 *
 *   task.awarded (awardee == me)
 *     → progress 0%   (first progress is the awarded → in_progress CAS)
 *     → GET task      (fresh version, prompt material)
 *     → POST /chat/completions (AbortController timeout + exponential retry)
 *     → progress 100% (in place, no version bump)
 *     → complete { expectedVersion, artifacts }
 *   on any failure → fail { expectedVersion, reason }
 *
 * Design boundaries (see docs/decisions.md「OpenAI 兼容适配器实现」):
 *  - credentials come from config or `OPENAI_API_KEY`; never logged or persisted;
 *  - the model returns **plain text**; it is never executed;
 *  - artifacts stay *references* (the wire contract caps each at 2048 chars), so
 *    the text itself is written to disk only when `artifactDir` is configured.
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

interface ChatCompletionRequest {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  temperature?: number;
  max_tokens?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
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
  if (config.artifactDir !== undefined) requireNonEmpty(config.artifactDir, 'artifactDir');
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
  if (config.retryBaseDelayMs !== undefined) {
    if (!Number.isSafeInteger(config.retryBaseDelayMs) || config.retryBaseDelayMs < 0) {
      throw new TypeError('retryBaseDelayMs must be a non-negative integer');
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
        void this.#executeTask(payload.taskId);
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

  // ------------------------------------------------------------- execution

  async #executeTask(taskId: string): Promise<void> {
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
        // The task may already be gone or moved on; the failure is logged below.
      }
      this.#emitError(taskId, error);
    }
  }

  #emitError(taskId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    // Structured single-line log; no prompt/secret content.
    console.error(`[OpenAIAdapter] task ${taskId} failed: ${message}`);
  }

  /** Write the model output next to the workspace DB, or fall back to a reference. */
  async #persistOutput(taskId: string, text: string): Promise<string[]> {
    if (this.#artifactDir === undefined) {
      return [`artifact://llm-output/${taskId}`];
    }
    try {
      const [{ mkdir, writeFile }, { join }] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
      ]);
      await mkdir(this.#artifactDir, { recursive: true });
      const file = join(this.#artifactDir, `${taskId}.md`);
      await writeFile(file, text, 'utf8');
      return [`file://${file.replace(/\\/g, '/')}`];
    } catch {
      return [`artifact://llm-output/${taskId}`];
    }
  }

  #buildPrompt(task: TaskView): string {
    return [
      `## Task: ${task.title}`,
      '',
      `Description: ${task.description.length === 0 ? '(none)' : task.description}`,
      `Required Skills: ${task.requiredSkills.length === 0 ? '(none)' : task.requiredSkills.join(', ')}`,
      `Budget: ${task.budget}`,
      `Status: ${task.status}`,
      '',
      'Please complete this task and provide your deliverable as a clear response.',
    ].join('\n');
  }

  #buildRequest(prompt: string): ChatCompletionRequest {
    return {
      model: this.#model,
      messages: [
        { role: 'system', content: this.#systemPrompt },
        { role: 'user', content: prompt },
      ],
      temperature: this.#temperature,
      max_tokens: this.#maxTokens,
    };
  }

  /**
   * One chat-completions call with a hard per-attempt timeout, retried with
   * exponential backoff (1s, 2s, 4s…) up to `maxRetries`.
   */
  async #callLLM(prompt: string): Promise<string> {
    const body = JSON.stringify(this.#buildRequest(prompt));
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
        const data = (await response.json()) as ChatCompletionResponse;
        const content = data.choices?.[0]?.message?.content?.trim() ?? '';
        if (content.length === 0) throw new Error('LLM returned an empty response');
        return content;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const isAbort = lastError.name === 'AbortError';
        if (isAbort) lastError = new Error(`LLM call timed out after ${this.#timeoutMs}ms`);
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
}

/** Convenience factory that fills in `provider: 'openai'`. */
export function createOpenAIAdapter(
  deps: AdapterDependencies,
  config: Omit<OpenAIAdapterConfig, 'provider'>,
): OpenAIAdapter {
  return new OpenAIAdapter(deps, { ...config, provider: 'openai' });
}
