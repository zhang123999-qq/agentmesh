/**
 * Android App Links (`/join?code=...`) resolution and cold-start coordination.
 *
 * When Android launches the Capacitor shell via an App Link, `MainActivity`
 * loads the root document (`/`) while `@capacitor/app` surfaces the intent URL
 * asynchronously via `getLaunchUrl()` / `appUrlOpen`. `HomePage` (`src/app/page.tsx`)
 * would otherwise immediately `router.replace('/chat')` and preempt `/join`.
 *
 * Sharing one launch-resolution promise between `AppUrlListener` (mounted in
 * `RootLayout`) and `HomePage` guarantees the deep link always wins on cold
 * start, while `appUrlOpen` handles warm-start intents when already running.
 */

export interface LaunchUrlBridge {
  getLaunchUrl: () => Promise<{ url?: string } | undefined>;
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 1000;

let initialTargetPromise: Promise<string | null> | null = null;
let deepLinkClaimed = false;

/**
 * Parse an incoming App Link URL into an in-app route.
 * Only `/join` routes over `http:` / `https:` are accepted so arbitrary links
 * cannot hijack navigation.
 */
export function parseJoinDeepLink(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed === '') return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.pathname !== '/join' && parsed.pathname !== '/join/') {
    return null;
  }

  const code = (parsed.searchParams.get('code') ?? '').trim();
  return code === '' ? '/join' : `/join?code=${encodeURIComponent(code)}`;
}

/** Record that an incoming deep link has claimed navigation. */
export function markDeepLinkClaimed(): void {
  deepLinkClaimed = true;
}

/** True if a deep link already claimed navigation during startup/runtime. */
export function isDeepLinkClaimed(): boolean {
  return deepLinkClaimed;
}

/**
 * Resolve the initial App Link once per app boot (cached across callers).
 * Uses a bounded timeout so a broken native bridge can never stall `/` forever.
 */
export function resolveInitialDeepLink(
  bridge: LaunchUrlBridge,
  timeoutMs: number = DEFAULT_LAUNCH_TIMEOUT_MS,
): Promise<string | null> {
  if (initialTargetPromise !== null) {
    return initialTargetPromise;
  }

  initialTargetPromise = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const launch = await Promise.race([
        bridge.getLaunchUrl().catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
        }),
      ]);
      const target = parseJoinDeepLink(launch?.url);
      if (target !== null) {
        deepLinkClaimed = true;
      }
      return target;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();

  return initialTargetPromise;
}

/** Test-only reset for unit tests simulating fresh cold starts. */
export function resetAppLinkStateForTest(): void {
  initialTargetPromise = null;
  deepLinkClaimed = false;
}
