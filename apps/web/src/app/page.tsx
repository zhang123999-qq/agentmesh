'use client';

import { useEffect } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { SdkProvider } from '@/lib/sdk-provider';
import { ToastProvider } from '@/lib/toast';
import { isNativeShell } from '@/lib/native';

export default function HomePage() {
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    // `/join` is a landing surface in its own right: it must survive an App
    // Links launch, so nothing here may bounce it to /chat or /login.
    if (pathname === '/join' || pathname.startsWith('/join/')) return;
    // The APK is chat-only: land straight on the chat surface.
    if (isNativeShell()) {
      router.replace('/chat');
      return;
    }
    // Redirect to login if not on login page and not on dashboard (which handles auth)
    if (pathname !== '/login' && !pathname.startsWith('/dashboard')) {
      router.push('/login');
    }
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