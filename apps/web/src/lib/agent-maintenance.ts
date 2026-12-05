/**
 * Account cleanup rules shared by `/dashboard/agents` and its unit tests.
 *
 * The server is authoritative: `agent.delete` rejects enabled accounts and the
 * caller's own id. These helpers mirror the same rules so the row buttons and
 * bulk cleanup never offer an operation the server will refuse.
 */

export interface AgentMaintenanceRow {
  agentId: string;
  name: string;
  disabledAt?: number | null;
}

export function canDeleteAgent(
  agent: AgentMaintenanceRow,
  signedInAs: string | null,
  isAdmin = true,
): boolean {
  return isAdmin && agent.disabledAt != null && agent.agentId !== signedInAs;
}

export function deletableAgents<T extends AgentMaintenanceRow>(
  agents: readonly T[],
  signedInAs: string | null,
  isAdmin = true,
): T[] {
  return agents.filter((agent) => canDeleteAgent(agent, signedInAs, isAdmin));
}

export interface AgentDeleteClient {
  deleteAgent(params: { agentId: string }): Promise<unknown>;
}

/**
 * Delete one disabled account, remove it locally, then reload the roster.
 * Reloading reconciles server state even if another admin changed the list.
 */
export async function deleteAgentAndRefresh(options: {
  client: AgentDeleteClient;
  agentId: string;
  onDeleted: (agentId: string) => void;
  reload: () => void | Promise<void>;
}): Promise<void> {
  await options.client.deleteAgent({ agentId: options.agentId });
  options.onDeleted(options.agentId);
  await options.reload();
}

/**
 * Best-effort batch cleanup. One already-deleted row must not abort the rest;
 * successful ids are removed locally and a single reload reconciles the end
 * state. Returns counts for the confirmation toast.
 */
export async function cleanupDisabledAgents(options: {
  client: AgentDeleteClient;
  agentIds: readonly string[];
  onDeleted: (agentId: string) => void;
  reload: () => void | Promise<void>;
}): Promise<{ deleted: number; failed: number }> {
  const results = await Promise.allSettled(
    options.agentIds.map((agentId) => options.client.deleteAgent({ agentId })),
  );

  let deleted = 0;
  let failed = 0;
  results.forEach((result, index) => {
    const agentId = options.agentIds[index];
    if (agentId === undefined) return;
    if (result.status === 'fulfilled') {
      deleted += 1;
      options.onDeleted(agentId);
    } else {
      failed += 1;
    }
  });

  await options.reload();
  return { deleted, failed };
}
