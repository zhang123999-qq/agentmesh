import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Refresh-token primitives (v13).
 *
 * A refresh token is 32 bytes of CSPRNG output, base64url-encoded (43 chars).
 * Only its SHA-256 is stored: the database then holds no usable credential, so
 * a leaked DB file cannot be replayed against the API — the same reasoning that
 * applies to account secrets. Unlike a password there is nothing to brute force
 * (256 bits of entropy), so a plain hash is enough; no KDF/stretching.
 */
export const REFRESH_TOKEN_BYTES = 32;

/** Mint a new plaintext refresh token. It leaves the server exactly once. */
export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
}

/** SHA-256 (hex) — the only form that is ever persisted. */
export function hashRefreshToken(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

/**
 * Constant-time comparison for hash lookups done in memory (tests, diagnostics).
 * Database lookups go through a primary-key index, so this is only used where a
 * caller already has both values.
 */
export function refreshTokenMatches(plaintext: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashRefreshToken(plaintext), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}