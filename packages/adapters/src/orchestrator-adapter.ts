import { BaseAgentAdapter } from './base-adapter.js';
import type { AgentMeshClient, TaskView } from '@agentmesh/sdk';
import type { AgentAdapterConfig, AgentAdapterEvents, CompleteOptions } from './types.js';

/**
 * Represents a subtask in the DAG plan
 */
export interface SubtaskPlan {
  title: string;
  description: string;
  requiredSkills: string[];
  budget: number;
  dependsOn: string[]; // titles of subtasks this depends on
}

/**
 * Complete DAG plan from the orchestrator LLM
 */
export interface DAGPlan {
  subtasks: SubtaskPlan[];
  note?: string;
}

/**
 * Topological sort of subtasks by dependencies.
 * Exported for testing.
 */
export function topologicalSort(subtasks: SubtaskPlan[]): SubtaskPlan[] {
  const graph = new Map<string, SubtaskPlan>();
  const inDegree = new Map<string, number>();
  const adjList = new Map<string, string[]>();

  for (const task of subtasks) {
    graph.set(task.title, task);
    inDegree.set(task.title, 0);
    adjList.set(task.title, []);
  }

  for (const task of subtasks) {
    for (const dep of task.dependsOn) {
      // A dependency on an unknown title is a plan error, not a cycle: ignore
      // it instead of leaving an in-degree that can never reach zero.
      if (!graph.has(dep)) continue;
      adjList.get(dep)?.push(task.title);
      inDegree.set(task.title, (inDegree.get(task.title) || 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [title, degree] of inDegree) {
    if (degree === 0) queue.push(title);
  }

  const result: SubtaskPlan[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const task = graph.get(current)!;
    result.push(task);

    for (const neighbor of adjList.get(current) || []) {
      const newDegree = (inDegree.get(neighbor) || 0) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) queue.push(neighbor);
    }
  }

  if (result.length !== subtasks.length) {
    throw new Error('Cycle detected in subtask dependencies');
  }

  return result;
}

/**
 * Reverse lookup in the `title -> taskId` map. Returns undefined when the
 * taskId does not belong to this epic.
 */
function findSubtaskTitle(publishedTaskIds: Map<string, string>, taskId: string): string | undefined {
  for (const [title, id] of publishedTaskIds) {
    if (id === taskId) return title;
  }
  return undefined;
}

/**
 * OrchestratorAgent - decomposes epic tasks into DAG of subtasks
 * 
 * Execution flow:
 * 1. Receive task.awarded for an epic task
 * 2. Call LLM to generate DAG plan (JSON with subtasks and dependencies)
 * 3. Publish subtasks with proper parentId/blockedBy relationships
 * 4. Monitor subtask completion
 * 5. Complete the epic task when all subtasks are done
 */
export class OrchestratorAgent extends BaseAgentAdapter {
  readonly #epicPrompt: string;
  readonly #client: AgentMeshClient;
  readonly #pendingEpics: Map<string, { plan: DAGPlan; publishedTaskIds: Map<string, string>; completedSubtasks: Set<string>; collectedArtifacts: string[] }> = new Map();

  constructor(
    deps: { client: AgentMeshClient; events?: AgentAdapterEvents },
    config: AgentAdapterConfig,
    epicPrompt: string
  ) {
    super('orchestrator', deps, {
      ...config,
      role: 'admin', // Orchestrator needs admin role to publish tasks
      skills: [...(config.skills || []), 'orchestration', 'planning'],
    });
    this.#client = deps.client;
    this.#epicPrompt = epicPrompt;

    // Subscribe to subtask completion events
    this.#client.on('task.completed', (payload) => this.#handleSubtaskCompletion(payload));
    this.#client.on('task.failed', (payload) => this.#handleSubtaskFailure(payload));
  }

  /**
   * Handle epic task assignment - decompose and publish subtasks
   */
  override async progress(taskId: string, progress: number, options: CompleteOptions = {}): Promise<unknown> {
    // First progress on an epic task triggers decomposition
    if (progress === 0 && !this.#pendingEpics.has(taskId)) {
      await this.#decomposeAndPublish(taskId);
    }
    return super.progress(taskId, progress, options);
  }

  /**
   * Decompose epic task and publish subtasks
   */
  async #decomposeAndPublish(epicTaskId: string): Promise<void> {
    console.log(`[Orchestrator] Decomposing epic task ${epicTaskId}`);

    // Get epic task details
    const epicTask = await this.#client.getTask({ taskId: epicTaskId });
    
    // Build prompt for LLM to generate DAG
    const _prompt = this.#buildDAGPrompt(epicTask);
    
    // Call LLM to get DAG plan
    const plan = await this.#callLLMForDAG(_prompt);
    
    // Publish subtasks in topological order
    const publishedTaskIds = new Map<string, string>(); // subtask title -> taskId
    const completedSubtasks = new Set<string>();
    const collectedArtifacts: string[] = [];
    
    // Store epic tracking
    this.#pendingEpics.set(epicTaskId, { plan, publishedTaskIds, completedSubtasks, collectedArtifacts });

    // Sort by dependencies (simple topological sort)
    const orderedSubtasks = topologicalSort(plan.subtasks);
    
    for (const subtask of orderedSubtasks) {
      const dependsOnTaskIds = subtask.dependsOn
        .map(title => publishedTaskIds.get(title))
        .filter((id): id is string => id !== undefined);
      
      const published = await this.#client.publishTask({
        title: subtask.title,
        description: subtask.description,
        requiredSkills: subtask.requiredSkills,
        biddingDeadline: Date.now() + 24 * 60 * 60 * 1000, // 24 hours
        budget: subtask.budget,
        parentId: epicTaskId,
        // Without this the DAG only exists in the local map and the server has
        // no idea these subtasks must wait for each other.
        ...(dependsOnTaskIds.length === 0 ? {} : { blockedBy: dependsOnTaskIds }),
      });
      
      publishedTaskIds.set(subtask.title, published.task.id);
      console.log(`[Orchestrator] Published subtask: ${subtask.title} (${published.task.id}) depends on: ${dependsOnTaskIds.join(', ') || 'none'}`);
    }

    // Start the first wave of subtasks (those with no dependencies)
    const readySubtasks = orderedSubtasks.filter(s => s.dependsOn.length === 0);
    for (const subtask of readySubtasks) {
      const taskId = publishedTaskIds.get(subtask.title);
      if (taskId) {
        console.log(`[Orchestrator] Subtask ${subtask.title} (${taskId}) is ready to be picked up`);
      }
    }

    // Progress the epic task to show it's now orchestrating
    await this.progress(epicTaskId, 10, { note: `Decomposed into ${orderedSubtasks.length} subtasks` });
  }

  /**
   * Build prompt for LLM to generate DAG plan
   */
  #buildDAGPrompt(epicTask: TaskView): string {
    return this.#epicPrompt
      .replace('{title}', epicTask.title)
      .replace('{description}', epicTask.description || '(none)')
      .replace('{budget}', String(epicTask.budget))
      .replace('{skills}', epicTask.requiredSkills.join(', ') || '(none)');
  }

  /**
   * Call LLM to generate DAG plan
   * In a real implementation, this would call an actual LLM API.
   * For now, we use a deterministic mock for testing.
   */
  async #callLLMForDAG(_prompt: string): Promise<DAGPlan> {
    // TODO: Replace with actual LLM call
    // For now, return a mock plan for testing
    console.log('[Orchestrator] Generating DAG plan (mock)...');
    
    // Simple mock - in reality this would parse LLM output
    return {
      subtasks: [
        {
          title: 'Design API Contract',
          description: 'Design the REST API contract and data models',
          requiredSkills: ['api-design', 'typescript'],
          budget: 200,
          dependsOn: [],
        },
        {
          title: 'Implement Backend Service',
          description: 'Implement the backend service with database integration',
          requiredSkills: ['typescript', 'backend', 'database'],
          budget: 400,
          dependsOn: ['Design API Contract'],
        },
        {
          title: 'Implement Frontend UI',
          description: 'Build the frontend user interface',
          requiredSkills: ['typescript', 'frontend', 'react'],
          budget: 300,
          dependsOn: ['Design API Contract'],
        },
        {
          title: 'Integration Tests',
          description: 'Write integration tests for the full stack',
          requiredSkills: ['testing', 'typescript'],
          budget: 200,
          dependsOn: ['Implement Backend Service', 'Implement Frontend UI'],
        },
      ],
    };
  }

  /**
   * Handle subtask completion - check if we can unblock dependent subtasks
   */
  async #handleSubtaskCompletion(payload: { taskId: string; artifacts?: string[]; [key: string]: unknown }): Promise<void> {
    const subtaskId = payload.taskId;

    // Find which epic this subtask belongs to (the map is title -> taskId).
    for (const [epicId, tracking] of this.#pendingEpics) {
      const subtaskTitle = findSubtaskTitle(tracking.publishedTaskIds, subtaskId);
      if (subtaskTitle === undefined) continue;

      tracking.completedSubtasks.add(subtaskTitle);
      console.log(`[Orchestrator] Subtask completed: ${subtaskTitle} (${subtaskId})`);

      // Collect artifacts from the completed subtask
      if (payload.artifacts && payload.artifacts.length > 0) {
        tracking.collectedArtifacts.push(...payload.artifacts);
        console.log(`[Orchestrator] Collected ${payload.artifacts.length} artifacts from ${subtaskTitle}`);
      }

      // Check if any dependent subtasks are now unblocked
      await this.#checkAndUnblockDependents(epicId, subtaskTitle);

      // Check if all subtasks are complete
      if (tracking.completedSubtasks.size === tracking.plan.subtasks.length) {
        // Re-check *after* the await: a burst of completion events runs several
        // handlers concurrently, and each captured the same `tracking` before
        // suspending. Only the handler that still owns the epic may finish it.
        if (this.#pendingEpics.get(epicId) !== tracking) break;
        // Delete first: a duplicate event (reconnect replay, double handler)
        // must not fire task.complete twice and lose the version CAS.
        this.#pendingEpics.delete(epicId);
        console.log(`[Orchestrator] All subtasks complete for epic ${epicId}`);
        await this.#completeEpic(epicId, tracking);
      }
      break;
    }
  }

  /**
   * Handle subtask failure - fail the epic
   */
  async #handleSubtaskFailure(payload: { taskId: string; [key: string]: unknown }): Promise<void> {
    const subtaskId = payload.taskId;

    for (const [epicId, tracking] of this.#pendingEpics) {
      const subtaskTitle = findSubtaskTitle(tracking.publishedTaskIds, subtaskId);
      if (subtaskTitle === undefined) continue;

      // Delete first so a duplicate failure event cannot fail the epic twice.
      this.#pendingEpics.delete(epicId);
      console.log(`[Orchestrator] Subtask failed: ${subtaskTitle} (${subtaskId}), failing epic`);

      const epicTask = await this.#client.getTask({ taskId: epicId });
      await this.fail(epicId, epicTask.version, `Subtask ${subtaskTitle} failed`);
      break;
    }
  }

  /**
   * Check and unblock dependent subtasks
   */
  async #checkAndUnblockDependents(epicId: string, completedSubtaskTitle: string): Promise<void> {
    const tracking = this.#pendingEpics.get(epicId);
    if (!tracking) return;

    // Find subtasks that depend on the completed one
    for (const subtask of tracking.plan.subtasks) {
      if (subtask.dependsOn.includes(completedSubtaskTitle)) {
        // Check if all dependencies are now complete
        const allDepsComplete = subtask.dependsOn.every(dep => tracking.completedSubtasks.has(dep));
        
        if (allDepsComplete) {
          const dependentTaskId = tracking.publishedTaskIds.get(subtask.title);
          if (dependentTaskId) {
            console.log(`[Orchestrator] Subtask ${subtask.title} is now unblocked and ready for bidding`);
            // The task is already published with blockedBy, it will become available automatically
            // when all blockedBy tasks are complete (handled by server)
          }
        }
      }
    }
  }

  /**
   * Complete the epic task
   */
  async #completeEpic(
    epicId: string,
    tracking: { collectedArtifacts: string[] } | undefined,
  ): Promise<void> {
    const epicTask = await this.#client.getTask({ taskId: epicId });

    // Use artifacts collected from completion events
    const allArtifacts = tracking?.collectedArtifacts ?? [];

    await this.complete(epicId, epicTask.version, {
      note: 'All subtasks completed successfully',
      artifacts: allArtifacts,
    });

    console.log(`[Orchestrator] Epic ${epicId} completed with ${allArtifacts.length} artifacts`);
  }

  /**
   * Factory function to create an OrchestratorAgent
   */
  static create(
    deps: { client: AgentMeshClient; events?: AgentAdapterEvents },
    config: Omit<AgentAdapterConfig, 'provider'>,
    epicPrompt: string
  ): OrchestratorAgent {
    return new OrchestratorAgent(deps, config, epicPrompt);
  }
}

/**
 * Default epic decomposition prompt
 */
export const DEFAULT_EPIC_PROMPT = `You are an expert software architect. Decompose the following epic task into a DAG of subtasks.

Epic Task: {title}
Description: {description}
Budget: {budget}
Required Skills: {skills}

Return a JSON object with the following structure:
{
  "subtasks": [
    {
      "title": "Subtask title",
      "description": "Detailed description",
      "requiredSkills": ["skill1", "skill2"],
      "budget": 100,
      "dependsOn": ["Title of dependency"]
    }
  ]
}

Rules:
1. Each subtask should be independently executable
2. Dependencies should form a valid DAG (no cycles)
3. Subtasks should be ordered such that dependencies come first
4. Budget should sum up to roughly the epic budget
5. Skills should match available agent skills

Only return the JSON, no additional text.`;