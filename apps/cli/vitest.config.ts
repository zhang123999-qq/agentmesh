import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/cli.
 * Baseline (2025-11-30): lines=74.33%, branches=56.07%, functions=76.85%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 69,
        branches: 51,
        functions: 71,
      },
    },
  },
});