/**
 * Invite lifecycle + cleanup actions shared by the dashboard and its unit tests.
 *
 * Kept dependency-free (no React, no SDK import) so the rules that decide
 * whether a row is deletable can be tested directly. The server remains the
 * authority: `invite.delete` re-checks the status and rejects active invites.
 */

export interface InviteMaintenanceRow {
  inviteId: string;
  code: string;
  role: string;
  preset: string;
  channelIds: string[];
  maxUses: number;
  uses: number;
  expiresAt: number;
  createdAt: number;
  status: string;
  suggestedName?: string | null;
}

export const INVITE_STATUS_LABEL: Record<string, string> = {
  active: '可用',
  revoked: '已撤销',
  expired: '已过期',
  exhausted: '已用完',
};

/** A row whose displayed state is no longer redeemable. */
export function inviteStatus(invite: InviteMaintenanceRow, now: number = Date.now()): string {
  if (invite.status === 'active' && invite.expiresAt <= now) return 'expired';
  return invite.status;
}

/** Only terminal rows may be physically removed. Active rows must be revoked first. */
export function isInviteTerminal(
  invite: InviteMaintenanceRow,
  now: number = Date.now(),
): boolean {
  return inviteStatus(invite, now) !== 'active';
}

/** Alias with an intent-revealing name for the dashboard action. */
export function canDeleteInvite(
  invite: InviteMaintenanceRow,
  now: number = Date.now(),
): boolean {
  return isInviteTerminal(invite, now);
}

export type InviteRowAction = 'copy-instruction' | 'copy-guide' | 'revoke' | 'delete';

/**
 * The exact action set rendered in the last table column. Keeping this list
 * here (instead of only in JSX) gives the unit test one source of truth for
 * "active rows keep handoff/revoke, terminal rows only delete".
 */
export function inviteRowActionKinds(
  invite: InviteMaintenanceRow,
  now: number = Date.now(),
): readonly InviteRowAction[] {
  return canDeleteInvite(invite, now)
    ? (['delete'] as const)
    : (['copy-instruction', 'copy-guide', 'revoke'] as const);
}

export interface InviteDeleteClient {
  deleteInvite(params: { inviteId: string }): Promise<unknown>;
}

/**
 * Delete one terminal invite, remove it from the local list, then reload from
 * the server. Reloading is deliberate: it keeps counts/status in sync even if
 * another admin changed the list in between.
 */
export async function deleteInviteAndRefresh(options: {
  client: InviteDeleteClient;
  inviteId: string;
  onDeleted: (inviteId: string) => void;
  reload: () => void | Promise<void>;
}): Promise<void> {
  await options.client.deleteInvite({ inviteId: options.inviteId });
  options.onDeleted(options.inviteId);
  await options.reload();
}

/**
 * Best-effort batch cleanup. Each id gets its own `invite.delete` call, so one
 * already-removed row cannot abort the rest; successful ids are removed from
 * the local list and a single reload reconciles the final state.
 */
export async function cleanupInactiveInvites(options: {
  client: InviteDeleteClient;
  inviteIds: readonly string[];
  onDeleted: (inviteId: string) => void;
  reload: () => void | Promise<void>;
}): Promise<{ deleted: number; failed: number }> {
  const results = await Promise.allSettled(
    options.inviteIds.map((inviteId) => options.client.deleteInvite({ inviteId })),
  );

  let deleted = 0;
  let failed = 0;
  results.forEach((result, index) => {
    const inviteId = options.inviteIds[index];
    if (inviteId === undefined) return;
    if (result.status === 'fulfilled') {
      deleted += 1;
      options.onDeleted(inviteId);
    } else {
      failed += 1;
    }
  });

  await options.reload();
  return { deleted, failed };
}
