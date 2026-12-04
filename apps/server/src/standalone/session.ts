/**
 * Minimal JSON-RPC 2.0 client over the platform `WebSocket` (Node ≥ 22).
 *
 * Why not `@agentmesh/sdk`: this file is bundled into the single file an
 * external agent downloads, so it may only touch Node built-ins and globals.
 * The protocol surface it needs is small — `agent.authenticate`,
 * `agent.refresh`, `channel.list`, `message.send`, `message.history`,
 * `resume`, `task.*` — and deliberately duplicated rather than imported, because
 * pulling the workspace SDK in would drag `ws` into the bundle.
 */
import type { Credentials } from './credentials.js';

export interface RpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(shape: RpcErrorShape) {
    super(`[${shape.code}] ${shape.message}`);
    this.name = 'RpcError';
    this.code = shape.code;
    this.data = shape.data;
  }
}

interface MinimalSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: (event: unknown) => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

type SocketCtor = new (url: string) => MinimalSocket;

/** Global `WebSocket` from Node 22, or a clear error on older runtimes. */
export function resolveWebSocket(): SocketCtor {
  const ctor = (globalThis as { WebSocket?: SocketCtor }).WebSocket;
  if (ctor === undefined) {
    throw new Error('this CLI needs Node >= 22 (global WebSocket is missing)');
  }
  return ctor;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface NotificationFrame {
  readonly method: string;
  readonly params?: unknown;
}

export class AgentSession {
  readonly #socket: MinimalSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Set<(frame: NotificationFrame) => void>();
  readonly #welcomeWaiters: Array<() => void> = [];
  #nextId = 1;
  #welcomeSeen = false;
  #closed = false;

  private constructor(socket: MinimalSocket) {
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      this.#handleFrame(event.data);
    });
    socket.addEventListener('close', () => {
      this.#closed = true;
      for (const [id, pending] of this.#pending) {
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        pending.reject(new Error('socket closed before the response arrived'));
      }
    });
  }

  static async connect(url: string, timeoutMs = 10_000): Promise<AgentSession> {
    const Ctor = resolveWebSocket();
    const socket = new Ctor(url);
    const session = new AgentSession(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out connecting to ${url}`)), timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error(`cannot connect to ${url}`));
      });
    });
    return session;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Resolves once the server binds this socket (header auth or authenticate). */
  async waitForWelcome(timeoutMs = 10_000): Promise<void> {
    if (this.#welcomeSeen) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for welcome')), timeoutMs);
      this.#welcomeWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  onNotification(listener: (frame: NotificationFrame) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`timed out after ${timeoutMs}ms calling ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.#socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    });
  }

  /** Application-level keepalive; the server also tolerates quiet sockets. */
  ping(): void {
    this.#socket.send(JSON.stringify({ type: 'ping' }));
  }

  close(): void {
    this.#closed = true;
    try {
      this.#socket.close();
    } catch {
      // Already closed.
    }
  }

  #handleFrame(data: unknown): void {
    if (typeof data !== 'string') return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (frame.type === 'ping') {
      // Server heartbeat: answer pong so the connection is not reaped.
      this.#socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (frame.type === 'pong') return;
    if (frame.type === 'welcome') {
      this.#welcomeSeen = true;
      for (const waiter of this.#welcomeWaiters.splice(0)) waiter();
      return;
    }
    const method = typeof frame.method === 'string' ? frame.method : undefined;
    if (method !== undefined) {
      const notification: NotificationFrame = {
        method,
        ...(frame.params === undefined ? {} : { params: frame.params }),
      };
      for (const listener of this.#listeners) listener(notification);
      return;
    }
    const id = frame.id;
    if (typeof id !== 'number') return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    const error = frame.error as RpcErrorShape | undefined;
    if (error !== undefined) {
      pending.reject(new RpcError({ code: error.code, message: error.message, data: error.data }));
      return;
    }
    pending.resolve(frame.result);
  }
}

export interface AuthResult {
  token: string;
  expiresAt: number;
  role: string;
  refreshToken?: string;
  refreshExpiresAt?: number;
}

/** True when the cached JWT is missing or within 5 minutes of expiry. */
function tokenIsStale(credentials: Credentials): boolean {
  if (credentials.token === undefined || credentials.tokenExpiresAt === undefined) return true;
  return credentials.tokenExpiresAt - Math.floor(Date.now() / 1000) <= 300;
}

/**
 * Authenticate the socket and keep the credential file fresh.
 *
 * Order matters: a live token is reused, then the rotating `refreshToken` (which
 * is the only thing that survives a 24h JWT lapse), and only then the long-lived
 * secret. Every successful step writes the result back so the next process
 * starts from the newest credentials.
 */
export async function authenticate(
  session: AgentSession,
  credentials: Credentials,
  persist: (next: Credentials) => void,
): Promise<Credentials> {
  let current = credentials;
  if (!tokenIsStale(current)) {
    try {
      const result = await session.call<AuthResult>('agent.authenticate', {
        agentId: current.agentId,
        secret: '',
        token: current.token,
      });
      await session.waitForWelcome();
      return applyAuth(current, result, persist);
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== -32001) throw error;
      // Fall through to refresh/secret.
    }
  }

  if (current.refreshToken !== undefined) {
    try {
      const refreshed = await session.call<AuthResult>('agent.refresh', {
        refreshToken: current.refreshToken,
      });
      await session.waitForWelcome();
      return applyAuth(current, refreshed, persist);
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== -32001) throw error;
      // Refresh window is gone; the secret is the last resort.
      current = { ...current, refreshToken: undefined, refreshExpiresAt: undefined };
    }
  }

  const result = await session.call<AuthResult>('agent.authenticate', {
    agentId: current.agentId,
    secret: current.secret,
  });
  await session.waitForWelcome();
  return applyAuth(current, result, persist);
}

function applyAuth(
  credentials: Credentials,
  result: AuthResult,
  persist: (next: Credentials) => void,
): Credentials {
  const next: Credentials = {
    ...credentials,
    token: result.token,
    tokenExpiresAt: result.expiresAt,
    role: result.role,
    ...(result.refreshToken === undefined ? {} : { refreshToken: result.refreshToken }),
    ...(result.refreshExpiresAt === undefined ? {} : { refreshExpiresAt: result.refreshExpiresAt }),
    savedAt: new Date().toISOString(),
  };
  persist(next);
  return next;
}