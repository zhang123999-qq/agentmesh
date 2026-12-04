'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { App } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  markDeepLinkClaimed,
  planJoinDeepLink,
  planJoinRoute,
  publishJoinCode,
  resolveInitialDeepLink,
  type JoinDeepLinkPlan,
} from '@/lib/app-links';
import { isNativeShell } from '@/lib/native';

/**
 * Root-level App Links listener for the Capacitor Android shell.
 *
 * Captures both cold-start launch URLs (`App.getLaunchUrl()`) and warm-start
 * intents (`appUrlOpen`) and routes `/join?code=...` directly to the invite
 * redemption screen before `HomePage` can redirect to `/chat`.
 *
 * Warm starts are split in two on purpose:
 * - from any other page → client-side `router.replace` (no document load);
 * - while already on `/join` → publish the new code to `JoinPage`.
 *
 * The second case must never reload the page. `trailingSlash: true` makes the
 * export emit `out/join/index.html` with no directory-index redirect, so a
 * WebView document navigation to `/join/` (or `/join`) resolves to nothing and
 * shows a blank screen — the `/join` black screen this component used to cause.
 */
export function AppUrlListener() {
  const router = useRouter();

  useEffect(() => {
    if (!isNativeShell()) return;

    let disposed = false;
    let handle: PluginListenerHandle | undefined;

    const applyPlan = (plan: JoinDeepLinkPlan | null) => {
      if (disposed || plan === null) return;
      markDeepLinkClaimed();

      if (plan.inPlace) {
        // Keep the address bar honest without leaving the page, then let the
        // mounted JoinPage swap its code and re-render the form.
        window.history.replaceState(null, '', plan.href);
        publishJoinCode(plan.code);
        return;
      }
      router.replace(plan.href);
    };

    void App.addListener('appUrlOpen', (event) => {
      applyPlan(planJoinDeepLink(event.url, window.location.pathname));
    }).then((listener) => {
      if (disposed) {
        void listener.remove();
      } else {
        handle = listener;
      }
    });

    void resolveInitialDeepLink(App).then((target) => {
      if (target !== null) {
        applyPlan(planJoinRoute(target, window.location.pathname));
      }
    });

    return () => {
      disposed = true;
      if (handle !== undefined) {
        void handle.remove();
      }
    };
  }, [router]);

  return null;
}
