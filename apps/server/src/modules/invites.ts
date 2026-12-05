/**
 * One-shot agent invites (P1).
 *
 * ## Why a separate module instead of another `agent.*` method
 *
 * Invites are the *anonymous* half of account creation, while `agent.register`
 * is the named one. They share the account table and the `account.registered`
 * event but have different trust models:
 *
 * - `invite.create/list/revoke` are admin RPCs scoped to the caller's tenant;
 * - `invite.redeem` is anonymous and rate-limited, and it can only grant what
 *   the invite row already says (role, skills, channels). A redeemer cannot
 *   widen its role by sending more params — unknown fields are ignored and the
 *   authoritative values come from the row.
 *
 * ## Promised invariants
 *
 * - **One seat is consumed atomically.** `InvitesDao.consume` is a conditional
 *   `UPDATE ... WHERE uses < max_uses`, executed **inside** the same
 *   `withTransaction` that creates the account, so a lost race rolls the whole
 *   redemption back instead of leaving an account that over-spent the invite.
 * - **Anonymous errors stay coarse.** Only `invite_invalid`,
 *   `invite_exhausted` and `quota_exceeded` are observable; revoked/expired/
 *   unknown all collapse into `invite_invalid` so the endpoint cannot be used
 *   to probe which codes exist. The admin list shows the fine-grained status.
 * - **Two rate limiters.** The per-IP budget (shared semantics with
 *   `agent.register`) stops bulk redemption, and a per-code failure counter
 *   stops one address from grinding a code space — without letting a wrong code
 *   lock out a legitimate holder on a different address.
 */

import { randomBytes, randomUUID } from 'node:crypto';

import {
  INVITE_PRESET_ROLES,
  JsonRpcErrorCode,
  METHODS,
  ProtocolError,
  inviteCreateParamsSchema,
  inviteDeleteParamsSchema,
  inviteListParamsSchema,
  inviteRedeemParamsSchema,
  inviteRevokeParamsSchema,
  isAccountRole,
  mergePresetSkills,
  type EventType,
  type InvitePreset,
  type InviteStatus,
  type InviteView,
} from '@agentmesh/protocol';
import {
  withTransaction,
  type AccountsDao,
  type AgentMeshDatabase,
  type ChannelMembersDao,
  type ChannelsDao,
  type Invite,
  type InvitesDao,
  type WorkspacesDao,
} from '@agentmesh/store';
import type { EventStore } from '@agentmesh/core';
import { aggregateIdOf } from '@agentmesh/core';
import type { Logger } from 'pino';

import { generateAccountSecret, hashAccountSecret } from '../auth/credentials.js';
import { ADMIN_ROLES, WORKSPACE_ADMIN_ROLES, requireRole } from '../auth/roles.js';
import type { HandlerRegistry } from '../registry.js';
import { RegistrationLimiter } from './accounts.js';

/** One-shot links by default (the review's decision 2). */
export const DEFAULT_INVITE_MAX_USES = 1;
export const DEFAULT_INVITE_TTL_SECONDS = 24 * 60 * 60;
export const INVITE_CODE_BYTES = 18;
/** Failed redemptions per code before that code is temporarily unusable. */
export const DEFAULT_INVITE_FAILURE_MAX = 10;
export const DEFAULT_INVITE_FAILURE_WINDOW_MS = 10 * 60 * 1000;

export interface InviteModuleOptions {
  readonly db: AgentMeshDatabase;
  readonly accounts: AccountsDao;
  readonly invites: InvitesDao;
  readonly channels: ChannelsDao;
  readonly members: ChannelMembersDao;
  readonly workspaces?: WorkspacesDao;
  readonly events: EventStore;
  readonly workspaceId?: string;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
  readonly codeFactory?: () => string;
  /** Per-remote-address redemption budget (defaults mirror `agent.register`). */
  readonly registerLimiter?: RegistrationLimiter;
  /** Per-code failure budget (brute-force guard). */
  readonly failureLimiter?: RegistrationLimiter;
  readonly logger?: Logger;
}

/** Coarse, non-probing error for "this code is not usable". */
function inviteInvalid(): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.NotFound, 'invite is not valid', {
    reason: 'invite_invalid',
  });
}

function inviteExhausted(): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.InvalidState, 'invite has been fully used', {
    reason: 'invite_exhausted',
  });
}

function tooManyRedemptions(retryAfterMs: number): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.RateLimited, 'Too many redemption attempts', {
    reason: 'too_many_redemptions',
    retryAfterMs,
  });
}

function nameUnavailable(): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.InvalidParams, 'name unavailable', {
    field: 'name',
  });
}

function statusOf(invite: Invite, now: number): InviteStatus {
  if (invite.revokedAt !== null) return 'revoked';
  if (invite.expiresAt <= now) return 'expired';
  if (invite.uses >= invite.maxUses) return 'exhausted';
  return 'active';
}

function toInviteView(invite: Invite, now: number): InviteView {
  return {
    inviteId: invite.id,
    code: invite.code,
    workspaceId: invite.workspaceId,
    role: invite.role as InviteView['role'],
    preset: invite.preset as InviteView['preset'],
    skills: [...invite.skills],
    channelIds: [...invite.channelIds],
    maxUses: invite.maxUses,
    uses: invite.uses,
    expiresAt: invite.expiresAt,
    createdAt: invite.createdAt,
    createdBy: invite.createdBy,
    revokedAt: invite.revokedAt,
    lastRedeemedAt: invite.lastRedeemedAt,
    suggestedName: invite.suggestedName,
    status: statusOf(invite, now),
  };
}

function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('UNIQUE constraint failed');
}

export class InvitesService {
  readonly #db: AgentMeshDatabase;
  readonly #accounts: AccountsDao;
  readonly #invites: InvitesDao;
  readonly #channels: ChannelsDao;
  readonly #members: ChannelMembersDao;
  readonly #workspaces: WorkspacesDao | undefined;
  readonly #events: EventStore;
  readonly #workspaceId: string;
  readonly #clock: () => number;
  readonly #idFactory: () => string;
  readonly #codeFactory: () => string;
  readonly #registerLimiter: RegistrationLimiter;
  readonly #failureLimiter: RegistrationLimiter;

  constructor(options: InviteModuleOptions) {
    this.#db = options.db;
    this.#accounts = options.accounts;
    this.#invites = options.invites;
    this.#channels = options.channels;
    this.#members = options.members;
    this.#workspaces = options.workspaces;
    this.#events = options.events;
    this.#workspaceId = options.workspaceId ?? 'default';
    this.#clock = options.clock ?? (() => Date.now());
    this.#idFactory = options.idFactory ?? (() => `inv_${randomUUID()}`);
    this.#codeFactory =
      options.codeFactory ?? (() => randomBytes(INVITE_CODE_BYTES).toString('base64url'));
    this.#registerLimiter =
      options.registerLimiter ??
      new RegistrationLimiter({ clock: this.#clock });
    this.#failureLimiter =
      options.failureLimiter ??
      new RegistrationLimiter({
        max: DEFAULT_INVITE_FAILURE_MAX,
        windowMs: DEFAULT_INVITE_FAILURE_WINDOW_MS,
        clock: this.#clock,
      });
  }

  /** Mint an invite for the caller's tenant. */
  create(
    input: {
      role?: unknown;
      preset?: unknown;
      skills?: readonly string[];
      channelIds?: readonly string[];
      maxUses?: number;
      ttlSeconds?: number;
      suggestedName?: string;
    },
    createdBy: string,
    workspaceId: string = this.#workspaceId,
  ): InviteView {
    const preset = (input.preset ?? 'custom') as InvitePreset;
    // A preset pins the role; `custom` requires an explicit one. Never trust a
    // caller-supplied role when a preset is chosen.
    const role =
      preset !== 'custom' ? INVITE_PRESET_ROLES[preset] : (input.role ?? 'agent');
    // Same rule for skills: a preset stamps its own defaults and only *appends*
    // what the admin added on top, so `--preset auditor --skills shell` can
    // never drop `audit,compliance` or smuggle a wider surface in.
    const skills =
      preset === 'custom'
        ? [...(input.skills ?? [])]
        : mergePresetSkills(preset, input.skills ?? []);
    if (!isAccountRole(role)) {
      throw new ProtocolError(
        JsonRpcErrorCode.InvalidParams,
        'role must be one of admin, workspace_admin, agent, observer',
        { field: 'role' },
      );
    }
    if (role === 'admin') {
      throw new ProtocolError(
        JsonRpcErrorCode.Forbidden,
        'invites cannot grant the platform admin role',
        { field: 'role', hint: 'use seed:admin for the first admin' },
      );
    }
    const channelIds = [...(input.channelIds ?? [])];
    for (const channelId of channelIds) {
      if (this.#channels.get(channelId, workspaceId) === undefined) {
        throw new ProtocolError(JsonRpcErrorCode.NotFound, 'channel not found', {
          field: 'channelIds',
          channelId,
        });
      }
    }

    const now = this.#clock();
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_INVITE_TTL_SECONDS;
    const suggestedName = input.suggestedName?.trim();
    const invite = this.#invites.create({
      id: this.#idFactory(),
      // Retry on the astronomically unlikely code collision (UNIQUE index).
      code: this.#uniqueCode(),
      workspaceId,
      role,
      preset,
      skills,
      channelIds,
      maxUses: input.maxUses ?? DEFAULT_INVITE_MAX_USES,
      expiresAt: now + ttlSeconds * 1000,
      createdBy,
      createdAt: now,
      // Blank is the same as absent: the guide then tells the agent to pick
      // `<its own name>-<suffix>` instead of showing an empty `--name`.
      suggestedName: suggestedName === undefined || suggestedName === '' ? null : suggestedName,
    });
    return toInviteView(invite, now);
  }

  list(
    options: { includeInactive?: boolean; limit?: number } = {},
    workspaceId: string = this.#workspaceId,
  ): InviteView[] {
    const now = this.#clock();
    return this.#invites
      .list({
        workspaceId,
        includeInactive: options.includeInactive ?? true,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      })
      .map((invite) => toInviteView(invite, now));
  }

  /**
   * Read-only lookup for `GET /invite/<code>.md`: never spends a seat and never
   * writes. Only `active` invites are returned — unknown, revoked, expired and
   * exhausted codes all collapse to `undefined` so the HTTP layer can answer a
   * single uniform 404 instead of becoming an oracle for "this code existed".
   */
  peek(code: string, workspaceId: string = this.#workspaceId): InviteView | undefined {
    const invite = this.#invites.findByCode(code);
    if (invite === undefined || invite.workspaceId !== workspaceId) return undefined;
    const view = toInviteView(invite, this.#clock());
    return view.status === 'active' ? view : undefined;
  }

  revoke(inviteId: string, workspaceId: string = this.#workspaceId): boolean {
    const invite = this.#invites.get(inviteId, workspaceId);
    if (invite === undefined) {
      throw new ProtocolError(JsonRpcErrorCode.NotFound, 'invite not found');
    }
    return this.#invites.revoke(inviteId, this.#clock());
  }

  /**
   * Physically remove a terminal invite and preserve its audit trail.
   *
   * The status check, `DELETE` and `invite.deleted` append run under one
   * `IMMEDIATE` transaction: if the audit write fails, the invite row comes
   * back. An active invite is rejected instead of being silently revoked — a
   * live link must be explicitly revoked first, so a cleanup click can never
   * break a code that someone is about to redeem.
   */
  delete(
    inviteId: string,
    actor: { readonly agentId: string },
    workspaceId: string = this.#workspaceId,
  ): {
    deleted: true;
    inviteId: string;
    status: Exclude<InviteStatus, 'active'>;
    deletedAt: number;
    seq: number;
  } {
    const now = this.#clock();
    return withTransaction(this.#db, () => {
      const invite = this.#invites.get(inviteId, workspaceId);
      if (invite === undefined) {
        throw new ProtocolError(JsonRpcErrorCode.NotFound, 'invite not found', {
          inviteId,
        });
      }
      const status = statusOf(invite, now);
      if (status === 'active') {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidState,
          'invite is still active; revoke it before deleting',
          {
            reason: 'invite_still_active',
            inviteId,
            hint: 'call invite.revoke first',
          },
        );
      }
      if (!this.#invites.delete(inviteId, workspaceId)) {
        throw new ProtocolError(JsonRpcErrorCode.NotFound, 'invite not found', {
          inviteId,
        });
      }
      const event = this.#events.append({
        aggregateId: `invite:${invite.id}`,
        type: 'invite.deleted',
        payload: {
          inviteId: invite.id,
          status,
          createdBy: invite.createdBy,
          createdAt: invite.createdAt,
          expiresAt: invite.expiresAt,
          revokedAt: invite.revokedAt,
          uses: invite.uses,
          maxUses: invite.maxUses,
          deletedBy: actor.agentId,
          deletedAt: now,
        },
        ts: now,
        workspaceId,
      });
      return {
        deleted: true as const,
        inviteId: invite.id,
        status,
        deletedAt: now,
        seq: event.seq,
      };
    });
  }

  /**
   * Anonymous redemption: create the account, join its channels and spend one
   * seat — all in one IMMEDIATE transaction.
   */
  redeem(
    input: { code: string; name: string },
    options: { remoteAddress?: string } = {},
  ): {
    agentId: string;
    secret: string;
    name: string;
    role: InviteView['role'];
    workspaceId: string;
    channels: string[];
    inviteId: string;
  } {
    const now = this.#clock();
    if (options.remoteAddress !== undefined) {
      const decision = this.#registerLimiter.check(options.remoteAddress);
      if (!decision.allowed) throw tooManyRedemptions(decision.retryAfterMs);
    }
    // Per-code failure bucket, keyed by code AND address: one attacker cannot
    // exhaust the budget for everyone else holding the same (leaked) link.
    const failureKey = `${options.remoteAddress ?? 'unknown'}:${input.code}`;
    const failureDecision = this.#failureLimiter.check(failureKey);
    if (!failureDecision.allowed) throw tooManyRedemptions(failureDecision.retryAfterMs);

    const invite = this.#invites.findByCode(input.code);
    if (invite === undefined || invite.revokedAt !== null) {
      throw inviteInvalid();
    }
    if (invite.expiresAt <= now) {
      throw inviteInvalid();
    }
    if (invite.uses >= invite.maxUses) {
      throw inviteExhausted();
    }
    const workspaceId = invite.workspaceId;
    const workspace = this.#workspaces?.get(workspaceId);
    if (workspace !== undefined && workspace.disabledAt !== null) {
      throw inviteInvalid();
    }

    const name = input.name.trim();
    if (name.length === 0 || name.length > 64) {
      throw new ProtocolError(JsonRpcErrorCode.InvalidParams, 'name must be 1-64 characters', {
        field: 'name',
      });
    }
    if (this.#accounts.getByNameAnyWorkspace(name) !== undefined) {
      throw nameUnavailable();
    }

    const agentId = `agt_${randomUUID()}`;
    const secret = generateAccountSecret();
    const secretHash = hashAccountSecret(secret);
    const role = invite.role as InviteView['role'];

    try {
      withTransaction(this.#db, () => {
        // Quota is read inside the write lock: `register` does the same, and a
        // pre-transaction read would race a concurrent redemption.
        if (this.#workspaces !== undefined) {
          const current = this.#workspaces.get(workspaceId);
          if (current === undefined) throw inviteInvalid();
          if (this.#accounts.count(workspaceId) >= current.maxAgents) {
            throw new ProtocolError(
              JsonRpcErrorCode.QuotaExceeded,
              'workspace agent quota exceeded',
              { reason: 'quota_exceeded', maxAgents: current.maxAgents },
            );
          }
        }
        // Spend the seat first: a lost race aborts the transaction before the
        // account row exists, so no orphan account can be created.
        if (!this.#invites.consume(invite.id, now)) {
          const fresh = this.#invites.get(invite.id, workspaceId);
          if (fresh !== undefined && fresh.uses >= fresh.maxUses) throw inviteExhausted();
          throw inviteInvalid();
        }
        this.#accounts.create({
          id: agentId,
          name,
          owner: null,
          skills: invite.skills,
          role,
          createdAt: now,
          workspaceId,
        });
        this.#accounts.setSecretHash(agentId, secretHash, workspaceId);
        this.#events.append({
          aggregateId: aggregateIdOf('account', agentId),
          type: 'account.registered' as EventType,
          payload: {
            name,
            skills: [...invite.skills],
            role,
            createdAt: now,
            secretHash,
            inviteId: invite.id,
          },
          ts: now,
          workspaceId,
        });
        for (const channelId of invite.channelIds) {
          if (this.#channels.get(channelId, workspaceId) === undefined) continue;
          this.#members.add({ channelId, agentId, joinedAt: now, workspaceId });
          this.#events.append({
            aggregateId: aggregateIdOf('channel', channelId),
            type: 'channel.member.joined' as EventType,
            payload: { channelId, agentId, joinedAt: now },
            ts: now,
            workspaceId,
          });
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw nameUnavailable();
      throw err;
    }
    // The code worked; clear its failure counter so a typo burst does not
    // penalise the legitimate holder afterwards.
    this.#failureLimiter.reset(failureKey);

    return {
      agentId,
      secret,
      name,
      role,
      workspaceId,
      channels: [...invite.channelIds],
      inviteId: invite.id,
    };
  }

  #uniqueCode(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const code = this.#codeFactory();
      if (this.#invites.findByCode(code) === undefined) return code;
    }
    throw new Error('could not allocate a unique invite code');
  }
}

/** Wire the invite RPCs into `registry`. */
export function registerInviteModule(
  registry: HandlerRegistry,
  options: InviteModuleOptions,
): InvitesService {
  const service = new InvitesService(options);
  const clock = options.clock ?? (() => Date.now());

  registry.registerHandler(
    METHODS.invite.create,
    async (ctx, params) => {
      const auth = requireRole(ctx, WORKSPACE_ADMIN_ROLES);
      const parsed = inviteCreateParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'invite.create params invalid',
          { issues: parsed.error.issues },
        );
      }
      const invite = service.create(parsed.data, auth.agentId, ctx.workspaceId);
      options.logger?.info?.({
        inviteId: invite.inviteId,
        role: invite.role,
        preset: invite.preset,
        maxUses: invite.maxUses,
        expiresAt: invite.expiresAt,
        msg: 'invite.created',
      });
      return { invite };
    },
    { description: 'Mint a one-shot invite link (workspace admin or admin)' },
  );

  registry.registerHandler(
    METHODS.invite.list,
    async (ctx, params) => {
      requireRole(ctx, WORKSPACE_ADMIN_ROLES);
      const parsed = inviteListParamsSchema.safeParse(params ?? {});
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'invite.list params invalid',
          { issues: parsed.error.issues },
        );
      }
      return {
        invites: service.list(parsed.data, ctx.workspaceId),
      };
    },
    { description: 'List invites with live status (admin only)' },
  );

  registry.registerHandler(
    METHODS.invite.revoke,
    async (ctx, params) => {
      requireRole(ctx, WORKSPACE_ADMIN_ROLES);
      const parsed = inviteRevokeParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'invite.revoke params invalid',
          { issues: parsed.error.issues },
        );
      }
      const revoked = service.revoke(parsed.data.inviteId, ctx.workspaceId);
      return { revoked, inviteId: parsed.data.inviteId };
    },
    { description: 'Revoke an invite (idempotent, admin only)' },
  );

  registry.registerHandler(
    METHODS.invite.delete,
    async (ctx, params) => {
      // Platform-admin only: destructive cleanup is reserved for the platform
      // operator, not tenant-level workspace admins.
      const auth = requireRole(ctx, ADMIN_ROLES);
      const parsed = inviteDeleteParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'invite.delete params invalid',
          { issues: parsed.error.issues },
        );
      }
      const result = service.delete(parsed.data.inviteId, auth, ctx.workspaceId);
      options.logger?.info?.({
        inviteId: result.inviteId,
        status: result.status,
        deletedBy: auth.agentId,
        msg: 'invite.deleted',
      });
      return result;
    },
    { description: 'Delete a terminal invite and write an audit event (admin only)' },
  );

  registry.registerHandler(
    METHODS.invite.redeem,
    async (ctx, params) => {
      // Anonymous by design: the code itself is the credential.
      const parsed = inviteRedeemParamsSchema.safeParse(params);
      if (!parsed.success) {
        throw new ProtocolError(
          JsonRpcErrorCode.InvalidParams,
          'invite.redeem params invalid',
          { issues: parsed.error.issues },
        );
      }
      const result = service.redeem(parsed.data, {
        ...(ctx.remoteAddress === undefined ? {} : { remoteAddress: ctx.remoteAddress }),
      });
      options.logger?.info?.({
        agentId: result.agentId,
        inviteId: result.inviteId,
        role: result.role,
        at: clock(),
        msg: 'invite.redeemed',
      });
      return result;
    },
    { description: 'Redeem an invite code (anonymous) and receive account credentials' },
  );

  return service;
}