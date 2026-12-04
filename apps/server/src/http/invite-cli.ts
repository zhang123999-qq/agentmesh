import { readFileSync } from 'node:fs';

/**
 * `GET /invite/<code>/agentmesh.mjs` — the single-file CLI an external agent
 * downloads.
 *
 * Unlike the older listener asset, this file is **built**, not authored: esbuild
 * bundles `apps/server/src/standalone/*.ts` into one dependency-free ESM file
 * (`scripts/build-standalone-cli.mjs`), which the build then leaves next to the
 * compiled routes. It therefore has no repo-copy candidate — a stale hand-edited
 * copy is exactly what this design is meant to make impossible.
 */
export const CLI_SCRIPT_FILENAME = 'agentmesh-cli.mjs';

/**
 * Candidate locations, in priority order:
 * 1. next to the compiled routes (`dist/http/agentmesh-cli.mjs`);
 * 2. `apps/server/dist/http/...`, for `vitest` runs that import `src/` directly.
 */
const SCRIPT_CANDIDATES: readonly URL[] = [
  new URL(`./${CLI_SCRIPT_FILENAME}`, import.meta.url),
  new URL(`../../dist/http/${CLI_SCRIPT_FILENAME}`, import.meta.url),
];

/** `undefined` when no build artifact exists (the caller answers 500, not 404). */
export function loadStandaloneCli(): string | undefined {
  for (const candidate of SCRIPT_CANDIDATES) {
    try {
      const script = readFileSync(candidate, 'utf8');
      if (script.length > 0) return script;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}