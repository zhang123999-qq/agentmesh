import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/sdk.
 * Baseline (2025-11-30): lines=78.48%, branches=67.92%, functions=70.7%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 73,
        branches: 62,
        functions: 65,
      },
    },
  },
});