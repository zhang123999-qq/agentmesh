import { describe, expect, it } from 'vitest';

import { describeRpcError, isTransientConnectionError } from '../src/lib/ws-error.js';

describe('isTransientConnectionError', () => {
  it('recognises a socket that is down or still coming up', () => {
    expect(isTransientConnectionError(new Error('Client is not connected'))).toBe(true);
    expect(isTransientConnectionError(new Error('Client is closing'))).toBe(true);
    expect(isTransientConnectionError({ code: 1006 })).toBe(true);
  });

  it('does not treat protocol errors as transient', () => {
    expect(isTransientConnectionError({ code: -32001 })).toBe(false);
    expect(isTransientConnectionError(new Error('unknown method'))).toBe(false);
    expect(isTransientConnectionError(null)).toBe(false);
    expect(isTransientConnectionError('boom')).toBe(false);
  });
});

describe('describeRpcError', () => {
  it('never leaks the raw SDK English for a dead socket', () => {
    expect(describeRpcError(new Error('Client is not connected'), '发送失败')).toBe(
      '连接已断开，正在自动重连，请稍后再试',
    );
  });

  it('translates the auth codes', () => {
    expect(describeRpcError({ code: -32001 }, '发送失败')).toBe('登录已过期，请重新登录');
    expect(describeRpcError({ code: 4401 }, '发送失败')).toBe('登录已过期，请重新登录');
    expect(describeRpcError({ code: -32002, data: { reason: 'account_disabled' } }, '发送失败')).toBe(
      '账号已被停用，请联系管理员',
    );
    expect(describeRpcError({ code: -32002 }, '发送失败')).toBe('没有权限执行该操作');
  });

  it('explains throttling and falls back to the caller copy', () => {
    expect(describeRpcError({ code: -32005 }, '发送失败')).toBe('请求过于频繁，请稍后再试');
    expect(describeRpcError({ code: -32602 }, '发送失败')).toBe('发送失败');
    expect(describeRpcError(new Error('something else entirely'), '加载频道失败')).toBe(
      '加载频道失败',
    );
    expect(describeRpcError(undefined, '加载频道失败')).toBe('加载频道失败');
  });
});