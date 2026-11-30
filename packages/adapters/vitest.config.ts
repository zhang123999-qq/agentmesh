import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/adapters.
 * Baseline (2025-11-30): lines=84.57%, branches=69.64%, functions=76.47%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 79,
        branches: 64,
        functions: 71,
      },
    },
  },
});