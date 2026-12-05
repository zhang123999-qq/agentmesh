#!/usr/bin/env node
// Copies server assets that plain `tsc` cannot emit (markdown, etc.) into
// `apps/server/dist`, so the Docker runtime stage — which only copies `dist` —
// still ships them. Run by `npm run build -w @agentmesh/server`.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const assets = [
  {
    from: 'docs/templates/invite-agent-guide.md',
    to: 'apps/server/dist/http/invite-agent-guide.md',
  },
  {
    // Served by `GET /invite/<code>/SKILL.md`: the Agent Skills package an
    // external model drops into `skills/agentmesh/SKILL.md`.
    from: 'docs/templates/invite-agent-skill.md',
    to: 'apps/server/dist/http/invite-agent-skill.md',
  },
  {
    // Served verbatim by `GET /invite/<code>/agentmesh-listener.mjs`; the
    // integration test runs this exact file through `node`.
    from: 'apps/server/assets/agentmesh-listener.mjs',
    to: 'apps/server/dist/http/agentmesh-listener.mjs',
  },
  {
    // Served verbatim by `GET /invite/<code>/brain-bridge.mjs`: the
    // cross-platform stdin -> AI command -> JSONL adapter.
    from: 'apps/server/assets/brain-bridge.mjs',
    to: 'apps/server/dist/http/brain-bridge.mjs',
  },
];

let failed = false;
for (const asset of assets) {
  const source = resolve(repoRoot, asset.from);
  const target = resolve(repoRoot, asset.to);
  if (!existsSync(source)) {
    console.error(`[copy-server-assets] missing source: ${asset.from}`);
    failed = true;
    continue;
  }
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  console.log(`[copy-server-assets] ${asset.from} -> ${asset.to}`);
}

if (failed) process.exit(1);