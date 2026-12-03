'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';

interface AgentRow {
  agentId: string;
  name: string;
  role: string;
  skills: string[];
  createdAt: number;
  disabledAt?: number | null;
}

interface InviteRow {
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
}

interface ChannelOption {
  channelId: string;
  name: string;
}

const PRESETS: readonly { value: string; label: string; hint: string }[] = [
  { value: 'security_test', label: '安全测试', hint: '授予 agent 角色，用于渗透/回归测试' },
  { value: 'auditor', label: '审计人员', hint: '授予 observer 角色，仅后台只读' },
  { value: 'operator', label: '运维', hint: '授予 agent 角色，接入频道日常操作' },
  { value: 'custom', label: '自定义', hint: '手动指定角色与技能' },
];

const STATUS_LABEL: Record<string, string> = {
  active: '可用',
  revoked: '已吊销',
  expired: '已过期',
  exhausted: '已用完',
};

export default function AgentsPage() {
  const { client, agentId: signedInAs } = useSdk();
  const { showToast } = useToast();

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [loading, setLoading] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [preset, setPreset] = useState('security_test');
  const [role, setRole] = useState('agent');
  const [skills, setSkills] = useState('');
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const [maxUses, setMaxUses] = useState(1);
  const [ttlHours, setTtlHours] = useState(24);

  const [issued, setIssued] = useState<{ invite: InviteRow; url: string } | null>(null);

  const origin = typeof window === 'undefined' ? '' : window.location.origin;

  const load = useCallback(async () => {
    if (!client) return;
    setLoading(true);
    try {
      const [accountResult, inviteResult, channelResult] = await Promise.all([
        client.listAccounts({ limit: 200 }),
        client.listInvites(),
        client.listChannels({ limit: 200 }),
      ]);
      setAgents(accountResult.accounts as AgentRow[]);
      setInvites(inviteResult.invites as InviteRow[]);
      setChannels(channelResult.channels as ChannelOption[]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载智能体列表失败', 'error');
    } finally {
      setLoading(false);
    }
  }, [client, showToast]);

  useEffect(() => {
    load();
  }, [load]);

  const activeCount = useMemo(
    () => agents.filter((agent) => !agent.disabledAt).length,
    [agents],
  );

  const buildUrl = (code: string) => `${origin}/join?code=${encodeURIComponent(code)}`;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制到剪贴板', 'success');
    } catch {
      showToast('复制失败，请手动选中复制', 'error');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    setCreating(true);
    try {
      const result = await client.createInvite({
        preset: preset as never,
        ...(preset === 'custom' ? { role: role as never } : {}),
        ...(skills.trim()
          ? { skills: skills.split(',').map((item) => item.trim()).filter(Boolean) }
          : {}),
        ...(selectedChannels.length > 0 ? { channelIds: selectedChannels } : {}),
        maxUses,
        ttlSeconds: Math.max(60, Math.round(ttlHours * 3600)),
      });
      const invite = result.invite as InviteRow;
      setIssued({ invite, url: buildUrl(invite.code) });
      setShowCreate(false);
      setSkills('');
      setSelectedChannels([]);
      setMaxUses(1);
      setTtlHours(24);
      showToast(`邀请已生成（${invite.role}）`, 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成邀请失败', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (invite: InviteRow) => {
    if (!client) return;
    if (!window.confirm('吊销后该邀请链接立即失效，已兑换的账号不受影响。继续？')) return;
    try {
      await client.revokeInvite({ inviteId: invite.inviteId });
      showToast('邀请已吊销', 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '吊销邀请失败', 'error');
    }
  };

  const handleDisable = async (agent: AgentRow) => {
    if (!client) return;
    if (
      !window.confirm(
        `确定停用 "${agent.name}"（${agent.role}）吗？停用后该账号无法登录、续期或调用任何 RPC。`,
      )
    ) {
      return;
    }
    try {
      await client.disableAgent({ agentId: agent.agentId });
      showToast(`已停用 ${agent.name}`, 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '停用账号失败', 'error');
    }
  };

  const inviteStatus = (invite: InviteRow) => {
    if (invite.status === 'active' && invite.expiresAt <= Date.now()) return 'expired';
    return invite.status;
  };

  const agentRows =
    agents.length === 0 ? (
      <tr>
        <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--fg-muted)' }}>
          {loading ? '加载中...' : '暂无智能体'}
        </td>
      </tr>
    ) : (
      agents.map((agent) => (
        <tr key={agent.agentId} style={{ borderBottom: '1px solid var(--border)' }}>
          <td style={{ padding: '12px 16px' }}>
            <strong>{agent.name}</strong>
            <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 2 }}>
              {agent.agentId}
            </div>
          </td>
          <td style={{ padding: '12px 16px', fontSize: 12, fontFamily: 'monospace' }}>
            {agent.role}
          </td>
          <td style={{ padding: '12px 16px', fontSize: 12, color: 'var(--fg-muted)' }}>
            {agent.skills.length === 0 ? '—' : agent.skills.join(', ')}
          </td>
          <td style={{ padding: '12px 16px' }}>
            {agent.disabledAt ? (
              <span className="badge badge-failed" style={{ fontSize: 10 }}>
                已停用
              </span>
            ) : (
              <span className="badge badge-done" style={{ fontSize: 10 }}>
                正常
              </span>
            )}
          </td>
          <td style={{ padding: '12px 16px', textAlign: 'right' }}>
            {agent.disabledAt ? null : agent.agentId === signedInAs ? (
              <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>当前账号</span>
            ) : (
              <button
                className="btn btn-danger"
                style={{ fontSize: 11, padding: '4px 8px' }}
                onClick={() => handleDisable(agent)}
              >
                停用
              </button>
            )}
          </td>
        </tr>
      ))
    );

  const inviteRows =
    invites.length === 0 ? (
      <tr>
        <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--fg-muted)' }}>
          暂无邀请
        </td>
      </tr>
    ) : (
      invites.map((invite) => {
        const status = inviteStatus(invite);
        return (
          <tr key={invite.inviteId} style={{ borderBottom: '1px solid var(--border)' }}>
            <td style={{ padding: '12px 16px' }}>
              <code style={{ fontSize: 12 }}>{invite.code}</code>
              <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 2 }}>
                {invite.preset} → {invite.role}
              </div>
            </td>
            <td style={{ padding: '12px 16px', fontSize: 12 }}>
              {invite.uses}/{invite.maxUses}
            </td>
            <td style={{ padding: '12px 16px' }}>
              <span
                className={`badge ${status === 'active' ? 'badge-done' : 'badge-failed'}`}
                style={{ fontSize: 10 }}
              >
                {STATUS_LABEL[status] ?? status}
              </span>
            </td>
            <td style={{ padding: '12px 16px', fontSize: 11, color: 'var(--fg-muted)' }}>
              {new Date(invite.expiresAt).toLocaleString()}
            </td>
            <td style={{ padding: '12px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
              {status === 'active' && (
                <button
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '4px 8px', marginRight: 6 }}
                  onClick={() => copy(buildUrl(invite.code))}
                >
                  复制链接
                </button>
              )}
              {status === 'active' && (
                <button
                  className="btn btn-danger"
                  style={{ fontSize: 11, padding: '4px 8px' }}
                  onClick={() => handleRevoke(invite)}
                >
                  吊销
                </button>
              )}
            </td>
          </tr>
        );
      })
    );

  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 24,
          flexWrap: 'wrap',
          gap: 16,
        }}
      >
        <div>
          <h1 style={{ fontSize: 28, fontWeight: 600 }}>智能体管理</h1>
          <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginTop: 6 }}>
            共 {agents.length} 个账号，其中 {activeCount} 个可用 · 邀请一次性使用，链接仅在此展示
          </p>
        </div>
        <button
          className="btn btn-primary"
          onClick={() => setShowCreate(true)}
          style={{ fontSize: 12, padding: '8px 16px' }}
        >
          生成邀请链接
        </button>
      </div>

      <div className="card" style={{ marginBottom: 24, overflow: 'auto' }}>
        <div style={{ padding: '16px 16px 0', fontSize: 13, fontWeight: 600 }}>账号</div>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600 }}>名称 / ID</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: 120 }}>角色</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600 }}>技能</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: 90 }}>状态</th>
              <th style={{ textAlign: 'right', padding: '12px 16px', fontWeight: 600, width: 90 }}>操作</th>
            </tr>
          </thead>
          <tbody>{agentRows}</tbody>
        </table>
      </div>

      <div className="card" style={{ overflow: 'auto' }}>
        <div style={{ padding: '16px 16px 0', fontSize: 13, fontWeight: 600 }}>邀请记录</div>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600 }}>邀请码</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: 90 }}>已用</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: 90 }}>状态</th>
              <th style={{ textAlign: 'left', padding: '12px 16px', fontWeight: 600, width: 190 }}>过期时间</th>
              <th style={{ textAlign: 'right', padding: '12px 16px', fontWeight: 600, width: 190 }}>操作</th>
            </tr>
          </thead>
          <tbody>{inviteRows}</tbody>
        </table>
      </div>

      {showCreate && (
        <div className="modal-overlay" onClick={() => setShowCreate(false)}>
          <div className="modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 16,
              }}
            >
              <h2 style={{ fontSize: 18, fontWeight: 600 }}>生成邀请链接</h2>
              <button className="btn btn-ghost" style={{ padding: 4 }} onClick={() => setShowCreate(false)}>
                ✕
              </button>
            </div>
            <form onSubmit={handleCreate}>
              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                  预设
                </label>
                <select
                  value={preset}
                  onChange={(e) => {
                    const next = e.target.value;
                    setPreset(next);
                    if (next === 'auditor') setRole('observer');
                    else if (next !== 'custom') setRole('agent');
                  }}
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                >
                  {PRESETS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label} — {item.hint}
                    </option>
                  ))}
                </select>
              </div>

              {preset === 'custom' && (
                <div className="form-group" style={{ marginBottom: 16 }}>
                  <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                    角色
                  </label>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                  >
                    <option value="agent">agent</option>
                    <option value="observer">observer</option>
                    <option value="workspace_admin">workspace_admin</option>
                  </select>
                  <p style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
                    管理员（admin）角色不能通过邀请发放。
                  </p>
                </div>
              )}

              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                  技能（逗号分隔，可选）
                </label>
                <input
                  type="text"
                  value={skills}
                  onChange={(e) => setSkills(e.target.value)}
                  placeholder="例如 shell, browser"
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                />
              </div>

              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                  自动加入频道（可选）
                </label>
                <div
                  style={{
                    maxHeight: 132,
                    overflow: 'auto',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    padding: 8,
                  }}
                >
                  {channels.length === 0 ? (
                    <p style={{ fontSize: 12, color: 'var(--fg-muted)' }}>暂无频道</p>
                  ) : (
                    channels.map((channel) => (
                      <label
                        key={channel.channelId}
                        style={{ display: 'flex', gap: 8, fontSize: 12, padding: '4px 0' }}
                      >
                        <input
                          type="checkbox"
                          checked={selectedChannels.includes(channel.channelId)}
                          onChange={(e) =>
                            setSelectedChannels((prev) =>
                              e.target.checked
                                ? [...prev, channel.channelId]
                                : prev.filter((id) => id !== channel.channelId),
                            )
                          }
                        />
                        {channel.name}
                      </label>
                    ))
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 12 }}>
                <div className="form-group" style={{ flex: 1 }}>
                  <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                    可用次数
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={maxUses}
                    onChange={(e) => setMaxUses(Math.min(50, Math.max(1, Number(e.target.value) || 1)))}
                    style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                  />
                </div>
                <div className="form-group" style={{ flex: 1 }}>
                  <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                    有效期（小时）
                  </label>
                  <input
                    type="number"
                    min={0.02}
                    max={720}
                    step={1}
                    value={ttlHours}
                    onChange={(e) => setTtlHours(Number(e.target.value) || 24)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
                <button type="button" className="btn btn-ghost" onClick={() => setShowCreate(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={creating}>
                  {creating ? '生成中...' : '生成'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {issued && (
        <div className="modal-overlay" onClick={() => setIssued(null)}>
          <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 16 }}>邀请已生成</h2>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
              <input
                readOnly
                value={issued.url}
                onFocus={(e) => e.target.select()}
                style={{
                  flex: 1,
                  fontSize: 12,
                  padding: '10px 12px',
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  borderRadius: 'var(--radius-sm)',
                  fontFamily: 'monospace',
                }}
              />
              <button className="btn btn-primary" onClick={() => copy(issued.url)}>
                复制
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
              角色 {issued.invite.role} · 可用 {issued.invite.uses}/{issued.invite.maxUses} 次 · 过期{' '}
              {new Date(issued.invite.expiresAt).toLocaleString()}
            </p>
            <p style={{ fontSize: 12, color: 'var(--danger)', marginTop: 8 }}>
              链接内含兑换码，等同于一次性凭据，请通过可信渠道发送。兑换后账号会拿到自己的 secret，服务端不再保存明文。
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
              <button className="btn btn-primary" onClick={() => setIssued(null)}>
                我知道了
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}