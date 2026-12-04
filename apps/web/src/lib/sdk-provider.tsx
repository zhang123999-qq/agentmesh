'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { App } from '@capacitor/app';
import { AgentMeshClient, type ConnectionStatus } from '@agentmesh/sdk';
import {
  clearSession,
  isAuthError,
  isSessionExpired,
  loadSession,
  needsRefresh,
  refreshTokenUsable,
  saveSession,
  sessionFailureReason,
  sessionFromAuth,
  type SessionFailure,
} from './session';
import { defaultWsUrl, loadWsUrlOverride, saveWsUrlOverride, clearWsUrlOverride } from './ws-url';
import { clearMessageCaches } from './message-cache';

/** How often an open console proves liveness with an app-level `ping`. */
const PING_INTERVAL_MS = 25_000;
/** How often the session is checked for the upcoming-expiry rotation. */
const SESSION_CHECK_INTERVAL_MS = 60_000;

export type { SessionFailure } from './session';

interface SdkContextValue {
  client: AgentMeshClient | null;
  status: ConnectionStatus;
  connect: (url: string, token?: string) => Promise<AgentMeshClient>;
  disconnect: () => void;
  /** Record a successful authentication (sets isAdmin/agentId for the UI). */
  markAuthenticated: (agentId: string, role: string) => void;
  /**
   * Silently rotate the session (v13 refresh token). Returns `true` when a new
   * JWT was stored; `false` leaves the current session untouched on transient
   * failures and clears it when the server says the refresh token is dead.
   */
  refreshSession: () => Promise<boolean>;
  isAdmin: boolean;
  agentId: string | null;
  /** True while a stored session is being restored on mount. */
  authRestoring: boolean;
  /**
   * The socket is bound to an identity *and* the UI knows who it is. Pages that
   * immediately call an authenticated RPC (chat's `channel.list`) must wait for
   * this instead of firing on `agentId` alone — the identity is known a beat
   * before the handshake completes, which used to render "no channels yet".
   */
  sessionReady: boolean;
  /** Set once a session is unrecoverable, so the UI can explain why. */
  sessionFailure: SessionFailure | null;
  clearSessionFailure: () => void;
  /** Endpoint currently in use (runtime override, else the build-time value). */
  serverUrl: string;
  /** Persist an operator-supplied endpoint for the next connection. */
  setServerUrl: (url: string) => void;
}

const SdkContext = createContext<SdkContextValue | null>(null);

export function useSdk() {
  const ctx = useContext(SdkContext);
  if (!ctx) throw new Error('useSdk must be used within SdkProvider');
  return ctx;
}

interface SdkProviderProps {
  children: ReactNode;
  initialUrl?: string;
  initialToken?: string;
}

export function SdkProvider({ children, initialUrl, initialToken }: SdkProviderProps) {
  const clientRef = useRef<AgentMeshClient | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('closed');
  const [isAdmin, setIsAdmin] = useState(false);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [authRestoring, setAuthRestoring] = useState(true);
  const [sessionFailure, setSessionFailure] = useState<SessionFailure | null>(null);
  const [serverUrl, setServerUrlState] = useState(initialUrl ?? defaultWsUrl());
  /** Single-flight guard: concurrent triggers share one rotation. */
  const refreshingRef = useRef<Promise<boolean> | null>(null);
  /**
   * Late-bound rotation entry. `connect` needs it to recover from a rejected
   * JWT, but it is defined in terms of `connect` — a ref breaks the cycle
   * without making either callback unstable.
   */
  const rotateRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  /** Latest endpoint, readable from callbacks that must not re-subscribe. */
  const serverUrlRef = useRef(serverUrl);
  serverUrlRef.current = serverUrl;

  /**
   * Drop an unrecoverable session and remember *why*, so the UI can say
   * 「登录已过期」 or 「账号已被停用」 instead of leaking an SDK error string.
   * The first reason wins: a `-32002 account_disabled` from the rotation must
   * not be overwritten by the generic "expired" fallback of the caller.
   */
  const failSession = useCallback((reason: SessionFailure) => {
    clearSession();
    // A dead session means a different account may log in next: never let the
    // previous conversation resurface from the local cache.
    clearMessageCaches();
    setIsAdmin(false);
    setAgentId(null);
    setSessionFailure((prev) => prev ?? reason);
  }, []);

  const connect = useCallback(
    async (url: string, token?: string): Promise<AgentMeshClient> => {
      const existing = clientRef.current;
      if (existing && existing.state !== 'closed') existing.close();
      // Recreate with new URL/token.
      const newClient = new AgentMeshClient({
        url,
        autoReconnect: true,
        gapPolicy: 'auto',
        ...(token ? { token } : {}),
      });
      clientRef.current = newClient;

      newClient.onConnection((evt) => {
        setStatus(evt.status);
        if (evt.status === 'closed' && isAuthError(evt.error)) {
          // The JWT is dead (expired or revoked). Before bouncing to the login
          // page, try the long-lived refresh token: only if that fails too is
          // the login really gone.
          void rotateRef.current().then((rotated) => {
            if (!rotated) failSession(sessionFailureReason(evt.error) ?? 'expired');
          });
        }
      });

      try {
        await newClient.connect();
      } catch (err) {
        console.error('connect failed', err);
        throw err;
      }
      return newClient;
    },
    [failSession],
  );

  /**
   * Exchange the stored refresh token for a fresh JWT + refresh token (v13).
   *
   * Design notes:
   * - it is safe to call whenever: single-flight, no-op without a usable
   *   refresh token, and a transient network error keeps the session intact so
   *   the next tick retries;
   * - the rotation is atomic server-side (the old refresh token is dead the
   *   moment this succeeds), so a lost response means "log in again", never a
   *   silently half-rotated pair;
   * - a rejected refresh (`-32001`) is authoritative: the account was disabled,
   *   the token was revoked, or the chain was replayed — all of which mean the
   *   user has to log in again.
   */
  const rotateSession = useCallback(async (): Promise<boolean> => {
    if (refreshingRef.current !== null) return refreshingRef.current;
    const task = (async (): Promise<boolean> => {
      const stored = loadSession();
      if (stored === null || stored.refreshToken === undefined) return false;
      if (!refreshTokenUsable(stored)) return false;

      const url = loadWsUrlOverride() ?? serverUrlRef.current ?? '';
      if (url === '') return false;
      try {
        let client = clientRef.current;
        if (client === null || client.state !== 'connected') {
          // An anonymous socket is enough: `agent.refresh` authenticates with
          // the refresh token itself, and rebuilding keeps the dead JWT from
          // being replayed in the handshake.
          client = await connect(url);
        }
        const result = await client.refresh({ refreshToken: stored.refreshToken });
        const next = sessionFromAuth({
          token: result.token,
          agentId: result.agentId,
          role: result.role,
          ...(result.workspaceId !== undefined ? { workspaceId: result.workspaceId } : {}),
          refreshToken: result.refreshToken,
          refreshExpiresAt: result.refreshExpiresAt,
        });
        if (next === null) return false;
        saveSession(next);
        setAgentId(next.agentId);
        setIsAdmin(next.role === 'admin');
        setSessionFailure(null);
        return true;
      } catch (err) {
        // `agent.refresh` is whitelisted for anonymous sockets server-side: the
        // refresh token *is* the credential, so a dead JWT in the handshake
        // cannot block renewal. What can block it is a terminal rejection.
        const reason = sessionFailureReason(err);
        if (reason !== null) {
          failSession(reason);
          return false;
        }
        console.error('session refresh failed (will retry)', err);
        return false;
      }
    })();
    refreshingRef.current = task;
    try {
      return await task;
    } finally {
      refreshingRef.current = null;
    }
  }, [connect, failSession]);

  rotateRef.current = rotateSession;

  useEffect(() => {
    // Restore a stored login (localStorage JWT + refresh token) so a refresh
    // keeps the session.
    const stored = loadSession();
    // A restore with an expired JWT connects anonymously and rotates instead
    // of handing the server a token it will reject.
    const reusable = stored !== null && !isSessionExpired(stored);
    const token = initialToken ?? (reusable ? stored?.token : undefined);
    // An operator-supplied endpoint (settings in the Android shell) beats the
    // build-time default, otherwise the packaged APK could only ever talk to
    // the server that was compiled into it.
    const url = loadWsUrlOverride() ?? initialUrl ?? '';
    const client = new AgentMeshClient({
      url,
      autoReconnect: true,
      gapPolicy: 'auto',
      ...(token ? { token } : {}),
    });
    clientRef.current = client;

    const unsubStatus = client.onConnection((evt) => {
      setStatus(evt.status);
      if (evt.status === 'closed' && isAuthError(evt.error)) {
        void rotateSession().then((rotated) => {
          if (!rotated) failSession(sessionFailureReason(evt.error) ?? 'expired');
        });
      }
    });

    let cancelled = false;
    if (url) {
      setServerUrlState(url);
      client
        .connect()
        .then(async () => {
          if (cancelled) return;
          if (stored !== null) {
            if (needsRefresh(stored)) {
              // Expired-but-recoverable, or expiring inside the lead window:
              // rotate now so the UI never sees a dead token.
              await rotateSession();
            }
            if (cancelled) return;
            setAgentId(stored.agentId);
            setIsAdmin(stored.role === 'admin');
          }
          setAuthRestoring(false);
        })
        .catch((err: unknown) => {
          console.error('connect failed', err);
          if (stored !== null && isAuthError(err)) {
            void rotateSession().then((rotated) => {
              if (!rotated) failSession(sessionFailureReason(err) ?? 'expired');
            });
          }
          if (!cancelled) setAuthRestoring(false);
        });
    } else {
      setAuthRestoring(false);
    }

    return () => {
      cancelled = true;
      unsubStatus();
      client.close();
    };
  }, [initialUrl, initialToken, rotateSession, failSession]);

  /**
   * Liveness + rotation loop.
   *
   * - **Ping** — while the page is visible and the socket is open, send the
   *   protocol `ping` every 25s. A browser/WebView cannot answer a native WS
   *   ping, and the server now counts an app-level ping as liveness, so this is
   *   what keeps an idle-but-open console from being reaped.
   * - **Rotation** — when the JWT enters its 5-minute lead window, rotate
   *   silently. No navigation, no toast: the user just stays logged in.
   * - **Healing** — a socket that died while we were not looking (backgrounded
   *   timer, dead Wi-Fi) is reconnected here instead of waiting for a click.
   */
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const active = clientRef.current;
      if (active === null) return;
      const stored = loadSession();
      const wanted = stored !== null || active.token !== undefined;
      if (!wanted) return;
      if (needsRefresh(stored)) {
        void rotateSession();
        return;
      }
      if (active.state === 'connected') {
        active.sendRaw({ type: 'ping', ts: Date.now() });
        return;
      }
      if (active.state === 'connecting') return;
      const url = loadWsUrlOverride() ?? serverUrlRef.current ?? '';
      if (url === '') return;
      void active.connect().catch((err: unknown) => {
        console.error('reconnect failed', err);
      });
    };

    const timer = setInterval(tick, PING_INTERVAL_MS);
    const sessionTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (needsRefresh(loadSession())) void rotateSession();
    }, SESSION_CHECK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      clearInterval(sessionTimer);
    };
  }, [rotateSession]);

  /**
   * Mobile/WebView liveness: Android suspends the WebSocket while the app is
   * backgrounded, and the SDK's reconnect timer can be throttled with it. When
   * the app becomes visible again (or the network comes back, or Capacitor
   * reports the app is active again), health-check immediately instead of
   * waiting out the backoff — `connect()` resumes from `lastSeenEpoch`, so the
   * gap is replayed rather than dropped.
   *
   * Only reconnect when a session proves the user still wants to be connected;
   * a logged-out or revoked session (already cleared) stays disconnected.
   */
  useEffect(() => {
    const resumeNow = () => {
      const active = clientRef.current;
      if (active === null) return;
      const stored = loadSession();
      const wanted = stored !== null || active.token !== undefined;
      if (!wanted) return;
      if (needsRefresh(stored)) {
        void rotateSession();
        return;
      }
      if (active.state === 'connected') {
        // Already up: prove it, so the server's next sweep sees a live peer.
        active.sendRaw({ type: 'ping', ts: Date.now() });
        return;
      }
      if (active.state === 'connecting') return;
      void active.connect().catch((err: unknown) => {
        console.error('resume reconnect failed', err);
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') resumeNow();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', resumeNow);

    // Capacitor fires `appStateChange` for the Android shell (and via the web
    // implementation on visibilitychange); returning from background is the
    // moment a suspended socket most needs a health check.
    let disposed = false;
    let handle: { remove: () => Promise<void> } | undefined;
    void App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) resumeNow();
    })
      .then((listener) => {
        if (disposed) void listener.remove();
        else handle = listener;
      })
      .catch(() => {
        // Plain browser without the web implementation: visibilitychange above
        // already covers it.
      });

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', resumeNow);
      if (handle !== undefined) void handle.remove();
    };
  }, [rotateSession]);

  const disconnect = () => {
    clearSession();
    clearMessageCaches();
    clientRef.current?.close();
    setStatus('closed');
    setIsAdmin(false);
    setAgentId(null);
    setSessionFailure(null);
  };

  const markAuthenticated = (id: string, role: string) => {
    setAgentId(id);
    setIsAdmin(role === 'admin');
    setSessionFailure(null);
  };

  const clearSessionFailure = useCallback(() => setSessionFailure(null), []);

  const setServerUrl = useCallback((url: string) => {
    const value = url.trim();
    if (value === '') {
      clearWsUrlOverride();
      setServerUrlState(defaultWsUrl());
      return;
    }
    saveWsUrlOverride(value); // throws on a non ws:// or wss:// address
    setServerUrlState(value);
  }, []);

  return (
    <SdkContext.Provider
      value={{
        client: clientRef.current,
        status,
        connect,
        disconnect,
        markAuthenticated,
        refreshSession: rotateSession,
        isAdmin,
        agentId,
        authRestoring,
        sessionReady:
          !authRestoring && agentId !== null && status === 'connected' && clientRef.current !== null,
        sessionFailure,
        clearSessionFailure,
        serverUrl,
        setServerUrl,
      }}
    >
      {children}
    </SdkContext.Provider>
  );
}

export type { StoredSession } from './session';