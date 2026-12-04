import { beforeEach, describe, expect, it } from 'vitest';

import {
  isDeepLinkClaimed,
  markDeepLinkClaimed,
  parseJoinDeepLink,
  planJoinDeepLink,
  planJoinRoute,
  publishJoinCode,
  resetAppLinkStateForTest,
  resolveInitialDeepLink,
  subscribeJoinCode,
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

describe('planJoinDeepLink (warm start)', () => {
  const link = 'https://agentmesh.hujlekjdsa.eu.org/join?code=inv_a';

  it('navigates client-side when the shell is on another page', () => {
    expect(planJoinDeepLink(link, '/chat')).toEqual({
      href: '/join?code=inv_a',
      code: 'inv_a',
      inPlace: false,
    });
  });

  it.each(['/join', '/join/', '/join/index.html'])(
    'updates in place (never a document reload) when already on %s',
    (pathname) => {
      expect(planJoinDeepLink(link, pathname)).toEqual({
        href: '/join?code=inv_a',
        code: 'inv_a',
        inPlace: true,
      });
    },
  );

  it('accepts the site-side trailing slash without leaking it into the route', () => {
    // `/join/` is what `trailingSlash: true` publishes; the in-app route stays
    // `/join?code=…` because that is what the export can serve client-side.
    expect(planJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join/?code=inv_b', '/chat')).toEqual(
      { href: '/join?code=inv_b', code: 'inv_b', inPlace: false },
    );
  });

  it('returns null for links that are not invite links', () => {
    expect(planJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/chat', '/join')).toBeNull();
    expect(planJoinDeepLink(undefined, '/join')).toBeNull();
  });

  it('plans a cached cold-start route the same way', () => {
    expect(planJoinRoute('/join?code=inv_c', '/join')).toEqual({
      href: '/join?code=inv_c',
      code: 'inv_c',
      inPlace: true,
    });
  });
});

describe('warm-start code switching while /join is mounted', () => {
  it('delivers the second invite code to the open form instead of reloading', () => {
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeJoinCode((code) => seen.push(code));

    const first = planJoinDeepLink(
      'https://agentmesh.hujlekjdsa.eu.org/join?code=first',
      '/join',
    );
    if (first !== null) publishJoinCode(first.code);

    const second = planJoinDeepLink(
      'https://agentmesh.hujlekjdsa.eu.org/join/?code=second',
      '/join',
    );
    if (second !== null) publishJoinCode(second.code);

    expect(seen).toEqual(['first', 'second']);
    // Both links are in-place plans, i.e. no router/document navigation ran.
    expect(first?.inPlace).toBe(true);
    expect(second?.inPlace).toBe(true);

    unsubscribe();
    publishJoinCode('third');
    expect(seen).toEqual(['first', 'second']);
  });

  it('publishes null when the link carries no code (form shows the missing-code hint)', () => {
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeJoinCode((code) => seen.push(code));

    publishJoinCode(planJoinDeepLink('https://agentmesh.hujlekjdsa.eu.org/join', '/join')?.code ?? null);

    expect(seen).toEqual([null]);
    unsubscribe();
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
