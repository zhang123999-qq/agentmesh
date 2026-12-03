/**
 * Credentials baked into a build, for single-purpose APKs.
 *
 * Populated only when `scripts/build-android.mjs` is given
 * `AGENTMESH_ANDROID_AGENT_ID` + `AGENTMESH_ANDROID_SECRET`; both are inlined at
 * build time via `NEXT_PUBLIC_*`, so they end up readable inside the APK. Use
 * them for a throwaway test build, never for a package handed to third parties —
 * a bundled secret is not a secret.
 *
 * Kept separate from the login/chat pages so the browser console can ignore them
 * entirely (`isNativeShell()` guard at each call site).
 */

export const BAKED_AGENT_ID = process.env.NEXT_PUBLIC_LOGIN_AGENT_ID ?? '';
export const BAKED_SECRET = process.env.NEXT_PUBLIC_LOGIN_SECRET ?? '';

/** True when this build carries a complete credential pair. */
export function hasBakedLogin(): boolean {
  return BAKED_AGENT_ID !== '' && BAKED_SECRET !== '';
}