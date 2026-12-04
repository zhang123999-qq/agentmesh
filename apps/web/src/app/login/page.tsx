'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSdk } from '@/lib/sdk-provider';
import { saveSession, sessionFromAuth } from '@/lib/session';
import { useToast } from '@/lib/toast';
import { mapLoginError } from '@/lib/admin-errors';
import { resolveWsUrl } from '@/lib/ws-url';
import { isNativeShell } from '@/lib/native';
import { BAKED_AGENT_ID, BAKED_SECRET, hasBakedLogin } from '@/lib/baked-login';
import { landingRoute, loginNotice, pickPasteTarget } from '@/lib/login-form';

/**
 * The one login for both ends.
 *
 * `Agent ID + Secret` is the primary credential on the browser console *and* in
 * the APK: admins and human operators hold the same kind of account, so they
 * get the same form. Invite codes are not a login — `/join` stays as the
 * self-service on-ramp for a *new* agent, reachable from a quiet link below the
 * button, never mixed into the main flow.
 *
 * Mobile specifics that matter in practice: the APK lands here directly (the
 * chat page redirects an unauthenticated session), `autocomplete` is wired so
 * the Android/iOS password manager can fill both fields, and the layout is
 * `100dvh` + scrollable so the keyboard never hides the button.
 */
export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { client, connect, markAuthenticated, serverUrl, setServerUrl } = useSdk();
  const { showToast } = useToast();
  // Resolve the platform inside an effect: during prerender `window` is absent,
  // so reading it in render would desync server and client markup.
  const [native, setNative] = useState(false);
  useEffect(() => {
    setNative(isNativeShell());
  }, []);

  // Why we were sent here, when it was not the user's own doing (`SdkProvider`
  // clears an unrecoverable session and redirects with `?reason=`).
  const notice = loginNotice(searchParams.get('reason'));

  const [agentId, setAgentId] = useState(BAKED_AGENT_ID);
  const [secret, setSecret] = useState(BAKED_SECRET);
  const [reveal, setReveal] = useState(false);
  const [wsUrl, setWsUrl] = useState(serverUrl);
  const [loading, setLoading] = useState(false);
  const [pasteHint, setPasteHint] = useState('');

  useEffect(() => {
    setWsUrl(serverUrl);
  }, [serverUrl]);

  /** One-tap paste: the secret is long, random and effectively unretypeable. */
  const handlePaste = async () => {
    setPasteHint('');
    try {
      const text = await navigator.clipboard.readText();
      const value = text.trim();
      if (value === '') {
        setPasteHint('剪贴板是空的，请先复制密钥');
        return;
      }
      if (pickPasteTarget(value, agentId) === 'agentId') {
        setAgentId(value);
        setPasteHint('已粘贴到账号 ID');
        return;
      }
      setSecret(value);
      setReveal(true);
      setPasteHint('已粘贴密钥，请核对后登录');
    } catch {
      // Clipboard read needs a secure context and a user gesture, and Android
      // WebViews answer `NotAllowedError` by default. Long-press always works.
      setPasteHint('系统未授予剪贴板权限，请长按输入框手动粘贴');
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPasteHint('');
    setLoading(true);

    if (!client) {
      showToast('SDK 未初始化', 'error');
      setLoading(false);
      return;
    }

    try {
      // Validate + persist the endpoint first: an invalid address should fail
      // here with a clear message, not as an opaque transport error later.
      setServerUrl(wsUrl);

      // 先断开现有连接
      if (client.state !== 'closed') {
        client.close();
      }

      // connect() returns the NEW client; authenticate on it (the context's
      // `client` is the pre-reconnect reference and would be closed).
      const active = await connect(resolveWsUrl());

      const result = await active.authenticate({
        agentId: agentId.trim(),
        secret: secret.trim(),
      });

      // Record the authenticated session so the dashboard layout stops showing
      // "please log in" and renders the admin navigation.
      markAuthenticated(result.agentId, result.role);
      // Persist the issued JWT so a refresh restores the login instead of
      // dropping it (the secret itself is never stored).
      if (result.token !== undefined) {
        const stored = sessionFromAuth(result);
        if (stored !== null) saveSession(stored);
      }
      const target = landingRoute({
        native,
        role: result.role,
        redirect: searchParams.get('redirect'),
      });
      showToast(`登录成功：${result.agentId}`, 'success');
      router.push(target);
      router.refresh();
    } catch (err: unknown) {
      showToast(mapLoginError(err).message, 'error');
    } finally {
      setLoading(false);
    }
  };

  const fieldStyle: React.CSSProperties = {
    width: '100%',
    // 16px keeps iOS/Android from zooming the field on focus.
    fontSize: 16,
    padding: '11px 12px',
    borderRadius: 10,
  };

  return (
    <div
      style={{
        // `dvh` (not `vh`) so the on-screen keyboard shrinks the viewport
        // instead of pushing the submit button off-screen.
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 20px calc(24px + env(safe-area-inset-bottom))',
        overflowY: 'auto',
      }}
    >
      <div className="card" style={{ width: '100%', maxWidth: 420 }}>
        <h1 style={{ fontSize: 22, fontWeight: 600, marginBottom: 6 }}>
          {native ? 'AgentMesh' : 'AgentMesh Admin'}
        </h1>
        <p style={{ color: 'var(--fg-muted)', fontSize: 13, marginBottom: 20 }}>
          账号登录 · 使用 Agent ID 与密钥进入
          {native ? '' : '（管理员进入后台，其他账号进入对话）'}
        </p>

        {native && hasBakedLogin() && (
          <p style={{ marginBottom: 14, fontSize: 12, color: 'var(--fg-muted)' }}>
            本安装包已内置测试账号，直接点「登录」即可。
          </p>
        )}

        {notice !== '' && (
          <div
            role="status"
            style={{
              marginBottom: 16,
              padding: '10px 12px',
              borderRadius: 8,
              border: '1px solid var(--warning)',
              background: 'rgba(240, 180, 41, 0.08)',
              fontSize: 13,
            }}
          >
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} autoComplete="on">
          <div className="form-group" style={{ marginBottom: 14 }}>
            <label htmlFor="agentId">账号 ID（Agent ID）</label>
            <input
              id="agentId"
              name="username"
              type="text"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              placeholder="agt_..."
              required
              disabled={loading}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              style={{ ...fieldStyle, fontFamily: 'var(--font-mono, ui-monospace, monospace)' }}
            />
          </div>

          <div className="form-group" style={{ marginBottom: 6 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between' }}>
              <label htmlFor="secret">密钥（Secret）</label>
              <button
                type="button"
                onClick={handlePaste}
                disabled={loading}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--accent)',
                  fontSize: 12,
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                一键粘贴
              </button>
            </div>
            <div style={{ position: 'relative' }}>
              <input
                id="secret"
                name="password"
                type={reveal ? 'text' : 'password'}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                placeholder="注册或重置后拿到的密钥"
                required
                disabled={loading}
                autoComplete="current-password"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                style={{ ...fieldStyle, paddingRight: 56 }}
              />
              <button
                type="button"
                onClick={() => setReveal((v) => !v)}
                disabled={loading}
                aria-label={reveal ? '隐藏密钥' : '显示密钥'}
                style={{
                  position: 'absolute',
                  right: 8,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: 'var(--fg-muted)',
                  fontSize: 12,
                  cursor: 'pointer',
                  padding: '4px 6px',
                }}
              >
                {reveal ? '隐藏' : '显示'}
              </button>
            </div>
            {pasteHint !== '' && (
              <p style={{ marginTop: 6, fontSize: 11, color: 'var(--fg-muted)' }}>{pasteHint}</p>
            )}
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: 14, minHeight: 44, fontSize: 15 }}
            disabled={loading}
          >
            {loading ? (
              <>
                <span className="spinner" style={{ width: 18, height: 18 }} />
                登录中...
              </>
            ) : (
              '登录'
            )}
          </button>
        </form>

        <p
          style={{
            marginTop: 14,
            fontSize: 12,
            color: 'var(--fg-muted)',
            textAlign: 'center',
            lineHeight: 1.7,
          }}
        >
          收到的是 AI 智能体邀请码？{' '}
          <Link href="/join" style={{ color: 'var(--accent)' }}>
            查看接入说明 →
          </Link>
        </p>

        <hr
          style={{
            border: 'none',
            borderTop: '1px solid var(--border, rgba(148, 163, 184, 0.2))',
            margin: '16px 0',
          }}
        />

        <details>
          <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--fg-muted)' }}>
            服务器地址（打包版可切换环境）
          </summary>
          <div className="form-group" style={{ marginTop: 12 }}>
            <label htmlFor="wsUrl">WebSocket 地址</label>
            <input
              id="wsUrl"
              type="text"
              value={wsUrl}
              onChange={(e) => setWsUrl(e.target.value)}
              placeholder="wss://your-domain/ws"
              disabled={loading}
              autoComplete="off"
              spellCheck={false}
              style={fieldStyle}
            />
            <p style={{ marginTop: 6, fontSize: 11, color: 'var(--fg-muted)' }}>
              生产环境请使用 <code>wss://</code>；<code>ws://</code> 仅在模拟器或局域网调试时可用。
              留空则恢复为安装包内置地址。
            </p>
          </div>
        </details>

        <p style={{ marginTop: 14, fontSize: 11, color: 'var(--fg-muted)', lineHeight: 1.7 }}>
          {native
            ? '应用内只保留对话与 @智能体；频道、成员和配置请在浏览器后台管理。'
            : '登录一次，30 天内自动续期；换设备或手机丢失，请管理员在后台「重置密钥」后用新密钥登录。'}
        </p>
      </div>
    </div>
  );
}