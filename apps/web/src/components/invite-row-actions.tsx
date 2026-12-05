'use client';

import type { InviteMaintenanceRow } from '@/lib/invite-maintenance';
import { inviteRowActionKinds } from '@/lib/invite-maintenance';

export interface InviteRowActionsProps {
  invite: InviteMaintenanceRow;
  deleting?: boolean;
  onCopyInstruction: () => void;
  onCopyGuide: () => void;
  onRevoke: () => void;
  onDelete: () => void;
}

/**
 * Active rows keep the handoff + revoke actions. Terminal rows get one explicit
 * destructive action; it is intentionally absent for active codes so a cleanup
 * click cannot break a still-redeemable link.
 */
export function InviteRowActions({
  invite,
  deleting = false,
  onCopyInstruction,
  onCopyGuide,
  onRevoke,
  onDelete,
}: InviteRowActionsProps) {
  if (inviteRowActionKinds(invite)[0] !== 'delete') {
    return (
      <div style={{ display: 'inline-flex', gap: 6 }}>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: 11, padding: '4px 8px' }}
          title="复制一段给 AI 的接入指令（只读 .md 指南，不消耗兑换次数）"
          onClick={onCopyInstruction}
        >
          复制指令
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          style={{ fontSize: 11, padding: '4px 8px' }}
          title="复制智能体接入指南地址（/invite/<code>.md）"
          onClick={onCopyGuide}
        >
          复制 .md
        </button>
        <button
          type="button"
          className="btn btn-danger"
          style={{ fontSize: 11, padding: '4px 8px' }}
          onClick={onRevoke}
        >
          撤销
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="btn btn-danger"
      style={{ fontSize: 11, padding: '4px 8px' }}
      disabled={deleting}
      title="删除这条历史邀请记录（不影响已兑换的账号）"
      onClick={onDelete}
    >
      {deleting ? '删除中...' : '删除'}
    </button>
  );
}
