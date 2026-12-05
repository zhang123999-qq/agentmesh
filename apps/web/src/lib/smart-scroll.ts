/**
 * Pure scroll decisions shared by both chat surfaces.
 *
 * The DOM part lives in `use-smart-scroll.ts`; keeping the thresholds and the
 * unread arithmetic here means the behavior that actually caused bugs (follow
 * vs. hold position, how many messages to count) is unit-testable without a
 * browser.
 */

/** A reader within this many pixels of the bottom is "following" the chat. */
export const NEAR_BOTTOM_PX = 120;

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/** Pixels between the viewport bottom and the newest rendered pixel. */
export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

/** True when a new message should pull the viewport down. */
export function isNearBottom(metrics: ScrollMetrics, threshold = NEAR_BOTTOM_PX): boolean {
  return distanceFromBottom(metrics) <= threshold;
}

/**
 * Whether arriving content should be followed.
 *
 * `force` is used by own-send and by a channel switch: both mean "show me the
 * newest thing", even if the reader had been browsing older rows a moment ago.
 */
export function shouldFollowContent(metrics: ScrollMetrics, force = false): boolean {
  return force || isNearBottom(metrics);
}

/** Add newly arrived rows to the badge; following always clears it. */
export function nextUnreadCount(current: number, added: number, following: boolean): number {
  if (following) return 0;
  return Math.max(0, current) + Math.max(0, added);
}

/** Badge label: keep huge counts compact on a phone. */
export function formatUnreadCount(count: number): string {
  if (count <= 0) return '0';
  return count > 99 ? '99+' : String(count);
}

/** Copy shown on the floating pill. */
export function unreadPillLabel(count: number): string {
  return `↓ 有 ${formatUnreadCount(count)} 条新消息`;
}
