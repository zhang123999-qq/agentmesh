/** Invite lifetime is edited in whole hours; the protocol stores seconds. */
export const INVITE_TTL_MIN_HOURS = 1;
export const INVITE_TTL_MAX_HOURS = 720;
export const INVITE_TTL_STEP_HOURS = 1;
export const INVITE_TTL_DEFAULT_HOURS = 24;

export const INVITE_TTL_PRESETS = [
  { label: '1 小时', hours: 1 },
  { label: '24 小时', hours: 24 },
  { label: '7 天', hours: 168 },
] as const;

/** Native number-input validity: integer, within [1, 720], step 1. */
export function isValidInviteTtlHours(value: number | string): boolean {
  const hours = typeof value === 'string' ? Number(value) : value;
  return (
    Number.isInteger(hours) &&
    hours >= INVITE_TTL_MIN_HOURS &&
    hours <= INVITE_TTL_MAX_HOURS
  );
}

/** Never submit a fractional/out-of-range TTL; fall back to the 24h default. */
export function normalizeInviteTtlHours(value: number | string): number {
  return isValidInviteTtlHours(value) ? Number(value) : INVITE_TTL_DEFAULT_HOURS;
}

export function inviteTtlSeconds(hours: number): number {
  return Math.max(60, normalizeInviteTtlHours(hours) * 3600);
}
