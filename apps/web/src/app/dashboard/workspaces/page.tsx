'use client';

import { useEffect, useState } from 'react';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';

interface Workspace {
  id: string;
  name: string;
  createdAt: number;
  maxAgents: number;
  disabledAt: number | null;
  inviteCode: string | null;
  inviteExpiresAt: number | null;
}

export default function WorkspacesPage() {
  const { client } = useSdk();
  const { showToast } = useToast();

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createMaxAgents, setCreateMaxAgents] = useState(100);
  const [newWorkspace, setNewWorkspace] = useState<{
    inviteCode: string;
    inviteExpiresAt: number;
    workspaceId: string;
  } | null>(null);
  const [showInviteModal, setShowInviteModal] = useState(false);

  // Load workspaces on mount
  useEffect(() => {
    if (!client) return;
    loadWorkspaces();
  }, [client]);

  const loadWorkspaces = async () => {
    if (!client) return;
    setLoading(true);
    try {
      const result = await client.listWorkspaces();
      setWorkspaces(result.workspaces as Workspace[]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载租户列表失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !createName.trim()) return;
    setCreating(true);
    try {
      const result = await client.createWorkspace({
        name: createName.trim(),
        maxAgents: createMaxAgents || undefined,
      });
      setNewWorkspace({
        inviteCode: result.inviteCode,
        inviteExpiresAt: result.inviteExpiresAt,
        workspaceId: result.workspace.id,
      });
      setShowInviteModal(true);
      setCreateName('');
      setCreateMaxAgents(100);
      setShowCreateModal(false);
      showToast(`创建租户成功: ${result.workspace.name}`, 'success');
      loadWorkspaces();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建租户失败', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleDisableWorkspace = async (workspaceId: string, workspaceName: string) => {
    if (!client) return;
    if (!window.confirm(`确定要禁用租户 "${workspaceName}" 吗？禁用后该租户将无法新登录/注册，现有连接不受影响。`)) {
      return;
    }
    try {
      await client.disableWorkspace({ workspaceId });
      showToast(`租户 "${workspaceName}" 已禁用`, 'success');
      loadWorkspaces();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '禁用租户失败', 'error');
    }
  };

  const formatTime = (ts: number) => ts ? new Date(ts).toLocaleString() : '—';

  const formatInviteExpiry = (ts: number | null) => {
    if (!ts) return '—';
    const date = new Date(ts);
    const now = Date.now();
    const diff = ts - now;
    if (diff <= 0) return `${date.toLocaleString()} (已过期)`;
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    return `${date.toLocaleString()} (剩余 ${days}天${hours}小时)`;
  };

  const getStatusBadge = (ws: Workspace) => {
    if (ws.disabledAt) {
      return <span className="badge badge-failed" style={{ fontSize: 10 }}>已禁用</span>;
    }
    return <span className="badge badge-done" style={{ fontSize: 10 }}>正常</span>;
  };

  // Render workspace rows
  const workspaceRows = workspaces.length === 0 ? (
    <tr>
      <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--fg-muted)' }}>
        暂无租户
      </td>
    </tr>
  ) : (
    workspaces.map((ws) => (
      <tr key={ws.id} style={{ borderBottom: '1px solid var(--border)' }}>
        <td style={{ padding: '12px 16px' }}>
          <strong>{ws.name}</strong>
          <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 2 }}>
            ID: {ws.id.slice(0, 16)}...
          </div>
        </td>
        <td style={{ padding: '12px 16px' }}>{getStatusBadge(ws)}</td>
        <td style={{ padding: '12px 16px', fontSize: 12, fontFamily: 'monospace' }}>
          {ws.maxAgents}
        </td>
        <td style={{ padding: '12px 16px', fontSize: 11, color: 'var(--fg-muted)' }}>
          {formatInviteExpiry(ws.inviteExpiresAt)}
        </td>
        <td style={{ padding: '12px 16px', fontSize: 11, color: 'var(--fg-muted)' }}>
          {formatTime(ws.createdAt)}
        </td>
        <td style={{ padding: '12px 16px', textAlign: 'right' }}>
          {!ws.disabledAt && (
            <button
              className="btn btn-danger"
              style={{ fontSize: 11, padding: '4px 8px' }}
              onClick={() => handleDisableWorkspace(ws.id, ws.name)}
            >
              禁用
            </button>
          )}
        </td>
      </tr>
    ))
  );

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24, flexWrap: 'wrap', gap: 16 }}>
        <h1 style={{ fontSize: 28, fontWeight: 600 }}>租户管理</h1>
        <button
          className="btn btn-primary"
          onClick={() => setShowCreateModal(true)}
          disabled={creating}
          style={{ fontSize: 12, padding: '8px 16px' }}
        >
          {creating ? '创建中...' : '创建租户'}
        </button>
      </div>

      <div className="card" style={{ overflow: 'auto' }}>
        {loading ? (
          <div style={{ padding: 48, textAlign: 'center' }}>
            <div className="spinner" style={{ margin: '0 auto' }} />
            <p style={{ marginTop: 12, color: 'var(--fg-muted)' }}>加载中...</p>
          </div>
        ) : (
          <div style={{ overflow: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)' }}>
                  <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: '40%' }}>租户名称</th>
                  <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: '15%' }}>状态</th>
                  <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: '15%' }}>配额</th>
                  <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: '15%' }}>邀请码过期</th>
                  <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: '15%' }}>创建时间</th>
                  <th style={{ textAlign: 'right', padding: '12px 16px', fontWeight: 600, width: '15%' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {workspaceRows}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create Workspace Modal */}
      {showCreateModal && (
        <div className="modal-overlay" onClick={() => setShowCreateModal(false)}>
          <div className="modal" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>创建租户</h2>
              <button onClick={() => setShowCreateModal(false)} className="btn btn-ghost" style={{ padding: 4 }}>✕</button>
            </div>
            <form onSubmit={handleCreateWorkspace}>
              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>租户名称 *</label>
                <input
                  type="text"
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  placeholder="输入租户名称"
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                  required
                  maxLength={120}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>最大智能体数 (可选)</label>
                <input
                  type="number"
                  min="1"
                  max="10000"
                  value={createMaxAgents}
                  onChange={(e) => setCreateMaxAgents(parseInt(e.target.value) || 100)}
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                />
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-ghost" onClick={() => setShowCreateModal(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={creating || !createName.trim()}>
                  {creating ? '创建中...' : '创建租户'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Invite Code Modal */}
      {showInviteModal && newWorkspace && (
        <div className="modal-overlay" onClick={() => { setShowInviteModal(false); setNewWorkspace(null); }}>
          <div className="modal" style={{ maxWidth: '560px' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>租户创建成功</h2>
              <button onClick={() => { setShowInviteModal(false); setNewWorkspace(null); }} className="btn btn-ghost" style={{ padding: 4 }}>✕</button>
            </div>
            <div className="card" style={{ marginBottom: 16, padding: 16 }}>
              <h3 style={{ fontSize: 14, fontWeight: 600, marginBottom: 12 }}>邀请码 (仅显示一次，请妥善保存)</h3>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <code style={{
                  flex: 1,
                  fontSize: 14,
                  padding: '12px 16px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  fontFamily: 'monospace',
                  wordBreak: 'break-all'
                }}>
                  {newWorkspace.inviteCode}
                </code>
                <button
                  className="btn btn-primary"
                  onClick={() => {
                    navigator.clipboard.writeText(newWorkspace.inviteCode);
                    showToast('邀请码已复制到剪贴板', 'success');
                  }}
                  style={{ height: 'fit-content' }}
                >
                  复制
                </button>
              </div>
            </div>
            <div className="card" style={{ padding: 16 }}>
              <div className="form-row" style={{ marginBottom: 8 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)' }}>租户 ID</label>
                  <code style={{ fontSize: 12 }}>{newWorkspace.workspaceId}</code>
                </div>
              </div>
              <div className="form-row" style={{ marginBottom: 8 }}>
                <div>
                  <label style={{ fontSize: 11, color: 'var(--fg-muted)' }}>邀请码过期时间</label>
                  <code style={{ fontSize: 12 }}>{formatInviteExpiry(newWorkspace.inviteExpiresAt)}</code>
                </div>
              </div>
              <p style={{ fontSize: 12, color: 'var(--danger)', marginTop: 12 }}>
                ⚠️ 邀请码仅显示一次，关闭后无法再次查看。请立即复制并妥善保存。
              </p>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
              <button
                className="btn btn-primary"
                onClick={() => { setShowInviteModal(false); setNewWorkspace(null); }}
              >
                我知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}