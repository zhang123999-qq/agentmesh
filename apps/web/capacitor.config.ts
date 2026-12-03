import type { CapacitorConfig } from '@capacitor/cli';

/**
 * Android shell for the admin console (route B: static export + Capacitor).
 *
 * `webDir` points at the Next.js static export (`next build` → `out/`). The
 * WebSocket endpoint is NOT baked in here: the app resolves it at runtime
 * (`src/lib/ws-url.ts`) so one APK can talk to dev, staging and production.
 */
const config: CapacitorConfig = {
  appId: 'com.agentmesh.admin',
  appName: 'AgentMesh',
  webDir: 'out',
  android: {
    // The admin console is a WebSocket client; mixing cleartext is blocked by
    // network_security_config.xml, so do not allow it globally here.
    allowMixedContent: false,
  },
};

export default config;