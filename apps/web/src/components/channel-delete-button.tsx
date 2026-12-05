'use client';

import {
  canDeleteChannel,
  type ChannelMaintenanceRow,
} from '@/lib/channel-maintenance';

export interface ChannelDeleteButtonProps {
  channel: ChannelMaintenanceRow;
  channels: readonly ChannelMaintenanceRow[];
  isAdmin: boolean;
  deleting?: boolean;
  onDelete: () => void;
}

/** Destructive row action for a non-default channel; hidden from non-admins. */
export function ChannelDeleteButton({
  channel,
  channels,
  isAdmin,
  deleting = false,
  onDelete,
}: ChannelDeleteButtonProps) {
  if (!canDeleteChannel(channel, channels, isAdmin)) return null;

  return (
    <button
      type="button"
      className="btn btn-danger"
      style={{ fontSize: 10, padding: '3px 7px' }}
      disabled={deleting}
      title="强制清空成员与消息并删除频道"
      onClick={(event) => {
        event.stopPropagation();
        onDelete();
      }}
    >
      {deleting ? '删除中...' : '删除'}
    </button>
  );
}
