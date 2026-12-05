import { describe, expect, it } from 'vitest';

import {
  NEAR_BOTTOM_PX,
  distanceFromBottom,
  formatUnreadCount,
  isNearBottom,
  nextUnreadCount,
  shouldFollowContent,
  unreadPillLabel,
} from '../src/lib/smart-scroll.js';

/**
 * The scroll state machine behind both chat surfaces.
 *
 * These are the decisions that used to be implicit in a `useEffect`; extracting
 * them makes the 120px follow boundary and the unread arithmetic explicit and
 * regression-proof. The real rAF/ResizeObserver behavior is exercised by the
 * Playwright live-stack check.
 */

const at = (scrollTop: number) => ({
  scrollTop,
  scrollHeight: 1000,
  clientHeight: 200,
});

describe('smart scroll decisions', () => {
  it('follows when parked exactly at the bottom', () => {
    expect(distanceFromBottom(at(800))).toBe(0);
    expect(isNearBottom(at(800))).toBe(true);
    expect(shouldFollowContent(at(800))).toBe(true);
  });

  it('still follows inside the 120px boundary', () => {
    expect(distanceFromBottom(at(700))).toBe(100);
    expect(isNearBottom(at(700))).toBe(true);
  });

  it('holds position once the reader is above the boundary', () => {
    const metrics = at(600);
    expect(distanceFromBottom(metrics)).toBe(200);
    expect(isNearBottom(metrics)).toBe(false);
    expect(shouldFollowContent(metrics)).toBe(false);
    expect(NEAR_BOTTOM_PX).toBe(120);
  });

  it('lets own-send or a channel switch force a jump regardless of position', () => {
    expect(shouldFollowContent(at(0), true)).toBe(true);
  });

  it('accumulates unread rows only while not following and clears on follow', () => {
    expect(nextUnreadCount(0, 1, false)).toBe(1);
    expect(nextUnreadCount(1, 4, false)).toBe(5);
    expect(nextUnreadCount(5, 1, true)).toBe(0);
    expect(nextUnreadCount(2, 0, false)).toBe(2);
  });

  it('compacts large badges for a phone-width pill', () => {
    expect(formatUnreadCount(0)).toBe('0');
    expect(formatUnreadCount(7)).toBe('7');
    expect(formatUnreadCount(100)).toBe('99+');
  });

  it('builds the actionable pill copy', () => {
    expect(unreadPillLabel(3)).toBe('↓ 有 3 条新消息');
    expect(unreadPillLabel(120)).toBe('↓ 有 99+ 条新消息');
  });
});
