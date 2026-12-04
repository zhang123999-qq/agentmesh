'use client';

import { useEffect, useState } from 'react';
import type { AgentMeshClient } from '@agentmesh/sdk';

import type { MentionDirectoryAccount } from './mention-picker';

/**
 * Directory backing the `@` mention picker: the agent roster plus a live
 * online set.
 *
 * The roster comes from `agent.list` (authenticated, reloaded whenever the
 * session becomes ready) and presence is seeded from `presence.list` — the
 * broadcast-only `presence.update` stream cannot tell a freshly loaded page who
 * was already online — then kept current by the `presence.update` events.
 */
export function useMentionDirectory(client: AgentMeshClient | null, ready: boolean) {
  const [accounts, setAccounts] = useState<MentionDirectoryAccount[]>([]);
  const [onlineAgentIds, setOnlineAgentIds] = useState<string[]>([]);

  useEffect(() => {
    if (client === null || !ready) {
      return;
    }
    let cancelled = false;
    void client
      .listAccounts({ limit: 200 })
      .then((result) => {
        if (cancelled) return;
        setAccounts(
          result.accounts.map((account) => ({
            agentId: account.agentId,
            name: account.name,
            role: account.role,
            skills: [...account.skills],
            disabledAt: account.disabledAt,
          })),
        );
      })
      .catch(() => {
        // A non-admin account cannot list the roster; the picker simply stays
        // empty rather than blocking the composer.
        if (!cancelled) setAccounts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, ready]);

  useEffect(() => {
    if (client === null || !ready) {
      return;
    }
    let cancelled = false;
    void client
      .listOnlineAgents()
      .then((result) => {
        if (!cancelled) setOnlineAgentIds([...result.agentIds]);
      })
      .catch(() => {
        // Older servers without `presence.list`: degrade to broadcast-only.
        if (!cancelled) setOnlineAgentIds([]);
      });
    const unsubscribe = client.on('presence.update', (event) => {
      setOnlineAgentIds((current) => {
        const without = current.filter((id) => id !== event.agentId);
        return event.status === 'online' ? [...without, event.agentId] : without;
      });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [client, ready]);

  return { accounts, onlineAgentIds };
}