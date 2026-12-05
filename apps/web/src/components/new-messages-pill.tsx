/**
 * Floating "↓ 有 N 条新消息" badge.
 *
 * Shown only while the reader is away from the bottom. It sits above the
 * composer, so a thumb can reach it without scrolling back through history.
 */

import { unreadPillLabel } from '@/lib/smart-scroll';

export interface NewMessagesPillProps {
  readonly count: number;
  readonly onClick: () => void;
}

export function NewMessagesPill({ count, onClick }: NewMessagesPillProps) {
  if (count <= 0) return null;
  const label = unreadPillLabel(count);
  return (
    <button
      type="button"
      className="new-messages-pill"
      onClick={onClick}
      aria-label={`${label}，点击查看最新`}
    >
      {label}
    </button>
  );
}
