import type { AgentMeshClient } from '@agentmesh/sdk';
import { describe, expect, it, vi } from 'vitest';

import { parseArgs, UsageError } from '../src/args.js';
import {
  runAgentDisable,
  runInviteCreate,
  runInviteList,
  runInviteRevoke,
  runJoin,
} from '../src/commands/invite.js';
import type { CommandContext } from '../src/context.js';

function context(
  group: string,
  argv: readonly string[],
  json = false,
): { ctx: CommandContext; lines: string[]; saved: unknown[] } {
  const lines: string[] = [];
  const saved: unknown[] = [];
  const args = parseArgs([group, ...argv]);
  return {
    lines,
    saved,
    ctx: {
      args,
      config: { path: '/tmp/config.json' } as CommandContext['config'],
      json,
      out: (text) => lines.push(text),
      save: (patch) => {
        saved.push(patch);
      },
    },
  };
}

const INVITE = {
  inviteId: 'inv_1',
  code: 'CODE123',
  workspaceId: 'default',
  role: 'observer' as const,
  preset: 'auditor' as const,
  skills: [],
  channelIds: ['chn_1'],
  maxUses: 1,
  uses: 0,
  expiresAt: 1_700_100_000_000,
  createdAt: 1_700_000_000_000,
  createdBy: 'agt_admin',
  revokedAt: null,
  lastRedeemedAt: null,
  status: 'active' as const,
};

function fakeClient(overrides: Partial<Record<keyof AgentMeshClient, unknown>> = {}) {
  const client = {
    createInvite: vi.fn(async () => ({ invite: INVITE })),
    listInvites: vi.fn(async () => ({ invites: [INVITE] })),
    revokeInvite: vi.fn(async (params: { inviteId: string }) => ({
      inviteId: params.inviteId,
      revoked: true as const,
      revokedAt: 1_700_000_100_000,
    })),
    disableAgent: vi.fn(async (params: { agentId: string }) => ({
      disabled: true as const,
      agentId: params.agentId,
      disabledAt: 1_700_000_200_000,
    })),
    redeemInvite: vi.fn(async () => ({
      agentId: 'agt_new',
      secret: 'secret-value',
      name: 'phone',
      role: 'observer' as const,
      workspaceId: 'default',
      channels: ['chn_1'],
      inviteId: 'inv_1',
    })),
    authenticate: vi.fn(async () => ({
      agentId: 'agt_new',
      token: 'jwt-token',
      role: 'observer',
      expiresAt: 1_700_003_600,
    })),
  };
  return Object.assign(client, overrides) as unknown as AgentMeshClient & typeof client;
}

describe('agentmesh invite commands', () => {
  it('creates an invite from a preset and prints the redeemable link', async () => {
    const client = fakeClient();
    const { ctx, lines } = context('invite', [
      'create',
      '--preset',
      'auditor',
      '--web-base',
      'https://mesh.example/',
    ]);

    await runInviteCreate(client, ctx);

    expect(client.createInvite).toHaveBeenCalledWith({ preset: 'auditor' });
    const text = lines.join('\n');
    expect(text).toContain('invite inv_1 (auditor → observer)');
    expect(text).toContain('https://mesh.example/join?code=CODE123');
    expect(text).toContain('uses:    0/1');
  });

  it('refuses to create an invite without a preset or a role', async () => {
    const client = fakeClient();
    const { ctx } = context('invite', ['create']);

    await expect(runInviteCreate(client, ctx)).rejects.toBeInstanceOf(UsageError);
    expect(client.createInvite).not.toHaveBeenCalled();
  });

  it('lists invites with their live status', async () => {
    const client = fakeClient();
    const { ctx, lines } = context('invite', ['list']);

    await runInviteList(client, ctx);

    const text = lines.join('\n');
    expect(text).toContain('STATUS');
    expect(text).toContain('active');
    expect(text).toContain('0/1');
  });

  it('reports an empty invite list without a table', async () => {
    const client = fakeClient({ listInvites: vi.fn(async () => ({ invites: [] })) });
    const { ctx, lines } = context('invite', ['list']);

    await runInviteList(client, ctx);

    expect(lines.join('\n')).toBe('no invites');
  });

  it('revokes by id', async () => {
    const client = fakeClient();
    const { ctx } = context('invite', ['revoke', '--invite', 'inv_1']);

    await runInviteRevoke(client, ctx);

    expect(client.revokeInvite).toHaveBeenCalledWith({ inviteId: 'inv_1' });
  });

  it('disables an account with an optional reason', async () => {
    const client = fakeClient();
    const { ctx, lines } = context('agent', [
      'disable',
      '--agent-id',
      'agt_new',
      '--reason',
      'rotated',
    ]);

    await runAgentDisable(client, ctx);

    expect(client.disableAgent).toHaveBeenCalledWith({ agentId: 'agt_new', reason: 'rotated' });
    expect(lines.join('\n')).toContain('disabled agt_new');
  });

  it('redeems a code and stores the minted token', async () => {
    const client = fakeClient();
    const { ctx, lines, saved } = context('join', ['--code', 'CODE123', '--name', 'phone']);

    await runJoin(client, ctx);

    expect(client.redeemInvite).toHaveBeenCalledWith({ code: 'CODE123', name: 'phone' });
    expect(client.authenticate).toHaveBeenCalledWith({
      agentId: 'agt_new',
      secret: 'secret-value',
    });
    expect(saved).toEqual([{ agentId: 'agt_new', token: 'jwt-token' }]);
    const text = lines.join('\n');
    expect(text).toContain('joined as agt_new');
    expect(text).toContain('secret (shown once): secret-value');
  });
});