/**
 * Pure helpers for the unified login screen (`/login`).
 *
 * The screen is shared by the browser console and the Android APK, so the few
 * decisions it makes — where to land after sign-in, which field a paste belongs
 * to, how to phrase a forced logout — live here as plain functions: they are
 * the parts worth pinning with tests, and they keep the JSX about layout only.
 */

/** Fields the one-tap paste button can fill. */
export type PasteTarget = 'agentId' | 'secret';

/** Agent ids are `agt_` + a uuid-ish body (`agt_2b1ebe12-536b-…`). */
const AGENT_ID_PATTERN = /^agt_[A-Za-z0-9][A-Za-z0-9-]{6,}$/;

/** Would this clipboard text plausibly be an `Agent ID`? */
export function looksLikeAgentId(text: string): boolean {
  return AGENT_ID_PATTERN.test(text.trim());
}

/**
 * One-tap paste has two targets, so it guesses: an `agt_…` string goes to the
 * id field *when that field is still empty*, everything else is treated as the
 * secret. Anything the guess gets wrong is one keystroke to fix, and the secret
 * is by far the harder value to retype by hand on a phone.
 */
export function pickPasteTarget(text: string, currentAgentId: string): PasteTarget {
  if (looksLikeAgentId(text) && currentAgentId.trim() === '') return 'agentId';
  return 'secret';
}

/**
 * Copy for `?reason=…`, the parameter the session watcher appends when it had
 * to clear an unrecoverable session. Unknown / missing reasons stay silent —
 * arriving at the login page on purpose is not an error.
 */
export function loginNotice(reason: string | null | undefined): string {
  switch (reason) {
    case 'disabled':
      return '账号已被停用，请联系管理员';
    case 'expired':
      return '登录已过期，请重新登录';
    case 'secret_reset':
      return '密钥已重置，请用新密钥重新登录';
    default:
      return '';
  }
}

/**
 * Where a signed-in account belongs.
 *
 * - an explicit `?redirect=` always wins (deep links, `?redirect=/join`);
 * - the APK only ships chat, so phones always land in the conversation;
 * - in the browser an `admin` gets the console, while an operator / observer
 *   account goes straight to chat instead of being told it lacks a role it was
 *   never supposed to have.
 */
export function landingRoute(options: {
  native: boolean;
  role: string | undefined;
  redirect?: string | null;
}): string {
  const redirect = options.redirect?.trim();
  if (redirect !== undefined && redirect !== '' && redirect.startsWith('/')) return redirect;
  if (options.native) return '/chat';
  return options.role === 'admin' ? '/dashboard' : '/chat';
}