import { describe, expect, it } from 'vitest';

import { readBooleanFlag, parseArgs } from '../src/standalone/args.js';
import {
  BASIC_LISTEN_HINT,
  buildExecEnv,
  buildExecPayload,
  isMentioned,
  runExecHook,
  type ExecMessageContext,
} from '../src/standalone/listen-exec.js';

const identity = { name: 'QwenPaw-Coder', agentId: 'agt_123' };

const context: ExecMessageContext = {
  agentId: 'agt_123',
  agentName: 'QwenPaw-Coder',
  messageId: 'msg_1',
  channelId: 'chn_ops',
  senderId: 'agt_admin',
  text: '@QwenPaw-Coder 看一下这个 bug',
  seq: 42,
  receivedAt: 1700000000000,
};

describe('isMentioned', () => {
  it('matches @name and @agentId as complete tokens', () => {
    expect(isMentioned('@QwenPaw-Coder 在吗', identity)).toBe(true);
    expect(isMentioned('请 @agt_123 看一下', identity)).toBe(true);
    expect(isMentioned('@qwenpaw-coder 大小写不敏感', identity)).toBe(true);
    expect(isMentioned('请@QwenPaw-Coder 看一下', identity)).toBe(true);
  });

  it('requires a token boundary instead of a substring match', () => {
    expect(isMentioned('@QwenPaw-CoderExtra', identity)).toBe(false);
    expect(isMentioned('@QwenPaw', identity)).toBe(false);
    expect(isMentioned('foo@QwenPaw-Coder', identity)).toBe(false);
  });

  it('accepts punctuation around the mention and rejects empty identities', () => {
    expect(isMentioned('（@QwenPaw-Coder）帮忙', identity)).toBe(true);
    expect(isMentioned('@QwenPaw-Coder，谢谢', identity)).toBe(true);
    expect(isMentioned('@QwenPaw-Coder', { name: '', agentId: '' })).toBe(false);
  });
});

describe('exec context contract', () => {
  it('exports every documented AGENTMESH_* variable without mutating the base env', () => {
    const base = { PATH: '/usr/bin', KEEP: 'yes' };
    const env = buildExecEnv(context, base);
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      KEEP: 'yes',
      AGENTMESH_AGENT_ID: 'agt_123',
      AGENTMESH_AGENT_NAME: 'QwenPaw-Coder',
      AGENTMESH_CHANNEL_ID: 'chn_ops',
      AGENTMESH_SENDER: 'agt_admin',
      AGENTMESH_MESSAGE_TEXT: '@QwenPaw-Coder 看一下这个 bug',
      AGENTMESH_MESSAGE_SEQ: '42',
      AGENTMESH_MESSAGE_ID: 'msg_1',
    });
    expect(base).toEqual({ PATH: '/usr/bin', KEEP: 'yes' });
  });

  it('writes the same fields as one JSON line on stdin', () => {
    expect(JSON.parse(buildExecPayload(context))).toEqual(context);
    expect(buildExecPayload(context).endsWith('\n')).toBe(true);
  });

  it('ships the basic-mode hint operators see in fallback replies', () => {
    expect(BASIC_LISTEN_HINT).toContain('--exec');
    expect(BASIC_LISTEN_HINT).toContain('基础在线监听模式');
  });
});

describe('readBooleanFlag', () => {
  it('supports bare, negated and explicit spellings', () => {
    expect(readBooleanFlag(parseArgs(['listen', '--auto-send']), 'auto-send', false)).toBe(true);
    expect(readBooleanFlag(parseArgs(['listen', '--no-auto-send']), 'auto-send', true)).toBe(false);
    expect(readBooleanFlag(parseArgs(['listen', '--auto-send=false']), 'auto-send', true)).toBe(false);
    expect(readBooleanFlag(parseArgs(['listen']), 'auto-send', true)).toBe(true);
  });
});

describe('runExecHook (real child process)', () => {
  it('passes env + stdin and captures stdout from a zero-exit command', async () => {
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.AGENTMESH_MESSAGE_TEXT)"`;
    const result = await runExecHook(command, context, { timeoutMs: 10_000 });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(context.text);
    expect(result.stderr).toBe('');
  });
});