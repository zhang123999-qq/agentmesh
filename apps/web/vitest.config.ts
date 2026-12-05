import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Web unit + integration tests (US-021G).
 *
 * Node environment: we test pure lib logic (seq registry, error mapping) and
 * the real SDK driven by a mock transport — no DOM needed. Browser e2e lives in
 * `e2e/` (Playwright) and is run separately (`npm run test:e2e`).
 */
export default defineConfig({
  // Next keeps `jsx: preserve` for its compiler; Vitest's Oxc transform needs
  // an explicit runtime when a unit test imports a client component.
  oxc: {
    jsx: { runtime: 'automatic' },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**', '.next/**'],
    coverage: {
      thresholds: {
        lines: 84,
        branches: 72,
        functions: 70,
      },
    },
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
