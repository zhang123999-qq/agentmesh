import { beforeEach, describe, expect, it } from 'vitest';

import {
  isDeepLinkClaimed,
  markDeepLinkClaimed,
  parseJoinDeepLink,
  resetAppLinkStateForTest,
  resolveInitialDeepLink,
} from '@/lib/app-links';

beforeEach(() => {
  resetAppLinkStateForTest();
});

describe('parseJoinDeepLink', () => {
  it('extracts /join?code=... from production App Links URL', () => {
    expect(
      parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join?code=inv_abc123'),
    ).toBe('/join?code=inv_abc123');
  });

  it('handles trailing slash and encodes special characters in code', () => {
    expect(
      parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join/?code=a+b%3Dc&foo=1'),
    ).toBe('/join?code=a%20b%3Dc');
  });

  it('returns /join when code is missing or blank', () => {
    expect(parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join')).toBe('/join');
    expect(parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join?code=   ')).toBe('/join');
  });

  it('rejects non-join paths, non-http(s) schemes, and invalid URLs', () => {
    expect(parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/chat')).toBeNull();
    expect(parseJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join-other?code=1')).toBeNull();
    expect(parseJoinDeepLink('javascript:alert(1)')).toBeNull();
    expect(parseJoinDeepLink('not-a-url')).toBeNull();
    expect(parseJoinDeepLink('')).toBeNull();
    expect(parseJoinDeepLink(undefined)).toBeNull();
  });
});

describe('resolveInitialDeepLink', () => {
  it('resolves launch URL once and marks deep link claimed', async () => {
    let calls = 0;
    const bridge = {
      getLaunchUrl: async () => {
        calls += 1;
        return { url: 'https://agentmesh.hujlekjdsa.eu.org/join?code=test123' };
      },
    };

    const [first, second] = await Promise.all([
      resolveInitialDeepLink(bridge),
      resolveInitialDeepLink(bridge),
    ]);

    expect(first).toBe('/join?code=test123');
    expect(second).toBe('/join?code=test123');
    expect(calls).toBe(1);
    expect(isDeepLinkClaimed()).toBe(true);
  });

  it('returns null and leaves deepLinkClaimed false when no launch URL is present', async () => {
    const result = await resolveInitialDeepLink({
      getLaunchUrl: async () => undefined,
    });
    expect(result).toBeNull();
    expect(isDeepLinkClaimed()).toBe(false);
  });

  it('falls back to null when getLaunchUrl throws or times out', async () => {
    const failed = await resolveInitialDeepLink({
      getLaunchUrl: async () => {
        throw new Error('bridge unavailable');
      },
    });
    expect(failed).toBeNull();

    resetAppLinkStateForTest();
    const timedOut = await resolveInitialDeepLink(
      {
        getLaunchUrl: () => new Promise(() => {}),
      },
      10,
    );
    expect(timedOut).toBeNull();
  });

  it('tracks explicit markDeepLinkClaimed for warm-start appUrlOpen', () => {
    expect(isDeepLinkClaimed()).toBe(false);
    markDeepLinkClaimed();
    expect(isDeepLinkClaimed()).toBe(true);
  });
});
