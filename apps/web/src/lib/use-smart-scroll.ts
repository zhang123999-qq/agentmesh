'use client';

/**
 * Smart follow + unread badge for the two chat surfaces.
 *
 * The old pages wrote `scrollTop = scrollHeight` inside `useEffect`, which runs
 * before the browser has laid out the just-rendered bubble; on a phone the last
 * line (or the whole bubble) stayed below the fold. This hook schedules the
 * scroll on `requestAnimationFrame` and also watches the content with a
 * `ResizeObserver`, so markdown reflow, images and streaming tokens keep the
 * viewport pinned only while the reader is following.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';

import { isNearBottom, nextUnreadCount } from './smart-scroll';

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface UseSmartScrollParams {
  readonly channelId: string | null;
  /** Number of durable messages currently rendered. */
  readonly messageCount: number;
  /** Newest row identity (`seq`, else messageId); changing means "new tail". */
  readonly latestKey: string | number | null;
}

export interface UseSmartScrollResult {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  readonly unreadCount: number;
  readonly onScroll: () => void;
  /** Smooth scroll triggered by the unread pill. */
  readonly scrollToLatest: () => void;
  /** Immediate scroll used after own-send and on channel switch. */
  readonly followLatest: () => void;
}

export function useSmartScroll(params: UseSmartScrollParams): UseSmartScrollResult {
  const { channelId, messageCount, latestKey } = params;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const forceUntilRef = useRef(0);
  const lastCountRef = useRef(0);
  const lastLatestRef = useRef<string | number | null>(null);
  const lastChannelRef = useRef<string | null>(channelId);
  const frameRef = useRef<number | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  const scheduleScroll = useCallback((smooth: boolean) => {
    if (typeof requestAnimationFrame !== 'function') return;
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    // One frame after commit is when the new bubble has a real height; a second
    // frame covers a late font/markdown reflow without visibly jumping.
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const element = containerRef.current;
        if (element === null) return;
        stickRef.current = true;
        if (smooth && typeof element.scrollTo === 'function') {
          element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
        } else {
          element.scrollTop = element.scrollHeight;
        }

        // Final calibration: the two rAFs cover React + markdown, but a durable
        // card swapping in, a font swap or a late image can still leave a
        // sub-pixel/tens-of-pixels gap (0.2px ~ 14px on Android). Once the
        // layout has settled, snap exactly to the bottom — unless the reader
        // deliberately scrolled away in the meantime.
        const settle = () => {
          settleTimerRef.current = null;
          if (!stickRef.current) return;
          const current = containerRef.current;
          if (current === null) return;
          current.scrollTop = current.scrollHeight;
        };
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(settle);
        }
        settleTimerRef.current = setTimeout(settle, smooth ? 360 : 120);
      });
    });
  }, []);

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    },
    [],
  );

  /** Channel switch: drop the old badge and start at the newest row. */
  useIsomorphicLayoutEffect(() => {
    if (lastChannelRef.current === channelId) return;
    lastChannelRef.current = channelId;
    lastCountRef.current = 0;
    lastLatestRef.current = null;
    stickRef.current = true;
    forceUntilRef.current = Date.now() + 1500;
    setUnreadCount(0);
    scheduleScroll(false);
  }, [channelId, scheduleScroll]);

  /** A new tail (not an older page) decides whether to follow or count. */
  useIsomorphicLayoutEffect(() => {
    const previousCount = lastCountRef.current;
    const previousLatest = lastLatestRef.current;
    lastCountRef.current = messageCount;
    lastLatestRef.current = latestKey;

    if (latestKey === previousLatest) return;
    // Opening a channel (or first paint) is not "unread": land on the tail.
    if (previousLatest === null) {
      setUnreadCount(0);
      scheduleScroll(false);
      return;
    }
    const added = Math.max(1, messageCount - previousCount);
    const force = Date.now() < forceUntilRef.current;
    if (stickRef.current || force) {
      setUnreadCount(0);
      scheduleScroll(false);
    } else {
      setUnreadCount((current) => nextUnreadCount(current, added, false));
    }
  }, [channelId, messageCount, latestKey, scheduleScroll]);

  /** Streaming text changes height without changing the message count. */
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const container = containerRef.current;
    const content = contentRef.current;
    if (container === null || content === null) return;
    const observer = new ResizeObserver(() => {
      if (stickRef.current) scheduleScroll(false);
    });
    observer.observe(container);
    observer.observe(content);
    return () => observer.disconnect();
  }, [channelId, scheduleScroll]);

  const onScroll = useCallback(() => {
    const element = containerRef.current;
    if (element === null) return;
    const near = isNearBottom(element);
    stickRef.current = near;
    if (near) {
      setUnreadCount(0);
    } else {
      // A deliberate scroll away wins over the short own-send follow window.
      forceUntilRef.current = 0;
    }
  }, []);

  const scrollToLatest = useCallback(() => {
    stickRef.current = true;
    forceUntilRef.current = 0;
    setUnreadCount(0);
    scheduleScroll(true);
  }, [scheduleScroll]);

  const followLatest = useCallback(() => {
    stickRef.current = true;
    forceUntilRef.current = Date.now() + 1500;
    setUnreadCount(0);
    scheduleScroll(false);
  }, [scheduleScroll]);

  return {
    containerRef,
    contentRef,
    unreadCount,
    onScroll,
    scrollToLatest,
    followLatest,
  };
}
