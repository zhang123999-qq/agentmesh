/**
 * v16 `messages.tool_calls_json`: round-trip, update and defensive parsing.
 *
 * The column is nullable and hand-editable, so every corrupted shape must
 * degrade to "no tool cards" instead of throwing inside `message.history`.
 */

import { describe, expect, it } from 'vitest';

import type { StoredToolCall } from '../src/dao/messages.js';
import { makeStore } from './helpers.js';

const steps: StoredToolCall[] = [
  {
    id: 'call_1',
    name: 'bash',
    title: '运行测试',
    status: 'success',
    input: 'npm test',
    output: '1105 passed',
    startedAt: 100,
    finishedAt: 2_900,
  },
  { id: 'call_2', name: 'search', status: 'error', startedAt: 3_000 },
];

describe('messages.tool_calls_json', () => {
  it('round-trips structured tool steps', () => {
    const { repos } = makeStore();
    repos.messages.create({
      id: 'msg_1',
      channelId: 'chn_1',
      senderId: 'agt_1',
      seq: 10,
      body: '已完成',
      toolCalls: steps,
    });

    const read = repos.messages.get('msg_1');
    expect(read?.toolCalls).toEqual(steps);
    expect(repos.messages.listByChannel('chn_1')[0]?.toolCalls).toEqual(steps);
    expect(repos.messages.latest('chn_1', 5)[0]?.toolCalls).toEqual(steps);
  });

  it('stores NULL for an ordinary message or an empty step list', () => {
    const { repos, db } = makeStore();
    repos.messages.create({
      id: 'msg_plain',
      channelId: 'chn_1',
      senderId: 'agt_1',
      seq: 10,
      body: 'hi',
    });
    repos.messages.create({
      id: 'msg_empty',
      channelId: 'chn_1',
      senderId: 'agt_1',
      seq: 20,
      body: 'hi',
      toolCalls: [],
    });

    const raw = db
      .prepare('SELECT id, tool_calls_json FROM messages ORDER BY seq')
      .all() as Array<{ id: string; tool_calls_json: string | null }>;
    expect(raw.map((r) => r.tool_calls_json)).toEqual([null, null]);
    expect(repos.messages.get('msg_plain')?.toolCalls).toBeUndefined();
    expect(repos.messages.get('msg_empty')).not.toHaveProperty('toolCalls');
  });

  it('replaces and clears tool steps through update()', () => {
    const { repos } = makeStore();
    repos.messages.create({
      id: 'msg_1',
      channelId: 'chn_1',
      senderId: 'agt_1',
      seq: 10,
      body: 'partial',
      toolCalls: steps,
    });

    const updated = repos.messages.update('msg_1', { toolCalls: [steps[0]!] });
    expect(updated?.toolCalls).toEqual([steps[0]]);

    const bodyOnly = repos.messages.update('msg_1', { body: 'final' });
    expect(bodyOnly?.body).toBe('final');
    expect(bodyOnly?.toolCalls).toEqual([steps[0]]);

    const cleared = repos.messages.update('msg_1', { toolCalls: [] });
    expect(cleared?.toolCalls).toBeUndefined();

    expect(repos.messages.update('msg_missing', { toolCalls: [] })).toBeUndefined();
    expect(repos.messages.update('msg_missing', {})).toBeUndefined();
  });

  it('degrades corrupted columns to no tool cards', () => {
    const { repos, db } = makeStore();
    repos.messages.create({ id: 'msg_1', channelId: 'chn_1', senderId: 'agt_1', seq: 10, body: 'x' });

    const write = (json: string | null): void => {
      db.prepare('UPDATE messages SET tool_calls_json = ? WHERE id = ?').run(json, 'msg_1');
    };

    for (const bad of ['{not json', '{"a":1}', '"text"', '42', '[]', '']) {
      write(bad);
      expect(repos.messages.get('msg_1')?.toolCalls).toBeUndefined();
    }

    write(null);
    expect(repos.messages.get('msg_1')?.toolCalls).toBeUndefined();
  });

  it('keeps the well-formed entries of a partially corrupted array', () => {
    const { repos, db } = makeStore();
    repos.messages.create({ id: 'msg_1', channelId: 'chn_1', senderId: 'agt_1', seq: 10, body: 'x' });

    db.prepare('UPDATE messages SET tool_calls_json = ? WHERE id = ?').run(
      JSON.stringify([
        null,
        'string-entry',
        { name: 'no-id' },
        { id: 'no-name' },
        { id: 7, name: 'bad-id' },
        {
          id: 'call_ok',
          name: 'bash',
          status: 'weird',
          startedAt: 'not-a-number',
          title: 5,
          input: { nested: true },
          output: ['x'],
          finishedAt: 'later',
        },
        { id: 'call_2', name: 'ok', status: 'aborted', startedAt: 9, finishedAt: 12 },
      ]),
      'msg_1',
    );

    expect(repos.messages.get('msg_1')?.toolCalls).toEqual([
      { id: 'call_ok', name: 'bash', status: 'running', startedAt: 0 },
      { id: 'call_2', name: 'ok', status: 'aborted', startedAt: 9, finishedAt: 12 },
    ]);
  });
});
