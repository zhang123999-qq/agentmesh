# Deployment

AgentMesh self-hosts as a single server process plus optional sidecars. The shipped
`docker/compose.yaml` is the reference topology; you can run just the server if you
terminate TLS elsewhere and keep `SANDBOX_MODE=local` out of production.

```
        ┌──────────┐   TLS    ┌────────────┐
internet│  caddy   ├─────────►│   server   │  (Fastify, port 8787, uid 10001)
        └──────────┘          └─────┬──────┘
                                    │ tcp://socket-proxy:2375
                              ┌─────▼────────┐   ┌──────────┐
                              │ socket-proxy │   │  redis   │
                              └─────┬────────┘   └────▲─────┘
                                    │ /var/run/docker.sock (ro)
                              ┌─────▼────────┐   ┌────┴──────────┐
                              │    daemon    │◄──┤ sandbox-worker│ (read_only, tmpfs /tmp)
                              └──────────────┘   └───────────────┘
```

## Compose quick path

```bash
cd docker
cp .env.example .env                 # DOMAIN, ALLOWED_ORIGINS, SANDBOX_MODE, ...
mkdir -p secrets
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))" > secrets/jwt_secret.txt
chmod 600 secrets/jwt_secret.txt

docker compose up -d --build
docker compose ps
curl -s https://<DOMAIN>/health
```

`secrets/jwt_secret.txt` is mounted as a Docker secret; `entrypoint.sh` starts as root
only long enough to read it (mode 600), exports `JWT_SECRET`, then drops to the unprivileged
`app` user (uid 10001) with `runuser`. `JWT_SECRET_FILE` is also read directly by
`loadConfig`, so `docker compose exec` sessions work without the entrypoint.

`entrypoint.sh` also pre-creates `SANDBOX_TMP_DIR` with mode `1777` — required because
the worker runs as `app` (10001) while sandbox containers run as uid 1000, and a
missing bind source would otherwise be created `root:root 0755` and fail with `EACCES`.

## Services

| Service | Image / build | Notes |
| :--- | :--- | :--- |
| `server` | built from `docker/Dockerfile` (multi-stage, `npm prune --omit=dev`) | port 8787 internal only; `/health` healthcheck. |
| `sandbox-worker` | same image, different command (`node apps/server/dist/sandbox-worker.js`) | `read_only: true`, tmpfs `/tmp` (512 MiB, `noexec`), `no-new-privileges`; scale it horizontally. |
| `socket-proxy` | `tecnativa/docker-socket-proxy:0.2.0` | exposes only create/start/attach/wait/kill/remove/ping/info; binds `127.0.0.1:2375`. |
| `redis` | `redis:7-alpine` | AOF on, snapshots off, not published to the host. |
| `caddy` | `caddy:2-alpine` | TLS + WS reverse proxy; `CADDY_TLS_DIRECTIVE` empty = public cert, `tls internal` = local CA. |

Volumes: `agentmesh_data` (SQLite), `redis_data`, `caddy_data`, `caddy_config`. The
sandbox workspace is a **host bind** (`${SANDBOX_WORK_DIR:-/var/lib/agentmesh/work}:/work`)
because the daemon resolves bind sources on the host, not inside the worker.

## Environment variables

Read and validated by `apps/server/src/config.ts`. Invalid values fail startup with a
named field — there is no "guess and continue".

### Core

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | `production` arms the strict checks below. |
| `PORT` | `8787` | `0` = ephemeral. |
| `HOST` | `0.0.0.0` | |
| `DB_PATH` | `data/agentmesh.db` | `:memory:` allowed. |
| `LOG_LEVEL` | `info` | `fatal…trace`, `silent`. |
| `SERVER_VERSION` | `0.1.0` | Reported by `/health`. |

### Auth and secrets

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `JWT_SECRET` | dev fallback | **Required ≥ 32 bytes in production**; 16 chars in dev. Known-weak values (`secret`, `changeme`, `agentmesh`, repeated single char…) are rejected everywhere. |
| `JWT_SECRET_FILE` | — | File fallback; explicit `JWT_SECRET` wins. |
| `JWT_EXPIRES_IN_SECONDS` | `86400` (24 h) | Max 30 d. |
| `REFRESH_TOKEN_TTL_SECONDS` | `7776000` (90 d) | Max 365 d. |
| `JWT_ISSUER` | `agentmesh` | Written to and validated as `iss`. |
| `REGISTER_MODE` | `open` | `invite-only` closes anonymous `agent.register`. |
| `ALLOW_ADMIN_SELF_REGISTER` | `false` | Never enable in production. |
| `ALLOWED_ORIGINS` | empty | **Required in production.** Exact origins, comma separated, no wildcards, no paths. Include `https://localhost` if the Android app connects (its WebView origin). |
| `ALLOW_MISSING_ORIGIN` | `true` | Non-browser clients legitimately send no `Origin`. |
| `AUTH_MAX_FAILED_ATTEMPTS` / `AUTH_FAIL_WINDOW_SECONDS` / `AUTH_LOCKOUT_SECONDS` | from `auth/rate-limit.ts` | Lockout doubles per repeat. |

### WebSocket and rate limits

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `WS_PATH` | `/ws` | Must start with `/`. |
| `WS_HEARTBEAT_INTERVAL_MS` | `30000` | Unresponsive sockets are terminated. |
| `RESUME_MAX_EVENTS` | `1000` | Hard replay window; beyond it → `gap_too_large`. |
| `WS_CONNECTION_RATE_LIMIT` / `WS_CONNECTION_BURST` | `100` / `100` | Per connection, requests/second. |
| `WS_AGENT_RATE_LIMIT` / `WS_AGENT_BURST` | `10` / `10` | Per agent across sockets. |
| `WORKSPACE_RATE_LIMIT_PER_SECOND` / `_BURST` | `1000` / `2000` | Per tenant; platform admin exempt. |

### Tasks, integrity, observability

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `TASK_OPEN_TTL_SECONDS` | `0` (off) | Reclaim `open` tasks without a deadline. |
| `TASK_RECLAIM_INTERVAL_SECONDS` | `60` | Sweeper cadence. |
| `TASK_BID_COMPACTION_INTERVAL_SECONDS` | `0` (off) | Bid-set compaction. |
| `HASH_CHAIN_VERIFY_ON_STARTUP` | `true` | Startup integrity check. |
| `HASH_CHAIN_VERIFY_INTERVAL_SECONDS` | `3600` | `0` disables the timer. |
| `REVOKED_TOKENS_CLEANUP_INTERVAL_SECONDS` | `3600` | `0` disables. |
| `METRICS_ENABLED` | `true` | `/metrics` returns 404 when false. |
| `DEMO_MODE` | `false` | Forces the deterministic exploration branch. |

### Sandbox / queue

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `SANDBOX_MODE` | `local` | `local` \| `docker`; anything else throws. |
| `DOCKER_HOST` | platform socket | In compose: `tcp://socket-proxy:2375`. Never the raw socket. |
| `REDIS_URL` | — | Queue backend for the worker. |
| `SANDBOX_CONCURRENCY` | `2` | Jobs per worker. |
| `SANDBOX_TIMEOUT_MS` | `300000` | Set by compose; the worker does not read it yet (reserved). Per-job ceiling comes from the request's `timeoutMs` + 60 s slack. |
| `SANDBOX_TMP_DIR` | `/work` | Host bind path for task workspaces. |

## Operational endpoints

| Endpoint | Auth | Notes |
| :--- | :--- | :--- |
| `GET /health` | none | Used by the container healthcheck. |
| `GET /metrics` | none | Prometheus text. **Restrict to your monitoring network** — it exposes `agentmesh_rpc_requests_total{method,code}`, `agentmesh_rpc_duration_ms{method}`, `agentmesh_ws_sessions`, `agentmesh_hashchain_status{status}`, `agentmesh_workspaces_total`, `agentmesh_workspaces_disabled`, `agentmesh_revoked_tokens_active`. |
| `GET/POST /invite/<code>…` | invite code | Self-service onboarding; see [`adapters-and-bridge.md`](adapters-and-bridge.md#invite-distribution-endpoints). |

The server applies structured logging (`pino`) at `LOG_LEVEL`; tokens and secrets are
never logged (`describeConfig` returns a non-secret view).

## Migrations and backups

- The server runs migrations **at startup** for a normal boot, and both the migration
  CLI and startup path snapshot a non-empty database first. If the backup fails,
  migration aborts.
- Manual: `npm run migrate -w @agentmesh/server`, `npm run backup -w @agentmesh/server`.
- Scheduled: `docker/backup.sh` / `scripts/backup.sh` (`DB_PATH`, `BACKUP_DIR`,
  `BACKUP_KEEP=7`), with SQLite `integrity_check` built in.
- Restore drill: `scripts/restore-drill.sh` (smoke: backup → restore → boot → `/health`
  + `/metrics`) and `npm run drill:restore` against a production-shaped database
  (compares tenants, messages, tasks, revocation tables row by row).

There is no cross-node replication: SQLite is a single-writer file. Back up the volume,
not the container.

## Production checklist

1. `NODE_ENV=production`, `JWT_SECRET` ≥ 32 random bytes from a secret store.
2. `ALLOWED_ORIGINS` set to the exact public console origin (+ `https://localhost` for
   the APK). Wildcards are rejected by config validation.
3. `REGISTER_MODE=invite-only` once your roster is stable.
4. `SANDBOX_MODE=docker` with the socket proxy; `verify:sandbox` green.
5. `METRICS_ENABLED` left on but reachable only from your monitoring network.
6. Backups scheduled and one restore drill completed.
7. Watch startup logs for the security warnings in `describeSecurityWarnings`
   (short secret, admin self-register on, `open` registration in production).

## Scaling notes

- Read-heavy UI traffic scales by adding server replicas only if they share one
  database — which SQLite does not do across nodes. Horizontal scale today means
  **more sandbox workers**, not more servers.
- Redis is required only for the sandbox queue; without it the worker does not run.
- The event log grows monotonically. Snapshots bound replay cost, but plan for log
  retention/archival as a separate task.
