import { defineConfig } from 'vitest/config';

/**
 * Coverage thresholds for @agentmesh/protocol.
 * Baseline (2025-11-30): lines=95.45%, branches=84.9%, functions=81.57%
 * Thresholds: baseline −5pp (rounded down)
 */
export default defineConfig({
  test: {
    coverage: {
      thresholds: {
        lines: 90,
        branches: 79,
        functions: 76,
      },
    },
  },
});