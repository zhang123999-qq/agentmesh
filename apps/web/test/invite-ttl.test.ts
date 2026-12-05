import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { InviteTtlField } from '../src/components/invite-ttl-field';
import {
  INVITE_TTL_DEFAULT_HOURS,
  INVITE_TTL_MAX_HOURS,
  INVITE_TTL_MIN_HOURS,
  INVITE_TTL_STEP_HOURS,
  inviteTtlSeconds,
  isValidInviteTtlHours,
  normalizeInviteTtlHours,
} from '../src/lib/invite-ttl';

function render(value: number): string {
  return renderToStaticMarkup(createElement(InviteTtlField, { value, onChange: () => {} }));
}

describe('invite TTL form contract', () => {
  it('renders an integer-hour input with the default 24h value', () => {
    const html = render(INVITE_TTL_DEFAULT_HOURS);

    expect(html).toContain('id="invite-ttl-hours"');
    expect(html).toContain('type="number"');
    expect(html).toContain(`min="${INVITE_TTL_MIN_HOURS}"`);
    expect(html).toContain(`max="${INVITE_TTL_MAX_HOURS}"`);
    expect(html).toContain(`step="${INVITE_TTL_STEP_HOURS}"`);
    expect(html).toContain(`value="${INVITE_TTL_DEFAULT_HOURS}"`);
  });

  it('offers 1h, 24h and 7d shortcuts', () => {
    const html = render(INVITE_TTL_DEFAULT_HOURS);

    expect(html).toContain('1 小时');
    expect(html).toContain('24 小时');
    expect(html).toContain('7 天');
  });

  it('accepts the default and custom whole hours as native-valid values', () => {
    for (const hours of [INVITE_TTL_DEFAULT_HOURS, 1, 12, 24, 168, 720]) {
      expect(isValidInviteTtlHours(hours)).toBe(true);
      // HTML number inputs count steps from `min`; with min=1/step=1 every
      // integer hour is valid (the old min=0.02 made 24 invalid).
      expect((hours - INVITE_TTL_MIN_HOURS) % INVITE_TTL_STEP_HOURS).toBe(0);
    }

    expect(inviteTtlSeconds(INVITE_TTL_DEFAULT_HOURS)).toBe(86_400);
    expect(inviteTtlSeconds(1)).toBe(3_600);
    expect(inviteTtlSeconds(168)).toBe(604_800);
  });

  it('rejects fractional or out-of-range hours and falls back to 24h', () => {
    expect(isValidInviteTtlHours(0.02)).toBe(false);
    expect(isValidInviteTtlHours(0)).toBe(false);
    expect(isValidInviteTtlHours(721)).toBe(false);
    expect(isValidInviteTtlHours('abc')).toBe(false);

    expect(normalizeInviteTtlHours(0.02)).toBe(INVITE_TTL_DEFAULT_HOURS);
    expect(normalizeInviteTtlHours(721)).toBe(INVITE_TTL_DEFAULT_HOURS);
  });
});
