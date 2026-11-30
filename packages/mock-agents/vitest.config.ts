import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/mock-agents.
 * Baseline (2025-11-30): lines=82.85%, branches=50%, functions=78.37%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 77,
        branches: 45,
        functions: 73,
      },
    },
  },
});