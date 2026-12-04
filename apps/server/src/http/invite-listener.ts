import { readFileSync } from 'node:fs';

/**
 * The standalone listener script served by
 * `GET /invite/<code>/agentmesh-listener.mjs`.
 *
 * Source of truth is `apps/server/assets/agentmesh-listener.mjs`; the build
 * copies it next to the compiled routes (`scripts/copy-server-assets.mjs`) so
 * the Docker image — which only carries `dist` — can still serve it.
 *
 * It is deliberately a plain `.mjs` rather than a TS module: agents download the
 * bytes verbatim (no build step, no bundler), and the integration test executes
 * the very same file through `node`.
 */
export const LISTENER_SCRIPT_FILENAME = 'agentmesh-listener.mjs';

/**
 * Candidate locations, in priority order:
 * 1. next to the compiled routes (`dist/http/agentmesh-listener.mjs`);
 * 2. the repo copy, for `vitest` runs against `src/` and for local dev.
 */
const SCRIPT_CANDIDATES: readonly URL[] = [
  new URL(`./${LISTENER_SCRIPT_FILENAME}`, import.meta.url),
  new URL(`../../assets/${LISTENER_SCRIPT_FILENAME}`, import.meta.url),
];

/** `undefined` when neither location exists (the caller decides how loud to be). */
export function loadListenerScript(): string | undefined {
  for (const candidate of SCRIPT_CANDIDATES) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}