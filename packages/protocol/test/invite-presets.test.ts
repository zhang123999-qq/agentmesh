import { describe, expect, it } from 'vitest';

import {
  INVITE_PRESETS,
  INVITE_PRESET_ROLES,
  INVITE_PRESET_SKILLS,
  inviteCreateParamsSchema,
  invitePresetSchema,
  mergePresetSkills,
  normalizeInvitePreset,
} from '../src/index.js';

/**
 * The single source of truth for the nine presets. Everything else (web
 * dropdown, CLI help, server pinning) is checked against this table.
 */
const MATRIX: readonly {
  preset: string;
  role: 'agent' | 'observer' | 'custom';
  skills: readonly string[];
}[] = [
  { preset: 'coder', role: 'agent', skills: ['coding', 'typescript', 'python', 'sandbox'] },
  { preset: 'orchestrator', role: 'agent', skills: ['orchestration', 'planning', 'dag'] },
  { preset: 'reviewer', role: 'agent', skills: ['code-review', 'architecture', 'lint'] },
  { preset: 'qa', role: 'agent', skills: ['testing', 'e2e', 'vitest', 'verification'] },
  { preset: 'security_test', role: 'agent', skills: ['security', 'pentest'] },
  { preset: 'operator', role: 'agent', skills: ['ops', 'linux', 'docker'] },
  { preset: 'mobile_operator', role: 'agent', skills: ['mobile', 'approval', 'triage'] },
  { preset: 'auditor', role: 'observer', skills: ['audit', 'compliance'] },
  { preset: 'custom', role: 'custom', skills: [] },
];

describe('invite presets', () => {
  it('exposes exactly the nine documented presets', () => {
    expect([...INVITE_PRESETS].sort()).toEqual(MATRIX.map((row) => row.preset).sort());
    expect(INVITE_PRESETS).toHaveLength(9);
  });

  it.each(MATRIX)('$preset pins the documented role and skills', ({ preset, role, skills }) => {
    if (preset === 'custom') {
      expect(role).toBe('custom');
      expect(mergePresetSkills('custom', [])).toEqual([]);
      return;
    }
    const key = preset as keyof typeof INVITE_PRESET_ROLES;
    expect(INVITE_PRESET_ROLES[key]).toBe(role);
    expect(INVITE_PRESET_SKILLS[key]).toEqual(skills);
    expect(mergePresetSkills(key as never, [])).toEqual(skills);
  });

  it('keeps the four pre-existing presets byte-for-byte compatible', () => {
    // Old rows store these ids; changing them would orphan live invites.
    expect(INVITE_PRESETS).toContain('security_test');
    expect(INVITE_PRESETS).toContain('auditor');
    expect(INVITE_PRESETS).toContain('operator');
    expect(INVITE_PRESETS).toContain('custom');
    expect(invitePresetSchema.parse('security_test')).toBe('security_test');
  });

  it('normalises the hyphenated spellings people type by hand', () => {
    expect(normalizeInvitePreset('security-test')).toBe('security_test');
    expect(normalizeInvitePreset('ops')).toBe('operator');
    expect(normalizeInvitePreset('mobile-operator')).toBe('mobile_operator');
    expect(normalizeInvitePreset(' coder ')).toBe('coder');
    expect(normalizeInvitePreset('nope')).toBeUndefined();
  });

  it('accepts aliases on the wire and stores the canonical id', () => {
    expect(inviteCreateParamsSchema.parse({ preset: 'ops' }).preset).toBe('operator');
    expect(inviteCreateParamsSchema.parse({ preset: 'mobile-operator' }).preset).toBe(
      'mobile_operator',
    );
    expect(inviteCreateParamsSchema.safeParse({ preset: 'nope' }).success).toBe(false);
  });

  it('appends admin extras after the defaults and dedupes case-insensitively', () => {
    expect(mergePresetSkills('coder', ['browser'])).toEqual([
      'coding',
      'typescript',
      'python',
      'sandbox',
      'browser',
    ]);
    expect(mergePresetSkills('coder', ['Python', 'code-review'])).toEqual([
      'coding',
      'typescript',
      'python',
      'sandbox',
      'code-review',
    ]);
  });

  it('caps the merged list so extras cannot grow the account without bound', () => {
    const extra = Array.from({ length: 40 }, (_, i) => `extra-${i}`);
    expect(mergePresetSkills('qa', extra)).toHaveLength(20);
  });
});