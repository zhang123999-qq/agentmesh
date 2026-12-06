'use client';

import type { AgentMaintenanceRow } from '@/lib/agent-maintenance';
import { canDeleteAgent } from '@/lib/agent-maintenance';

export interface AgentRowActionsProps {
  agent: AgentMaintenanceRow;
  signedInAs: string | null;
  isAdmin?: boolean;
  deleting?: boolean;
  enabling?: boolean;
  onReset: () => void;
  onEnable: () => void;
  onDisable: () => void;
  onDelete: () => void;
}

/**
 * Last-column actions for one account. Delete appears only for a disabled,
 * non-self row; enabled rows keep the suspension action, and the signed-in
 * row never renders a self-destructive button.
 */
export function AgentRowActions({
  agent,
  signedInAs,
  isAdmin = true,
  deleting = false,
  enabling = false,
  onReset,
  onEnable,
  onDisable,
  onDelete,
}: AgentRowActionsProps) {
  const isSelf = agent.agentId === signedInAs;

  return (
    <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      <button
        type="button"
        className="btn btn-ghost"
        style={{ fontSize: 11, padding: '4px 8px' }}
        onClick={onReset}
      >
        重置密钥
      </button>
      {agent.disabledAt != null ? (
        <>
          {isAdmin ? (
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11, padding: '4px 8px' }}
              disabled={enabling}
              title="恢复该账号；旧令牌不会复活，账号需重新登录一次"
              onClick={onEnable}
            >
              {enabling ? '启用中...' : '启用'}
            </button>
          ) : null}
          {canDeleteAgent(agent, signedInAs, isAdmin) ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ fontSize: 11, padding: '4px 8px' }}
              disabled={deleting}
              title="永久删除该已停用账号及其凭据；历史消息保留"
              onClick={onDelete}
            >
              {deleting ? '删除中...' : '删除'}
            </button>
          ) : isSelf ? (
            <span className="muted" style={{ fontSize: 11 }}>
              当前账号
            </span>
          ) : null}
        </>
      ) : isSelf ? (
        <span className="muted" style={{ fontSize: 11 }}>
          当前账号
        </span>
      ) : (
        <button
          type="button"
          className="btn btn-danger"
          style={{ fontSize: 11, padding: '4px 8px' }}
          onClick={onDisable}
        >
          停用
        </button>
      )}
    </div>
  );
}
