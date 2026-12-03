import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FALLBACK_WS_URL,
  clearWsUrlOverride,
  defaultWsUrl,
  isValidWsUrl,
  loadWsUrlOverride,
  resolveWsUrl,
  saveWsUrlOverride,
} from '@/lib/ws-url';

class FakeStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

let store: FakeStorage;

beforeEach(() => {
  store = new FakeStorage();
  vi.stubGlobal('window', { localStorage: store });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('isValidWsUrl', () => {
  it('accepts ws and wss endpoints', () => {
    expect(isValidWsUrl('ws://localhost:8787/ws')).toBe(true);
    expect(isValidWsUrl('wss://agentmesh.example.com/ws')).toBe(true);
    expect(isValidWsUrl('  wss://example.com/ws  ')).toBe(true);
  });

  it('rejects everything that is not a websocket URL', () => {
    expect(isValidWsUrl('')).toBe(false);
    expect(isValidWsUrl('   ')).toBe(false);
    expect(isValidWsUrl('https://example.com/ws')).toBe(false);
    expect(isValidWsUrl('example.com/ws')).toBe(false);
    expect(isValidWsUrl('//example.com/ws')).toBe(false);
    expect(isValidWsUrl('not a url')).toBe(false);
  });
});

describe('override storage', () => {
  it('returns null when nothing was saved', () => {
    expect(loadWsUrlOverride()).toBeNull();
    expect(resolveWsUrl()).toBe(defaultWsUrl());
  });

  it('round-trips a saved endpoint and prefers it over the build-time default', () => {
    saveWsUrlOverride('wss://staging.example.com/ws');
    expect(loadWsUrlOverride()).toBe('wss://staging.example.com/ws');
    expect(resolveWsUrl()).toBe('wss://staging.example.com/ws');
  });

  it('trims the value on save', () => {
    saveWsUrlOverride('  wss://example.com/ws  ');
    expect(loadWsUrlOverride()).toBe('wss://example.com/ws');
  });

  it('refuses to persist an invalid endpoint', () => {
    expect(() => saveWsUrlOverride('https://example.com')).toThrow(/ws:\/\//);
    expect(loadWsUrlOverride()).toBeNull();
  });

  it('ignores a corrupted stored value instead of throwing', () => {
    store.setItem('agentmesh.wsUrl.v1', 'javascript:alert(1)');
    expect(loadWsUrlOverride()).toBeNull();
    expect(resolveWsUrl()).toBe(defaultWsUrl());
  });

  it('clears the override and falls back again', () => {
    saveWsUrlOverride('wss://example.com/ws');
    clearWsUrlOverride();
    expect(loadWsUrlOverride()).toBeNull();
  });
});

describe('environment handling', () => {
  it('falls back to the compiled-in default', () => {
    expect(defaultWsUrl()).toBe(FALLBACK_WS_URL);
  });

  it('uses NEXT_PUBLIC_WS_URL when present', () => {
    // The module reads the value at call time, so a stubbed env is picked up.
    vi.stubEnv('NEXT_PUBLIC_WS_URL', 'wss://prod.example.com/ws');
    expect(defaultWsUrl()).toBe('wss://prod.example.com/ws');
  });

  it('degrades to "no override" when storage is unavailable', () => {
    vi.stubGlobal('window', undefined);
    expect(loadWsUrlOverride()).toBeNull();
    expect(() => saveWsUrlOverride('wss://example.com/ws')).not.toThrow();
    expect(() => clearWsUrlOverride()).not.toThrow();
  });

  it('degrades to "no override" when accessing storage throws (private mode)', () => {
    vi.stubGlobal('window', {
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
    });
    expect(loadWsUrlOverride()).toBeNull();
    expect(() => saveWsUrlOverride('wss://example.com/ws')).not.toThrow();
  });
});