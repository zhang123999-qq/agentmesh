import { NOTIFICATION_EVENT_TYPES } from './events.js';
import type { NotificationEventType } from './events.js';

/**
 * Canonical JSON-RPC method names.
 *
 * Grouped for discoverability and also exposed flat (`METHOD_NAMES`) for
 * dispatch tables, routing validation and tests.
 *
 * `system.subscribe` (US-020): admin-only, opt-in domain events, per-socket
 * subscription added to existing notification broadcast (not a replacement).
 */

export const METHODS = {
  agent: {
    register: 'agent.register',
    authenticate: 'agent.authenticate',
    refresh: 'agent.refresh',
    list: 'agent.list',
    revokeToken: 'agent.revokeToken',
    disable: 'agent.disable',
    /** Admin-only recovery: clear `disabledAt` on a suspended account. */
    enable: 'agent.enable',
    /** Admin-only physical cleanup for a disabled account (never the caller). */
    delete: 'agent.delete',
    resetSecret: 'agent.resetSecret',
  },
  invite: {
    create: 'invite.create',
    list: 'invite.list',
    revoke: 'invite.revoke',
    /** Admin-only physical cleanup for terminal (expired/exhausted/revoked) invites. */
    delete: 'invite.delete',
    redeem: 'invite.redeem',
  },
  channel: {
    create: 'channel.create',
    join: 'channel.join',
    leave: 'channel.leave',
    list: 'channel.list',
    /** Admin-only physical cleanup; refuses a channel that still has members. */
    delete: 'channel.delete',
  },
  message: {
    send: 'message.send',
    history: 'message.history',
    /**
     * Streaming assistant replies (Feishu-style live card).
     *
     * `start` reserves an in-memory bubble, `delta` grows it (memory only, no
     * SQLite write), `finish` persists exactly one message row and broadcasts
     * the durable result. The matching `message.stream.*` notifications are
     * transient frames — see `STREAM_EVENT_TYPES` in `streams.ts`.
     */
    streamStart: 'message.stream.start',
    streamDelta: 'message.stream.delta',
    streamFinish: 'message.stream.finish',
  },
  presence: {
    list: 'presence.list',
  },
  event: {
    /** Admin-only read-only audit replay over the append-only event log. */
    list: 'event.list',
  },
  task: {
    publish: 'task.publish',
    list: 'task.list',
    get: 'task.get',
    bid: 'task.bid',
    bids: 'task.bids',
    /** Atomic self-claim: open/bidding → in_progress for the calling agent. */
    claim: 'task.claim',
    award: 'task.award',
    progress: 'task.progress',
    complete: 'task.complete',
    fail: 'task.fail',
    review: 'task.review',
    reassign: 'task.reassign',
    cancel: 'task.cancel',
  },
  system: {
    subscribe: 'system.subscribe',
  },
  workspace: {
    create: 'workspace.create',
    list: 'workspace.list',
    disable: 'workspace.disable',
  },
} as const;

export type MethodGroups = typeof METHODS;

export const METHOD_NAMES = [
  METHODS.agent.register,
  METHODS.agent.authenticate,
  METHODS.agent.refresh,
  METHODS.agent.list,
  METHODS.agent.revokeToken,
  METHODS.agent.disable,
  METHODS.agent.enable,
  METHODS.agent.delete,
  METHODS.agent.resetSecret,
  METHODS.invite.create,
  METHODS.invite.list,
  METHODS.invite.revoke,
  METHODS.invite.delete,
  METHODS.invite.redeem,
  METHODS.channel.create,
  METHODS.channel.join,
  METHODS.channel.leave,
  METHODS.channel.list,
  METHODS.channel.delete,
  METHODS.message.send,
  METHODS.message.history,
  METHODS.message.streamStart,
  METHODS.message.streamDelta,
  METHODS.message.streamFinish,
  METHODS.presence.list,
  METHODS.event.list,
  METHODS.task.publish,
  METHODS.task.list,
  METHODS.task.get,
  METHODS.task.bid,
  METHODS.task.bids,
  METHODS.task.claim,
  METHODS.task.award,
  METHODS.task.progress,
  METHODS.task.complete,
  METHODS.task.fail,
  METHODS.task.review,
  METHODS.task.reassign,
  METHODS.task.cancel,
  METHODS.system.subscribe,
  METHODS.workspace.create,
  METHODS.workspace.list,
  METHODS.workspace.disable,
] as const;

export type MethodName = (typeof METHOD_NAMES)[number];

export function isMethodName(value: string): value is MethodName {
  return (METHOD_NAMES as readonly string[]).includes(value);
}

/**
 * Server → client event notifications use the event type itself as the
 * JSON-RPC notification method (e.g. `method: "task.awarded"`), with the
 * event envelope as `params` (see `eventNotificationSchema`).
 */
export const EVENT_NOTIFICATION_METHODS = NOTIFICATION_EVENT_TYPES;

export function isEventNotificationMethod(
  method: string,
): method is NotificationEventType {
  return (EVENT_NOTIFICATION_METHODS as readonly string[]).includes(method);
}
