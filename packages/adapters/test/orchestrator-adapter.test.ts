import { describe, it, expect } from 'vitest';
import { DEFAULT_EPIC_PROMPT, topologicalSort, type SubtaskPlan, type DAGPlan } from '../src/orchestrator-adapter.js';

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
});