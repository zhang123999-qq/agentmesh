'use client';

/**
 * Mobile chat surface — the only screen the APK exposes.
 *
 * Scope on purpose: pick a channel, read history, send a message, and @ an
 * agent from a picker so the mention text is exact instead of hand-typed.
 * Channel creation, tasks, events and tenants stay in the browser console.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSdk } from '@/lib/sdk-provider';
import { useToast } from '@/lib/toast';
import { markSeqSeen } from '@/lib/seq-registry';
import { isNativeShell } from '@/lib/native';
import { BAKED_AGENT_ID, BAKED_SECRET, hasBakedLogin } from '@/lib/baked-login';
import { resolveWsUrl } from '@/lib/ws-url';
import { saveSession } from '@/lib/session';
import type { AccountView, ChannelView, MessageView } from '@agentmesh/sdk';

const LAST_CHANNEL_KEY = 'agentmesh.chatChannel.v1';

export default function ChatPage() {
  const router = useRouter();
  const { client, status, agentId, authRestoring, connect, markAuthenticated, disconnect } = useSdk();
  const { showToast } = useToast();

  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [agents, setAgents] = useState<AccountView[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [agentFilter, setAgentFilter] = useState('');

  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeChannel = channels.find((c) => c.channelId === activeId) ?? null;

  const nameOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents) map.set(agent.agentId, agent.name);
    return (id: string) => map.get(id) ?? (id.length > 12 ? `${id.slice(0, 12)}…` : id);
  }, [agents]);

  // ---- data loading -------------------------------------------------------

  // Baked-in login (test builds only): the packaged app signs in with the
  // credentials compiled in, so the phone opens straight onto the conversation.
  // Guarded by isNativeShell() — a browser build must never auto-login, and the
  // attempt is one-shot so a wrong credential does not hammer the server.
  const autoLoginTried = useRef(false);
  useEffect(() => {
    if (autoLoginTried.current) return;
    if (authRestoring || agentId !== null) return;
    if (!hasBakedLogin() || !isNativeShell()) return;
    autoLoginTried.current = true;
    void (async () => {
      try {
        const active = await connect(resolveWsUrl());
        const result = await active.authenticate({ agentId: BAKED_AGENT_ID, secret: BAKED_SECRET });
        markAuthenticated(result.agentId, result.role);
        if (result.token !== undefined) {
          saveSession({ token: result.token, agentId: result.agentId, role: result.role });
        }
      } catch (err) {
        showToast(err instanceof Error ? `自动登录失败：${err.message}` : '自动登录失败，请手动登录', 'error');
      }
    })();
  }, [authRestoring, agentId, connect, markAuthenticated, showToast]);

  useEffect(() => {
    if (!client || !agentId) return;
    let cancelled = false;
    void (async () => {
      try {
        const [channelResult, accountResult] = await Promise.all([
          client.listChannels({ limit: 100 }),
          client.listAccounts({ limit: 200 }),
        ]);
        if (cancelled) return;
        setChannels(channelResult.channels);
        setAgents(accountResult.accounts);
        const stored = typeof window === 'undefined' ? null : window.localStorage.getItem(LAST_CHANNEL_KEY);
        const preferred =
          channelResult.channels.find((c) => c.channelId === stored) ?? channelResult.channels[0];
        if (preferred) setActiveId(preferred.channelId);
      } catch (err) {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : '加载频道失败', 'error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, agentId, showToast]);

  // History + live messages for the selected channel.
  useEffect(() => {
    if (!client || activeId === null) return;
    let cancelled = false;
    setMessages([]);
    setLoading(true);

    const unsub = client.on('message.new', (payload: MessageView) => {
      if (payload.channelId !== activeId) return;
      const seq = payload.seq ?? 0;
      if (!markSeqSeen(seq)) return;
      setMessages((prev) => {
        if (prev.some((m) => (m.seq ?? 0) === seq)) return prev;
        return [...prev, payload].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      });
    });

    void (async () => {
      try {
        const result = await client.history({ channelId: activeId, limit: 50 });
        if (cancelled) return;
        const fresh = result.messages.filter((m) => markSeqSeen(m.seq ?? 0));
        setMessages((prev) => {
          const merged = new Map([...prev, ...fresh].map((m) => [m.seq ?? 0, m]));
          return Array.from(merged.values()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        });
        window.localStorage.setItem(LAST_CHANNEL_KEY, activeId);
      } catch (err) {
        if (!cancelled) {
          showToast(err instanceof Error ? err.message : '加载历史失败', 'error');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      unsub();
    };
  }, [client, activeId, showToast]);

  // Keep the last message in view.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  // ---- actions -----------------------------------------------------------

  const send = useCallback(async () => {
    const body = draft.trim();
    if (!client || activeId === null || body === '' || sending) return;
    setSending(true);
    try {
      await client.sendMessage({ channelId: activeId, body });
      setDraft('');
      inputRef.current?.focus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送失败', 'error');
    } finally {
      setSending(false);
    }
  }, [client, activeId, draft, sending, showToast]);

  const mention = (agent: AccountView) => {
    const token = `@${agent.name} `;
    setDraft((prev) => (prev.endsWith(' ') || prev === '' ? `${prev}${token}` : `${prev} ${token}`));
    setPickerOpen(false);
    setAgentFilter('');
    inputRef.current?.focus();
  };

  const logout = () => {
    disconnect();
    router.replace('/login');
  };

  const filteredAgents = agents.filter((a) => {
    const q = agentFilter.trim().toLowerCase();
    if (q === '') return true;
    return a.name.toLowerCase().includes(q) || a.agentId.toLowerCase().includes(q);
  });

  // ---- render ------------------------------------------------------------

  if (authRestoring) {
    return <div style={{ padding: 48, textAlign: 'center' }}>正在恢复登录…</div>;
  }

  if (!agentId) {
    return (
      <div style={{ padding: 48, textAlign: 'center' }}>
        <p style={{ marginBottom: 16 }}>请先登录</p>
        <Link href="/login" className="btn btn-primary">
          去登录
        </Link>
      </div>
    );
  }

  return (
    <div className="chat-shell">
      <header className="chat-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span className={`badge ${status === 'connected' ? 'badge-done' : 'badge-failed'}`}>
            {status}
          </span>
          <strong style={{ fontSize: 15 }}>对话</strong>
        </div>
        <button type="button" className="btn btn-ghost" onClick={logout} style={{ padding: '6px 10px' }}>
          登出
        </button>
      </header>

      <div className="chat-channels">
        {channels.length === 0 ? (
          <span style={{ color: 'var(--fg-muted)', fontSize: 13 }}>
            还没有频道，请先在浏览器后台创建并加入
          </span>
        ) : (
          channels.map((channel) => (
            <button
              type="button"
              key={channel.channelId}
              className={`chat-chip ${channel.channelId === activeId ? 'chat-chip-active' : ''}`}
              onClick={() => setActiveId(channel.channelId)}
            >
              {channel.name}
            </button>
          ))
        )}
      </div>

      <div className="chat-messages" ref={listRef}>
        {loading && messages.length === 0 ? (
          <p style={{ color: 'var(--fg-muted)', textAlign: 'center', padding: 24 }}>加载中…</p>
        ) : messages.length === 0 ? (
          <p style={{ color: 'var(--fg-muted)', textAlign: 'center', padding: 24 }}>
            {activeChannel ? '这个频道还没有消息，说句话试试' : '先选一个频道'}
          </p>
        ) : (
          messages.map((message) => {
            const mine = message.senderId === agentId;
            const body = message.body ?? message.content ?? '';
            return (
              <div key={`${message.seq ?? message.messageId}`} className={`chat-row ${mine ? 'chat-row-mine' : ''}`}>
                {!mine && <span className="chat-sender">{nameOf(message.senderId)}</span>}
                <div className={`chat-bubble ${mine ? 'chat-bubble-mine' : ''}`}>
                  <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{body}</span>
                  <time className="chat-time">
                    {new Date(message.createdAt).toLocaleTimeString('zh-CN', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                </div>
              </div>
            );
          })
        )}
      </div>

      {pickerOpen && (
        <div className="chat-picker">
          <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
            <input
              autoFocus
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              placeholder="搜索智能体"
            />
            <button type="button" className="btn btn-ghost" onClick={() => setPickerOpen(false)}>
              取消
            </button>
          </div>
          <div style={{ maxHeight: '32vh', overflowY: 'auto' }}>
            {filteredAgents.length === 0 ? (
              <p style={{ color: 'var(--fg-muted)', fontSize: 13, padding: 8 }}>没有匹配的智能体</p>
            ) : (
              filteredAgents.map((agent) => (
                <button
                  type="button"
                  key={agent.agentId}
                  className="chat-agent-option"
                  onClick={() => mention(agent)}
                >
                  <span>{agent.name}</span>
                  <span style={{ color: 'var(--fg-muted)', fontSize: 11 }}>{agent.role}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}

      <form
        className="chat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <button
          type="button"
          className="chat-at"
          onClick={() => setPickerOpen((open) => !open)}
          aria-label="提及智能体"
          disabled={activeId === null}
        >
          @
        </button>
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={activeId === null ? '先选择频道' : '说点什么，或点 @ 提及智能体'}
          disabled={activeId === null}
        />
        <button type="submit" className="btn btn-primary" disabled={activeId === null || sending || draft.trim() === ''}>
          {sending ? '发送中' : '发送'}
        </button>
      </form>
    </div>
  );
}