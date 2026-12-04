import { describe, expect, it } from 'vitest';

import {
  applyMention,
  buildMentionCandidates,
  findMentionQuery,
  type MentionDirectoryAccount,
} from '../src/lib/mention-picker';

const accounts: MentionDirectoryAccount[] = [
  { agentId: 'agt_self', name: 'Admin', role: 'admin', skills: ['ops'] },
  { agentId: 'agt_panda', name: 'QwenPaw-Coder', role: 'agent', skills: ['coder', 'review'] },
  { agentId: 'agt_yaya', name: 'Yaya', role: 'observer', skills: ['audit'] },
  { agentId: 'agt_zeta', name: 'Zeta', role: 'agent', skills: ['coder'] },
  { agentId: 'agt_old', name: 'Old', role: 'agent', skills: ['coder'], disabledAt: 1700000000000 },
  { agentId: 'agt_idle', name: 'Idle', role: 'agent', skills: [] },
];

const base = {
  accounts,
  memberIds: ['agt_panda', 'agt_yaya', 'agt_self'],
  onlineAgentIds: ['agt_panda', 'agt_zeta', 'agt_self'],
  selfId: 'agt_self',
};

describe('findMentionQuery', () => {
  it('opens on a bare @ at the start or after whitespace', () => {
    expect(findMentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(findMentionQuery('hi @', 4)).toEqual({ start: 3, query: '' });
  });

  it('captures the partially typed name', () => {
    expect(findMentionQuery('hi @Qwen', 8)).toEqual({ start: 3, query: 'Qwen' });
    expect(findMentionQuery('@代码', 3)).toEqual({ start: 0, query: '代码' });
  });

  it('ignores an @ inside a word such as an email address', () => {
    expect(findMentionQuery('foo@bar.com', 11)).toBeNull();
    expect(findMentionQuery('foo@bar', 7)).toBeNull();
  });

  it('closes once whitespace follows the mention', () => {
    expect(findMentionQuery('@Qwen ', 6)).toBeNull();
    expect(findMentionQuery('@Qwen Coder', 11)).toBeNull();
  });

  it('only looks at text before the caret', () => {
    expect(findMentionQuery('hello @Q', 6)).toBeNull();
    expect(findMentionQuery('hello @Q', 8)).toEqual({ start: 6, query: 'Q' });
  });
});

describe('buildMentionCandidates', () => {
  it('excludes the current account and disabled accounts', () => {
    const result = buildMentionCandidates({ ...base, query: '' });
    const ids = result.map((candidate) => candidate.agentId);
    expect(ids).not.toContain('agt_self');
    expect(ids).not.toContain('agt_old');
  });

  it('ranks in-channel + online, then in-channel offline, then online elsewhere', () => {
    const result = buildMentionCandidates({ ...base, query: '' });
    expect(result.map((candidate) => candidate.name)).toEqual([
      'QwenPaw-Coder',
      'Yaya',
      'Zeta',
      'Idle',
    ]);
    expect(result[0]).toMatchObject({ online: true, member: true, role: 'agent', skills: ['coder', 'review'] });
    expect(result[1]).toMatchObject({ online: false, member: true });
    expect(result[2]).toMatchObject({ online: true, member: false });
  });

  it('filters by name, role and skill, case-insensitively', () => {
    expect(buildMentionCandidates({ ...base, query: 'qwen' }).map((c) => c.name)).toEqual([
      'QwenPaw-Coder',
    ]);
    expect(buildMentionCandidates({ ...base, query: 'observer' }).map((c) => c.name)).toEqual(['Yaya']);
    expect(buildMentionCandidates({ ...base, query: 'AUDIT' }).map((c) => c.name)).toEqual(['Yaya']);
    // `coder` matches both the in-channel online agent and the outside online one.
    expect(buildMentionCandidates({ ...base, query: 'coder' }).map((c) => c.name)).toEqual([
      'QwenPaw-Coder',
      'Zeta',
    ]);
  });

  it('returns an empty list when nothing matches', () => {
    expect(buildMentionCandidates({ ...base, query: 'nobody-here' })).toEqual([]);
  });

  it('caps the popover at the requested limit', () => {
    expect(buildMentionCandidates({ ...base, query: '', limit: 2 })).toHaveLength(2);
  });
});

describe('applyMention', () => {
  it('replaces the token with the name plus a trailing space', () => {
    const query = findMentionQuery('say @pa', 7);
    expect(query).not.toBeNull();
    expect(applyMention('say @pa', query!, 'Panda')).toEqual({
      value: 'say @Panda ',
      caret: 11,
    });
  });

  it('inserts at the caret and keeps the text that follows', () => {
    const query = findMentionQuery('@Q', 2);
    expect(applyMention('@Q please look', query!, 'QwenPaw-Coder').value).toBe(
      '@QwenPaw-Coder  please look',
    );
  });
});