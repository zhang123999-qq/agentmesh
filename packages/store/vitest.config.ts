import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/store.
 * Baseline (2025-11-30): lines=91.39%, branches=87.87%, functions=96%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 86,
        branches: 82,
        functions: 91,
      },
    },
  },
});