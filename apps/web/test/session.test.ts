import { describe, expect, it } from 'vitest';

import {
  clearSession,
  decodeTokenClaims,
  isSessionExpired,
  loadSession,
  needsRefresh,
  REFRESH_LEAD_SECONDS,
  refreshTokenUsable,
  saveSession,
  sessionFailureReason,
  sessionFromAuth,
  SESSION_STORAGE_KEY,
  type SessionStorage,
} from '../src/lib/session.js';

function makeStorage(): { storage: SessionStorage; raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    storage: {
      getItem: (key: string) => raw.get(key) ?? null,
      setItem: (key: string, value: string) => {
        raw.set(key, value);
      },
      removeItem: (key: string) => {
        raw.delete(key);
      },
    },
  };
}

function jwt(subject: string, role: string, exp?: number): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: subject,
    role,
    ...(exp === undefined ? {} : { exp }),
  })}.signature`;
}

describe('decodeTokenClaims', () => {
  it('reads sub/role/exp from the payload', () => {
    expect(decodeTokenClaims(jwt('agt_1', 'admin', 123))).toEqual({
      agentId: 'agt_1',
      role: 'admin',
      exp: 123,
    });
  });

  it('returns null for malformed tokens', () => {
    expect(decodeTokenClaims('not-a-jwt')).toBeNull();
    expect(decodeTokenClaims('a.b.c')).toBeNull();
    expect(decodeTokenClaims(jwt('', 'admin'))).toBeNull();
  });
});

describe('session persistence', () => {
  it('round-trips a session through storage', () => {
    const { storage } = makeStorage();
    const token = jwt('agt_1', 'admin', Math.floor(Date.now() / 1000) + 3600);
    saveSession({ token, agentId: 'agt_1', role: 'admin' }, storage);
    expect(loadSession(storage)).toEqual({ token, agentId: 'agt_1', role: 'admin' });
  });

  it('returns null when nothing is stored', () => {
    const { storage } = makeStorage();
    expect(loadSession(storage)).toBeNull();
  });

  it('discards and clears an expired token', () => {
    const { storage, raw } = makeStorage();
    const token = jwt('agt_1', 'admin', Math.floor(Date.now() / 1000) - 10);
    saveSession({ token, agentId: 'agt_1', role: 'admin' }, storage);
    expect(loadSession(storage)).toBeNull();
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);
  });

  it('discards and clears a session whose identity mismatches the token', () => {
    const { storage, raw } = makeStorage();
    const token = jwt('agt_1', 'admin', Math.floor(Date.now() / 1000) + 3600);
    saveSession({ token, agentId: 'agt_2', role: 'admin' }, storage);
    expect(loadSession(storage)).toBeNull();
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);
  });

  it('discards and clears corrupt stored JSON', () => {
    const { storage, raw } = makeStorage();
    storage.setItem(SESSION_STORAGE_KEY, '{not json');
    expect(loadSession(storage)).toBeNull();
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);
  });

  it('clearSession removes the entry', () => {
    const { storage, raw } = makeStorage();
    const token = jwt('agt_1', 'admin', Math.floor(Date.now() / 1000) + 3600);
    saveSession({ token, agentId: 'agt_1', role: 'admin' }, storage);
    clearSession(storage);
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);
    expect(loadSession(storage)).toBeNull();
  });
});

describe('refresh-aware session lifecycle (v13)', () => {
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);

  it('keeps an expired JWT when a live refresh token can renew it', () => {
    const { storage, raw } = makeStorage();
    const token = jwt('agt_1', 'admin', nowSeconds() - 60);
    saveSession(
      {
        token,
        agentId: 'agt_1',
        role: 'admin',
        refreshToken: 'rt_live_0123456789',
        refreshExpiresAt: nowSeconds() + 3600,
      },
      storage,
    );

    // The whole point of v13: an expired access token is recoverable, so the
    // session survives the load instead of dumping the user on the login page.
    const loaded = loadSession(storage);
    expect(loaded?.token).toBe(token);
    expect(loaded?.refreshToken).toBe('rt_live_0123456789');
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(true);
    expect(isSessionExpired(loaded!)).toBe(true);
    expect(refreshTokenUsable(loaded)).toBe(true);
    expect(needsRefresh(loaded)).toBe(true);
  });

  it('still discards an expired JWT once the refresh token is gone or expired', () => {
    const { storage, raw } = makeStorage();
    const expired = jwt('agt_1', 'admin', nowSeconds() - 60);

    saveSession({ token: expired, agentId: 'agt_1', role: 'admin' }, storage);
    expect(loadSession(storage)).toBeNull();
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);

    saveSession(
      {
        token: expired,
        agentId: 'agt_1',
        role: 'admin',
        refreshToken: 'rt_dead_0123456789',
        refreshExpiresAt: nowSeconds() - 1,
      },
      storage,
    );
    expect(loadSession(storage)).toBeNull();
    expect(raw.has(SESSION_STORAGE_KEY)).toBe(false);
  });

  it('marks a session for refresh inside the lead window but not before it', () => {
    const { storage } = makeStorage();
    const now = Date.now();
    const mk = (expOffsetSeconds: number) => {
      const token = jwt('agt_1', 'admin', Math.floor(now / 1000) + expOffsetSeconds);
      saveSession(
        {
          token,
          agentId: 'agt_1',
          role: 'admin',
          refreshToken: 'rt_live_0123456789',
          refreshExpiresAt: Math.floor(now / 1000) + 86_400,
        },
        storage,
      );
      return loadSession(storage);
    };

    // Comfortably valid: nothing to do.
    expect(needsRefresh(mk(3600), now)).toBe(false);
    // Inside the 5-minute lead window: rotate proactively.
    expect(needsRefresh(mk(REFRESH_LEAD_SECONDS - 30), now)).toBe(true);
    // Without a refresh token there is nothing to rotate with.
    expect(needsRefresh({ token: jwt('agt_1', 'admin', nowSeconds() + 10), agentId: 'agt_1', role: 'admin' }, now)).toBe(false);
    expect(needsRefresh(null, now)).toBe(false);
  });

  it('builds a storable session from an auth result and never invents fields', () => {
    expect(
      sessionFromAuth({
        token: 'jwt',
        agentId: 'agt_1',
        role: 'admin',
        refreshToken: 'rt_1',
        refreshExpiresAt: 42,
      }),
    ).toEqual({
      token: 'jwt',
      agentId: 'agt_1',
      role: 'admin',
      refreshToken: 'rt_1',
      refreshExpiresAt: 42,
    });

    // Pre-v13 server or an empty refresh token: keep the JWT, drop the rest.
    expect(sessionFromAuth({ token: 'jwt', agentId: 'agt_1', role: 'agent' })).toEqual({
      token: 'jwt',
      agentId: 'agt_1',
      role: 'agent',
    });
    expect(
      sessionFromAuth({ token: 'jwt', agentId: 'agt_1', role: 'agent', refreshToken: '' }),
    ).toEqual({ token: 'jwt', agentId: 'agt_1', role: 'agent' });

    // No JWT means nothing worth persisting.
    expect(sessionFromAuth({ agentId: 'agt_1', role: 'admin' })).toBeNull();
  });

  it('ignores malformed refresh fields instead of keeping junk', () => {
    const { storage } = makeStorage();
    const token = jwt('agt_1', 'admin', nowSeconds() + 3600);
    saveSession(
      { token, agentId: 'agt_1', role: 'admin', refreshToken: '' as unknown as string } as never,
      storage,
    );
    const loaded = loadSession(storage);
    expect(loaded).toEqual({ token, agentId: 'agt_1', role: 'admin' });
    expect(loaded?.refreshToken).toBeUndefined();
  });
});

describe('sessionFailureReason', () => {
  it('maps a dead JWT or refresh token to expired', () => {
    expect(sessionFailureReason({ code: -32001 })).toBe('expired');
    // A 4401 close is the same verdict surfaced through the transport.
    expect(sessionFailureReason({ code: 4401 })).toBe('expired');
    expect(sessionFailureReason({ code: -32001, data: { reason: 'refresh_invalid' } })).toBe('expired');
  });

  it('maps a suspended account to disabled, whatever the code', () => {
    expect(sessionFailureReason({ code: -32002, data: { reason: 'account_disabled' } })).toBe(
      'disabled',
    );
    // The dispatcher guard answers -32002 without a reason for some calls.
    expect(sessionFailureReason({ code: -32002 })).toBe('disabled');
  });

  it('keeps transient failures transient', () => {
    expect(sessionFailureReason(new Error('network down'))).toBeNull();
    expect(sessionFailureReason({ code: -32000 })).toBeNull();
    expect(sessionFailureReason(null)).toBeNull();
    expect(sessionFailureReason('boom')).toBeNull();
  });
});
