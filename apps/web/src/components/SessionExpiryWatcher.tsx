'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';

/** Chinese, user-facing copy for an unrecoverable session. */
const FAILURE_COPY: Record<'expired' | 'disabled', string> = {
  expired: '登录已过期，请重新登录',
  disabled: '账号已被停用，请联系管理员',
};

/**
 * One place that turns "the session is gone for good" into a human sentence.
 *
 * Before this existed, a dead refresh token left the chat page sitting on
 * `CONNECTING` and surfaced the raw SDK string `Client is not connected` —
 * English, and misleading (the client was not the problem, the session was).
 * The provider now reports *why* the session died (`sessionFailure`); this
 * watcher shows the reason in Chinese and walks the user to the login page
 * instead of letting them poke at a dead socket.
 */
export function SessionExpiryWatcher() {
  const { sessionFailure, clearSessionFailure } = useSdk();
  const { showToast } = useToast();
  const router = useRouter();

  useEffect(() => {
    if (sessionFailure === null) return;
    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/login')) {
      // Already there: the login page renders the reason inline, nothing to do.
      return;
    }
    showToast(FAILURE_COPY[sessionFailure], 'error');
    router.replace(`/login?reason=${sessionFailure}`);
    // The login page reads the reason from the query string, so the in-memory
    // flag has done its job and must not fire again on the next mount.
    clearSessionFailure();
  }, [sessionFailure, clearSessionFailure, showToast, router]);

  return null;
}