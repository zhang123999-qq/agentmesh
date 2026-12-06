/**
 * Fastify application bootstrap.
 *
 * {@link buildServer} wires config, logging, the handler registry and the
 * JSON-RPC dispatcher into a Fastify instance and exposes:
 *
 * - `GET /health` — liveness + build/protocol version
 * - `POST /rpc`   — JSON-RPC over HTTP (used by admin tooling and tests)
 *
 * Passing a `store` also registers the account module (US-005) and decorates
 * `app.store` / `app.tokens` / `app.accounts`. `startServer` opens the SQLite
 * store from `config.dbPath` and passes it in, so the production path always
 * has authentication wired; tests that only exercise transport stay store-free.
 *
 * The WebSocket transport (US-006) plugs into the same decorated `dispatcher`
 * instance, so HTTP and WS share one routing/error/logging path. It needs the
 * event log (for resume cursors), so it is created whenever a store is wired:
 * `new WebSocketServer({ server: app.server, path: config.wsPath })`.
 */

import { EventStore } from '@agentmesh/core';
import { JsonRpcErrorCode, METHODS, PROTOCOL_VERSION, ProtocolError } from '@agentmesh/protocol';
import { type AgentMeshDatabase, type Repositories, CURRENT_SCHEMA_VERSION, readSchemaVersion } from '@agentmesh/store';
import Fastify, { LogController } from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { Logger } from 'pino';

import { createTokenService, extractBearerToken, type TokenService } from './auth/token.js';
import { loadConfig, DEFAULT_MAX_PAYLOAD_BYTES, type ServerConfig } from './config.js';
import {
  RpcDispatcher,
  type RpcDispatcherOptions,
  type SystemErrorNotifier,
} from './dispatcher.js';
import { createLogger, serializeError } from './logging.js';
import {
  registerAccountsModule,
  type AccountsModuleOptions,
  type AccountsService,
} from './modules/accounts.js';
import {
  registerChannelsModule,
  type ChannelsModuleOptions,
  type ChannelsService,
} from './modules/channels.js';
import {
  registerTasksModule,
  type TasksModuleOptions,
  type TasksService,
} from './modules/tasks.js';
import { registerSystemModule } from './modules/system.js';
import {
  registerStreamsModule,
  type StreamsModuleOptions,
  type StreamsService,
} from './modules/streams.js';
import { HashChainMonitor } from './modules/hash-chain.js';
import { registerRevocationModule } from './modules/revocation.js';
import { registerInviteModule, type InviteModuleOptions, type InvitesService } from './modules/invites.js';
import { registerWorkspaceModule } from './modules/workspace.js';
import { registerInviteHttpRoutes, type InviteHttpOptions } from './http/invite-endpoints.js';
import { MetricsRegistry } from './metrics.js';
import { TokenRevocationRegistry } from './auth/revocation.js';
import { createHandlerRegistry, type HandlerRegistry } from './registry.js';
import { WsGateway, type WsGatewayOptions } from './ws/gateway.js';
import { streamNotification } from './ws/framing.js';

/** An opened store: the raw handle plus every DAO. */
export interface ServerStore {
  readonly db: AgentMeshDatabase;
  readonly repos: Repositories;
}

export interface BuildServerOptions {
  /** Defaults to `loadConfig()` (validated `process.env`). */
  readonly config?: ServerConfig;
  /** Defaults to a JSON pino logger at `config.logLevel`. */
  readonly logger?: Logger;
  /** Defaults to a fresh empty registry. */
  readonly registry?: HandlerRegistry;
  /** Defaults to a dispatcher over `registry` + `logger`. */
  readonly dispatcher?: RpcDispatcher;
  /** Hook for `system.error` notifications (WS hub in US-006). */
  readonly onSystemError?: SystemErrorNotifier;
  /** Uptime source, injectable for tests. Returns seconds. */
  readonly uptime?: () => number;
  /** Register `POST /rpc`; disable in tests that only need `/health`. */
  readonly exposeHttpRpc?: boolean;
  /**
   * Open store to wire feature modules against. When present the account
   * module is registered (unless `registerAccounts: false`) and the handle is
   * decorated as `app.store`. `:memory:` keeps tests isolated.
   */
  readonly store?: ServerStore;
  /** Token service override (defaults to one built from the config). */
  readonly tokens?: TokenService;
  /** Account-module overrides (id factory / clock / admin self-register). */
  readonly accounts?: Omit<AccountsModuleOptions, 'db' | 'accounts' | 'events' | 'tokens'>;
  /** Skip account registration even with a store (e.g. focused route tests). */
  readonly registerAccounts?: boolean;
  /**
   * Register the channel/message module (US-007). Default: on whenever a store
   * is wired. Turn it off when the caller installs its own `channel.*` /
   * `message.send` stubs (the registry rejects duplicate handlers).
   */
  readonly registerChannels?: boolean;
  /** Channel-module overrides (id factory / clock) — mostly for tests. */
  readonly channels?: Omit<
    ChannelsModuleOptions,
    'db' | 'channels' | 'members' | 'messages' | 'events' | 'fanout' | 'workspaceId'
  >;
  /**
   * Register the `invite.*` module (P1). Default: on whenever a store is wired.
   * Turn off when the caller installs its own invite stubs.
   */
  readonly registerInvites?: boolean;
  /** Invite-module overrides (id/code factory, clock, limiters) — for tests. */
  readonly invites?: Omit<
    InviteModuleOptions,
    'db' | 'accounts' | 'invites' | 'channels' | 'members' | 'events' | 'workspaces'
  >;
  /**
   * Register the P3 self-service HTTP endpoints (`GET /invite/<code>.md`,
   * `POST /invite/<code>`). Default: on whenever the invite module is wired.
   */
  readonly inviteHttp?: boolean;
  /**
   * Seams for the invite HTTP routes (tests render/serve a fixed guide or
   * script instead of reading `dist/http` from disk).
   */
  readonly inviteHttpOptions?: Pick<
    InviteHttpOptions,
    'guideTemplate' | 'listenerScript' | 'brainBridgeScript' | 'skillTemplate' | 'standaloneCli'
  >;
  /**
   * Register the task module (US-008). Default: on whenever a store is wired.
   * Turn it off when the caller installs its own `task.*` stubs.
   */
  readonly registerTasks?: boolean;
  /**
   * Register `agent.revokeToken` (US-021D). Default: on whenever a store is
   * wired. Turn off when the caller installs its own revocation stub.
   */
  readonly registerRevocation?: boolean;
  /**
   * Register `workspace.*` lifecycle RPCs (US-025). Default: on whenever a store
   * is wired.
   */
  readonly registerWorkspace?: boolean;
  /** Task-module overrides (TTL / id factory / clock) — mostly for tests. */
  readonly tasks?: Omit<
    TasksModuleOptions,
    | 'db'
    | 'tasks'
    | 'taskBids'
    | 'accounts'
    | 'events'
    | 'workspaceId'
  >;
  /** Reclaim sweep interval in ms (defaults to the config value). */
  readonly taskReclaimIntervalMs?: number;
  /** Serve the WebSocket gateway (default: on whenever a store is wired). */
  readonly websocket?: boolean;
  /** Gateway overrides (epoch, limits, heartbeat) — mostly for tests. */
  readonly ws?: Omit<
    WsGatewayOptions,
    'server' | 'dispatcher' | 'tokens' | 'events' | 'logger'
  >;
  /**
   * Register the streaming assistant module (`message.stream.*`, v1.1).
   * Default: on whenever the channel module is wired. Turn it off when the
   * caller installs its own stream stubs.
   */
  readonly registerStreams?: boolean;
  /** Stream-module overrides (id factory, clock, timeouts) — mostly for tests. */
  readonly streams?: Omit<
    StreamsModuleOptions,
    'channels' | 'members' | 'accounts' | 'messages' | 'broadcast' | 'workspaceId'
  >;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: ServerConfig;
    registry: HandlerRegistry;
    dispatcher: RpcDispatcher;
    /** Epoch ms when the instance was built (health uptime base). */
    startedAt: number;
    /** Present only when `buildServer` received a store. */
    store?: ServerStore;
    /** JWT issuer/verifier (always present; WS auth in US-006 uses it). */
    tokens: TokenService;
    /** In-memory token revocation registry (US-021D). */
    revocations: TokenRevocationRegistry;
    /** Observability metrics registry. */
    metrics: MetricsRegistry;
    /** Account service, present when the account module is registered. */
    accounts?: AccountsService;
    /** Channel/message service, present when the US-007 module is registered. */
    channels?: ChannelsService;
    /** Streaming assistant service, present when the v1.1 module is registered. */
    streams?: StreamsService;
    /** Task lifecycle service, present when the US-008 module is registered. */
    tasks?: TasksService;
    /** Invite service, present when the P1 module is registered. */
    invites?: InvitesService;
    /** Event hash-chain monitor, present when a store is wired (US-021C). */
    hashChain?: HashChainMonitor;
    /** WebSocket gateway, present when a store is wired. */
    ws?: WsGateway;
  }
}

const defaultUptime = (): number => process.uptime();

/**
 * Build (but do not listen on) the Fastify server.
 *
 * ```ts
 * const app = buildServer({ config: loadConfig() });
 * await app.listen({ port: app.config.port, host: app.config.host });
 * ```
 */
export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const config = options.config ?? loadConfig();
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const registry = options.registry ?? createHandlerRegistry();
  // Observability: in-house registry (no external dependency); the dispatcher
  // feeds rpc counters/histograms and /metrics renders live gauges.
  const metrics = new MetricsRegistry();

  // In-memory token revocation registry (US-021D); shared by the token service
  // (enforcement inside verify) and the `agent.revokeToken` handler.
  const revocations = new TokenRevocationRegistry({
    store: options.store?.repos.revokedTokens,
    logger,
  });
  // Warm the revocation cache from the persistent table (after migrate, before
  // listen). A corrupt/unreadable table throws here: revocation is a security
  // signal, so failing startup is safer than silently accepting revoked tokens.
  revocations.loadFromStore();

  const tokens =
    options.tokens ??
    createTokenService({
      secret: config.jwtSecret,
      expiresInSeconds: config.jwtExpiresInSeconds,
      issuer: config.jwtIssuer,
      revocations,
      // `agent.resetSecret` watermark: a signature-valid JWT minted before the
      // account's last secret rotation is rejected uniformly with -32001, so
      // "lost phone, rotate the secret" actually ends that device's access
      // instead of waiting out the token TTL.
      ...(options.store === undefined
        ? {}
        : {
            isTokenSuperseded: (agentId: string, issuedAt: number | undefined) =>
              options.store?.repos.accounts.isTokenStale(agentId, issuedAt) === true,
          }),
    });

  // `system.error` notifications fan out to the caller's hook (if any) and to
  // the WS gateway, which is created after the dispatcher (it needs the store).
  const systemErrorSinks: SystemErrorNotifier[] = [];
  const dispatcherOptions: RpcDispatcherOptions = {
    registry,
    logger,
    workspaceId: 'default',
    tokenVerifier: (token) => tokens.verify(token),
    // `agent.disable` (P1): a suspended account is rejected on its next
    // request even while it still holds an unexpired token. `agent.delete`
    // removes the row outright, so a missing account must be rejected too —
    // otherwise a deleted account's unexpired access JWT would keep working
    // until natural expiry. This guard sees both transports — HTTP bearer
    // tokens and sockets authenticated at upgrade.
    accountGuard: (auth) => {
      const account = options.store?.repos.accounts.get(auth.agentId, auth.workspaceId);
      if (options.store !== undefined && account === undefined) {
        throw new ProtocolError(JsonRpcErrorCode.Forbidden, 'account no longer exists', {
          reason: 'account_not_found',
        });
      }
      if (account?.disabledAt != null) {
        throw new ProtocolError(JsonRpcErrorCode.Forbidden, 'account is disabled', {
          reason: 'account_disabled',
        });
      }
    },
    metrics,
    workspaceRateLimiter: {
      ratePerSecond: config.workspaceRateLimitPerSecond,
      burst: config.workspaceRateLimitBurst,
      maxEntries: 10_000,
    },
    onSystemError: async (payload) => {
      await options.onSystemError?.(payload);
      for (const sink of systemErrorSinks) await sink(payload);
    },
  };
  const dispatcher =
    options.dispatcher ?? new RpcDispatcher(dispatcherOptions);

  const app = Fastify({
    // Cap request bodies so a single RPC cannot exhaust memory.
    bodyLimit: DEFAULT_MAX_PAYLOAD_BYTES,
    // Fastify defaults to `FastifyBaseLogger`; the pino Logger satisfies it
    // but would otherwise narrow the instance generic (incompatible with the
    // declared `FastifyInstance` return type).
    loggerInstance: logger as FastifyBaseLogger,
    // The dispatcher emits one structured line per message; Fastify's own
    // request/response lines would duplicate them without a `reqId`.
    logController: new LogController({ disableRequestLogging: true }),
  });

  const startedAt = Date.now();
  app.decorate('config', config);
  app.decorate('registry', registry);
  app.decorate('dispatcher', dispatcher);
  app.decorate('startedAt', startedAt);
  app.decorate('tokens', tokens);
  app.decorate('revocations', revocations);
  app.decorate('metrics', metrics);

  // ---- feature modules ---------------------------------------------------
  const store = options.store;
  if (store !== undefined) {
    app.decorate('store', store);
    // `agent.revokeToken` (US-021D): registers with a store-wired server (the
    // same invariant as the other feature modules); admin-gated in the handler.
    // Revocation is enforced inside `tokens.verify`.
    if (options.registerRevocation !== false) {
      registerRevocationModule(registry, {
        tokens,
        revocations,
        logger,
        ...(store.repos.refreshTokens === undefined
          ? {}
          : { refreshTokens: store.repos.refreshTokens }),
      });
    }
    if (options.registerAccounts !== false) {
      // Reuse the decorated DAO so account writes travel through the same
      // `onAppend` feed the WS gateway subscribes to (single bus per process).
      const events = new EventStore(store.db, { workspaceId: 'default' }, store.repos.events);
      app.decorate(
        'accounts',
        registerAccountsModule(registry, {
          db: store.db,
          accounts: store.repos.accounts,
          events,
          tokens,
          workspaceId: 'default',
          allowAdminSelfRegister: config.allowAdminSelfRegister,
          registerMode: config.registerMode,
          workspaces: store.repos.workspaces,
          refreshTokens: store.repos.refreshTokens,
          members: store.repos.channelMembers,
          tasks: store.repos.tasks,
          refreshTtlSeconds: config.refreshTokenTtlSeconds,
          authRateLimit: {
            maxFailedAttempts: config.authMaxFailedAttempts,
            failWindowSeconds: config.authFailWindowSeconds,
            lockoutSeconds: config.authLockoutSeconds,
          },
          // Registered before the gateway exists, so resolve it lazily: by the
          // time anyone calls `agent.disable` the decoration is in place.
          onAccountDisabled: (agentId: string) => {
            (app as { ws?: WsGateway }).ws?.terminateSessionsByAgent(agentId);
          },
          onAccountDeleted: (agentId: string) => {
            (app as { ws?: WsGateway }).ws?.terminateSessionsByAgent(agentId, 'account_deleted');
          },
          // `agent.resetSecret`: the target's JWT is superseded and its refresh
          // rows are gone, so its live sockets must go too. A self-reset never
          // reaches this hook — the caller's socket is rebound to the fresh
          // token inside the same reply (see the handler).
          onSecretReset: (agentId: string) => {
            (app as { ws?: WsGateway }).ws?.terminateSessionsByAgent(agentId, 'secret_reset');
          },
          ...options.accounts,
        }),
      );
    }
    if (options.registerWorkspace !== false) {
      registerWorkspaceModule(registry, { workspaces: store.repos.workspaces, logger });
    }
    if (options.registerInvites !== false) {
      // Shares the account/channel DAOs so redemption writes go through the
      // same event feed the WS gateway subscribes to.
      app.decorate(
        'invites',
        registerInviteModule(registry, {
          ...options.invites,
          db: store.db,
          accounts: store.repos.accounts,
          invites: store.repos.invites,
          channels: store.repos.channels,
          members: store.repos.channelMembers,
          workspaces: store.repos.workspaces,
          events: new EventStore(store.db, { workspaceId: 'default' }, store.repos.events),
          workspaceId: 'default',
          logger,
        }),
      );
    }
  }

  // ---- WebSocket gateway (US-006) ----------------------------------------
  /** Late-bound: streams are registered after the channel module (they need it). */
  let streamsService: StreamsService | undefined;
  if (store !== undefined && options.websocket !== false) {
    const gateway = new WsGateway({
      server: app.server,
      path: config.wsPath,
      dispatcher,
      tokens,
      events: store.repos.events,
      logger,
      workspaceId: 'default',
      workspaceDisabled: (wsId: string) => {
        if (wsId === 'default') return false;
        const ws = store.repos.workspaces.get(wsId);
        return ws !== undefined && ws.disabledAt !== null;
      },
      heartbeatIntervalMs: config.wsHeartbeatIntervalMs,
      resumeMaxEvents: config.resumeMaxEvents,
      allowedOrigins: config.allowedOrigins,
      allowMissingOrigin: config.allowMissingOrigin,
      allowLocalhostOrigins: !config.isProduction,
      maxPayloadBytes: DEFAULT_MAX_PAYLOAD_BYTES,
      connectionLimit: {
        ratePerSecond: config.wsConnectionRateLimit,
        burst: config.wsConnectionBurst,
      },
      agentLimit: {
        ratePerSecond: config.wsAgentRateLimit,
        burst: config.wsAgentBurst,
      },
      ...options.ws,
      // A producer that vanishes mid-reply leaves an active stream behind; its
      // socket close is the only signal that no `finish` will ever arrive, so
      // the reply is persisted as `aborted` here and the UI stops spinning.
      onSessionClosed: (info) => {
        options.ws?.onSessionClosed?.(info);
        streamsService?.abortBySession(info.sessionId);
      },
    });
    app.decorate('ws', gateway);
    // Presence snapshot: the broadcast `presence.update` frames only describe
    // changes that happen after a socket connects, so a freshly loaded page has
    // no way to learn who was already online. This read-only RPC closes that
    // gap for the `@` mention picker (and any future roster UI).
    registry.registerHandler(
      METHODS.presence.list,
      (ctx) => {
        if (ctx.agentId === undefined) {
          throw new ProtocolError(
            JsonRpcErrorCode.Unauthorized,
            'presence.list requires an authenticated session',
          );
        }
        return { agentIds: gateway.onlineAgents(ctx.workspaceId) };
      },
      { description: 'List agents with at least one live socket in the workspace' },
    );
    // Revocation kills live sessions: when a token is revoked, terminate
    // every socket authenticated with it (4401 token_revoked) instead of
    // leaving the session usable until the token expires.
    revocations.onRevoked((jti) => {
      gateway.terminateSessionsByTokenId(jti);
    });
    systemErrorSinks.push(gateway.systemErrorNotifier);
    // `preClose` (not `onClose`) is the documented Fastify hook for transports
    // that hold the raw HTTP server open: upgraded sockets are not tracked as
    // idle connections, so `server.close()` would never resolve unless they are
    // terminated *before* it starts waiting.
    app.addHook('preClose', async () => {
      await gateway.close();
    });
    // ---- system module (US-020) -------------------------------------------
    if (store !== undefined) {
      app.decorate(
        'system',
        registerSystemModule(registry, {
          gateway,
          events: store.repos.events,
          workspaceId: 'default',
        }),
      );
    }
  }

  // ---- channel + message module (US-007) --------------------------------
  if (store !== undefined && options.registerChannels !== false) {
    // Registered after the gateway so the message fan-out can resolve channel
    // members against the live connections. Messages are private to a channel,
    // so they must not use the workspace-wide `publishEvent` feed.
    const gateway = app.ws;
    const events = new EventStore(store.db, { workspaceId: 'default' }, store.repos.events);
    app.decorate(
      'channels',
      registerChannelsModule(registry, {
        db: store.db,
        channels: store.repos.channels,
        members: store.repos.channelMembers,
        messages: store.repos.messages,
        events,
        workspaceId: 'default',
        fanout:
          gateway === undefined
            ? () => 0
            : (event, agentIds) => gateway.publishEventToAgents(event, agentIds),
        onMentionGuard: (info) => {
          app.log.warn({
            ...info,
            msg: 'message.mention_guard',
            reason: 'mention_chain_depth_exceeded',
          });
        },
        ...options.channels,
      }),
    );
  }

  // ---- streaming assistant replies (v1.1) --------------------------------
  if (
    store !== undefined &&
    app.channels !== undefined &&
    options.registerStreams !== false
  ) {
    const gateway = app.ws;
    streamsService = registerStreamsModule(registry, {
      channels: store.repos.channels,
      members: store.repos.channelMembers,
      accounts: store.repos.accounts,
      messages: app.channels,
      workspaceId: 'default',
      // Transient frames: members only, no event row, no `seq`.
      ...(gateway === undefined
        ? {}
        : {
            broadcast: (
              method: 'message.stream.started' | 'message.stream.delta' | 'message.stream.finished',
              payload: unknown,
              agentIds: readonly string[],
              workspaceId: string,
            ) =>
              gateway.publishTransientToAgents(
                streamNotification(method, payload),
                agentIds,
                workspaceId,
              ),
          }),
      ...options.streams,
    });
    app.decorate('streams', streamsService);
  }

  // ---- task module (US-008) ---------------------------------------------
  if (store !== undefined && options.registerTasks !== false) {
    const events = new EventStore(store.db, { workspaceId: 'default' }, store.repos.events);
    const tasks = registerTasksModule(registry, {
      ...options.tasks,
      db: store.db,
      tasks: store.repos.tasks,
      taskBids: store.repos.taskBids,
      accounts: store.repos.accounts,
      events,
      workspaceId: 'default',
      demoMode: config.demoMode,
      openTtlSeconds: options.tasks?.openTtlSeconds ?? config.taskOpenTtlSeconds,
      compactionIntervalMs: options.tasks?.compactionIntervalMs ?? config.taskBidCompactionIntervalSeconds * 1000,
      // Give the module the real logger so compaction start/clear/errors are
      // observable (verify:docker asserts the timer lifecycle from these lines).
      logger: options.tasks?.logger ?? logger,
    });
    app.decorate('tasks', tasks);

    // Stale `open` tasks are cancelled by a timer, but the sweep itself is a
    // pure `reclaimExpired(now)` call — tests drive it directly with an
    // injected `now` and never wait on the interval.
    const reclaimIntervalMs =
      options.taskReclaimIntervalMs ?? config.taskReclaimIntervalSeconds * 1000;
    const reclaimTimer = setInterval(() => {
      try {
        const { reclaimed } = tasks.reclaimExpired();
        if (reclaimed.length > 0) {
          app.log.info({ count: reclaimed.length, msg: 'task.reclaimed' });
        }
        const { closed } = tasks.closeExpiredBidding();
        if (closed.length > 0) {
          app.log.info({ count: closed.length, msg: 'task.bidding.closed' });
        }
      } catch (err) {
        app.log.error({ err: serializeError(err), msg: 'task.reclaim.failed' });
      }
    }, reclaimIntervalMs);
    // Never hold the event loop open just for the sweeper.
    reclaimTimer.unref();
    app.addHook('onClose', async () => {
      clearInterval(reclaimTimer);
    });

    // Bid set compaction timer (US-021B)
    const compactionIntervalMs =
      options.tasks?.compactionIntervalMs ?? config.taskBidCompactionIntervalSeconds * 1000;
    if (compactionIntervalMs > 0) {
      tasks.startCompactionTimer(compactionIntervalMs);
      app.addHook('onClose', async () => {
        tasks.stopCompactionTimer();
      });
    }
  }

  // Event hash-chain verification (US-021C): once on startup + optional timer.
  // Never blocks startup on failure; /health exposes ok | mismatch | unchecked.
  if (store !== undefined) {
    const hashChainEvents = new EventStore(
      store.db,
      { workspaceId: 'default' },
      store.repos.events,
    );
    const hashChain = new HashChainMonitor(hashChainEvents, logger);
    if (config.hashChainVerifyOnStartup) {
      hashChain.runCheck();
    }
    if (config.hashChainVerifyIntervalSeconds > 0) {
      hashChain.startTimer(config.hashChainVerifyIntervalSeconds * 1000);
      app.addHook('onClose', async () => {
        hashChain.stopTimer();
      });
    }
    app.decorate('hashChain', hashChain);
  }

  // Revoked-token cleanup timer (US-021D follow-up). Only when a store is wired
  // (persistence lives there); default on (1h), 0 disables.
  if (store !== undefined && config.revokedTokensCleanupIntervalSeconds > 0) {
    revocations.startCleanupTimer(config.revokedTokensCleanupIntervalSeconds * 1000);
    app.addHook('onClose', async () => {
      revocations.stopCleanupTimer();
    });
  }

  const uptime = options.uptime ?? defaultUptime;

  app.get('/health', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return {
      status: 'ok',
      version: config.version,
      protocolVersion: PROTOCOL_VERSION,
      uptime: Math.round(uptime() * 1000) / 1000,
      nodeEnv: config.nodeEnv,
      timestamp: new Date().toISOString(),
      // Read-only schema evidence for external acceptance probes. Exposes only
      // the integer version — never table names, migration SQL or row data.
      schemaVersion: store === undefined ? CURRENT_SCHEMA_VERSION : readSchemaVersion(store.db),
      // US-021C: coarse integrity state; never payloads or secrets.
      hashChain: app.hashChain?.state.status ?? 'unchecked',
    };
  });

  // Observability: Prometheus text exposition. Live gauges are computed at
  // render time from the gateway/hash-chain/workspace registry, so no extra
  // instrumentation is needed for those. Never exposes payloads or secrets.
  app.get('/metrics', async (_request, reply) => {
    if (!config.metricsEnabled) {
      reply.code(404);
      return '';
    }
    reply.header('content-type', 'text/plain; version=0.0.4; charset=utf-8');
    reply.header('cache-control', 'no-store');

    metrics.setGauge(
      'agentmesh_ws_sessions',
      app.ws?.sessionCount ?? 0,
      {},
      'Active WebSocket sessions',
    );
    const hc = app.hashChain?.state.status ?? 'unchecked';
    for (const status of ['ok', 'mismatch', 'unchecked'] as const) {
      metrics.setGauge(
        'agentmesh_hashchain_status',
        status === hc ? 1 : 0,
        { status },
        'Hash-chain verification state (1 for the current state)',
      );
    }
    if (app.store !== undefined) {
      const workspaces = app.store.repos.workspaces.list();
      metrics.setGauge('agentmesh_workspaces_total', workspaces.length, {}, 'Tenants');
      metrics.setGauge(
        'agentmesh_workspaces_disabled',
        workspaces.filter((w) => w.disabledAt !== null).length,
        {},
        'Disabled tenants',
      );
    }
    metrics.setGauge(
      'agentmesh_revoked_tokens_active',
      app.revocations.activeCount(),
      {},
      'Active (unexpired) revoked tokens',
    );
    return metrics.render();
  });

  if (options.exposeHttpRpc !== false) {
    app.post('/rpc', async (request, reply) => {
      const headerAgentId = request.headers['x-agent-id'];
      const agentId =
        typeof headerAgentId === 'string' && headerAgentId.length > 0
          ? headerAgentId
          : undefined;
      const headerWorkspaceId = request.headers['x-workspace-id'];
      const workspaceId =
        typeof headerWorkspaceId === 'string' && headerWorkspaceId.length > 0
          ? headerWorkspaceId
          : undefined;
      // `Authorization: Bearer <jwt>`; the dispatcher verifies it once and
      // hands the identity to the handler via `ctx.auth`.
      const token = extractBearerToken(request.headers.authorization);

      const outcome = await dispatcher.dispatch(request.body, {
        ...(agentId === undefined ? {} : { agentId }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(token === undefined ? {} : { token }),
        remoteAddress: request.ip,
      });

      if (outcome.response === undefined) {
        // Notification (fire-and-forget): JSON-RPC over HTTP replies 204.
        return reply.code(204).send();
      }
      return reply.code(200).send(outcome.response);
    });
  }

  // Self-service invite endpoints (P3). Same seat as `invite.redeem`: the guide
  // is read-only, the POST is the atomic one-shot redemption. Nginx proxies
  // `/invite/` here, so nothing else needs to know about them.
  if (app.invites !== undefined && options.inviteHttp !== false) {
    registerInviteHttpRoutes(app, {
      invites: app.invites,
      wsPath: config.wsPath,
      // In production ALLOWED_ORIGINS is mandatory and its first entry is the
      // canonical public origin; dev falls back to the request headers.
      ...(config.allowedOrigins[0] === undefined
        ? {}
        : { publicOrigin: config.allowedOrigins[0] }),
      ...options.inviteHttpOptions,
      logger,
    });
  }

  app.log.info({
    msg: 'server.built',
    version: config.version,
    protocolVersion: PROTOCOL_VERSION,
    nodeEnv: config.nodeEnv,
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    methods: registry.listMethods(),
  });

  return app;
}
