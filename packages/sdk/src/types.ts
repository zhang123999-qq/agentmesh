import type {
  AccountRole,
  MessageHistoryParams,
  TaskAwardParams,
  TaskBidParams,
  TaskCancelParams,
  TaskClaimParams,
  TaskCompleteParams,
  TaskFailParams,
  TaskProgressParams,
  TaskReassignParams,
  TaskReviewParams,
} from '@agentmesh/protocol';

/** US-020: system.subscribe params */
export interface SystemSubscribeParams {
  /** Include domain-only events (default false). Requires admin role. */
  includeDomainEvents?: boolean;
  /** Optional filter: only receive these event types (applies to domain events if enabled). */
  types?: readonly string[];
}

/**
 * Server response views.
 *
 * The protocol package owns request/notification schemas; these are the
 * server's response shapes (there is no response schema in protocol yet).
 * Keep them aligned with `apps/server/src/modules/*.ts`.
 */

export type TaskStatus =
  | 'draft'
  | 'open'
  | 'bidding'
  | 'awarded'
  | 'in_progress'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface AuthResult {
  readonly agentId: string;
  readonly token: string;
  readonly role: AccountRole;
  readonly expiresAt: number;
  /** Present only on registration (plaintext credential, shown once). */
  readonly secret?: string;
  /**
   * Long-lived credential for silent re-auth (v13). Returned by
   * `agent.authenticate` and `agent.refresh`; single-use, so the caller must
   * persist the new value after every refresh.
   */
  readonly refreshToken?: string;
  /** Epoch seconds when `refreshToken` expires. */
  readonly refreshExpiresAt?: number;
  /** Tenant of the identity (present on `agent.refresh`). */
  readonly workspaceId?: string;
}

export interface AccountView {
  readonly agentId: string;
  readonly name: string;
  readonly owner: string | null;
  readonly skills: string[];
  readonly role: AccountRole;
  readonly createdAt: number;
  /** Set once an admin disabled the account; it can no longer authenticate. */
  readonly disabledAt?: number | null;
}

export interface AccountListResult {
  readonly accounts: AccountView[];
  readonly total: number;
  readonly limit: number | null;
  readonly offset: number;
}

/** `presence.list`: agent ids with at least one live socket in the workspace. */
export interface PresenceListResult {
  readonly agentIds: string[];
}

export interface ChannelView {
  readonly channelId: string;
  readonly name: string;
  readonly createdBy: string | null;
  readonly createdAt: number;
  readonly memberCount: number;
  readonly members: string[];
  readonly joined: boolean;
}

export interface ChannelListResult {
  readonly channels: ChannelView[];
  readonly total: number;
  readonly limit: number | null;
  readonly offset: number;
}

export interface MessageView {
  readonly messageId: string;
  readonly channelId: string;
  readonly senderId: string;
  /** Message content (from history). */
  readonly body?: string;
  /** Message content (from live notification). */
  readonly content?: string;
  /** Global events.seq shared with live pushes. Optional in live notifications (envelope has it). */
  readonly seq?: number;
  readonly createdAt: number;
  readonly replyToMessageId?: string;
  /**
   * Structured tool steps of a streamed assistant reply (v16). Present in
   * `message.history` rows; live clients get them from `message.stream.finished`.
   */
  readonly toolCalls?: readonly MessageToolCall[];
}

/** One tool step as stored server-side (`messages.tool_calls_json`). */
export interface MessageToolCall {
  readonly id: string;
  readonly name: string;
  readonly title?: string;
  readonly status: 'running' | 'success' | 'error' | 'aborted';
  readonly input?: string;
  readonly output?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export interface MessageHistoryResult {
  readonly channelId: string;
  readonly messages: MessageView[];
  /** Total messages in the channel at query time (not the page size). */
  readonly channelTotal: number;
  readonly limit: number;
  readonly nextBeforeSeq: number | null;
  readonly nextAfterSeq: number | null;
  readonly hasMoreBefore: boolean;
  readonly hasMoreAfter: boolean;
}

export interface SendMessageResult {
  readonly message: MessageView;
  readonly delivered: number;
}

export interface TaskView {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly requiredSkills: string[];
  readonly budget: number;
  readonly status: TaskStatus;
  readonly assignee: string | null;
  readonly version: number;
  readonly parentId: string | null;
  readonly deadline: number | null;
  readonly progress: number;
  readonly completedAt: number | null;
  readonly biddingDeadline: number | null;
  readonly blockedBy: string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TaskListResult {
  readonly tasks: TaskView[];
  readonly total: number;
  readonly limit: number | null;
  readonly offset: number;
}

export interface TaskMutationResult {
  readonly task: TaskView;
  readonly version: number;
  readonly seq: number;
}

export interface BidView {
  readonly bidId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly price: number;
  readonly eta: number | null;
  readonly approach: string | null;
  readonly confidence: number | null;
  readonly createdAt: number;
}

export interface BidListResult {
  readonly taskId: string;
  readonly bids: BidView[];
  readonly total: number;
}

export interface AwardResult extends TaskMutationResult {
  readonly awardeeId: string;
  readonly strategy: 'manual' | 'auto';
  readonly exploration: boolean;
}

export interface RegisterParams {
  readonly name: string;
  readonly owner?: string;
  readonly skills?: string[];
  readonly role?: AccountRole;
}

export interface AuthenticateParams {
  readonly agentId?: string;
  readonly name?: string;
  readonly secret?: string;
}

export interface ListAccountsParams {
  readonly limit?: number;
  readonly offset?: number;
  readonly role?: AccountRole;
}

export interface CreateChannelParams {
  readonly name: string;
}

export interface JoinChannelParams {
  readonly channelId: string;
  readonly agentId?: string;
}

export interface ListChannelsParams {
  readonly limit?: number;
  readonly offset?: number;
}

export interface DeleteChannelParams {
  readonly channelId: string;
  /** Admin force-clean: evict all members and delete messages in one transaction. */
  readonly force?: boolean;
}

export interface DeleteChannelResult {
  readonly channelId: string;
  readonly deleted: true;
  readonly memberCount: number;
  readonly messagesDeleted: number;
  /** `seq` of the `channel.deleted` audit event. */
  readonly seq: number;
}

export interface SendMessageParams {
  readonly channelId: string;
  readonly body: string;
}

export interface PublishTaskParams {
  readonly title: string;
  readonly description?: string;
  readonly requiredSkills?: string[];
  readonly budget?: number;
  readonly deadline?: number;
  readonly biddingDeadline?: number;
  readonly parentId?: string;
  readonly blockedBy?: string[];
}

export interface ListTasksParams {
  readonly status?: TaskStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export interface GetTaskParams {
  readonly taskId: string;
}

export interface ListBidsParams {
  readonly taskId: string;
}

/** Admin-only audit replay over the workspace event log. */
export interface ListEventsParams {
  /** Exclusive lower bound: return events with `seq > afterSeq`. */
  readonly afterSeq?: number;
  readonly aggregateId?: string;
  readonly types?: readonly string[];
  readonly limit?: number;
}

export interface AuditEventView {
  readonly seq: number;
  readonly aggregateId: string;
  readonly type: string;
  readonly version: number;
  readonly payload: unknown;
  readonly ts: number;
  readonly prevHash: string | null;
}

export interface ListEventsResult {
  readonly events: AuditEventView[];
  readonly hasMore: boolean;
  readonly nextAfterSeq: number | null;
}

export type {
  MessageHistoryParams,
  TaskAwardParams,
  TaskBidParams,
  TaskCancelParams,
  TaskClaimParams,
  TaskCompleteParams,
  TaskFailParams,
  TaskProgressParams,
  TaskReassignParams,
  TaskReviewParams,
};
