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
import { RecentKeySet, TaskQueue, messageKey } from '../src/standalone/listen-queue.js';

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
    expect(isMentioned('@QwenPaw-Coder2', identity)).toBe(false);
    expect(isMentioned('@QwenPaw-Coder-2', identity)).toBe(false);
    expect(isMentioned('@QwenPaw', identity)).toBe(false);
    expect(isMentioned('foo@QwenPaw-Coder', identity)).toBe(false);
  });

  it('accepts CJK text glued to the name, the way Chinese is typed', () => {
    expect(isMentioned('@QwenPaw-Coder看一下这个 bug', identity)).toBe(true);
    expect(isMentioned('@QwenPaw-Coder，麻烦了', identity)).toBe(true);
    expect(isMentioned('@QwenPaw-Coder。', identity)).toBe(true);
    expect(isMentioned('先看 @agt_123看看', identity)).toBe(true);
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

describe('RecentKeySet', () => {
  it('reports duplicates and evicts beyond the cap', () => {
    const seen = new RecentKeySet(3);
    expect(seen.add('a')).toBe(true);
    expect(seen.add('a')).toBe(false);
    expect(seen.add('b')).toBe(true);
    expect(seen.add('c')).toBe(true);
    expect(seen.add('d')).toBe(true);
    expect(seen.size).toBe(3);
    // `a` was the oldest and has been evicted, so it counts as new again.
    expect(seen.has('a')).toBe(false);
    expect(seen.add('a')).toBe(true);
  });
});

describe('messageKey', () => {
  it('prefers the id and namespaces by channel', () => {
    expect(messageKey({ channelId: 'chn_a', seq: 7, messageId: 'msg_1' })).toBe('id:chn_a:msg_1');
    expect(messageKey({ channelId: 'chn_a', seq: 7 })).toBe('seq:chn_a:7');
    expect(messageKey({ channelId: 'chn_b', seq: 7 })).not.toBe(messageKey({ channelId: 'chn_a', seq: 7 }));
  });
});

describe('TaskQueue', () => {
  it('runs one task at a time in arrival order by default', async () => {
    const queue = new TaskQueue();
    const events: string[] = [];
    for (const id of ['a', 'b', 'c']) {
      queue.push(async () => {
        events.push(`start:${id}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`end:${id}`);
      });
    }
    expect(queue.waiting + queue.running).toBe(3);
    await queue.drain();
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    expect(queue.inFlight).toBe(0);
  });

  it('honours --concurrency and keeps draining after a failure', async () => {
    const failures: unknown[] = [];
    const queue = new TaskQueue({ concurrency: 2, onError: (error) => failures.push(error) });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    for (const id of ['a', 'b', 'c']) {
      queue.push(async () => {
        started.push(id);
        await gate;
      });
    }
    // Two slots are taken before anything finishes; the third waits its turn.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['a', 'b']);
    expect(queue.running).toBe(2);
    expect(queue.waiting).toBe(1);
    release?.();
    await queue.drain();
    expect(started).toEqual(['a', 'b', 'c']);

    // A rejected task must not stall the queue or reject `drain`.
    const failing = new TaskQueue({ onError: (error) => failures.push(error) });
    let ranAfter = false;
    failing.push(async () => {
      throw new Error('boom');
    });
    failing.push(async () => {
      ranAfter = true;
    });
    await failing.drain();
    expect(failures).toHaveLength(1);
    expect(ranAfter).toBe(true);
    expect(failing.inFlight).toBe(0);
  });

  it('resolves drain immediately on an empty queue', async () => {
    await expect(new TaskQueue().drain()).resolves.toBeUndefined();
  });
});