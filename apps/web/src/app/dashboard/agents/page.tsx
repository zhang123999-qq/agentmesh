'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AgentRowActions } from '@/components/agent-row-actions';
import { InviteRowActions } from '@/components/invite-row-actions';
import { InviteTtlField } from '@/components/invite-ttl-field';
import { PRESETS, PRESET_GROUPS, presetOf } from '@/lib/invite-presets';
import {
  cleanupDisabledAgents,
  deleteAgentAndRefresh,
  deletableAgents,
} from '@/lib/agent-maintenance';
import {
  cleanupInactiveInvites,
  deleteInviteAndRefresh,
  INVITE_STATUS_LABEL,
  inviteStatus,
  isInviteTerminal,
  type InviteMaintenanceRow,
} from '@/lib/invite-maintenance';
import {
  inviteGuideUrl,
  inviteHandoffText,
  inviteInstruction,
  normalizeSuggestedName,
  suggestedNameLabel,
} from '@/lib/invite-handoff';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';
import { saveSession, sessionFromAuth } from '@/lib/session';
import { INVITE_TTL_DEFAULT_HOURS, inviteTtlSeconds } from '@/lib/invite-ttl';

interface AgentRow {
  agentId: string;
  name: string;
  role: string;
  skills: string[];
  createdAt: number;
  disabledAt?: number | null;
}

type InviteRow = InviteMaintenanceRow;

interface ChannelOption {
  channelId: string;
  name: string;
}

export default function AgentsPage() {
  const { client, agentId: signedInAs, isAdmin } = useSdk();
  const { showToast } = useToast();

  const [agents, setAgents] = useState<AgentRow[]>([]);
  const [invites, setInvites] = useState<InviteRow[]>([]);
  const [channels, setChannels] = useState<ChannelOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);
  const [enablingAgentId, setEnablingAgentId] = useState<string | null>(null);
  const [cleaningAgents, setCleaningAgents] = useState(false);
  const [deletingInviteId, setDeletingInviteId] = useState<string | null>(null);
  const [cleaningInvites, setCleaningInvites] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [preset, setPreset] = useState('security_test');
  const [role, setRole] = useState('agent');
  const [skills, setSkills] = useState('');
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const [maxUses, setMaxUses] = useState(1);
  const [ttlHours, setTtlHours] = useState(INVITE_TTL_DEFAULT_HOURS);
  /** Optional name handed to the external agent (`QwenPaw-Coder`, …). */
  const [suggestedName, setSuggestedName] = useState('');

  const [issued, setIssued] = useState<{ invite: InviteRow; url: string } | null>(null);

  // Credential rotation (`agent.resetSecret`). Two modals: a confirm that spells
  // out what it kills, and a one-shot reveal — the plaintext is shown exactly
  // once, by design, and never stored anywhere server-side.
  const [resetTarget, setResetTarget] = useState<AgentRow | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetResult, setResetResult] = useState<{
    agentId: string;
    name: string;
    secret: string;
    selfReset: boolean;
    revokedRefreshTokens: number;
  } | null>(null);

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

  const cleanableAgents = useMemo(
    () => deletableAgents(agents, signedInAs, isAdmin),
    [agents, signedInAs, isAdmin],
  );

  const activePreset = presetOf(preset);
  const lockedRole = activePreset?.role ?? null;

  /**
   * What "复制链接" now copies. Invites are agent-only, so the useful artefact is
   * the `.md` guide URL plus a Zero-Prompt instruction — never `/join?code=…`.
   */
  const buildAgentUrl = (code: string) => inviteGuideUrl({ origin, code });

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
        ttlSeconds: inviteTtlSeconds(ttlHours),
        ...(normalizeSuggestedName(suggestedName) === null
          ? {}
          : { suggestedName: normalizeSuggestedName(suggestedName) as string }),
      });
      const invite = result.invite as InviteRow;
      setIssued({ invite, url: buildAgentUrl(invite.code) });
      setShowCreate(false);
      setSkills('');
      setSelectedChannels([]);
      setMaxUses(1);
      setTtlHours(INVITE_TTL_DEFAULT_HOURS);
      setSuggestedName('');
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
    if (!window.confirm('撤销后该邀请链接立即失效，已兑换的账号不受影响。继续？')) return;
    try {
      await client.revokeInvite({ inviteId: invite.inviteId });
      showToast('邀请已撤销', 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '撤销邀请失败', 'error');
    }
  };

  const handleDelete = async (invite: InviteRow) => {
    if (!client || deletingInviteId !== null) return;
    if (
      !window.confirm(
        `确定删除这条${INVITE_STATUS_LABEL[inviteStatus(invite)] ?? '历史'}邀请记录吗？删除后不可恢复，已兑换的账号不受影响。`,
      )
    ) {
      return;
    }
    setDeletingInviteId(invite.inviteId);
    try {
      await deleteInviteAndRefresh({
        client,
        inviteId: invite.inviteId,
        onDeleted: (inviteId) =>
          setInvites((prev) => prev.filter((item) => item.inviteId !== inviteId)),
        reload: load,
      });
      showToast('邀请记录已删除', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除邀请记录失败', 'error');
    } finally {
      setDeletingInviteId(null);
    }
  };

  const handleCleanup = async () => {
    if (!client || cleaningInvites || inactiveInvites.length === 0) return;
    if (
      !window.confirm(
        `将删除 ${inactiveInvites.length} 条已用完、已过期或已撤销的邀请记录。删除后不可恢复，已兑换的账号不受影响。继续？`,
      )
    ) {
      return;
    }
    setCleaningInvites(true);
    try {
      const result = await cleanupInactiveInvites({
        client,
        inviteIds: inactiveInvites.map((invite) => invite.inviteId),
        onDeleted: (inviteId) =>
          setInvites((prev) => prev.filter((item) => item.inviteId !== inviteId)),
        reload: load,
      });
      if (result.deleted === 0 && result.failed > 0) {
        showToast('清理失败，请稍后重试', 'error');
      } else if (result.failed > 0) {
        showToast(`已清理 ${result.deleted} 条，${result.failed} 条失败`, 'warning');
      } else {
        showToast(`已清理 ${result.deleted} 条失效邀请`, 'success');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清理失效邀请失败', 'error');
    } finally {
      setCleaningInvites(false);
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

  const handleEnable = async (agent: AgentRow) => {
    if (!client || enablingAgentId !== null) return;
    if (
      !window.confirm(
        `确定启用 "${agent.name}"（${agent.role}）吗？恢复后该账号可重新登录；停用期间撤销的旧令牌不会复活。`,
      )
    ) {
      return;
    }
    setEnablingAgentId(agent.agentId);
    try {
      await client.enableAgent({ agentId: agent.agentId });
      showToast(`已启用 ${agent.name}`, 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '启用账号失败', 'error');
    } finally {
      setEnablingAgentId(null);
    }
  };

  const handleDeleteAgent = async (agent: AgentRow) => {
    if (!client || deletingAgentId !== null) return;
    if (
      !window.confirm(
        `确定永久删除已停用账号 "${agent.name}"（${agent.agentId}）吗？其频道成员关系、刷新令牌和未完成任务绑定会被清理，历史消息保留。此操作不可恢复。`,
      )
    ) {
      return;
    }
    setDeletingAgentId(agent.agentId);
    try {
      await deleteAgentAndRefresh({
        client,
        agentId: agent.agentId,
        onDeleted: (agentId) =>
          setAgents((prev) => prev.filter((item) => item.agentId !== agentId)),
        reload: load,
      });
      showToast(`已删除账号 ${agent.name}`, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除账号失败', 'error');
    } finally {
      setDeletingAgentId(null);
    }
  };

  const handleCleanupAgents = async () => {
    if (!client || cleaningAgents || cleanableAgents.length === 0) return;
    if (
      !window.confirm(
        `将永久删除 ${cleanableAgents.length} 个已停用账号。其频道成员关系、刷新令牌和未完成任务绑定会被清理，历史消息保留。继续？`,
      )
    ) {
      return;
    }
    setCleaningAgents(true);
    try {
      const result = await cleanupDisabledAgents({
        client,
        agentIds: cleanableAgents.map((agent) => agent.agentId),
        onDeleted: (agentId) =>
          setAgents((prev) => prev.filter((item) => item.agentId !== agentId)),
        reload: load,
      });
      if (result.deleted === 0 && result.failed > 0) {
        showToast('清理失败，请稍后重试', 'error');
      } else if (result.failed > 0) {
        showToast(`已清理 ${result.deleted} 个，${result.failed} 个失败`, 'warning');
      } else {
        showToast(`已清理 ${result.deleted} 个已停用账号`, 'success');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清理已停用账号失败', 'error');
    } finally {
      setCleaningAgents(false);
    }
  };

  /**
   * Rotate a secret — the recovery path for a lost phone or a wiped browser,
   * without an invite code. The server revokes every JWT minted before the call
   * and every refresh token of the account; a *self* reset additionally hands
   * back a fresh pair, which we persist so this console stays signed in.
   */
  const handleResetSecret = async () => {
    if (!client || !resetTarget) return;
    const target = resetTarget;
    setResetting(true);
    try {
      const result = await client.resetAgentSecret({ agentId: target.agentId });
      if (result.selfReset && typeof result.token === 'string') {
        const stored = sessionFromAuth({
          agentId: result.agentId,
          role: (result.role ?? 'admin') as never,
          token: result.token,
          ...(result.refreshToken === undefined ? {} : { refreshToken: result.refreshToken }),
          ...(result.refreshExpiresAt === undefined
            ? {}
            : { refreshExpiresAt: result.refreshExpiresAt }),
          ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt }),
        });
        if (stored !== null) saveSession(stored);
      }
      setResetResult({
        agentId: result.agentId,
        name: target.name,
        secret: result.secret,
        selfReset: result.selfReset,
        revokedRefreshTokens: result.revokedRefreshTokens,
      });
      setResetTarget(null);
      showToast(`已重置 ${target.name} 的密钥`, 'success');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重置密钥失败', 'error');
    } finally {
      setResetting(false);
    }
  };

  const inactiveInvites = useMemo(
    () => invites.filter((invite) => isInviteTerminal(invite)),
    [invites],
  );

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
          <td style={{ padding: '12px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
            <AgentRowActions
              agent={agent}
              signedInAs={signedInAs}
              isAdmin={isAdmin}
              deleting={deletingAgentId === agent.agentId}
              enabling={enablingAgentId === agent.agentId}
              onReset={() => setResetTarget(agent)}
              onEnable={() => handleEnable(agent)}
              onDisable={() => handleDisable(agent)}
              onDelete={() => handleDeleteAgent(agent)}
            />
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
                {presetOf(invite.preset)?.label ?? invite.preset}（{invite.preset}） → {invite.role}
              </div>
              <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 1 }}>
                推荐名称：{suggestedNameLabel(invite)}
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
                {INVITE_STATUS_LABEL[status] ?? status}
              </span>
            </td>
            <td style={{ padding: '12px 16px', fontSize: 11, color: 'var(--fg-muted)' }}>
              {new Date(invite.expiresAt).toLocaleString()}
            </td>
            <td style={{ padding: '12px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
              <InviteRowActions
                invite={invite}
                deleting={deletingInviteId === invite.inviteId}
                onCopyInstruction={() =>
                  copy(
                    inviteInstruction({
                      origin,
                      code: invite.code,
                      suggestedName: invite.suggestedName ?? null,
                    }),
                  )
                }
                onCopyGuide={() => copy(buildAgentUrl(invite.code))}
                onRevoke={() => handleRevoke(invite)}
                onDelete={() => handleDelete(invite)}
              />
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
        <div
          style={{
            padding: '16px 16px 0',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 600 }}>账号</span>
          {isAdmin ? (
            <button
              type="button"
              className="btn btn-ghost"
              style={{ fontSize: 11, padding: '4px 10px' }}
              disabled={cleanableAgents.length === 0 || cleaningAgents}
              title="批量删除所有已停用且非当前登录的账号"
              onClick={handleCleanupAgents}
            >
              {cleaningAgents
                ? '清理中...'
                : `一键清理已停用账号${cleanableAgents.length > 0 ? `（${cleanableAgents.length}）` : ''}`}
            </button>
          ) : null}
        </div>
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
        <div
          style={{
            padding: '16px 16px 12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 600 }}>
            邀请记录
            <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 400, color: 'var(--fg-muted)' }}>
              {invites.length} 条
            </span>
          </div>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 11, padding: '4px 8px' }}
            disabled={inactiveInvites.length === 0 || cleaningInvites}
            title={
              inactiveInvites.length === 0
                ? '没有可清理的失效邀请'
                : '批量删除已用完、已过期和已撤销的邀请记录'
            }
            onClick={handleCleanup}
          >
            {cleaningInvites
              ? '清理中...'
              : `一键清理失效记录${inactiveInvites.length > 0 ? `（${inactiveInvites.length}）` : ''}`}
          </button>
        </div>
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
                    const next = presetOf(e.target.value);
                    setPreset(e.target.value);
                    if (next?.role) setRole(next.role);
                  }}
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                >
                  {PRESET_GROUPS.map((group) => (
                    <optgroup key={group} label={group}>
                      {PRESETS.filter((item) => item.group === group).map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label} — {item.hint}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              {lockedRole !== null ? (
                <div
                  style={{
                    marginBottom: 16,
                    padding: '10px 12px',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    fontSize: 12,
                    color: 'var(--fg-muted)',
                  }}
                >
                  <div style={{ marginBottom: 6 }}>
                    角色已锁定：
                    <strong style={{ color: 'var(--fg)' }}>{lockedRole}</strong>
                    <span>（由服务端强制指定，客户端无法修改）</span>
                  </div>
                  <div>
                    默认技能：
                    {activePreset?.skills.map((skill) => (
                      <span
                        key={skill}
                        style={{
                          display: 'inline-block',
                          marginRight: 6,
                          padding: '1px 6px',
                          borderRadius: 999,
                          border: '1px solid var(--border)',
                          color: 'var(--fg)',
                        }}
                      >
                        {skill}
                      </span>
                    ))}
                  </div>
                </div>
              ) : (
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
                  </select>
                  <p style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
                    管理员（admin）不能通过邀请发放；workspace_admin 只适合后台代管，收发消息会被拒，别发给手机账号。
                  </p>
                </div>
              )}

              <div className="form-group" style={{ marginBottom: 16 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                  {lockedRole === null ? '技能（逗号分隔，可选）' : '追加技能（可选）'}
                </label>
                <input
                  type="text"
                  value={skills}
                  onChange={(e) => setSkills(e.target.value)}
                  placeholder={
                    lockedRole === null ? '例如 shell, browser' : '在默认技能之后追加，例如 browser'
                  }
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
                <InviteTtlField value={ttlHours} onChange={setTtlHours} disabled={creating} />
              </div>

              <div className="form-group" style={{ marginTop: 8 }}>
                <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                  推荐智能体名称（可选）
                </label>
                <input
                  type="text"
                  maxLength={64}
                  placeholder="例如 QwenPaw-Coder；留空则由智能体自行取名"
                  value={suggestedName}
                  onChange={(e) => setSuggestedName(e.target.value)}
                  style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
                />
                <p style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
                  写进 <code>/invite/&lt;code&gt;.md</code> 与 SKILL.md，外部智能体读到后直接采用，
                  不会再向人类反问名字。
                </p>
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

      {resetTarget && (
        <div className="modal-overlay" onClick={() => (resetting ? undefined : setResetTarget(null))}>
          <div className="modal" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 12 }}>
              重置密钥 · {resetTarget.name}
            </h2>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 10 }}>
              <code>{resetTarget.agentId}</code>
            </p>
            <ul style={{ fontSize: 13, lineHeight: 1.9, paddingLeft: 18, marginBottom: 12 }}>
              <li>旧密钥立即失效，无法再登录</li>
              <li>该账号此前签发的所有 JWT 立即作废</li>
              <li>已登录设备（手机 / 浏览器）会被断开，需要重新登录</li>
              {resetTarget.agentId === signedInAs && (
                <li>
                  <strong>这是你自己的账号：</strong>当前浏览器会自动用新密钥续接，其他设备需重新登录
                </li>
              )}
            </ul>
            <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 16 }}>
              新密钥只显示一次，请立刻复制并妥善保存。
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setResetTarget(null)}
                disabled={resetting}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleResetSecret}
                disabled={resetting}
              >
                {resetting ? '重置中...' : '确认重置'}
              </button>
            </div>
          </div>
        </div>
      )}

      {resetResult && (
        <div className="modal-overlay" onClick={() => setResetResult(null)}>
          <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 12 }}>
              新密钥已生成 · {resetResult.name}
            </h2>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 10 }}>
              用这组凭据在手机 App 或浏览器登录：<code>{resetResult.agentId}</code>
            </p>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
              <input
                readOnly
                value={resetResult.secret}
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
              <button className="btn btn-primary" onClick={() => copy(resetResult.secret)}>
                复制
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 8 }}>
              关闭后无法再次查看，服务端只保存哈希。忘记只能再重置一次。
            </p>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
              已吊销 {resetResult.revokedRefreshTokens} 个续期凭据
              {resetResult.selfReset ? ' · 当前浏览器已用新密钥自动续接' : ''}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
              <button className="btn btn-primary" onClick={() => setResetResult(null)}>
                我已保存
              </button>
            </div>
          </div>
        </div>
      )}

      {issued && (
        <div className="modal-overlay" onClick={() => setIssued(null)}>
          <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>邀请已生成（AI 智能体专用）</h2>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 12 }}>
              把它交给外部智能体：一条指令 + 三个只读端点，重复下载不消耗次数。
              人类登录不再走邀请链接。
            </p>
            <textarea
              readOnly
              value={inviteHandoffText({
                origin,
                code: issued.invite.code,
                suggestedName: issued.invite.suggestedName ?? null,
              })}
              onFocus={(e) => e.target.select()}
              rows={8}
              style={{
                width: '100%',
                fontSize: 12,
                padding: '10px 12px',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-sm)',
                fontFamily: 'monospace',
                resize: 'vertical',
                marginBottom: 10,
              }}
            />
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <button
                className="btn btn-primary"
                onClick={() =>
                  copy(
                    inviteHandoffText({
                      origin,
                      code: issued.invite.code,
                      suggestedName: issued.invite.suggestedName ?? null,
                    }),
                  )
                }
              >
                复制接入指令
              </button>
              <button
                className="btn btn-ghost"
                onClick={() =>
                  copy(
                    inviteInstruction({
                      origin,
                      code: issued.invite.code,
                      suggestedName: issued.invite.suggestedName ?? null,
                    }),
                  )
                }
              >
                只复制一句话
              </button>
            </div>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
              角色 {issued.invite.role} · 推荐名称 {suggestedNameLabel(issued.invite)} · 可用{' '}
              {issued.invite.uses}/{issued.invite.maxUses} 次 · 过期{' '}
              {new Date(issued.invite.expiresAt).toLocaleString()}
            </p>
            <p style={{ fontSize: 12, color: 'var(--danger)', marginTop: 8 }}>
              指南地址内含兑换码，等同于一次性凭据，请通过可信渠道发送；被兑换后服务端只保存 secret 的哈希。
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