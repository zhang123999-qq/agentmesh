#!/usr/bin/env node
// Bundles the standalone CLI (`apps/server/src/standalone/*.ts`) into ONE file
// that `GET /invite/<code>/agentmesh.mjs` serves:
//
//   apps/server/dist/http/agentmesh-cli.mjs
//
// Contract (enforced by `test/invite-standalone-cli.test.ts`, which downloads it
// over HTTP and runs it with `node`):
// - ESM, `#!/usr/bin/env node` on line 1, no shebang duplication;
// - zero `node_modules`: every import in the bundle is a `node:` builtin or
//   relative, so the file runs on a bare Node >= 22;
// - target `node22` so the platform WebSocket global is assumed, not polyfilled.
//
// Run by `npm run build -w @agentmesh/server`, after tsc and after
// `copy-server-assets.mjs`. esbuild is a devDependency on purpose: the artifact
// is committed to `dist/` like any other build output, so `npm audit --omit=dev`
// never sees a runtime dependency for it.
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(repoRoot, 'apps/server/src/standalone/agentmesh-cli.ts');
const outfile = resolve(repoRoot, 'apps/server/dist/http/agentmesh-cli.mjs');

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'none',
  // Keeps the output diffable and the reason for each import visible in review.
  logLevel: 'warning',
  // No `banner`: the entry module already starts with the shebang and esbuild
  // preserves it, so adding one here would emit two lines of `#!`.
  metafile: true,
});

const built = readFileSync(outfile, 'utf8');
const problems = [];

if (built.split('\n')[0] !== '#!/usr/bin/env node') {
  problems.push('the first line is not the node shebang');
}
// Any bare specifier that survived bundling would need `node_modules` at the
// customer's machine; only `node:` imports are allowed to remain.
for (const match of built.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)) {
  const specifier = match[1];
  if (!specifier.startsWith('node:') && !specifier.startsWith('./') && !specifier.startsWith('../')) {
    problems.push(`unexpected external import: ${specifier}`);
  }
}
if (built.includes('require("ws")') || built.includes("require('ws')")) {
  problems.push('the legacy `ws` package leaked into the bundle');
}

const bytes = Buffer.byteLength(built);
const modules = Object.keys(result.metafile.inputs).length;
if (problems.length > 0) {
  console.error('[build-standalone-cli] FAILED');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `[build-standalone-cli] apps/server/dist/http/agentmesh-cli.mjs (${String(bytes)} B, ${String(modules)} modules)`,
);