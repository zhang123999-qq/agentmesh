/**
 * Android shell for the admin console (route B: static export + Capacitor).
 *
 * `webDir` points at the Next.js static export (`next build` → `out/`). The
 * WebSocket endpoint is NOT baked in here: the app resolves it at runtime
 * (`src/lib/ws-url.ts`) so one APK can talk to dev, staging and production.
 *
 * Deliberately untyped (no `import type { CapacitorConfig } from
 * '@capacitor/cli'`): the CLI is invoked through `npx` instead of being a
 * dependency, because its transitive `tar@7` is unpatched for a high-severity
 * advisory and would fail the repo's `npm audit` gate. The shape below is the
 * documented CapacitorConfig subset we actually use.
 */
const config = {
  appId: 'com.agentmesh.admin',
  appName: 'AgentMesh',
  webDir: 'out',
  android: {
    // The admin console is a WebSocket client; cleartext is governed by
    // network_security_config.xml, not by mixing content in the WebView.
    allowMixedContent: false,
    // Release builds must never expose the WebView DevTools socket (it can be
    // forwarded over adb and used to read localStorage credentials). Keep this
    // explicit instead of relying on Capacitor's "debug only" default, and
    // MainActivity additionally pins it from ApplicationInfo.FLAG_DEBUGGABLE.
    webContentsDebuggingEnabled: false,
  },
};

export default config;