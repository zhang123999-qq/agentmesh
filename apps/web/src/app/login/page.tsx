'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSdk } from '@/lib/sdk-provider';
import { saveSession, sessionFromAuth } from '@/lib/session';
import { useToast } from '@/lib/toast';
import { mapLoginError } from '@/lib/admin-errors';
import { resolveWsUrl } from '@/lib/ws-url';
import { isNativeShell } from '@/lib/native';
import { BAKED_AGENT_ID, BAKED_SECRET, hasBakedLogin } from '@/lib/baked-login';

export default function LoginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { client, connect, markAuthenticated, serverUrl, setServerUrl } = useSdk();
  const { showToast } = useToast();
  // The APK only ships chat; the console's dashboard landing stays in browsers.
  // Read the platform inside an effect: during prerender `window` is absent, so
  // resolving it in render would desync server and client markup.
  const [native, setNative] = useState(false);
  useEffect(() => {
    setNative(isNativeShell());
  }, []);
  const redirectTo = searchParams.get('redirect') || (native ? '/chat' : '/dashboard');

  // Why we were sent here, when it was not the user's own doing. `SdkProvider`
  // clears an unrecoverable session and redirects with `?reason=`, so the login
  // screen explains itself instead of silently reappearing.
  const reason = searchParams.get('reason');
  const notice =
    reason === 'disabled'
      ? '账号已被停用，请联系管理员'
      : reason === 'expired'
        ? '登录已过期，请重新登录'
        : '';

  // A test build can carry its account, so the form arrives already filled and
  // the only thing left to do is tap 登录 (the chat page normally logs in by
  // itself before this screen is ever reached).
  const [agentId, setAgentId] = useState(BAKED_AGENT_ID);
  const [secret, setSecret] = useState(BAKED_SECRET);
  const [wsUrl, setWsUrl] = useState(serverUrl);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setWsUrl(serverUrl);
  }, [serverUrl]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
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

      // The browser console is admin-only. Inside the APK any authenticated
      // account may chat, so agents can use the app too.
      if (!native && result.role !== 'admin') {
        showToast('需要 admin 角色才能进入管理后台', 'error');
        active.close();
        return;
      }

      // Record the authenticated session so the dashboard layout stops showing
      // "please log in" and renders the admin navigation.
      markAuthenticated(result.agentId, result.role);
      // Persist the issued JWT so a refresh restores the login instead of
      // dropping it (the secret itself is never stored).
      if (result.token !== undefined) {
        const stored = sessionFromAuth(result);
        if (stored !== null) saveSession(stored);
      }
      showToast(`登录成功：${result.agentId}`, 'success');
      router.push(redirectTo);
      router.refresh();
    } catch (err: unknown) {
      showToast(mapLoginError(err).message, 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <div className="card" style={{ width: '100%', maxWidth: 400 }}>
        <h1 style={{ fontSize: 24, fontWeight: 600, marginBottom: 8 }}>
          {native ? 'AgentMesh' : 'AgentMesh Admin'}
        </h1>
        <p style={{ color: 'var(--fg-muted)', marginBottom: 24 }}>
          {native ? '登录后直接进入对话' : '使用 admin 账号登录管理后台'}
        </p>

        {native && hasBakedLogin() && (
          <p style={{ marginBottom: 16, fontSize: 12, color: 'var(--fg-muted)' }}>
            本安装包已内置测试账号，直接点「登录」即可。
          </p>
        )}

        {notice && (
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

        {error && (
          <div
            className="toast error"
            style={{ marginBottom: 16 }}
            role="alert"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label htmlFor="agentId">Agent ID</label>
            <input
              id="agentId"
              type="text"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              placeholder="agt_..."
              required
              autoComplete="username"
              disabled={loading}
            />
          </div>

          <div className="form-group">
            <label htmlFor="secret">Secret</label>
            <input
              id="secret"
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="注册时获得的 secret"
              required
              autoComplete="current-password"
              disabled={loading}
            />
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', marginTop: 8 }}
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

        <details style={{ marginTop: 16 }}>
          <summary
            style={{ cursor: 'pointer', fontSize: 12, color: 'var(--fg-muted)' }}
          >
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
            />
            <p style={{ marginTop: 6, fontSize: 11, color: 'var(--fg-muted)' }}>
              生产环境请使用 <code>wss://</code>；<code>ws://</code> 仅在模拟器或局域网调试时可用。
              留空则恢复为安装包内置地址。
            </p>
          </div>
        </details>

        <p style={{ marginTop: 16, fontSize: 12, color: 'var(--fg-muted)' }}>
          {native
            ? '应用内只保留对话与 @智能体；频道、成员和配置请在浏览器后台管理。'
            : '只有 admin 角色可登录管理后台。Agent 请使用 CLI 或 SDK。'}
        </p>
      </div>
    </div>
  );
}