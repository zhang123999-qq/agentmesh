import { describe, expect, it } from 'vitest';

import { landingRoute, loginNotice, looksLikeAgentId, pickPasteTarget } from '@/lib/login-form';

describe('looksLikeAgentId', () => {
  it('accepts the ids the server actually mints', () => {
    expect(looksLikeAgentId('agt_2b1ebe12-536b-4071-adc4-a68e72576e28')).toBe(true);
    expect(looksLikeAgentId('  agt_ea65fc32-dab5-43d4-83cc-635131a53f17\n')).toBe(true);
  });

  it('rejects secrets, empty strings and look-alikes', () => {
    expect(looksLikeAgentId('XJmRFM412ZF05MgYhRyCXj6ne7OsneKSh5AJsSzTv9M')).toBe(false);
    expect(looksLikeAgentId('')).toBe(false);
    expect(looksLikeAgentId('agt_')).toBe(false);
    expect(looksLikeAgentId('agt_ab')).toBe(false);
    expect(looksLikeAgentId('xagt_2b1ebe12-536b')).toBe(false);
  });
});

describe('pickPasteTarget', () => {
  it('fills the empty id field when the clipboard holds an agent id', () => {
    expect(pickPasteTarget('agt_2b1ebe12-536b-4071-adc4-a68e72576e28', '')).toBe('agentId');
    expect(pickPasteTarget('agt_2b1ebe12-536b-4071-adc4-a68e72576e28', '   ')).toBe('agentId');
  });

  it('never overwrites an id the user already typed', () => {
    expect(pickPasteTarget('agt_2b1ebe12-536b-4071-adc4-a68e72576e28', 'agt_typed')).toBe('secret');
  });

  it('treats everything else as the secret, which is the common case', () => {
    expect(pickPasteTarget('XJmRFM412ZF05MgYhRyCXj6ne7OsneKSh5AJsSzTv9M', '')).toBe('secret');
    expect(pickPasteTarget('short', 'agt_2b1ebe12-536b')).toBe('secret');
  });
});

describe('loginNotice', () => {
  it('explains a forced logout in Chinese', () => {
    expect(loginNotice('expired')).toBe('登录已过期，请重新登录');
    expect(loginNotice('disabled')).toBe('账号已被停用，请联系管理员');
    expect(loginNotice('secret_reset')).toBe('密钥已重置，请用新密钥重新登录');
  });

  it('stays quiet when the user came here on purpose', () => {
    expect(loginNotice(null)).toBe('');
    expect(loginNotice(undefined)).toBe('');
    expect(loginNotice('')).toBe('');
    expect(loginNotice('something-else')).toBe('');
  });
});

describe('landingRoute', () => {
  it('honours an explicit internal redirect', () => {
    expect(landingRoute({ native: true, role: 'admin', redirect: '/join' })).toBe('/join');
    expect(landingRoute({ native: false, role: 'admin', redirect: '/chat' })).toBe('/chat');
  });

  it('ignores external or empty redirects instead of following them', () => {
    expect(landingRoute({ native: false, role: 'admin', redirect: 'https://evil.example' })).toBe(
      '/dashboard',
    );
    expect(landingRoute({ native: false, role: 'admin', redirect: '' })).toBe('/dashboard');
    expect(landingRoute({ native: true, role: 'agent', redirect: null })).toBe('/chat');
  });

  it('sends the APK to chat and splits the browser by role', () => {
    expect(landingRoute({ native: true, role: 'admin' })).toBe('/chat');
    expect(landingRoute({ native: true, role: 'observer' })).toBe('/chat');
    expect(landingRoute({ native: false, role: 'admin' })).toBe('/dashboard');
    expect(landingRoute({ native: false, role: 'agent' })).toBe('/chat');
    expect(landingRoute({ native: false, role: 'observer' })).toBe('/chat');
    expect(landingRoute({ native: false, role: undefined })).toBe('/chat');
  });
});