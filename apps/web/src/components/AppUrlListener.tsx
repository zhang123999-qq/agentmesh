'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { App } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  markDeepLinkClaimed,
  parseJoinDeepLink,
  resolveInitialDeepLink,
} from '@/lib/app-links';
import { isNativeShell } from '@/lib/native';

/**
 * Root-level App Links listener for the Capacitor Android shell.
 *
 * Captures both cold-start launch URLs (`App.getLaunchUrl()`) and warm-start
 * intents (`appUrlOpen`) and routes `/join?code=...` directly to the invite
 * redemption screen before `HomePage` can redirect to `/chat`.
 */
export function AppUrlListener() {
  const router = useRouter();

  useEffect(() => {
    if (!isNativeShell()) return;

    let disposed = false;
    let handle: PluginListenerHandle | undefined;

    const navigateToJoin = (target: string) => {
      if (disposed) return;
      markDeepLinkClaimed();
      const currentPath = window.location.pathname;
      if (currentPath === '/join' || currentPath === '/join/') {
        // JoinPage parses `window.location.search` on mount; reload `/join/`
        // cleanly if a new invite link arrives while already on `/join`.
        const query = target.includes('?') ? target.slice(target.indexOf('?')) : '';
        window.location.replace(`/join/${query}`);
        return;
      }
      router.replace(target);
    };

    void App.addListener('appUrlOpen', (event) => {
      const target = parseJoinDeepLink(event.url);
      if (target !== null) {
        navigateToJoin(target);
      }
    }).then((listener) => {
      if (disposed) {
        void listener.remove();
      } else {
        handle = listener;
      }
    });

    void resolveInitialDeepLink(App).then((target) => {
      if (target !== null) {
        navigateToJoin(target);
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
