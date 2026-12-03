/**
 * Native-shell detection.
 *
 * The APK is a deliberately small client: chat + @mention only. Configuration
 * (channels, tasks, workspaces) stays in the browser console. Everything that
 * has to behave differently inside the Capacitor WebView keys off this flag.
 *
 * Capacitor injects `window.Capacitor` before any app script runs, so the check
 * is safe during hydration as long as it is only read inside effects/handlers
 * (during prerender `window` is undefined and the flag is false).
 */
interface CapacitorBridge {
  isNativePlatform?: () => boolean;
}

export function isNativeShell(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { Capacitor?: CapacitorBridge }).Capacitor;
  if (typeof bridge?.isNativePlatform !== 'function') return false;
  try {
    return bridge.isNativePlatform();
  } catch {
    return false;
  }
}