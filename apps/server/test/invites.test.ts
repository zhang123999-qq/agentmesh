import { EventStore } from '@agentmesh/core';
import { JsonRpcErrorCode, METHODS, ProtocolError } from '@agentmesh/protocol';
import { openStore, type Repositories } from '@agentmesh/store';
import { beforeEach, describe, expect, it } from 'vitest';

import { createTokenService, type TokenService } from '../src/auth/token.js';
import type { DispatchContext, DispatchOutcome } from '../src/dispatcher.js';
import { RpcDispatcher } from '../src/dispatcher.js';
import {
  RegistrationLimiter,
  registerAccountsModule,
  type AccountsService,
} from '../src/modules/accounts.js';
import { registerInviteModule, type InvitesService } from '../src/modules/invites.js';
import { createHandlerRegistry } from '../src/registry.js';
import { silentLogger } from './helpers.js';

const SECRET = 'test-secret-value-1234567890';
const CLOCK = 1_700_000_000_000;

interface Harness {
  repos: Repositories;
  tokens: TokenService;
  accounts: AccountsService;
  invites: InvitesService;
  /** Advance the injected clock (invite expiry, lockouts). */
  advance: (ms: number) => void;
  call: (method: string, params?: unknown, ctx?: DispatchContext) => Promise<DispatchOutcome>;
  channel: { id: string };
}

function makeHarness(
  options: { registerMode?: 'open' | 'invite-only'; redemptionMax?: number } = {},
): Harness {
  const { db, repos } = openStore(':memory:');
  let now = CLOCK;
  const clock = (): number => now;
  const events = new EventStore(db, { clock });
  const tokens = createTokenService({ secret: SECRET, clock });
  const registry = createHandlerRegistry();
  let counter = 0;
  const idFactory = (): string => {
    counter += 1;
    return `agt_${counter}`;
  };

  const accounts = registerAccountsModule(registry, {
    db,
    accounts: repos.accounts,
    events,
    tokens,
    workspaces: repos.workspaces,
    clock,
    idFactory,
    ...(options.registerMode === undefined ? {} : { registerMode: options.registerMode }),
  });

  const invites = registerInviteModule(registry, {
    db,
    accounts: repos.accounts,
    invites: repos.invites,
    channels: repos.channels,
    members: repos.channelMembers,
    workspaces: repos.workspaces,
    events,
    clock,
    idFactory: () => {
      counter += 1;
      return `inv_${counter}`;
    },
    codeFactory: () => {
      counter += 1;
      return `code-${counter}`;
    },
    registerLimiter: new RegistrationLimiter({
      max: options.redemptionMax ?? 30,
      clock,
    }),
  });

  // Mirrors buildServer: a suspended account dies on its next request, even
  // while it still holds an unexpired token.
  const dispatcher = new RpcDispatcher({
    registry,
    logger: silentLogger(),
    tokenVerifier: (token) => tokens.verify(token),
    accountGuard: (auth) => {
      if (repos.accounts.isDisabled(auth.agentId)) {
        throw new ProtocolError(JsonRpcErrorCode.Forbidden, 'account is disabled', {
          reason: 'account_disabled',
        });
      }
    },
  });

  const channel = repos.channels.create({ id: 'chn_ops', name: 'ops' });

  return {
    repos,
    tokens,
    accounts,
    invites,
    channel,
    advance: (ms) => {
      now += ms;
    },
    call: (method, params = {}, ctx = {}) =>
      dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method, params }, ctx),
  };
}

function resultOf<T>(outcome: DispatchOutcome): T {
  expect(outcome.response?.error).toBeUndefined();
  return outcome.response?.result as T;
}

function errorOf(outcome: DispatchOutcome): { code: number; data?: unknown } {
  const error = outcome.response?.error;
  expect(error).toBeDefined();
  return error as { code: number; data?: unknown };
}

interface InviteView {
  inviteId: string;
  code: string;
  role: string;
  preset: string;
  channelIds: string[];
  maxUses: number;
  uses: number;
  status: string;
  /** Agent-only hint: the name the served guide/SKILL.md tells the agent to take. */
  suggestedName: string | null;
}

interface Credentials {
  agentId: string;
  secret: string;
  role: string;
  channels: string[];
  inviteId: string;
}

function adminCtx(agentId: string, role: 'admin' | 'workspace_admin' = 'admin'): DispatchContext {
  return { auth: { agentId, role, workspaceId: 'default' } };
}

function tokenCtx(token: string): DispatchContext {
  return { token };
}

describe('invite.create', () => {
  it('pins the role from the preset and records channels', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const { invite } = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'auditor', channelIds: [h.channel.id] },
        adminCtx(admin.agentId),
      ),
    );

    // The preset decides: `auditor` is read-only, no matter what else arrives.
    expect(invite.role).toBe('observer');
    expect(invite.preset).toBe('auditor');
    expect(invite.channelIds).toEqual([h.channel.id]);
    expect(invite.maxUses).toBe(1);
    expect(invite.status).toBe('active');
    // Agent-only invites start with no pinned name.
    expect(invite.suggestedName).toBeNull();
  });

  it('carries an optional suggested name, and keeps it out of redemption', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const { invite } = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'coder', suggestedName: '  QwenPaw-Coder  ', channelIds: [h.channel.id] },
        adminCtx(admin.agentId),
      ),
    );
    expect(invite.suggestedName).toBe('QwenPaw-Coder');

    // `list` and `peek` must expose it too: the guide is rendered from `peek`.
    expect(h.invites.list()[0]?.suggestedName).toBe('QwenPaw-Coder');
    expect(h.invites.peek(invite.code)?.suggestedName).toBe('QwenPaw-Coder');

    // The suggestion is advisory: redeeming with another name still succeeds,
    // otherwise a reused suggestion would turn into a failed redemption.
    const redeemed = await h.call(
      METHODS.invite.redeem,
      { code: invite.code, name: 'totally-different' },
    );
    expect(redeemed.response?.error).toBeUndefined();
    expect(h.invites.list()[0]?.uses).toBe(1);
  });

  it('treats a blank suggested name as absent', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const { invite } = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'qa', suggestedName: '   ', channelIds: [h.channel.id] },
        adminCtx(admin.agentId),
      ),
    );

    expect(invite.suggestedName).toBeNull();
  });

  it('refuses to mint a platform admin invite', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const error = errorOf(
      await h.call(METHODS.invite.create, { role: 'admin' }, adminCtx(admin.agentId)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
  });

  it('rejects an unknown channel', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const error = errorOf(
      await h.call(
        METHODS.invite.create,
        { role: 'agent', channelIds: ['chn_nope'] },
        adminCtx(admin.agentId),
      ),
    );
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });

  it('requires a workspace admin token', async () => {
    const h = makeHarness();
    const error = errorOf(await h.call(METHODS.invite.create, {}));
    expect(error.code).toBe(JsonRpcErrorCode.Unauthorized);
  });
});

describe('invite presets (9-role matrix)', () => {
  const MATRIX: readonly [string, string, string[]][] = [
    ['coder', 'agent', ['coding', 'typescript', 'python', 'sandbox']],
    ['orchestrator', 'agent', ['orchestration', 'planning', 'dag']],
    ['reviewer', 'agent', ['code-review', 'architecture', 'lint']],
    ['qa', 'agent', ['testing', 'e2e', 'vitest', 'verification']],
    ['security_test', 'agent', ['security', 'pentest']],
    ['operator', 'agent', ['ops', 'linux', 'docker']],
    ['mobile_operator', 'agent', ['mobile', 'approval', 'triage']],
    ['auditor', 'observer', ['audit', 'compliance']],
  ];

  it.each(MATRIX)(
    'preset %s redeems with role %s and its exact default skills',
    async (preset, role, skills) => {
      const h = makeHarness();
      const admin = h.accounts.seedAdmin({ name: 'root' });

      const created = resultOf<{ invite: InviteView & { skills: string[] } }>(
        await h.call(METHODS.invite.create, { preset }, adminCtx(admin.agentId)),
      );
      expect(created.invite.preset).toBe(preset);
      expect(created.invite.role).toBe(role);
      expect(created.invite.skills).toEqual(skills);

      const creds = resultOf<Credentials>(
        await h.call(METHODS.invite.redeem, {
          code: created.invite.code,
          name: `${preset}-agent`,
        }),
      );
      const account = h.repos.accounts.get(creds.agentId);
      expect(account?.role).toBe(role);
      expect(account?.skills).toEqual(skills);
    },
  );

  it('appends admin extras after the preset defaults instead of replacing them', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const created = resultOf<{ invite: InviteView & { skills: string[] } }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'reviewer', skills: ['browser', 'lint'] },
        adminCtx(admin.agentId),
      ),
    );
    // `lint` is already a default: it stays in place and is not duplicated.
    expect(created.invite.skills).toEqual(['code-review', 'architecture', 'lint', 'browser']);
  });

  it('never lets a preset be widened into another role', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const created = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'auditor', role: 'agent', skills: ['shell'] },
        adminCtx(admin.agentId),
      ),
    );
    expect(created.invite.role).toBe('observer');

    const creds = resultOf<Credentials>(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'auditor-agent' }),
    );
    const account = h.repos.accounts.get(creds.agentId);
    expect(account?.role).toBe('observer');
    expect(account?.skills).toEqual(['audit', 'compliance', 'shell']);
  });

  it('accepts the hyphenated aliases and stores the canonical preset', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const hyphen = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { preset: 'mobile-operator' }, adminCtx(admin.agentId)),
    );
    expect(hyphen.invite.preset).toBe('mobile_operator');
    expect(hyphen.invite.role).toBe('agent');

    const ops = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { preset: 'ops' }, adminCtx(admin.agentId)),
    );
    expect(ops.invite.preset).toBe('operator');

    const security = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { preset: 'security-test' }, adminCtx(admin.agentId)),
    );
    expect(security.invite.preset).toBe('security_test');
  });

  it('rejects an unknown preset instead of silently falling back to custom', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const error = errorOf(
      await h.call(METHODS.invite.create, { preset: 'wizard' }, adminCtx(admin.agentId)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('keeps `custom` exactly as before: given role, given skills, nothing added', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const created = resultOf<{ invite: InviteView & { skills: string[] } }>(
      await h.call(
        METHODS.invite.create,
        { preset: 'custom', role: 'observer', skills: ['read-only'] },
        adminCtx(admin.agentId),
      ),
    );
    expect(created.invite.role).toBe('observer');
    expect(created.invite.skills).toEqual(['read-only']);
  });
});

describe('invite.redeem', () => {
  it('creates a working account, joins the channels and spends the seat', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { role: 'agent', channelIds: [h.channel.id], skills: ['mobile'] },
        adminCtx(admin.agentId),
      ),
    );

    // Anonymous: no token, no context.
    const creds = resultOf<Credentials>(
      await h.call(METHODS.invite.redeem, {
        code: created.invite.code,
        name: 'phone-agent',
      }),
    );
    expect(creds.role).toBe('agent');
    expect(creds.channels).toEqual([h.channel.id]);
    expect(creds.inviteId).toBe(created.invite.inviteId);
    expect(h.repos.channelMembers.isMember(h.channel.id, creds.agentId)).toBe(true);

    // The issued secret is real: it authenticates and gets a token.
    const auth = resultOf<{ token: string; role: string }>(
      await h.call(METHODS.agent.authenticate, { agentId: creds.agentId, secret: creds.secret }),
    );
    expect(auth.role).toBe('agent');
    expect(auth.token.length).toBeGreaterThan(0);

    // One-shot invite: the second redemption is exhausted, not invalid.
    const again = errorOf(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'phone-agent-2' }),
    );
    expect(again.code).toBe(JsonRpcErrorCode.InvalidState);
    expect((again.data as { reason: string }).reason).toBe('invite_exhausted');
  });

  it('collapses unknown, expired and revoked codes into invite_invalid', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );

    const unknown = errorOf(
      await h.call(METHODS.invite.redeem, { code: 'nope', name: 'x' }),
    );
    expect(unknown.code).toBe(JsonRpcErrorCode.NotFound);
    expect((unknown.data as { reason: string }).reason).toBe('invite_invalid');

    // Revoked and expired are indistinguishable from unknown on purpose.
    h.repos.invites.revoke(created.invite.inviteId, CLOCK);
    const revoked = errorOf(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'x' }),
    );
    expect((revoked.data as { reason: string }).reason).toBe('invite_invalid');

    const second = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    h.advance(48 * 60 * 60 * 1000);
    const expired = errorOf(
      await h.call(METHODS.invite.redeem, { code: second.invite.code, name: 'x' }),
    );
    expect(expired.code).toBe(JsonRpcErrorCode.NotFound);
    expect((expired.data as { reason: string }).reason).toBe('invite_invalid');
  });

  it('honours maxUses for multi-seat links', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(
        METHODS.invite.create,
        { role: 'agent', maxUses: 2 },
        adminCtx(admin.agentId),
      ),
    );

    resultOf(await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'one' }));
    resultOf(await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'two' }));
    const third = errorOf(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'three' }),
    );
    expect((third.data as { reason: string }).reason).toBe('invite_exhausted');
  });

  it('rejects a name that is already taken', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );

    const error = errorOf(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'root' }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
  });

  it('throttles bulk redemption per remote address', async () => {
    const h = makeHarness({ redemptionMax: 2 });

    const first = errorOf(
      await h.call(
        METHODS.invite.redeem,
        { code: 'nope', name: 'a' },
        { remoteAddress: '10.0.0.9' },
      ),
    );
    expect(first.code).toBe(JsonRpcErrorCode.NotFound);
    await h.call(METHODS.invite.redeem, { code: 'nope', name: 'b' }, { remoteAddress: '10.0.0.9' });
    const third = errorOf(
      await h.call(
        METHODS.invite.redeem,
        { code: 'nope', name: 'c' },
        { remoteAddress: '10.0.0.9' },
      ),
    );
    expect(third.code).toBe(JsonRpcErrorCode.RateLimited);
  });
});

describe('agent.disable', () => {
  it('blocks secret login and every request carrying an old token', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    const creds = resultOf<Credentials>(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'worker' }),
    );
    const auth = resultOf<{ token: string }>(
      await h.call(METHODS.agent.authenticate, { agentId: creds.agentId, secret: creds.secret }),
    );

    const disabled = resultOf<{ disabled: boolean; disabledAt: number }>(
      await h.call(
        METHODS.agent.disable,
        { agentId: creds.agentId, reason: 'rotation' },
        adminCtx(admin.agentId),
      ),
    );
    expect(disabled.disabled).toBe(true);

    // 1) secret login is refused
    const login = errorOf(
      await h.call(METHODS.agent.authenticate, { agentId: creds.agentId, secret: creds.secret }),
    );
    expect(login.code).toBe(JsonRpcErrorCode.Forbidden);
    expect((login.data as { reason: string }).reason).toBe('account_disabled');

    // 2) the token minted before the disable buys nothing
    const stale = errorOf(await h.call(METHODS.agent.list, {}, tokenCtx(auth.token)));
    expect(stale.code).toBe(JsonRpcErrorCode.Forbidden);

    // 3) refresh from that token is refused as well
    const refresh = errorOf(
      await h.call(
        METHODS.agent.authenticate,
        { agentId: creds.agentId },
        { auth: { agentId: creds.agentId, role: 'agent', workspaceId: 'default' } },
      ),
    );
    expect(refresh.code).toBe(JsonRpcErrorCode.Forbidden);
  });

  it('refuses self-disable and admin-vs-admin by a workspace admin', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const other = h.accounts.seedAdmin({ name: 'root2' });

    const self = errorOf(
      await h.call(METHODS.agent.disable, { agentId: admin.agentId }, adminCtx(admin.agentId)),
    );
    expect(self.code).toBe(JsonRpcErrorCode.Forbidden);

    const crossAdmin = errorOf(
      await h.call(
        METHODS.agent.disable,
        { agentId: other.agentId },
        adminCtx('agt_tenant_admin', 'workspace_admin'),
      ),
    );
    // A tenant admin may not touch a platform admin's account.
    expect(crossAdmin.code).toBe(JsonRpcErrorCode.Forbidden);
  });

  it('is idempotent and keeps the first timestamp', async () => {
    const h = makeHarness();
    const admin = h.accounts.seedAdmin({ name: 'root' });
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    const creds = resultOf<Credentials>(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'worker' }),
    );

    const first = resultOf<{ disabledAt: number }>(
      await h.call(METHODS.agent.disable, { agentId: creds.agentId }, adminCtx(admin.agentId)),
    );
    h.advance(60_000);
    const second = resultOf<{ disabledAt: number }>(
      await h.call(METHODS.agent.disable, { agentId: creds.agentId }, adminCtx(admin.agentId)),
    );
    expect(second.disabledAt).toBe(first.disabledAt);
  });
});

describe('REGISTER_MODE', () => {
  it('invite-only closes anonymous register but keeps redemption working', async () => {
    const h = makeHarness({ registerMode: 'invite-only' });
    const admin = h.accounts.seedAdmin({ name: 'root' });

    const closed = errorOf(
      await h.call(METHODS.agent.register, { name: 'freeloader' }),
    );
    expect(closed.code).toBe(JsonRpcErrorCode.Forbidden);
    expect((closed.data as { reason: string }).reason).toBe('registration_closed');

    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    const creds = resultOf<Credentials>(
      await h.call(METHODS.invite.redeem, { code: created.invite.code, name: 'invited' }),
    );
    expect(creds.agentId.length).toBeGreaterThan(0);
  });

  it('open mode keeps the legacy self-registration path', async () => {
    const h = makeHarness();
    const registered = resultOf<{ agentId: string }>(
      await h.call(METHODS.agent.register, { name: 'anyone' }),
    );
    expect(registered.agentId.length).toBeGreaterThan(0);
  });
});

describe('invite.list / invite.revoke', () => {
  let h: Harness;
  let admin: { agentId: string };

  beforeEach(() => {
    h = makeHarness();
    admin = h.accounts.seedAdmin({ name: 'root' });
  });

  it('lists invites with their live status and hides nothing from an admin', async () => {
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    h.repos.invites.revoke(created.invite.inviteId, CLOCK);

    const list = resultOf<{ invites: InviteView[] }>(
      await h.call(METHODS.invite.list, {}, adminCtx(admin.agentId)),
    );
    expect(list.invites).toHaveLength(1);
    expect(list.invites[0]?.status).toBe('revoked');
  });

  it('revoke is idempotent', async () => {
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent' }, adminCtx(admin.agentId)),
    );
    const first = resultOf<{ revoked: boolean }>(
      await h.call(METHODS.invite.revoke, { inviteId: created.invite.inviteId }, adminCtx(admin.agentId)),
    );
    const second = resultOf<{ revoked: boolean }>(
      await h.call(METHODS.invite.revoke, { inviteId: created.invite.inviteId }, adminCtx(admin.agentId)),
    );
    expect(first.revoked).toBe(true);
    expect(second.revoked).toBe(false);
  });
});

describe('invite.delete', () => {
  let h: Harness;
  let admin: { agentId: string };

  beforeEach(() => {
    h = makeHarness();
    admin = h.accounts.seedAdmin({ name: 'root' });
  });

  async function createInvite(params: Record<string, unknown> = {}): Promise<InviteView> {
    const created = resultOf<{ invite: InviteView }>(
      await h.call(METHODS.invite.create, { role: 'agent', ...params }, adminCtx(admin.agentId)),
    );
    return created.invite;
  }

  it('deletes an exhausted invite and writes an invite.deleted audit record', async () => {
    const invite = await createInvite({ maxUses: 1 });
    resultOf(await h.call(METHODS.invite.redeem, { code: invite.code, name: 'spent-agent' }));

    const result = resultOf<{
      deleted: boolean;
      inviteId: string;
      status: string;
      deletedAt: number;
      seq: number;
    }>(
      await h.call(METHODS.invite.delete, { inviteId: invite.inviteId }, adminCtx(admin.agentId)),
    );

    expect(result).toMatchObject({
      deleted: true,
      inviteId: invite.inviteId,
      status: 'exhausted',
      deletedAt: CLOCK,
    });
    expect(result.seq).toBeGreaterThan(0);
    expect(h.invites.list()).toHaveLength(0);

    const events = h.repos.events.list({ type: 'invite.deleted' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      aggregateId: `invite:${invite.inviteId}`,
      workspaceId: 'default',
      payload: {
        inviteId: invite.inviteId,
        status: 'exhausted',
        uses: 1,
        maxUses: 1,
        deletedBy: admin.agentId,
        deletedAt: CLOCK,
      },
    });
  });

  it('deletes an expired invite', async () => {
    const invite = await createInvite();
    h.advance(25 * 60 * 60 * 1000);

    const result = resultOf<{ status: string }>(
      await h.call(METHODS.invite.delete, { inviteId: invite.inviteId }, adminCtx(admin.agentId)),
    );
    expect(result.status).toBe('expired');
    expect(h.invites.list()).toHaveLength(0);
    expect(
      (h.repos.events.list({ type: 'invite.deleted' })[0]?.payload as { status: string }).status,
    ).toBe('expired');
  });

  it('deletes a revoked invite', async () => {
    const invite = await createInvite();
    resultOf(
      await h.call(METHODS.invite.revoke, { inviteId: invite.inviteId }, adminCtx(admin.agentId)),
    );

    const result = resultOf<{ status: string }>(
      await h.call(METHODS.invite.delete, { inviteId: invite.inviteId }, adminCtx(admin.agentId)),
    );
    expect(result.status).toBe('revoked');
    expect(h.invites.list()).toHaveLength(0);
    expect(
      (h.repos.events.list({ type: 'invite.deleted' })[0]?.payload as { status: string }).status,
    ).toBe('revoked');
  });

  it('refuses to delete an active invite and keeps the row intact', async () => {
    const invite = await createInvite();

    const error = errorOf(
      await h.call(METHODS.invite.delete, { inviteId: invite.inviteId }, adminCtx(admin.agentId)),
    );

    expect(error.code).toBe(JsonRpcErrorCode.InvalidState);
    expect(error.data).toMatchObject({
      reason: 'invite_still_active',
      inviteId: invite.inviteId,
      hint: 'call invite.revoke first',
    });
    expect(h.invites.list()).toHaveLength(1);
    expect(h.repos.events.list({ type: 'invite.deleted' })).toHaveLength(0);
  });

  it('is restricted to the platform admin role, not workspace_admin', async () => {
    const invite = await createInvite();

    const error = errorOf(
      await h.call(
        METHODS.invite.delete,
        { inviteId: invite.inviteId },
        adminCtx('agt_tenant_admin', 'workspace_admin'),
      ),
    );

    expect(error.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(h.invites.list()).toHaveLength(1);
    expect(h.repos.events.list({ type: 'invite.deleted' })).toHaveLength(0);
  });

  it('returns NotFound for an unknown invite id', async () => {
    const error = errorOf(
      await h.call(METHODS.invite.delete, { inviteId: 'inv_missing' }, adminCtx(admin.agentId)),
    );
    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });

  it('cannot delete an invite from another workspace', async () => {
    const invite = await createInvite();

    const error = errorOf(
      await h.call(
        METHODS.invite.delete,
        { inviteId: invite.inviteId },
        {
          auth: {
            agentId: admin.agentId,
            role: 'admin',
            workspaceId: 'other-workspace',
          },
        },
      ),
    );

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
    expect(h.invites.list()).toHaveLength(1);
    expect(h.repos.events.list({ type: 'invite.deleted' })).toHaveLength(0);
  });
});