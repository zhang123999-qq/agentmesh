import { readFileSync } from 'node:fs';

/**
 * The standard brain bridge served by `GET /invite/<code>/brain-bridge.mjs`.
 *
 * Source of truth: `apps/server/assets/brain-bridge.mjs`; the build copies it
 * into `dist/http` so the Docker runtime can serve it without `src/`.
 */
export const BRAIN_BRIDGE_FILENAME = 'brain-bridge.mjs';

const SCRIPT_CANDIDATES: readonly URL[] = [
  new URL(`./${BRAIN_BRIDGE_FILENAME}`, import.meta.url),
  new URL(`../../assets/${BRAIN_BRIDGE_FILENAME}`, import.meta.url),
];

export function loadBrainBridgeScript(): string | undefined {
  for (const candidate of SCRIPT_CANDIDATES) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}
