import {
  INVITE_PRESETS,
  INVITE_PRESET_ROLES,
  INVITE_PRESET_SKILLS,
} from '@agentmesh/protocol';
import { describe, expect, it } from 'vitest';

import { PRESETS, PRESET_GROUPS, presetOf } from '../src/lib/invite-presets';

/**
 * The dropdown is hand-written copy, so it can drift from the server-side
 * matrix. This test is the tripwire: every preset the protocol knows must have
 * a row here with the same role and the same default skills, and the UI must
 * not invent a preset the protocol would reject.
 */
describe('dashboard preset dropdown', () => {
  it('covers every protocol preset exactly once', () => {
    expect(PRESETS.map((item) => item.value).sort()).toEqual([...INVITE_PRESETS].sort());
    expect(new Set(PRESETS.map((item) => item.value)).size).toBe(PRESETS.length);
  });

  it.each(PRESETS.filter((item) => item.role !== null))(
    '$value keeps the protocol role and default skills',
    (item) => {
      const key = item.value as keyof typeof INVITE_PRESET_ROLES;
      expect(item.role).toBe(INVITE_PRESET_ROLES[key]);
      expect([...item.skills]).toEqual([...INVITE_PRESET_SKILLS[key]]);
    },
  );

  it('puts every row in a declared group, in the documented order', () => {
    for (const item of PRESETS) {
      expect(PRESET_GROUPS).toContain(item.group as (typeof PRESET_GROUPS)[number]);
    }
    // Delivery roles first — that is the order the modal renders.
    expect(presetOf('coder')?.group).toBe('研发交付');
    expect(presetOf('custom')?.group).toBe('自定义');
    // `custom` is the only row without a pinned role.
    expect(PRESETS.filter((item) => item.role === null).map((item) => item.value)).toEqual([
      'custom',
    ]);
  });

  it('returns undefined for a preset the server would not know', () => {
    expect(presetOf('wizard')).toBeUndefined();
  });
});