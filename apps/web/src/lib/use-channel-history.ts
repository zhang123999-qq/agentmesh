'use client';

/**
 * React binding for {@link ChannelHistoryStore}.
 *
 * The store is rebuilt whenever the channel, the account scope or
 * `sessionReady` changes — that rebuild *is* the reconnect handling: the first
 * `authenticated` frame after a refresh/reconnect creates a new store, which
 * hydrates the cached page synchronously and then pulls `message.history`.
 */

import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { AgentMeshClient, MessageView } from '@agentmesh/sdk';
import { useEffect } from 'react';
import {
  ChannelHistoryStore,
  type ChannelHistorySnapshot,
} from './channel-history-store';
import type { CacheScope } from './message-cache';

export interface UseChannelHistoryParams {
  readonly client: AgentMeshClient | null;
  readonly channelId: string | null;
  /** Workspace the cached rows belong to (`'default'` for single-tenant). */
  readonly workspaceId: string;
  readonly agentId: string | null;
  /** False until the socket is bound and the identity is known. */
  readonly sessionReady: boolean;
  readonly onError?: (error: unknown) => void;
  readonly pageSize?: number;
}

export interface UseChannelHistoryResult extends ChannelHistorySnapshot {
  readonly loadOlder: () => void;
  readonly loadNewer: () => void;
  readonly reload: () => void;
}

export function useChannelHistory(params: UseChannelHistoryParams): UseChannelHistoryResult {
  const { client, channelId, workspaceId, agentId, sessionReady, pageSize } = params;
  const onErrorRef = useRef(params.onError);
  onErrorRef.current = params.onError;

  const scope = useMemo<CacheScope | null>(
    () =>
      channelId === null
        ? null
        : { workspaceId, agentId: agentId ?? undefined, channelId },
    [channelId, workspaceId, agentId],
  );

  const store = useMemo(
    () =>
      new ChannelHistoryStore({
        client,
        scope,
        ready: sessionReady,
        ...(pageSize !== undefined ? { pageSize } : {}),
        onError: (error: unknown) => onErrorRef.current?.(error),
      }),
    [client, scope, sessionReady, pageSize],
  );

  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  const loadOlder = useCallback(() => store.loadOlder(), [store]);
  const loadNewer = useCallback(() => store.loadNewer(), [store]);
  const reload = useCallback(() => store.reload(), [store]);

  return useMemo(
    () => ({ ...snapshot, loadOlder, loadNewer, reload }),
    [snapshot, loadOlder, loadNewer, reload],
  );
}

export type { MessageView };