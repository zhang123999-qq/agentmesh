'use client';

import { useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { App } from '@capacitor/app';
import { SdkProvider } from '@/lib/sdk-provider';
import { ToastProvider } from '@/lib/toast';
import { isDeepLinkClaimed, resolveInitialDeepLink } from '@/lib/app-links';
import { isNativeShell } from '@/lib/native';

export default function HomePage() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    let cancelled = false;

    // `/join` is a landing surface in its own right: it must survive an App
    // Links launch, so nothing here may bounce it to /chat or /login.
    if (pathname === '/join' || pathname.startsWith('/join/')) return;
    // The APK is chat-only: land straight on the chat surface — unless an App
    // Link (cold-start launchUrl or warm appUrlOpen) has claimed `/join`.
    if (isNativeShell()) {
      void resolveInitialDeepLink(App).then((deepLinkTarget) => {
        if (cancelled) return;
        if (deepLinkTarget !== null || isDeepLinkClaimed()) return;
        router.replace('/chat');
      });
      return () => {
        cancelled = true;
      };
    }
    // Redirect to login if not on login page and not on dashboard (which handles auth)
    if (pathname !== '/login' && !pathname.startsWith('/dashboard')) {
      router.push('/login');
    }
    return undefined;
  }, [pathname, router]);

  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SdkProvider
      initialUrl={process.env.NEXT_PUBLIC_WS_URL ?? 'ws://localhost:8787/ws'}
    >
      <ToastProvider>
        {children}
      </ToastProvider>
    </SdkProvider>
  );
}