/**
 * System feature module (US-020).
 *
 * Methods (see `METHODS.system` / `METHODS.event` in `@agentmesh/protocol`):
 *
 * - `system.subscribe` — admin only: add an opt-in subscription for
 *   domain-only events to the existing notification broadcast on the
 *   calling socket. Does not replace or diminish the workspace-wide
 *   broadcast of notification events.
 * - `event.list` — admin only: read-only replay over the append-only event
 *   log, ascending by global `seq`, with optional aggregate/type filters.
 *   This is the durable half of `/dashboard/events`; realtime notifications
 *   remain the live half.
 */

import {
  JsonRpcErrorCode,
  METHODS,
  ProtocolError,
  eventTypeSchema,
  type EventType,
} from '@agentmesh/protocol';
import type { EventsDao, StoredEvent } from '@agentmesh/store';
import type { HandlerRegistry } from '../registry.js';
import { WORKSPACE_ADMIN_ROLES, requireRole } from '../auth/roles.js';
import type { WsGateway } from '../ws/gateway.js';

export interface SystemModuleOptions {
  /** Gateway for per-session subscription state. */
  readonly gateway: WsGateway;
  /** Append-only event log DAO, scoped to the workspace by every query. */
  readonly events: EventsDao;
  /** Tenant scope; defaults to the gateway's workspace. */
  readonly workspaceId?: string;
}

export interface SubscribeInput {
  /** Include domain-only events (default false). Requires admin role. */
  includeDomainEvents?: boolean;
  /** Optional filter: only receive these event types (applies to domain events if enabled). */
  types?: readonly string[];
}

export interface SubscribeResult {
  readonly subscribed: true;
  readonly includeDomainEvents: boolean;
  readonly types: readonly string[] | undefined;
}

export interface EventView {
  readonly seq: number;
  readonly aggregateId: string;
  readonly type: EventType;
  readonly version: number;
  readonly payload: unknown;
  readonly ts: number;
  readonly prevHash: string | null;
}

export interface EventListResult {
  readonly events: EventView[];
  readonly hasMore: boolean;
  readonly nextAfterSeq: number | null;
}

const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 200;
const MAX_EVENT_TYPES = 32;

function invalidEventParams(message: string, field: string): ProtocolError {
  return new ProtocolError(JsonRpcErrorCode.InvalidParams, message, { field });
}

function readOptionalNonNegativeInteger(
  input: Record<string, unknown>,
  field: string,
): number | undefined {
  const raw = input[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw invalidEventParams(`${field} must be a non-negative integer`, field);
  }
  return raw;
}

function readEventListParams(params: unknown): {
  afterSeq?: number;
  aggregateId?: string;
  types?: EventType[];
  limit: number;
} {
  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    throw invalidEventParams('params must be an object', 'params');
  }
  const input = (params ?? {}) as Record<string, unknown>;

  const afterSeq = readOptionalNonNegativeInteger(input, 'afterSeq');

  const rawAggregateId = input.aggregateId;
  let aggregateId: string | undefined;
  if (rawAggregateId !== undefined && rawAggregateId !== null) {
    if (typeof rawAggregateId !== 'string' || rawAggregateId.length === 0) {
      throw invalidEventParams('aggregateId must be a non-empty string', 'aggregateId');
    }
    if (rawAggregateId.length > 256) {
      throw invalidEventParams('aggregateId must be at most 256 characters', 'aggregateId');
    }
    aggregateId = rawAggregateId;
  }

  let types: EventType[] | undefined;
  const rawTypes = input.types;
  if (rawTypes !== undefined && rawTypes !== null) {
    if (!Array.isArray(rawTypes)) {
      throw invalidEventParams('types must be an array of event types', 'types');
    }
    if (rawTypes.length > MAX_EVENT_TYPES) {
      throw invalidEventParams(
        `types must contain at most ${String(MAX_EVENT_TYPES)} entries`,
        'types',
      );
    }
    const parsed: EventType[] = [];
    for (const entry of rawTypes) {
      const result = eventTypeSchema.safeParse(entry);
      if (!result.success) {
        throw invalidEventParams(`unknown event type: ${String(entry)}`, 'types');
      }
      if (!parsed.includes(result.data)) parsed.push(result.data);
    }
    types = parsed;
  }

  const rawLimit = readOptionalNonNegativeInteger(input, 'limit');
  if (rawLimit !== undefined && rawLimit < 1) {
    throw invalidEventParams('limit must be between 1 and 200', 'limit');
  }
  const limit = Math.min(rawLimit ?? DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT);

  return {
    ...(afterSeq === undefined ? {} : { afterSeq }),
    ...(aggregateId === undefined ? {} : { aggregateId }),
    ...(types === undefined || types.length === 0 ? {} : { types }),
    limit,
  };
}

function toEventView(event: StoredEvent): EventView {
  return {
    seq: event.seq,
    aggregateId: event.aggregateId,
    type: event.type,
    version: event.version,
    payload: event.payload,
    ts: event.ts,
    prevHash: event.prevHash,
  };
}

/**
 * Register the system module handlers.
 */
export function registerSystemModule(
  registry: HandlerRegistry,
  options: SystemModuleOptions,
): void {
  const { gateway, events } = options;
  const workspaceId = options.workspaceId ?? 'default';

  registry.registerHandler(
    METHODS.system.subscribe,
    async (ctx, params) => {
      requireRole(ctx, WORKSPACE_ADMIN_ROLES);

      const input = params as Record<string, unknown>;
      const includeDomainEvents = input.includeDomainEvents === true;
      const types = Array.isArray(input.types)
        ? input.types.filter((t): t is string => typeof t === 'string' && t.length > 0)
        : undefined;

      // Mark this session's subscription in the gateway.
      const session = ctx.session;
      if (session !== undefined) {
        gateway.setSessionSubscription(session.id, {
          includeDomainEvents,
          types,
        });
      }

      return {
        subscribed: true as const,
        includeDomainEvents,
        types,
      };
    },
    {
      description:
        'Admin opt-in domain events subscription (added to existing notification broadcast)',
    },
  );

  registry.registerHandler(
    METHODS.event.list,
    async (ctx, params) => {
      requireRole(ctx, WORKSPACE_ADMIN_ROLES);
      const query = readEventListParams(params);

      const page = events.list({
        workspaceId: ctx.workspaceId ?? workspaceId,
        ...(query.afterSeq === undefined ? {} : { fromSeq: query.afterSeq + 1 }),
        ...(query.aggregateId === undefined ? {} : { aggregateId: query.aggregateId }),
        ...(query.types === undefined ? {} : { types: query.types }),
        limit: query.limit + 1,
      });
      const hasMore = page.length > query.limit;
      const visible = hasMore ? page.slice(0, query.limit) : page;

      return {
        events: visible.map(toEventView),
        hasMore,
        nextAfterSeq: visible.length === 0 ? null : visible[visible.length - 1]!.seq,
      } satisfies EventListResult;
    },
    {
      description:
        'Admin-only audit replay of fully qualified events (ascending seq, filterable)',
    },
  );
}