import { describe, expect, it } from 'vitest';

import {
  inviteCliUrl,
  inviteGuideUrl,
  inviteHandoffText,
  inviteInstruction,
  inviteSkillUrl,
  normalizeSuggestedName,
  suggestedNameLabel,
} from '../src/lib/invite-handoff.js';

const base = { origin: 'https://agentmesh.example.org', code: 'inv_abc123' };

describe('normalizeSuggestedName', () => {
  it('trims, caps at the protocol limit and maps blank to null', () => {
    expect(normalizeSuggestedName('  QwenPaw-Coder  ')).toBe('QwenPaw-Coder');
    expect(normalizeSuggestedName('')).toBeNull();
    expect(normalizeSuggestedName('   ')).toBeNull();
    expect(normalizeSuggestedName(null)).toBeNull();
    expect(normalizeSuggestedName(undefined)).toBeNull();
    expect(normalizeSuggestedName('x'.repeat(80))).toHaveLength(64);
  });
});

describe('invite URLs', () => {
  it('points at the agent-only endpoints and tolerates a trailing slash', () => {
    const sloppy = { origin: 'https://agentmesh.example.org///', code: 'inv_abc123' };
    expect(inviteGuideUrl(sloppy)).toBe('https://agentmesh.example.org/invite/inv_abc123.md');
    expect(inviteSkillUrl(sloppy)).toBe(
      'https://agentmesh.example.org/invite/inv_abc123/SKILL.md',
    );
    expect(inviteCliUrl(sloppy)).toBe(
      'https://agentmesh.example.org/invite/inv_abc123/agentmesh.mjs',
    );
  });

  it('encodes the code so a URL cannot be broken by it', () => {
    expect(inviteGuideUrl({ origin: base.origin, code: 'a/b c' })).toContain('/invite/a%2Fb%20c.md');
  });

  it('never hands out the human /join form', () => {
    const text = inviteHandoffText(base);
    expect(text).not.toContain('/join');
  });
});

describe('inviteInstruction', () => {
  it('asks for a zero-prompt join and omits the name when none is pinned', () => {
    expect(inviteInstruction(base)).toBe(
      '请读取接入指南并按规范全自动完成接入（无需反问）：https://agentmesh.example.org/invite/inv_abc123.md',
    );
  });

  it('appends the pinned name so the agent stops inventing one', () => {
    expect(inviteInstruction({ ...base, suggestedName: ' QwenPaw-Coder ' })).toBe(
      '请读取接入指南并按规范全自动完成接入（无需反问）：https://agentmesh.example.org/invite/inv_abc123.md，推荐名称为「QwenPaw-Coder」',
    );
  });
});

describe('inviteHandoffText', () => {
  it('lists the three read-only endpoints and a one-line bootstrap', () => {
    const text = inviteHandoffText(base);
    expect(text).toContain('- 接入指南：https://agentmesh.example.org/invite/inv_abc123.md');
    expect(text).toContain('- 技能包 SKILL.md：https://agentmesh.example.org/invite/inv_abc123/SKILL.md');
    expect(text).toContain('- 单文件 CLI：https://agentmesh.example.org/invite/inv_abc123/agentmesh.mjs');
    expect(text).toContain(
      'curl -fsSL "https://agentmesh.example.org/invite/inv_abc123/agentmesh.mjs" -o agentmesh.mjs && node agentmesh.mjs join --code "inv_abc123"',
    );
  });

  it('passes the pinned name through to the CLI command', () => {
    expect(inviteHandoffText({ ...base, suggestedName: 'QwenPaw-Coder' })).toContain(
      'node agentmesh.mjs join --code "inv_abc123" --name "QwenPaw-Coder"',
    );
  });
});

describe('suggestedNameLabel', () => {
  it('falls back to a visible placeholder so the table column is never blank', () => {
    expect(suggestedNameLabel({ suggestedName: 'QwenPaw-Coder' })).toBe('QwenPaw-Coder');
    expect(suggestedNameLabel({ suggestedName: null })).toBe('未指定');
    expect(suggestedNameLabel({})).toBe('未指定');
  });
});