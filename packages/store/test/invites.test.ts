import { describe, expect, it } from 'vitest';

import type { CreateInviteInput } from '../src/index.js';
import { makeStore } from './helpers.js';

const NOW = Date.now();

function inviteInput(overrides: Partial<CreateInviteInput> = {}): CreateInviteInput {
  return {
    id: 'inv_1',
    code: 'CODE-1',
    role: 'agent',
    expiresAt: NOW + 60_000,
    createdBy: 'agt_admin',
    createdAt: NOW,
    ...overrides,
  };
}

describe('InvitesDao', () => {
  it('creates an invite with defaults and reads it by id and code', () => {
    const { repos } = makeStore();
    const created = repos.invites.create(
      inviteInput({
        preset: 'security_test',
        skills: ['scan'],
        channelIds: ['chn_1'],
        maxUses: 3,
        suggestedName: 'scanner',
      }),
    );

    expect(created).toMatchObject({
      id: 'inv_1',
      code: 'CODE-1',
      workspaceId: 'default',
      role: 'agent',
      preset: 'security_test',
      skills: ['scan'],
      channelIds: ['chn_1'],
      maxUses: 3,
      uses: 0,
      suggestedName: 'scanner',
      revokedAt: null,
      lastRedeemedAt: null,
    });
    expect(repos.invites.get('inv_1')).toEqual(created);
    expect(repos.invites.findByCode('CODE-1')).toEqual(created);
    expect(repos.invites.get('missing')).toBeUndefined();
    expect(repos.invites.findByCode('missing')).toBeUndefined();

    const defaults = repos.invites.create(
      inviteInput({ id: 'inv_2', code: 'CODE-2', expiresAt: NOW + 1 }),
    );
    expect(defaults.preset).toBe('custom');
    expect(defaults.skills).toEqual([]);
    expect(defaults.channelIds).toEqual([]);
    expect(defaults.maxUses).toBe(1);
    expect(defaults.suggestedName).toBeNull();
  });

  it('lists active invites only unless includeInactive is set, with a limit', () => {
    const { repos } = makeStore();
    repos.invites.create(inviteInput({ id: 'inv_live', code: 'LIVE' }));
    repos.invites.create(
      inviteInput({ id: 'inv_expired', code: 'EXPIRED', expiresAt: NOW - 1 }),
    );
    repos.invites.create(
      inviteInput({ id: 'inv_revoked', code: 'REVOKED', expiresAt: NOW + 60_000 }),
    );
    repos.invites.revoke('inv_revoked', NOW);

    expect(repos.invites.list({ workspaceId: 'default' }).map((invite) => invite.id)).toEqual([
      'inv_live',
    ]);
    expect(
      repos.invites.list({ workspaceId: 'default', includeInactive: true, limit: 2 }),
    ).toHaveLength(2);
    expect(repos.invites.list({ workspaceId: 'other' })).toEqual([]);
  });

  it('consumes a seat atomically and stops at maxUses/expiry/revocation', () => {
    const { repos } = makeStore();
    repos.invites.create(inviteInput({ maxUses: 2 }));

    expect(repos.invites.consume('inv_1', NOW + 1)).toBe(true);
    expect(repos.invites.get('inv_1')).toMatchObject({ uses: 1, lastRedeemedAt: NOW + 1 });
    expect(repos.invites.consume('inv_1', NOW + 2)).toBe(true);
    expect(repos.invites.consume('inv_1', NOW + 3)).toBe(false);

    repos.invites.create(inviteInput({ id: 'inv_exp', code: 'EXP', expiresAt: NOW - 1 }));
    expect(repos.invites.consume('inv_exp', NOW)).toBe(false);

    repos.invites.create(inviteInput({ id: 'inv_rev', code: 'REV' }));
    repos.invites.revoke('inv_rev', NOW);
    expect(repos.invites.consume('inv_rev', NOW + 1)).toBe(false);
    expect(repos.invites.consume('missing', NOW)).toBe(false);
  });

  it('revokes idempotently and deletes only inside the workspace', () => {
    const { repos } = makeStore();
    repos.invites.create(inviteInput());

    expect(repos.invites.revoke('inv_1', NOW)).toBe(true);
    expect(repos.invites.get('inv_1')?.revokedAt).toBe(NOW);
    expect(repos.invites.revoke('inv_1', NOW + 1)).toBe(false);
    expect(repos.invites.revoke('missing', NOW)).toBe(false);

    expect(repos.invites.delete('inv_1', 'other')).toBe(false);
    expect(repos.invites.delete('inv_1', 'default')).toBe(true);
    expect(repos.invites.get('inv_1')).toBeUndefined();
    expect(repos.invites.delete('inv_1', 'default')).toBe(false);
  });
});
