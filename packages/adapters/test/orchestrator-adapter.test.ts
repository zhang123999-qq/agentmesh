import { describe, it, expect, vi } from 'vitest';
import type { AuthResult, TaskView } from '@agentmesh/sdk';

import {
  DEFAULT_EPIC_PROMPT,
  OrchestratorAgent,
  topologicalSort,
  type SubtaskPlan,
  type DAGPlan,
} from '../src/orchestrator-adapter.js';

describe('OrchestratorAgent', () => {
  describe('DEFAULT_EPIC_PROMPT', () => {
    it('should contain all required placeholders', () => {
      expect(DEFAULT_EPIC_PROMPT).toContain('{title}');
      expect(DEFAULT_EPIC_PROMPT).toContain('{description}');
      expect(DEFAULT_EPIC_PROMPT).toContain('{budget}');
      expect(DEFAULT_EPIC_PROMPT).toContain('{skills}');
    });

    it('should specify JSON output format', () => {
      expect(DEFAULT_EPIC_PROMPT).toContain('"subtasks"');
      expect(DEFAULT_EPIC_PROMPT).toContain('"title"');
      expect(DEFAULT_EPIC_PROMPT).toContain('"description"');
      expect(DEFAULT_EPIC_PROMPT).toContain('"requiredSkills"');
      expect(DEFAULT_EPIC_PROMPT).toContain('"budget"');
      expect(DEFAULT_EPIC_PROMPT).toContain('"dependsOn"');
    });

    it('should specify DAG rules', () => {
      expect(DEFAULT_EPIC_PROMPT).toContain('no cycles');
      expect(DEFAULT_EPIC_PROMPT).toContain('DAG');
    });
  });

  describe('topologicalSort', () => {
    it('should sort simple linear dependencies', () => {
      const subtasks: SubtaskPlan[] = [
        { title: 'A', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
        { title: 'B', description: '', requiredSkills: [], budget: 100, dependsOn: ['A'] },
        { title: 'C', description: '', requiredSkills: [], budget: 100, dependsOn: ['B'] },
      ];

      const sorted = topologicalSort(subtasks);

      expect(sorted.map(s => s.title)).toEqual(['A', 'B', 'C']);
    });

    it('should sort diamond dependencies', () => {
      const subtasks: SubtaskPlan[] = [
        { title: 'A', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
        { title: 'B', description: '', requiredSkills: [], budget: 100, dependsOn: ['A'] },
        { title: 'C', description: '', requiredSkills: [], budget: 100, dependsOn: ['A'] },
        { title: 'D', description: '', requiredSkills: [], budget: 100, dependsOn: ['B', 'C'] },
      ];

      const sorted = topologicalSort(subtasks);

      // A must be first, D must be last
      expect(sorted.length).toBeGreaterThan(0);
      const first = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      expect(first.title).toBe('A');
      expect(last.title).toBe('D');
      // B and C can be in any order but both before D
      const bIndex = sorted.findIndex(s => s.title === 'B');
      const cIndex = sorted.findIndex(s => s.title === 'C');
      const dIndex = sorted.findIndex(s => s.title === 'D');
      expect(bIndex).toBeGreaterThanOrEqual(0);
      expect(cIndex).toBeGreaterThanOrEqual(0);
      expect(dIndex).toBeGreaterThanOrEqual(0);
      expect(bIndex).toBeLessThan(dIndex);
      expect(cIndex).toBeLessThan(dIndex);
    });

    it('should throw on cycle', () => {
      const subtasks: SubtaskPlan[] = [
        { title: 'A', description: '', requiredSkills: [], budget: 100, dependsOn: ['B'] },
        { title: 'B', description: '', requiredSkills: [], budget: 100, dependsOn: ['A'] },
      ];

      expect(() => topologicalSort(subtasks)).toThrow('Cycle detected');
    });

    it('should handle single task', () => {
      const subtasks: SubtaskPlan[] = [
        { title: 'A', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
      ];

      const sorted = topologicalSort(subtasks);

      expect(sorted).toHaveLength(1);
      expect(sorted.length).toBeGreaterThan(0);
      const first = sorted[0]!;
      expect(first.title).toBe('A');
    });

    it('should handle independent tasks', () => {
      const subtasks: SubtaskPlan[] = [
        { title: 'A', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
        { title: 'B', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
        { title: 'C', description: '', requiredSkills: [], budget: 100, dependsOn: [] },
      ];

      const sorted = topologicalSort(subtasks);

      expect(sorted).toHaveLength(3);
      // All three are independent, order doesn't matter but all should be present
      const titles = sorted.map(s => s.title).sort();
      expect(titles).toEqual(['A', 'B', 'C']);
    });
  });

  describe('DAGPlan structure', () => {
    it('should have correct structure', () => {
      const plan: DAGPlan = {
        subtasks: [
          {
            title: 'Task 1',
            description: 'Description 1',
            requiredSkills: ['skill1'],
            budget: 100,
            dependsOn: [],
          },
          {
            title: 'Task 2',
            description: 'Description 2',
            requiredSkills: ['skill2'],
            budget: 200,
            dependsOn: ['Task 1'],
          },
        ],
      };

      expect(plan.subtasks).toHaveLength(2);
      expect(plan.subtasks[0]!.dependsOn).toEqual([]);
      expect(plan.subtasks[1]!.dependsOn).toEqual(['Task 1']);
    });
  });

  describe('buildDAGPrompt', () => {
    it('should replace all placeholders', () => {
      const prompt = DEFAULT_EPIC_PROMPT
        .replace('{title}', 'Test Epic')
        .replace('{description}', 'Test Description')
        .replace('{budget}', '500')
        .replace('{skills}', 'typescript, testing');

      expect(prompt).toContain('Test Epic');
      expect(prompt).toContain('Test Description');
      expect(prompt).toContain('500');
      expect(prompt).toContain('typescript, testing');
    });
  });

  describe('epic lifecycle', () => {
    it('publishes subtasks with parentId and blockedBy', async () => {
      const { adapter, client } = makeOrchestrator();
      await adapter.register();

      // progress(0) on an epic triggers decomposition.
      await adapter.progress('epic-1', 0, { note: 'start' });

      expect(client.published).toHaveLength(4);
      const byTitle = new Map(client.published.map((task) => [task.title, task]));
      expect(byTitle.get('Implement Backend Service')?.parentId).toBe('epic-1');
      expect(byTitle.get('Implement Backend Service')?.blockedBy).toEqual(['sub-1']);
      expect(byTitle.get('Design API Contract')?.blockedBy).toBeUndefined();
      expect(byTitle.get('Integration Tests')?.blockedBy).toEqual(['sub-2', 'sub-3']);
      // The follow-up progress(10) report happens after publishing.
      expect(client.progressCalls.map((call) => call.progress)).toContain(10);
    });

    it('completes the epic with collected artifacts once every subtask is done', async () => {
      const { adapter, client } = makeOrchestrator();
      await adapter.register();
      await adapter.progress('epic-1', 0);

      client.emit('task.completed', { taskId: 'sub-1', artifacts: ['data:a'] });
      client.emit('task.completed', { taskId: 'sub-2', artifacts: ['data:b'] });
      client.emit('task.completed', { taskId: 'sub-3' });
      expect(client.completed).toHaveLength(0);

      client.emit('task.completed', { taskId: 'sub-4', artifacts: ['data:c'] });
      await vi.waitFor(() => expect(client.completed.length).toBe(1));

      expect(client.completed[0]?.taskId).toBe('epic-1');
      expect(client.completed[0]?.version).toBe(7);
      expect((client.completed[0]?.options as { artifacts: string[] }).artifacts).toEqual([
        'data:a',
        'data:b',
        'data:c',
      ]);
    });

    it('fails the epic when a subtask fails', async () => {
      const { adapter, client } = makeOrchestrator();
      await adapter.register();
      await adapter.progress('epic-1', 0);

      client.emit('task.failed', { taskId: 'sub-2', reason: 'boom' });
      await vi.waitFor(() => expect(client.failed.length).toBe(1));

      expect(client.failed[0]).toMatchObject({ taskId: 'epic-1', version: 7 });
      expect(client.failed[0]?.reason).toContain('Implement Backend Service failed');
    });

    it('ignores completion and failure events for tasks it did not publish', async () => {
      const { adapter, client } = makeOrchestrator();
      await adapter.register();
      await adapter.progress('epic-1', 0);

      client.emit('task.completed', { taskId: 'someone-else' });
      client.emit('task.failed', { taskId: 'someone-else' });

      expect(client.completed).toHaveLength(0);
      expect(client.failed).toHaveLength(0);
    });
  });
});

interface StubTask extends Record<string, unknown> {
  title?: string;
  parentId?: string;
  blockedBy?: string[];
}

class StubClient {
  readonly published: StubTask[] = [];
  readonly completed: Array<{ taskId: string; version: number; options: unknown }> = [];
  readonly failed: Array<{ taskId: string; version: number; reason: string }> = [];
  readonly progressCalls: Array<{ taskId: string; progress: number }> = [];
  readonly handlers = new Map<string, Array<(payload: Record<string, unknown>) => void>>();
  #nextId = 1;

  on(type: string, handler: (payload: Record<string, unknown>) => void): () => void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
    return () => undefined;
  }

  onConnection(): () => void {
    return () => undefined;
  }

  emit(type: string, payload: Record<string, unknown>): void {
    for (const handler of this.handlers.get(type) ?? []) handler(payload);
  }

  async register(): Promise<AuthResult> {
    return { agentId: 'orch-1', token: 't', role: 'admin', expiresAt: 1 };
  }

  async authenticate(): Promise<AuthResult> {
    return { agentId: 'orch-1', token: 't', role: 'admin', expiresAt: 1 };
  }

  async getTask(params: { taskId: string }): Promise<TaskView> {
    return {
      id: params.taskId,
      title: 'Epic: build a todo app',
      description: 'Full stack todo app',
      requiredSkills: ['typescript'],
      budget: 1_000,
      status: 'awarded',
      assignee: 'orch-1',
      version: 7,
      parentId: null,
      deadline: null,
      progress: 0,
      completedAt: null,
      biddingDeadline: null,
      blockedBy: [],
      createdAt: 0,
      updatedAt: 0,
    };
  }

  async publishTask(params: Record<string, unknown>): Promise<{ task: { id: string } }> {
    this.published.push(params as StubTask);
    return { task: { id: `sub-${this.#nextId++}` } };
  }

  async progress(params: { taskId: string; progress: number }): Promise<unknown> {
    this.progressCalls.push({ taskId: params.taskId, progress: params.progress });
    return { task: {}, version: 1, seq: 1 };
  }

  async complete(params: Record<string, unknown>): Promise<unknown> {
    this.completed.push({
      taskId: String(params.taskId),
      version: Number(params.expectedVersion),
      options: params,
    });
    return { task: {}, version: 1, seq: 1 };
  }

  async fail(params: Record<string, unknown>): Promise<unknown> {
    this.failed.push({
      taskId: String(params.taskId),
      version: Number(params.expectedVersion),
      reason: String(params.reason ?? ''),
    });
    return { task: {}, version: 1, seq: 1 };
  }
}

function makeOrchestrator(): { adapter: OrchestratorAgent; client: StubClient } {
  const client = new StubClient();
  const adapter = OrchestratorAgent.create(
    { client: client as never, events: {} },
    { name: 'orchestrator', skills: [], role: 'admin', availability: 1, maxConcurrentTasks: 1 },
    DEFAULT_EPIC_PROMPT,
  );
  return { adapter, client };
}