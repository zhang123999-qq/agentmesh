/**
 * RPC/RPC-transport errors → Chinese, user-facing sentences.
 *
 * Two separate problems this solves:
 *
 * 1. **No English leaking into the UI.** The SDK throws protocol errors
 *    (`-32001 unauthenticated`) and transport errors (`Client is not connected`).
 *    Both are correct and both are useless to a chat user.
 * 2. **An honest hint instead of a dead end.** A dropped socket is not a failed
 *    action: it is a reconnect in progress, so the user is told to wait rather
 *    than to retry a send that will succeed by itself.
 *
 * Session *death* is a different story — that is handled once, by
 * `SessionExpiryWatcher`, which clears the session and moves to the login page.
 */

const COPY_BY_CODE: Record<number, string> = {
  [-32001]: '登录已过期，请重新登录',
  [-32002]: '没有权限执行该操作',
  [-32003]: '请求的内容不存在或已被删除',
  [-32004]: '请求过于频繁，请稍后再试',
  [-32005]: '请求过于频繁，请稍后再试',
};

function codeOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : null;
}

function reasonOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const reason = (error as { data?: { reason?: unknown } }).data?.reason;
  return typeof reason === 'string' ? reason : null;
}

/** A socket that is down (or still coming up) — worth retrying on its own. */
export function isTransientConnectionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const message = (error as { message?: unknown }).message;
  if (typeof message === 'string' && /not connected|closing|closed/i.test(message)) return true;
  const code = codeOf(error);
  return code !== null && code === 1006;
}

/** Human sentence for any failed chat call. Falls back to `fallback`. */
export function describeRpcError(error: unknown, fallback: string): string {
  if (reasonOf(error) === 'account_disabled') return '账号已被停用，请联系管理员';
  const code = codeOf(error);
  if (code === 4401) return '登录已过期，请重新登录';
  if (code !== null) {
    const copy = COPY_BY_CODE[code];
    if (copy !== undefined) return copy;
  }
  if (isTransientConnectionError(error)) {
    return '连接已断开，正在自动重连，请稍后再试';
  }
  return fallback;
}