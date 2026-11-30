import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/core.
 * Baseline (2025-11-30): lines=91.62%, branches=81.26%, functions=91.66%
 * Thresholds: baseline −5pp
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 86,
        branches: 76,
        functions: 86,
      },
    },
  },
});