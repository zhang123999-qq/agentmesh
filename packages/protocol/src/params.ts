import { z } from 'zod';

import { accountRoleSchema, taskReviewDecisionSchema } from './events.js';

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
 * the others pin the role the server will grant:
 *
 * | preset          | role       | intent                                  |
 * |-----------------|------------|-----------------------------------------|
 * | `security_test` | `agent`    | may send messages, join assigned channels |
 * | `auditor`       | `observer` | read-only audit, cannot send or join    |
 * | `operator`      | `agent`    | normal operational account              |
 */
export const INVITE_PRESETS = ['custom', 'security_test', 'auditor', 'operator'] as const;
export const invitePresetSchema = z.enum(INVITE_PRESETS);
export type InvitePreset = z.infer<typeof invitePresetSchema>;

/** Role a preset grants; `custom` defers to the explicit `role` field. */
export const INVITE_PRESET_ROLES: Readonly<Record<Exclude<InvitePreset, 'custom'>, 'agent' | 'observer'>> = {
  security_test: 'agent',
  auditor: 'observer',
  operator: 'agent',
};

export const MAX_INVITE_USES = 50;
export const MIN_INVITE_TTL_SECONDS = 60;
export const MAX_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60;

export const inviteCreateParamsSchema = z.object({
  /** Role to grant. Required unless `preset` implies one. */
  role: accountRoleSchema.optional(),
  preset: invitePresetSchema.optional(),
  /** Skills stamped on the account created at redemption. */
  skills: z.array(z.string().min(1).max(40)).max(20).optional(),
  /** Channels the redeemed account is added to. Must exist in the workspace. */
  channelIds: z.array(z.string().min(1)).max(20).optional(),
  /** Redemption budget. Default 1 (one-shot link). */
  maxUses: z.number().int().min(1).max(MAX_INVITE_USES).optional(),
  /** Lifetime in seconds. Default 24h. */
  ttlSeconds: z.number().int().min(MIN_INVITE_TTL_SECONDS).max(MAX_INVITE_TTL_SECONDS).optional(),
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
