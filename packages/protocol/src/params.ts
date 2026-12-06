import { z } from 'zod';

import { accountRoleSchema, eventTypeSchema, taskReviewDecisionSchema } from './events.js';
import {
  MAX_STREAM_TOOL_CALLS,
  toolCallParamSchema,
} from './streams.js';

/**
 * JSON-RPC params for the US-011 execution methods.
 *
 * The server handlers still perform structured validation (so they can return
 * precise `-32602 data.field`); these schemas are the single source of truth
 * for SDK/client types and future generated documentation.
 */

export const MAX_PROGRESS_NOTE_LENGTH = 2000;
export const MAX_ARTIFACTS = 32;
export const MAX_ARTIFACT_REF_LENGTH = 2048;

const artifactsSchema = z
  .array(z.string().min(1).max(MAX_ARTIFACT_REF_LENGTH))
  .max(MAX_ARTIFACTS)
  .optional();

const executionLogSchema = z.object({
  stdout: z.string().max(10240),
  stderr: z.string().max(10240),
  exitCode: z.number().nullable(),
  timedOut: z.boolean(),
  killed: z.boolean(),
}).optional();

export const taskProgressParamsSchema = z.object({
  taskId: z.string().min(1),
  /** Completion percentage, 0-100. */
  progress: z.number().min(0).max(100),
  note: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
  /** Artifact references (URLs/IDs); large content uses HTTP upload. */
  artifacts: artifactsSchema,
  /** Real-time log line from sandbox execution (max 1KB per line). */
  logLine: z.string().max(1024).optional(),
});
export type TaskProgressParams = z.infer<typeof taskProgressParamsSchema>;

export const taskCompleteParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  note: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
  artifacts: artifactsSchema,
  executionLog: executionLogSchema,
});
export type TaskCompleteParams = z.infer<typeof taskCompleteParamsSchema>;

export const taskFailParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
  executionLog: executionLogSchema,
});
export type TaskFailParams = z.infer<typeof taskFailParamsSchema>;

export const taskReviewParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  decision: taskReviewDecisionSchema,
  comment: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
});
export type TaskReviewParams = z.infer<typeof taskReviewParamsSchema>;

export const taskReassignParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  toAgentId: z.string().min(1),
  reason: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
});
export type TaskReassignParams = z.infer<typeof taskReassignParamsSchema>;

export const taskCancelParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().max(MAX_PROGRESS_NOTE_LENGTH).optional(),
});
export type TaskCancelParams = z.infer<typeof taskCancelParamsSchema>;

export const messageHistoryParamsSchema = z.object({
  channelId: z.string().min(1),
  beforeSeq: z.number().int().nonnegative().optional(),
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type MessageHistoryParams = z.infer<typeof messageHistoryParamsSchema>;

/** Admin-only destructive cleanup (`channel.delete`). */
export const channelDeleteParamsSchema = z.object({
  channelId: z.string().min(1).max(128),
  /**
   * Admin force-clean: evict every remaining member and delete the channel's
   * messages in the same transaction. Defaults to false (empty channels only).
   */
  force: z.boolean().optional(),
});
export type ChannelDeleteParams = z.infer<typeof channelDeleteParamsSchema>;

/**
 * Streaming assistant reply params (v1.1). The schemas carry wire-level limits
 * only; the server re-validates and enforces the stateful caps (5 live streams
 * per account, 32 KiB body, 50 tool steps) inside the stream service.
 */
export const messageStreamStartParamsSchema = z.object({
  channelId: z.string().min(1).max(128),
  /** When the reply answers a specific message. */
  replyToMessageId: z.string().min(1).max(128).optional(),
});
export type MessageStreamStartParams = z.infer<typeof messageStreamStartParamsSchema>;

export const messageStreamDeltaParamsSchema = z
  .object({
    channelId: z.string().min(1).max(128),
    streamId: z.string().min(1).max(128),
    textDelta: z.string().optional(),
    toolCall: toolCallParamSchema.optional(),
  })
  .refine(
    (value) => value.textDelta !== undefined || value.toolCall !== undefined,
    { message: 'textDelta or toolCall is required', path: ['textDelta'] },
  );
export type MessageStreamDeltaParams = z.infer<typeof messageStreamDeltaParamsSchema>;

export const messageStreamFinishParamsSchema = z.object({
  channelId: z.string().min(1).max(128),
  streamId: z.string().min(1).max(128),
  /** Final body; omitted ⇒ the server's authoritative in-memory buffer. */
  text: z.string().optional(),
  /** Final step list; omitted ⇒ the server's authoritative in-memory map. */
  toolCalls: z.array(toolCallParamSchema).max(MAX_STREAM_TOOL_CALLS).optional(),
  status: z.enum(['completed', 'aborted']).optional(),
});
export type MessageStreamFinishParams = z.infer<typeof messageStreamFinishParamsSchema>;

export const messageStreamStartResultSchema = z.object({
  streamId: z.string().min(1),
  channelId: z.string().min(1),
  startedAt: z.number(),
});
export type MessageStreamStartResult = z.infer<typeof messageStreamStartResultSchema>;

export const messageStreamDeltaResultSchema = z.object({
  streamId: z.string().min(1),
  deltaSeq: z.number().int().positive(),
  /** Bytes accumulated so far (clients can show a progress hint). */
  textBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type MessageStreamDeltaResult = z.infer<typeof messageStreamDeltaResultSchema>;

export const messageStreamFinishResultSchema = z.object({
  messageId: z.string().min(1),
  channelId: z.string().min(1),
  seq: z.number(),
  createdAt: z.number(),
  status: z.enum(['completed', 'aborted']),
  textBytes: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  delivered: z.number().int().nonnegative(),
});
export type MessageStreamFinishResult = z.infer<typeof messageStreamFinishResultSchema>;

export const taskBidParamsSchema = z.object({
  taskId: z.string().min(1),
  price: z.number().nonnegative(),
  eta: z.number().nonnegative().optional(),
  approach: z.string().max(2000).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export type TaskBidParams = z.infer<typeof taskBidParamsSchema>;

export const taskAwardParamsSchema = z.object({
  taskId: z.string().min(1),
  expectedVersion: z.number().int().nonnegative(),
  awardeeId: z.string().min(1).optional(),
  strategy: z.enum(['manual', 'auto']).optional(),
});
export type TaskAwardParams = z.infer<typeof taskAwardParamsSchema>;

/** Atomic self-claim; `expectedVersion` is the observed task CAS token. */
export const taskClaimParamsSchema = z.object({
  taskId: z.string().min(1).max(128),
  expectedVersion: z.number().int().nonnegative(),
});
export type TaskClaimParams = z.infer<typeof taskClaimParamsSchema>;

/**
 * JSON-RPC params for `event.list` (admin audit replay).
 *
 * Read-only, workspace-scoped and ordered by the global `seq` ascending.
 * `afterSeq` is exclusive, matching the client-side resume cursor.
 */
export const eventListParamsSchema = z.object({
  afterSeq: z.number().int().nonnegative().optional(),
  aggregateId: z.string().min(1).max(256).optional(),
  types: z.array(eventTypeSchema).max(32).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type EventListParams = z.infer<typeof eventListParamsSchema>;

export const eventListResultSchema = z.object({
  events: z.array(
    z.object({
      seq: z.number().int().positive(),
      aggregateId: z.string().min(1),
      type: eventTypeSchema,
      version: z.number().int().nonnegative(),
      payload: z.unknown(),
      ts: z.number().int().nonnegative(),
      prevHash: z.string().nullable(),
    }),
  ),
  hasMore: z.boolean(),
  nextAfterSeq: z.number().int().nonnegative().nullable(),
});
export type EventListResult = z.infer<typeof eventListResultSchema>;

/**
 * JSON-RPC params for `system.subscribe` (US-020).
 *
 * Admin-only. Adds an opt-in subscription for domain-only events to the
 * existing notification broadcast on this socket. Does not replace or
 * diminish the workspace-wide broadcast of notification events.
 */
export const systemSubscribeParamsSchema = z.object({
  /** Include domain-only events (default false). Requires admin role. */
  includeDomainEvents: z.boolean().optional(),
  /** Optional filter: only receive these event types (applies to domain events if enabled). */
  types: z.array(z.string().min(1)).optional(),
});
export type SystemSubscribeParams = z.infer<typeof systemSubscribeParamsSchema>;

/**
 * JSON-RPC params for `agent.revokeToken` (US-021D, admin-only).
 *
 * Revokes a single issued JWT by its `jti` until it expires. The caller supplies
 * the target token being revoked; the server derives `jti`/`exp` from it and
 * never logs the token. The field is named `targetToken` (not `token`) because
 * the SDK reserves `params.token` for the caller's own credential.
 */
export const agentRevokeTokenParamsSchema = z.object({
  targetToken: z.string().min(1),
});
export type AgentRevokeTokenParams = z.infer<typeof agentRevokeTokenParamsSchema>;

/** Result of `agent.revokeToken`. */
export const agentRevokeTokenResultSchema = z.object({
  revoked: z.literal(true),
  jti: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
});
export type AgentRevokeTokenResult = z.infer<typeof agentRevokeTokenResultSchema>;

/**
 * JSON-RPC params for `agent.resetSecret` (`admin` only).
 *
 * Rotating a secret is how an operator re-grants access to a browser or phone
 * session that lost its credential: the new plaintext is returned **once** in
 * the reply, every previously issued JWT for that account stops verifying, and
 * all of its refresh tokens are revoked — so a lost device cannot silently
 * renew itself with the old chain.
 */
export const agentResetSecretParamsSchema = z.object({
  agentId: z.string().min(1).max(128),
});
export type AgentResetSecretParams = z.infer<typeof agentResetSecretParamsSchema>;

/**
 * Result of `agent.resetSecret`. `secret` is the only time the new plaintext
 * leaves the server (same contract as `agent.register`); `revokedRefreshTokens`
 * is the number of live refresh rows that were killed with it.
 */
export const agentResetSecretResultSchema = z.object({
  reset: z.literal(true),
  agentId: z.string().min(1),
  secret: z.string().min(1),
  resetAt: z.number().int().nonnegative(),
  revokedRefreshTokens: z.number().int().nonnegative(),
  /** True when the caller reset its own secret (its JWT is now dead too). */
  selfReset: z.boolean(),
  /**
   * Present only on a self-reset: a freshly minted pair for the *new* secret, so
   * the console that performed the rotation stays signed in instead of locking
   * its operator out of the page they clicked in. The transport rebinds the
   * socket from `token` (same rule as `agent.authenticate`).
   */
  token: z.string().min(1).optional(),
  refreshToken: z.string().min(1).optional(),
  refreshExpiresAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  role: z.string().min(1).optional(),
});
export type AgentResetSecretResult = z.infer<typeof agentResetSecretResultSchema>;

/**
 * `agent.refresh` (v13) — silent re-authentication.
 *
 * The refresh token is an opaque 32-byte CSPRNG value issued by
 * `agent.authenticate`; the server keeps only its SHA-256. It is single-use:
 * every successful call rotates it, and a replayed (already rotated) token is
 * rejected with `-32001` so a stolen copy cannot be used twice.
 */
export const agentRefreshParamsSchema = z.object({
  refreshToken: z.string().min(16).max(512),
});
export type AgentRefreshParams = z.infer<typeof agentRefreshParamsSchema>;

/**
 * Result of `agent.refresh`: the same shape as an authentication, so a client
 * can treat "refresh" and "authenticate" as one code path.
 */
export const agentRefreshResultSchema = z.object({
  agentId: z.string().min(1),
  token: z.string().min(1),
  /** Epoch seconds, same clock as the JWT `exp`. */
  expiresAt: z.number().int().nonnegative(),
  role: z.string().min(1),
  workspaceId: z.string().min(1),
  refreshToken: z.string().min(16),
  /** Epoch seconds. */
  refreshExpiresAt: z.number().int().nonnegative(),
});
export type AgentRefreshResult = z.infer<typeof agentRefreshResultSchema>;

/**
 * Workspace lifecycle params (US-025, system-admin only).
 */
export const workspaceCreateParamsSchema = z.object({
  name: z.string().min(1).max(120),
  /** Optional per-tenant agent quota; defaults applied by the server. */
  maxAgents: z.number().int().positive().optional(),
});
export type WorkspaceCreateParams = z.infer<typeof workspaceCreateParamsSchema>;

export const workspaceDisableParamsSchema = z.object({
  workspaceId: z.string().min(1),
});
export type WorkspaceDisableParams = z.infer<typeof workspaceDisableParamsSchema>;

export const workspaceCreateResultSchema = z.object({
  workspace: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    createdAt: z.number().int().nonnegative(),
    maxAgents: z.number().int().positive(),
    disabledAt: z.number().int().nonnegative().nullable(),
  }),
  inviteCode: z.string().min(1),
  inviteExpiresAt: z.number().int().nonnegative(),
});
export type WorkspaceCreateResult = z.infer<typeof workspaceCreateResultSchema>;

export const workspaceDisableResultSchema = z.object({
  disabled: z.literal(true),
  workspaceId: z.string().min(1),
});
export type WorkspaceDisableResult = z.infer<typeof workspaceDisableResultSchema>;

export const workspaceListResultSchema = z.object({
  workspaces: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      createdAt: z.number().int().nonnegative(),
      maxAgents: z.number().int().positive(),
      disabledAt: z.number().int().nonnegative().nullable(),
      inviteCode: z.string().nullable(),
      inviteExpiresAt: z.number().int().nonnegative().nullable(),
    }),
  ),
});
export type WorkspaceListResult = z.infer<typeof workspaceListResultSchema>;

// ---------------------------------------------------------------------------
// Agent lifecycle + one-shot invites (P1)
// ---------------------------------------------------------------------------

/**
 * Role presets offered by the admin UI. `custom` means "use `role` as given";
 * the others pin **both** the role and the default skills, so an invite cannot
 * be talked into granting more than its label promises:
 *
 * | preset            | role       | default skills                          | intent                         |
 * |-------------------|------------|-----------------------------------------|--------------------------------|
 * | `coder`           | `agent`    | coding, typescript, python, sandbox     | coding + sandbox execution     |
 * | `orchestrator`    | `agent`    | orchestration, planning, dag            | epic breakdown, DAG supervision |
 * | `reviewer`        | `agent`    | code-review, architecture, lint         | PR review and sign-off         |
 * | `qa`              | `agent`    | testing, e2e, vitest, verification      | regression gates, fault injection |
 * | `security_test`   | `agent`    | security, pentest                       | permission probing, scanning   |
 * | `operator`        | `agent`    | ops, linux, docker                      | day-to-day channel operations  |
 * | `mobile_operator` | `agent`    | mobile, approval, triage                | phone approvals and triage     |
 * | `auditor`         | `observer` | audit, compliance                       | read-only background audit     |
 * | `custom`          | (given)    | (given)                                 | one-off combinations           |
 *
 * The ids stay snake_case because they are persisted on existing invite rows;
 * the hyphenated spellings people write by hand (`security-test`, `ops`,
 * `mobile-operator`) are accepted on input and normalised, never stored.
 */
export const INVITE_PRESETS = [
  'custom',
  'security_test',
  'auditor',
  'operator',
  'coder',
  'orchestrator',
  'reviewer',
  'qa',
  'mobile_operator',
] as const;
export const invitePresetSchema = z.enum(INVITE_PRESETS);
export type InvitePreset = z.infer<typeof invitePresetSchema>;

/** Human spellings accepted on input; the canonical id is what gets stored. */
export const INVITE_PRESET_ALIASES: Readonly<Record<string, InvitePreset>> = {
  'security-test': 'security_test',
  ops: 'operator',
  'mobile-operator': 'mobile_operator',
};

/** Canonical preset id for a caller-supplied string, or `undefined` if unknown. */
export function normalizeInvitePreset(value: string): InvitePreset | undefined {
  const trimmed = value.trim();
  const aliased = INVITE_PRESET_ALIASES[trimmed];
  if (aliased !== undefined) return aliased;
  return (INVITE_PRESETS as readonly string[]).includes(trimmed)
    ? (trimmed as InvitePreset)
    : undefined;
}

/** Role a preset grants; `custom` defers to the explicit `role` field. */
export const INVITE_PRESET_ROLES: Readonly<Record<Exclude<InvitePreset, 'custom'>, 'agent' | 'observer'>> = {
  security_test: 'agent',
  auditor: 'observer',
  operator: 'agent',
  coder: 'agent',
  orchestrator: 'agent',
  reviewer: 'agent',
  qa: 'agent',
  mobile_operator: 'agent',
};

/** Skills a preset stamps on the redeemed account; `custom` stamps none. */
export const INVITE_PRESET_SKILLS: Readonly<
  Record<Exclude<InvitePreset, 'custom'>, readonly string[]>
> = {
  security_test: ['security', 'pentest'],
  auditor: ['audit', 'compliance'],
  operator: ['ops', 'linux', 'docker'],
  coder: ['coding', 'typescript', 'python', 'sandbox'],
  orchestrator: ['orchestration', 'planning', 'dag'],
  reviewer: ['code-review', 'architecture', 'lint'],
  qa: ['testing', 'e2e', 'vitest', 'verification'],
  mobile_operator: ['mobile', 'approval', 'triage'],
};

/** Ceiling for preset defaults plus admin extras, mirroring the input schema. */
export const MAX_INVITE_SKILLS = 20;

/**
 * Preset defaults first, then the admin's extra tags. Duplicates (case
 * insensitive) collapse on the first occurrence, and the result is capped at
 * `MAX_INVITE_SKILLS` so extras can never unbounded-grow the account.
 */
export function mergePresetSkills(
  preset: InvitePreset,
  extra: readonly string[] = [],
): string[] {
  const defaults = preset === 'custom' ? [] : INVITE_PRESET_SKILLS[preset];
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const skill of [...defaults, ...extra]) {
    const trimmed = skill.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
    if (merged.length >= MAX_INVITE_SKILLS) break;
  }
  return merged;
}

export const MAX_INVITE_USES = 50;
export const MIN_INVITE_TTL_SECONDS = 60;
export const MAX_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60;

export const inviteCreateParamsSchema = z.object({
  /** Role to grant. Required unless `preset` implies one. */
  role: accountRoleSchema.optional(),
  /** Accepts `security-test` / `ops` / `mobile-operator`; stored canonical. */
  preset: z
    .preprocess(
      (value: unknown) =>
        typeof value === 'string' ? (normalizeInvitePreset(value) ?? value) : value,
      invitePresetSchema,
    )
    .optional(),
  /**
   * Extra skill tags. For a preset these are *appended* to the preset defaults;
   * they can never replace them or widen the role.
   */
  skills: z.array(z.string().min(1).max(40)).max(MAX_INVITE_SKILLS).optional(),
  /** Channels the redeemed account is added to. Must exist in the workspace. */
  channelIds: z.array(z.string().min(1)).max(20).optional(),
  /** Redemption budget. Default 1 (one-shot link). */
  maxUses: z.number().int().min(1).max(MAX_INVITE_USES).optional(),
  /** Lifetime in seconds. Default 24h. */
  ttlSeconds: z.number().int().min(MIN_INVITE_TTL_SECONDS).max(MAX_INVITE_TTL_SECONDS).optional(),
  /**
   * Recommended account name for the agent that redeems this invite.
   *
   * Invites are agent-only from v15 on: a model reading `GET /invite/<code>.md`
   * should adopt this name instead of asking a human. It is a *suggestion* —
   * `invite.redeem` still accepts any free name, because two invites may carry
   * the same suggestion and the second redemption must still succeed.
   */
  suggestedName: z.string().min(1).max(64).optional(),
});
export type InviteCreateParams = z.infer<typeof inviteCreateParamsSchema>;

export const inviteListParamsSchema = z.object({
  /** Include revoked/expired invites (admin list only). Default true. */
  includeInactive: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type InviteListParams = z.infer<typeof inviteListParamsSchema>;

export const inviteRevokeParamsSchema = z.object({
  inviteId: z.string().min(1),
});
export type InviteRevokeParams = z.infer<typeof inviteRevokeParamsSchema>;

/**
 * Admin-only physical cleanup for a terminal invite.
 *
 * Only `expired`, `exhausted` and `revoked` rows may be removed; an `active`
 * row is rejected with `-32003 invite_still_active` so an operator cannot
 * accidentally break a link that is still redeemable. The server deletes the
 * row and appends `invite.deleted` in one transaction.
 */
export const inviteDeleteParamsSchema = z.object({
  inviteId: z.string().min(1).max(128),
});
export type InviteDeleteParams = z.infer<typeof inviteDeleteParamsSchema>;

export const inviteDeleteResultSchema = z.object({
  deleted: z.literal(true),
  inviteId: z.string().min(1),
  /** Terminal status captured immediately before the row was removed. */
  status: z.enum(['expired', 'exhausted', 'revoked']),
  deletedAt: z.number().int().nonnegative(),
  /** `events.seq` of the `invite.deleted` audit record. */
  seq: z.number().int().positive(),
});
export type InviteDeleteResult = z.infer<typeof inviteDeleteResultSchema>;

/**
 * Anonymous redemption. `name` is the account name to create; the invite's
 * role/skills/channels are server-side decisions the client cannot widen.
 */
export const inviteRedeemParamsSchema = z.object({
  code: z.string().min(1).max(200),
  name: z.string().min(1).max(64),
});
export type InviteRedeemParams = z.infer<typeof inviteRedeemParamsSchema>;

/** Redemption outcome: the freshly minted credentials, shown once. */
export const inviteRedeemResultSchema = z.object({
  agentId: z.string().min(1),
  secret: z.string().min(1),
  name: z.string().min(1),
  role: accountRoleSchema,
  workspaceId: z.string().min(1),
  /** Channels the account was added to by this redemption. */
  channels: z.array(z.string().min(1)),
  inviteId: z.string().min(1),
});
export type InviteRedeemResult = z.infer<typeof inviteRedeemResultSchema>;

export const INVITE_STATUSES = ['active', 'expired', 'exhausted', 'revoked'] as const;
export const inviteStatusSchema = z.enum(INVITE_STATUSES);
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

/** Admin projection of one invite (includes the code and its live status). */
export const inviteViewSchema = z.object({
  inviteId: z.string().min(1),
  code: z.string().min(1),
  workspaceId: z.string().min(1),
  role: accountRoleSchema,
  preset: invitePresetSchema,
  skills: z.array(z.string()),
  channelIds: z.array(z.string()),
  maxUses: z.number().int().nonnegative(),
  uses: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  createdBy: z.string().min(1),
  revokedAt: z.number().int().nonnegative().nullable(),
  lastRedeemedAt: z.number().int().nonnegative().nullable(),
  /** Suggested account name for the redeeming agent (`null` = agent chooses). */
  suggestedName: z.string().min(1).nullable(),
  status: inviteStatusSchema,
});
export type InviteView = z.infer<typeof inviteViewSchema>;

export const inviteCreateResultSchema = z.object({
  invite: inviteViewSchema,
});
export type InviteCreateResult = z.infer<typeof inviteCreateResultSchema>;

export const inviteListResultSchema = z.object({
  invites: z.array(inviteViewSchema),
});
export type InviteListResult = z.infer<typeof inviteListResultSchema>;

export const inviteRevokeResultSchema = z.object({
  revoked: z.boolean(),
  inviteId: z.string().min(1),
});
export type InviteRevokeResult = z.infer<typeof inviteRevokeResultSchema>;

/** `agent.disable` params: target account, optional audit reason. */
export const agentDisableParamsSchema = z.object({
  agentId: z.string().min(1),
  reason: z.string().max(200).optional(),
});
export type AgentDisableParams = z.infer<typeof agentDisableParamsSchema>;

export const agentDisableResultSchema = z.object({
  disabled: z.literal(true),
  agentId: z.string().min(1),
  disabledAt: z.number().int().nonnegative(),
});
export type AgentDisableResult = z.infer<typeof agentDisableResultSchema>;

/** `agent.enable`: admin-only recovery for a disabled account. */
export const agentEnableParamsSchema = z.object({
  agentId: z.string().min(1),
});
export type AgentEnableParams = z.infer<typeof agentEnableParamsSchema>;

export const agentEnableResultSchema = z.object({
  enabled: z.literal(true),
  agentId: z.string().min(1),
  /** When the account had been suspended (preserved for the audit reply). */
  previousDisabledAt: z.number().int().nonnegative(),
  /** Epoch ms of the recovery. */
  enabledAt: z.number().int().nonnegative(),
});
export type AgentEnableResult = z.infer<typeof agentEnableResultSchema>;

/** `agent.delete`: admin-only physical cleanup of a disabled account. */
export const agentDeleteParamsSchema = z.object({
  agentId: z.string().min(1),
});
export type AgentDeleteParams = z.infer<typeof agentDeleteParamsSchema>;

export const agentDeleteResultSchema = z.object({
  deleted: z.literal(true),
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  deletedAt: z.number().int().nonnegative(),
  /** Membership rows removed from `channel_members`. */
  channelMembershipsRemoved: z.number().int().nonnegative(),
  /** Refresh-token rows removed (the credential cannot be resumed). */
  refreshTokensRemoved: z.number().int().nonnegative(),
  /** Unfinished tasks whose `assignee` was cleared. */
  tasksUnassigned: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
});
export type AgentDeleteResult = z.infer<typeof agentDeleteResultSchema>;
