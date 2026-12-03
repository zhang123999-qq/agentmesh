/**
 * Execution Strategy Interface for multi-language sandbox support.
 * 
 * Each strategy defines how to execute tests for a specific language.
 * The strategy is selected based on the files present in the sandbox directory.
 */

export interface ExecutionStrategy {
  /** Unique identifier for this strategy */
  readonly name: string;
  
  /** File extensions that indicate this strategy should be used */
  readonly fileExtensions: readonly string[];
  
  /** Command to execute for testing */
  readonly testCommand: string;
  
  /** Default test arguments */
  readonly testArgs: readonly string[];
  
  /** Determine if this strategy should be used for the given files */
  matches(files: readonly string[]): boolean;
  
  /** Get the test command and arguments for execution */
  getTestCommand(): { command: string; args: readonly string[] };

  /**
   * Same as {@link getTestCommand}, but with the detected file list available.
   * Needed by strategies whose command depends on the files (Bash has to know
   * *which* script to run).
   */
  getTestCommandForFiles(files: readonly string[]): { command: string; args: readonly string[] };
}

/**
 * Base implementation of ExecutionStrategy
 */
abstract class BaseExecutionStrategy implements ExecutionStrategy {
  abstract readonly name: string;
  abstract readonly fileExtensions: readonly string[];
  abstract readonly testCommand: string;
  abstract readonly testArgs: readonly string[];
  
  matches(files: readonly string[]): boolean {
    return files.some(file => 
      this.fileExtensions.some(ext => file.endsWith(ext))
    );
  }
  
  getTestCommand(): { command: string; args: readonly string[] } {
    return { command: this.testCommand, args: this.testArgs };
  }

  getTestCommandForFiles(_files: readonly string[]): { command: string; args: readonly string[] } {
    return this.getTestCommand();
  }
}

/**
 * Node.js execution strategy - runs npm test
 */
export class NodeExecutionStrategy extends BaseExecutionStrategy {
  readonly name = 'node';
  readonly fileExtensions = ['.ts', '.js', '.tsx', '.jsx', '.json'] as const;
  readonly testCommand = 'npm';
  readonly testArgs = ['test'] as const;
}

/**
 * Python execution strategy - runs pytest
 */
export class PythonExecutionStrategy extends BaseExecutionStrategy {
  readonly name = 'python';
  readonly fileExtensions = ['.py'] as const;
  readonly testCommand = 'python';
  readonly testArgs = ['-m', 'pytest', '-v'] as const;
}

/**
 * Bash execution strategy - runs bash script directly
 */
export class BashExecutionStrategy extends BaseExecutionStrategy {
  readonly name = 'bash';
  readonly fileExtensions = ['.sh', '.bash'] as const;
  readonly testCommand = 'bash';
  /** Bare `bash` reads stdin, which is /dev/null in the sandbox: a no-op. */
  readonly testArgs = [] as const;

  /**
   * Run the detected script instead of a bare shell. Without this, every Bash
   * task exited 0 without executing anything — a silent false green.
   */
  override getTestCommandForFiles(files: readonly string[]): { command: string; args: readonly string[] } {
    const scripts = files
      .filter((file) => file.endsWith('.sh') || file.endsWith('.bash'))
      .sort();
    if (scripts.length === 0) return { command: this.testCommand, args: this.testArgs };
    return { command: this.testCommand, args: [scripts[0] as string] };
  }
}

/**
 * Registry of all available execution strategies
 */
export class ExecutionStrategyRegistry {
  private strategies: ExecutionStrategy[] = [
    new NodeExecutionStrategy(),
    new PythonExecutionStrategy(),
    new BashExecutionStrategy(),
  ];
  
  /**
   * Register a custom execution strategy
   */
  register(strategy: ExecutionStrategy): void {
    this.strategies.push(strategy);
  }
  
  /**
   * Get the best matching strategy for the given files
   * Returns the first matching strategy in priority order
   */
  getStrategy(files: readonly string[]): ExecutionStrategy | undefined {
    // Priority: Python > Bash > Node (Node is fallback)
    const priorityOrder = ['python', 'bash', 'node'];
    
    for (const name of priorityOrder) {
      const strategy = this.strategies.find(s => s.name === name);
      if (strategy && strategy.matches(files)) {
        return strategy;
      }
    }
    
    // Fallback to first matching strategy
    return this.strategies.find(s => s.matches(files));
  }
  
  /**
   * Get all registered strategies
   */
  getAllStrategies(): readonly ExecutionStrategy[] {
    return this.strategies;
  }
}

/**
 * Default registry instance
 */
export const defaultExecutionStrategyRegistry = new ExecutionStrategyRegistry();

/**
 * Detect the execution strategy based on files in a directory
 */
export async function detectExecutionStrategy(
  dirPath: string,
  registry: ExecutionStrategyRegistry = defaultExecutionStrategyRegistry
): Promise<ExecutionStrategy | undefined> {
  const { promises: fs } = await import('node:fs');
  
  try {
    const files = await fs.readdir(dirPath, { recursive: true });
    return registry.getStrategy(files);
  } catch {
    return undefined;
  }
}

/**
 * Detect the strategy **and** the concrete command for the files in `dirPath`.
 * Prefer this over `detectExecutionStrategy().getTestCommand()`: the Bash
 * strategy needs the file list to know which script to execute.
 */
export async function detectTestCommand(
  dirPath: string,
  registry: ExecutionStrategyRegistry = defaultExecutionStrategyRegistry,
): Promise<{ command: string; args: readonly string[] } | undefined> {
  const { promises: fs } = await import('node:fs');

  try {
    const files = await fs.readdir(dirPath, { recursive: true });
    const strategy = registry.getStrategy(files);
    if (strategy === undefined) return undefined;
    return strategy.getTestCommandForFiles(files);
  } catch {
    return undefined;
  }
}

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