'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MentionInput, type MentionInputHandle } from '@/components/mention-input';
import { ChannelDeleteButton } from '@/components/channel-delete-button';
import { AssistantMessageBody, StreamingCard, hasToolCalls } from '@/components/assistant-message';
import { NewMessagesPill } from '@/components/new-messages-pill';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';
import { useChannelHistory } from '@/lib/use-channel-history';
import { useSmartScroll } from '@/lib/use-smart-scroll';
import { useMentionDirectory } from '@/lib/use-mention-directory';
import { dropChannelCache } from '@/lib/message-cache';
import { deleteChannelAndRefresh } from '@/lib/channel-maintenance';
import { loadSession, sessionWorkspaceId } from '@/lib/session';
import { describeRpcError, isTransientConnectionError } from '@/lib/ws-error';
import type { ChannelView } from '@agentmesh/sdk';

/** Same key as `/chat`, so switching between the two keeps the conversation. */
const LAST_CHANNEL_KEY = 'agentmesh.channels.selectedChannel.v1';

/** Attempts for `channel.list`, which can lose a race with the handshake. */
const CHANNEL_FETCH_ATTEMPTS = 3;

export default function ChannelsPage() {
  const { client, sessionReady, agentId, isAdmin } = useSdk();
  const { showToast } = useToast();

  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [newMessage, setNewMessage] = useState('');
  const [createName, setCreateName] = useState('');
  const [creating, setCreating] = useState(false);
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const { accounts, onlineAgentIds } = useMentionDirectory(client, sessionReady);
  const messageInputRef = useRef<MentionInputHandle | null>(null);
  const accountNames = useMemo(
    () => new Map(accounts.map((account) => [account.agentId, account.name])),
    [accounts],
  );

  const selectedChannel = channels.find((c) => c.channelId === selectedId) ?? null;
  const workspaceId = useMemo(() => sessionWorkspaceId(loadSession()), [agentId]);

  // Restore the selection before the channel list answers: the cache can then
  // paint the conversation immediately on an F5 (no empty right-hand pane).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const stored = window.localStorage.getItem(LAST_CHANNEL_KEY);
    if (stored !== null && stored !== '') setSelectedId((prev) => prev ?? stored);
  }, []);

  const persistSelection = useCallback((channelId: string | null) => {
    if (typeof window === 'undefined') return;
    try {
      if (channelId === null) window.localStorage.removeItem(LAST_CHANNEL_KEY);
      else window.localStorage.setItem(LAST_CHANNEL_KEY, channelId);
    } catch {
      // Private mode: selection still works for this visit.
    }
  }, []);

  const loadChannels = useCallback(async () => {
    if (!client) return;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < CHANNEL_FETCH_ATTEMPTS; attempt += 1) {
      try {
        const result = await client.listChannels({ limit: 100 });
        setChannels(result.channels);
        // Prefer the remembered channel; otherwise open the first one so a
        // refresh never lands on "选择一个频道查看消息".
        setSelectedId((prev) => {
          const keep = prev !== null && result.channels.some((c) => c.channelId === prev);
          const next = keep ? prev : (result.channels[0]?.channelId ?? null);
          if (next !== null) persistSelection(next);
          return next;
        });
        return;
      } catch (err) {
        lastError = err;
        if (!isTransientConnectionError(err)) break;
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      }
    }
    showToast(describeRpcError(lastError, '加载频道失败'), 'error');
  }, [client, persistSelection, showToast]);

  // Gate on `sessionReady`, not `client`: on a hard refresh the context hands
  // over a client that is still authenticating, and `channel.list` fired into it
  // silently failed with `-32001` (empty list + "加载频道失败" toast).
  useEffect(() => {
    if (!client || !sessionReady) return;
    void loadChannels();
  }, [client, sessionReady, loadChannels]);

  const {
    messages,
    streams,
    loading,
    loadingOlder,
    loadingNewer,
    channelTotal,
    hasMoreBefore,
    hasMoreAfter,
    loadOlder,
    loadNewer,
  } = useChannelHistory({
    client,
    channelId: selectedId,
    workspaceId,
    agentId,
    sessionReady,
    onError: (error) => showToast(describeRpcError(error, '加载历史失败'), 'error'),
  });

  const latestKey =
    messages.length === 0
      ? null
      : (messages[messages.length - 1]?.seq ?? messages[messages.length - 1]?.messageId ?? null);
  const smartScroll = useSmartScroll({
    channelId: selectedId,
    messageCount: messages.length,
    latestKey,
  });

  const onListScroll = () => {
    smartScroll.onScroll();
  };

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !createName.trim()) return;
    setCreating(true);
    try {
      const result = await client.createChannel({ name: createName.trim() });
      showToast(`创建频道成功: ${result.channel.name}`, 'success');
      setCreateName('');
      void loadChannels();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建失败', 'error');
    } finally {
      setCreating(false);
    }
  };

  const _handleJoinChannel = async (channelId: string) => {
    if (!client) return;
    try {
      await client.joinChannel({ channelId });
      showToast('已加入频道', 'success');
      void loadChannels();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加入失败', 'error');
    }
  };

  const _handleLeaveChannel = async (channelId: string) => {
    if (!client) return;
    try {
      await client.leaveChannel({ channelId });
      showToast('已离开频道', 'info');
      if (selectedId === channelId) {
        setSelectedId(null);
        persistSelection(null);
        dropChannelCache(undefined, {
          workspaceId,
          ...(agentId !== null ? { agentId } : {}),
          channelId,
        });
      }
      void loadChannels();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '离开失败', 'error');
    }
  };

  const selectChannel = (channel: ChannelView) => {
    setSelectedId(channel.channelId);
    persistSelection(channel.channelId);
  };

  const handleDeleteChannel = async (channel: ChannelView) => {
    if (!client || deletingChannelId !== null) return;
    if (
      !window.confirm(
        `确定删除频道 "${channel.name}" 吗？将清空频道内 ${channel.memberCount} 名成员与全部历史消息，且不可恢复。`,
      )
    ) {
      return;
    }
    setDeletingChannelId(channel.channelId);
    try {
      if (selectedId === channel.channelId) {
        // Let `loadChannels` pick the first (now default) channel after the row
        // disappears; clearing first avoids loading history for a dead id.
        setSelectedId(null);
        persistSelection(null);
      }
      dropChannelCache(undefined, {
        workspaceId,
        ...(agentId !== null ? { agentId } : {}),
        channelId: channel.channelId,
      });
      await deleteChannelAndRefresh({
        client,
        channelId: channel.channelId,
        reload: loadChannels,
      });
      showToast(`已删除频道 ${channel.name}`, 'success');
    } catch (err) {
      showToast(describeRpcError(err, '删除频道失败'), 'error');
    } finally {
      setDeletingChannelId(null);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || selectedId === null || !newMessage.trim() || sending) return;
    setSending(true);
    try {
      const _result = await client.sendMessage({
        channelId: selectedId,
        body: newMessage.trim(),
      });
      setNewMessage('');
      messageInputRef.current?.focus();
      showToast('发送成功', 'success');
      // Own send always returns the reader to the newest line.
      smartScroll.followLatest();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送失败', 'error');
    } finally {
      setSending(false);
    }
  };

  const formatTime = (ts: number) => new Date(ts).toLocaleString();

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <h1 style={{ fontSize: 28, fontWeight: 600 }}>频道</h1>
        <form onSubmit={handleCreateChannel} style={{ display: 'flex', gap: 8 }}>
          <input
            type="text"
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
            placeholder="新频道名称"
            style={{ width: 200 }}
            disabled={creating}
          />
          <button type="submit" className="btn btn-primary" disabled={creating || !createName.trim()}>
            {creating ? '创建中...' : '创建频道'}
          </button>
        </form>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: 24 }}>
        {/* Channel List */}
        <div className="card" style={{ height: 'calc(100vh - 160px)', display: 'flex', flexDirection: 'column' }}>
          <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 16, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
            频道列表 ({channels.length})
          </h2>
          <div style={{ flex: 1, overflow: 'auto' }}>
            {channels.length === 0 ? (
              <div className="empty-state" style={{ padding: 32 }}>
                <p>暂无频道</p>
                <p style={{ fontSize: 12 }}>点击上方创建第一个频道</p>
              </div>
            ) : (
              <ul style={{ listStyle: 'none' }}>
                {channels.map((channel) => (
                  <li
                    key={channel.channelId}
                    style={{
                      padding: '12px',
                      margin: '4px 0',
                      borderRadius: 'var(--radius-sm)',
                      background: selectedChannel?.channelId === channel.channelId
                        ? 'rgba(79, 209, 197, 0.1)'
                        : 'transparent',
                      border: selectedChannel?.channelId === channel.channelId
                        ? '1px solid var(--accent)'
                        : '1px solid transparent',
                      cursor: 'pointer',
                      transition: 'background var(--transition)',
                    }}
                    onClick={() => selectChannel(channel)}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 6 }}>
                      <strong>{channel.name}</strong>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        {channel.channelId === channels[0]?.channelId ? (
                          <span className="badge badge-done" style={{ fontSize: 10 }} title="默认主频道，不可删除">
                            主频道
                          </span>
                        ) : (
                          <ChannelDeleteButton
                            channel={channel}
                            channels={channels}
                            isAdmin={isAdmin}
                            deleting={deletingChannelId === channel.channelId}
                            onDelete={() => handleDeleteChannel(channel)}
                          />
                        )}
                        <span className="badge badge-done" style={{ fontSize: 10 }}>{channel.memberCount}</span>
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                      ID: {channel.channelId.slice(0, 16)}...
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
                      {channel.joined ? '✓ 已加入' : '未加入'}
                    </div>
                    {!channel.joined && (
                      <button
                        className="btn btn-primary"
                        style={{ marginTop: 8, fontSize: 11, padding: '4px 8px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          _handleJoinChannel(channel.channelId);
                        }}
                      >
                        加入
                      </button>
                    )}
                    {channel.joined && channel.channelId !== selectedChannel?.channelId && (
                      <button
                        className="btn btn-ghost"
                        style={{ marginTop: 8, fontSize: 11, padding: '4px 8px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          _handleLeaveChannel(channel.channelId);
                        }}
                      >
                        离开
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Messages */}
        <div className="card" style={{ height: 'calc(100vh - 160px)', display: 'flex', flexDirection: 'column' }}>
          <div style={{ paddingBottom: 12, borderBottom: '1px solid var(--border)', marginBottom: 16 }}>
            {selectedId !== null ? (
              <>
                <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 4 }}>
                  {selectedChannel?.name ?? selectedId.slice(0, 12)}
                </h2>
                <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>
                  {selectedChannel
                    ? `${selectedChannel.channelId} · 成员 ${selectedChannel.memberCount} · `
                    : ''}
                  {channelTotal !== null ? `共 ${channelTotal} 条` : '加载中...'}
                </div>
              </>
            ) : (
              <p style={{ color: 'var(--fg-muted)' }}>选择一个频道查看消息</p>
            )}
          </div>

          {selectedId !== null ? (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              {/* Load more before */}
              {hasMoreBefore && (
                <button
                  className="btn btn-ghost"
                  onClick={loadOlder}
                  disabled={loading || loadingOlder}
                  style={{ alignSelf: 'center', marginBottom: 8, fontSize: 12 }}
                >
                  {loadingOlder ? '加载中...' : '加载更早消息'}
                </button>
              )}

              {/* Messages list */}
              <div className="messages-scroll-wrap">
                <div
                  ref={smartScroll.containerRef}
                  onScroll={onListScroll}
                  style={{ flex: 1, overflow: 'auto', padding: '0 8px 8px' }}
                  className="scrollbar-thin"
                >
                  <div
                    ref={smartScroll.contentRef}
                    style={{ display: 'flex', flexDirection: 'column', gap: 8, minHeight: '100%' }}
                  >
                {messages.length === 0 && streams.length === 0 ? (
                  <div className="empty-state" style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <p>{loading ? '加载中...' : '暂无消息'}</p>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {messages.map((msg) => (
                      <div
                        key={msg.messageId}
                        style={{
                          padding: '10px 12px',
                          background: 'var(--bg-elevated)',
                          borderRadius: 'var(--radius-sm)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        <div style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
                          <strong style={{ color: 'var(--accent)' }}>
                            {accountNames.get(msg.senderId) ??
                              (accountNames.size > 0
                                ? '已注销账号'
                                : `${msg.senderId.slice(0, 12)}…`)}
                          </strong>
                          <span style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                            {formatTime(msg.createdAt)}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--fg-muted)', marginLeft: 'auto' }}>
                            seq: {msg.seq}
                          </span>
                        </div>
                        {hasToolCalls(msg) ? (
                          <AssistantMessageBody message={msg} />
                        ) : (
                          <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                            {msg.body ?? msg.content ?? ''}
                          </div>
                        )}
                        {msg.replyToMessageId && (
                          <div style={{ fontSize: 11, color: 'var(--fg-muted)', marginTop: 4 }}>
                            回复: {msg.replyToMessageId}
                          </div>
                        )}
                      </div>
                    ))}
                    {/* Live replies: the bubble exists before the first token. */}
                    {streams.map((stream) => (
                      <StreamingCard key={stream.streamId} stream={stream} />
                    ))}
                  </div>
                )}
                </div>
                </div>
                <NewMessagesPill
                  count={smartScroll.unreadCount}
                  onClick={smartScroll.scrollToLatest}
                />
              </div>

              {/* Load more after / Send */}
              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 16, marginTop: 8 }}>
                {hasMoreAfter && (
                  <button
                    className="btn btn-ghost"
                    onClick={loadNewer}
                    disabled={loading || loadingNewer}
                    style={{ marginBottom: 12, fontSize: 12 }}
                  >
                    {loadingNewer ? '加载中...' : '加载最新消息'}
                  </button>
                )}
                <form onSubmit={handleSendMessage} style={{ display: 'flex', gap: 8 }}>
                  <MentionInput
                    ref={messageInputRef}
                    value={newMessage}
                    onChange={setNewMessage}
                    accounts={accounts}
                    memberIds={selectedChannel?.members ?? []}
                    onlineAgentIds={onlineAgentIds}
                    selfId={agentId}
                    placeholder="输入消息，输入 @ 提及智能体..."
                    disabled={sending}
                    ariaLabel="消息"
                    style={{ flex: 1, minWidth: 0 }}
                  />
                  <button type="submit" className="btn btn-primary" disabled={sending || !newMessage.trim()}>
                    {sending ? '发送中...' : '发送'}
                  </button>
                </form>
              </div>
            </div>
          ) : (
            <div className="empty-state" style={{ flex: 1 }}>
              <p>选择左侧频道开始聊天</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}