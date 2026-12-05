#!/usr/bin/env node
/**
 * Build the web app for the Android shell.
 *
 * A Capacitor APK has no same-origin server: `window.location` is
 * `https://localhost`, so the browser default (`ws://localhost:8787/ws`) points
 * at the phone itself and the app can never connect. The endpoint therefore has
 * to be baked in at build time via `NEXT_PUBLIC_WS_URL`.
 *
 * The production endpoint is deliberately NOT hardcoded here. Builds must pass
 * `AGENTMESH_ANDROID_WS_URL` explicitly, so the repo never carries a default
 * server address and a leaked bundle only exposes the deployment it was built
 * for. An operator can still override it at runtime from the login screen
 * (`agentmesh.wsUrl.v1` in localStorage).
 *
 * Optional baked-in login: `AGENTMESH_ANDROID_AGENT_ID` +
 * `AGENTMESH_ANDROID_SECRET` are inlined so the packaged app signs in by itself
 * (handy for a single-purpose test build). They are passed through the
 * environment only — never committed — because anything inside a bundled APK
 * can be read back out by whoever holds the file.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, '..', 'apps', 'web');

const wsUrl = (process.env.AGENTMESH_ANDROID_WS_URL || '').trim();
if (wsUrl === '') {
  console.error(
    '[build-android] AGENTMESH_ANDROID_WS_URL is required; refusing to bake an implicit server address',
  );
  process.exit(1);
}
if (!/^wss?:\/\//i.test(wsUrl)) {
  console.error(`[build-android] NEXT_PUBLIC_WS_URL must start with ws:// or wss://, got: ${wsUrl}`);
  process.exit(1);
}

// Resolve Next's own entry point instead of shelling out to `npm run build`,
// which behaves differently across platforms and shells.
const nextBin = require.resolve('next/dist/bin/next', { paths: [webDir] });

console.log(`[build-android] NEXT_PUBLIC_WS_URL=${wsUrl}`);

// Baked-in login. Both halves are required: a lone id cannot authenticate, and
// half a credential would only produce a confusing auto-login failure.
const loginAgentId = (process.env.AGENTMESH_ANDROID_AGENT_ID || '').trim();
const loginSecret = (process.env.AGENTMESH_ANDROID_SECRET || '').trim();
const env = { ...process.env, NEXT_PUBLIC_WS_URL: wsUrl };

if (loginAgentId !== '' && loginSecret !== '') {
  env.NEXT_PUBLIC_LOGIN_AGENT_ID = loginAgentId;
  env.NEXT_PUBLIC_LOGIN_SECRET = loginSecret;
  // Log the id (it is a public handle) but never the secret itself.
  console.log(`[build-android] baked login enabled for ${loginAgentId}`);
} else if (loginAgentId !== '' || loginSecret !== '') {
  console.warn('[build-android] ignoring half a baked login: set both AGENTMESH_ANDROID_AGENT_ID and AGENTMESH_ANDROID_SECRET');
} else {
  // Explicitly blank so a stale value in the shell cannot leak into this build.
  env.NEXT_PUBLIC_LOGIN_AGENT_ID = '';
  env.NEXT_PUBLIC_LOGIN_SECRET = '';
}

const result = spawnSync(process.execPath, [nextBin, 'build'], {
  cwd: webDir,
  stdio: 'inherit',
  env,
});

if (result.error) {
  console.error('[build-android] failed to start next build:', result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);