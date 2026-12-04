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

/**
 * What to do with an incoming App Link, decided purely from the URL and the
 * page the shell is already showing.
 *
 * `inPlace` exists because a *document* navigation to `/join/` is fatal inside
 * the Capacitor asset loader: the static export emits `out/join/index.html`
 * (no directory index redirect, `trailingSlash: true`), so reloading the
 * WebView at `/join/?code=…` answers a blank document — the reported black
 * screen. While already on `/join` the only correct move is to hand the new
 * code to React and mirror it into the address bar.
 */
export interface JoinDeepLinkPlan {
  /** In-app route (`/join?code=…`), always a client-side path, never a URL. */
  readonly href: string;
  /** Invite code carried by the link, or `null` when the link has none. */
  readonly code: string | null;
  /** True when the shell already shows `/join` and must not navigate away. */
  readonly inPlace: boolean;
}

function isJoinPathname(pathname: string): boolean {
  return (
    pathname === '/join' || pathname === '/join/' || pathname === '/join/index.html'
  );
}

export function planJoinDeepLink(
  rawUrl: string | undefined | null,
  pathname: string,
): JoinDeepLinkPlan | null {
  const href = parseJoinDeepLink(rawUrl);
  return href === null ? null : planJoinRoute(href, pathname);
}

/**
 * Same decision, but from an already-parsed in-app route. Cold start reaches
 * here with the cached result of `resolveInitialDeepLink()` instead of a raw
 * App Link URL.
 */
export function planJoinRoute(href: string, pathname: string): JoinDeepLinkPlan {
  const query = href.includes('?') ? href.slice(href.indexOf('?') + 1) : '';
  const code = new URLSearchParams(query).get('code');
  return {
    href,
    code: code === null || code === '' ? null : code,
    inPlace: isJoinPathname(pathname),
  };
}

export type JoinCodeListener = (code: string | null) => void;

const joinCodeListeners = new Set<JoinCodeListener>();

/**
 * Subscribe to warm-start invite codes. `JoinPage` uses this instead of a
 * reload so a second link only swaps the code and re-renders the form.
 */
export function subscribeJoinCode(listener: JoinCodeListener): () => void {
  joinCodeListeners.add(listener);
  return () => {
    joinCodeListeners.delete(listener);
  };
}

/** Fan out a new invite code (or `null` for "this link carried no code"). */
export function publishJoinCode(code: string | null): void {
  for (const listener of [...joinCodeListeners]) {
    try {
      listener(code);
    } catch {
      // A broken subscriber must not stop the others (or the native listener).
    }
  }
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
