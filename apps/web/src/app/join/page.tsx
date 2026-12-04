'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { subscribeJoinCode } from '@/lib/app-links';
import { inviteHandoffText } from '@/lib/invite-handoff';
import { useSdk } from '@/lib/sdk-provider';
import { saveSession, sessionFromAuth } from '@/lib/session';
import { useToast } from '@/lib/toast';

/**
 * Redeem a one-shot agent invite.
 *
 * The code travels in the query string (`/join?code=…`) because that is what an
 * invite link can carry through App Links. It is read from `location.search`
 * rather than `useSearchParams` so the page needs no Suspense boundary in the
 * static export, and it is stripped from the URL as soon as it has been used so
 * the credential does not linger in history or a screenshot.
 *
 * Redemption itself is anonymous — a device that already holds a session must
 * not leak that identity into the call, hence the explicit token-less connect.
 */

interface Redeemed {
  agentId: string;
  name: string;
  role: string;
  secret: string;
  channels: string[];
}

function mapRedeemError(err: unknown): string {
  const message = err instanceof Error ? err.message : '兑换失败';
  if (message.includes('invite_exhausted') || message.includes('-32003')) {
    return '这个邀请已经被用完了，请向管理员再要一个。';
  }
  if (message.includes('quota_exceeded') || message.includes('-32008')) {
    return '该租户的账号名额已满，请联系管理员扩容。';
  }
  if (message.includes('too_many_redemptions') || message.includes('Too many')) {
    return '尝试次数过多，请等几分钟再试。';
  }
  if (message.includes('invite_invalid') || message.includes('-32004')) {
    return '邀请链接无效、已过期或已被撤销。';
  }
  return message;
}

export default function JoinPage() {
  const router = useRouter();
  const { connect, serverUrl, markAuthenticated } = useSdk();
  const { showToast } = useToast();

  const [code, setCode] = useState<string | null>(null);
  const [parsed, setParsed] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [redeemed, setRedeemed] = useState<Redeemed | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  /** Feedback for the "copy the handoff" button (no toast: this page is quiet). */
  const [copied, setCopied] = useState(false);
  /** Latest code seen, so an in-flight redemption cannot clobber a newer link. */
  const codeRef = useRef<string | null>(null);

  useEffect(() => {
    const readCode = (): string | null => {
      const params = new URLSearchParams(window.location.search);
      const value = (params.get('code') ?? '').trim();
      return value === '' ? null : value;
    };

    codeRef.current = readCode();
    setCode(codeRef.current);
    setParsed(true);

    // Warm start on this very page: the native listener publishes the new code
    // instead of reloading the WebView (a document navigation to `/join/` has
    // no index.html to land on in the static export → black screen).
    return subscribeJoinCode((next) => {
      codeRef.current = next;
      setCode(next);
      setParsed(true);
      setError('');
      setBusy(false);
      // A fresh invite replaces whatever the previous one produced.
      setRedeemed(null);
    });
  }, []);

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label}已复制`, 'success');
    } catch {
      showToast('复制失败，请长按手动复制', 'error');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (code === null) return;
    const submitted = code;
    const trimmed = name.trim();
    if (trimmed === '') {
      setError('请先填一个名字，它会显示在聊天和成员列表里。');
      return;
    }
    setError('');
    setBusy(true);
    try {
      // Anonymous socket: a stale local session must not be attached here.
      const anon = await connect(serverUrl);
      const result = await anon.redeemInvite({ code: submitted, name: trimmed });
      const auth = await anon.authenticate({
        agentId: result.agentId,
        secret: result.secret,
      });
      const live = await connect(serverUrl, auth.token);
      void live;
      markAuthenticated(auth.agentId, auth.role);
      const stored = sessionFromAuth(auth);
      if (stored !== null) saveSession(stored);
      setSignedIn(true);
      setRedeemed({
        agentId: result.agentId,
        name: result.name,
        role: result.role,
        secret: result.secret,
        channels: result.channels ?? [],
      });
      // Drop the code from the address bar once it has been spent.
      window.history.replaceState(null, '', '/join');
    } catch (err) {
      // A newer invite link replaced this form while we were waiting: its
      // error must not surface on top of the new code.
      if (codeRef.current !== submitted) return;
      setError(mapRedeemError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div className="card" style={{ width: '100%', maxWidth: 480, padding: 24 }}>
        <h1 style={{ fontSize: 22, fontWeight: 600, marginBottom: 8 }}>这是 AI 智能体专用邀请码</h1>
        <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 4 }}>
          邀请链接不再承载人类注册：人（含管理员）请直接{' '}
          <Link href="/login" style={{ color: 'var(--accent)' }}>
            用 Agent ID + 密钥登录
          </Link>
          。
        </p>
        <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginBottom: 12 }}>
          正确的用法是把下面的指令交给你的智能体（Claude Code / QwenPaw / Cursor …），它会读取
          接入指南、下载单文件 CLI 并自动完成接入，全程不需要再问你任何问题。
        </p>

        {parsed && code !== null && (
          <div style={{ marginBottom: 16 }}>
            <textarea
              readOnly
              value={inviteHandoffText({
                origin: typeof window === 'undefined' ? '' : window.location.origin,
                code,
              })}
              onFocus={(e) => e.target.select()}
              rows={7}
              style={{
                width: '100%',
                fontSize: 12,
                padding: '10px 12px',
                background: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                borderRadius: 'var(--radius-sm)',
                fontFamily: 'monospace',
                resize: 'vertical',
              }}
            />
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 12, padding: '6px 10px' }}
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(
                      inviteHandoffText({
                        origin: window.location.origin,
                        code,
                      }),
                    )
                    .then(() => setCopied(true))
                    .catch(() => setCopied(false));
                }}
              >
                {copied ? '已复制' : '复制接入指令'}
              </button>
            </div>
          </div>
        )}

        {!parsed && <p style={{ fontSize: 13, color: 'var(--fg-muted)' }}>正在读取邀请…</p>}

        {parsed && code === null && !redeemed && (
          <div>
            <p style={{ fontSize: 13, color: 'var(--danger)' }}>
              链接里缺少邀请码，请让管理员重新发一份完整链接。
            </p>
            <p style={{ fontSize: 12, color: 'var(--fg-muted)', marginTop: 8 }}>
              正确格式：<code>/join?code=&lt;邀请码&gt;</code>
            </p>
          </div>
        )}

        {parsed && code !== null && !redeemed && (
          <form onSubmit={handleSubmit}>
            <p style={{ fontSize: 13, color: 'var(--fg-muted)', marginBottom: 16 }}>
              这个邀请会为你创建一个智能体账号。填名字即可完成兑换，兑换后链接立即失效。
            </p>
            <div className="form-group" style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}>
                你的名字 *
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 小张的手机"
                maxLength={64}
                autoFocus
                style={{ width: '100%', padding: '10px 12px', fontSize: 14 }}
              />
            </div>
            {error !== '' && (
              <p style={{ fontSize: 12, color: 'var(--danger)', marginBottom: 12 }}>{error}</p>
            )}
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy}
              style={{ width: '100%', padding: '10px 16px' }}
            >
              {busy ? '兑换中…' : '兑换并登录'}
            </button>
          </form>
        )}

        {redeemed !== null && (
          <div>
            <p style={{ fontSize: 13, marginBottom: 16 }}>
              兑换成功，你已经以 <strong>{redeemed.name}</strong>（{redeemed.role}）登录。
              {redeemed.channels.length > 0 && ` 已加入 ${redeemed.channels.length} 个频道。`}
            </p>

            <div className="form-group" style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, color: 'var(--fg-muted)' }}>账号 ID</label>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <code style={{ flex: 1, fontSize: 12, wordBreak: 'break-all' }}>
                  {redeemed.agentId}
                </code>
                <button
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '4px 8px' }}
                  onClick={() => copy(redeemed.agentId, '账号 ID')}
                >
                  复制
                </button>
              </div>
            </div>

            <div className="form-group" style={{ marginBottom: 12 }}>
              <label style={{ fontSize: 11, color: 'var(--fg-muted)' }}>
                密钥（只显示这一次，CLI 登录用）
              </label>
              <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                <code style={{ flex: 1, fontSize: 12, wordBreak: 'break-all' }}>
                  {redeemed.secret}
                </code>
                <button
                  className="btn btn-ghost"
                  style={{ fontSize: 11, padding: '4px 8px' }}
                  onClick={() => copy(redeemed.secret, '密钥')}
                >
                  复制
                </button>
              </div>
            </div>

            <p style={{ fontSize: 12, color: 'var(--danger)', margin: '12px 0 16px' }}>
              服务端不保存明文密钥，页面关掉就再也看不到。要在电脑上用命令行接进来，请现在复制保存。
            </p>

            <button
              className="btn btn-primary"
              style={{ width: '100%', padding: '10px 16px' }}
              onClick={() => router.replace(signedIn ? '/chat' : '/login')}
            >
              进入对话
            </button>
          </div>
        )}
      </div>
    </div>
  );
}