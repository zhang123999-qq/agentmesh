/**
 * Channel cleanup rules shared by the dashboard and its unit tests.
 *
 * The server protects the workspace's oldest channel (the default main
 * conversation). The UI mirrors that rule by treating the first channel in the
 * oldest-first list as non-deletable, so the two layers cannot disagree about
 * which row is safe to remove.
 */

export interface ChannelMaintenanceRow {
  channelId: string;
  name: string;
}

export function defaultChannelId(
  channels: readonly ChannelMaintenanceRow[],
): string | null {
  return channels[0]?.channelId ?? null;
}

export function canDeleteChannel(
  channel: ChannelMaintenanceRow,
  channels: readonly ChannelMaintenanceRow[],
  isAdmin: boolean,
): boolean {
  return isAdmin && channel.channelId !== defaultChannelId(channels);
}

export interface ChannelDeleteClient {
  deleteChannel(params: { channelId: string; force?: boolean }): Promise<unknown>;
}

/**
 * Force-delete one secondary channel and reload the oldest-first list. A
 * successful call leaves the deleted channel absent, so the caller can move
 * selection to the new first (default) channel.
 */
export async function deleteChannelAndRefresh(options: {
  client: ChannelDeleteClient;
  channelId: string;
  reload: () => void | Promise<void>;
}): Promise<void> {
  await options.client.deleteChannel({ channelId: options.channelId, force: true });
  await options.reload();
}
