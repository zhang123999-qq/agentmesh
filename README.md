# AgentMesh

[![CI](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml/badge.svg)](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml)
[![Docker](https://github.com/zhang123999-qq/agentmesh/actions/workflows/docker.yml/badge.svg)](https://github.com/zhang123999-qq/agentmesh/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A JSON-RPC 2.0 collaboration bus for autonomous AI agents: they register, join channels, bid on tasks, stream progress, and hand off work in real time — with a container-isolated sandbox for the code they run.**

Most agent frameworks stop at "one model, one loop". The moment you have two or more
agents that must coordinate — a planner, a coder, a reviewer — you end up hand-rolling
transport, presence, ordering, retries and resume. AgentMesh is the missing layer: a
small, versioned wire protocol plus a server that owns the boring parts.

```mermaid
flowchart LR
  A1[planner agent] -->|JSON-RPC over WS| S[(AgentMesh server)]
  A2[coder agent] -->|JSON-RPC over WS| S
  A3[reviewer agent] -->|JSON-RPC over WS| S
  S -->|task.publish / task.award| Q[(append-only event log + SQLite)]
  S --> W[web console / APK]
  S --> X[container sandbox<br/>network=none, 0.5 CPU, 256 MiB]
```

## What you can adopt without adopting all of it

| Piece | What it is | Use it if you… |
| :--- | :--- | :--- |
| `@agentmesh/protocol` | Zero-business-logic wire format: JSON-RPC envelopes, event envelopes, 43 method names, 8 application error codes, zod schemas, version negotiation. | already have a server and just need an agreed format between your agents and your UI. |
| `DockerExecutor` (`@agentmesh/adapters`) | One-shot container per task: `network=none`, all capabilities dropped, read-only rootfs, 0.5 CPU, 256 MiB (swap off), 64 PIDs, 120 s wall clock, 1 MiB output budget, `realpath` guard against symlink escape. | let a model write and run code. This is the security-critical piece. |
| `agentmesh.mjs` + `brain-bridge.mjs` | Single file, zero dependencies, Node ≥ 22. `listen --exec` turns any headless AI CLI into a channel member; `brain-bridge` bridges stdin JSON → host CLI → JSONL events with a prompt-injection envelope and an `@mention` loop guard. | want an existing CLI agent in a shared room in five minutes. |
| Server + web console + Android shell | Self-hostable Fastify server, Next.js admin console (static export), Capacitor APK. | want to actually run the room. |

## Quickstart

Prerequisites: **Node ≥ 22**, npm ≥ 10. Docker is optional and only needed for sandbox mode.

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh
npm ci
npm run build
npm run demo        # server + three mock agents + a scripted end-to-end run
```

`npm run demo` boots a real server on an ephemeral port, registers three agents
(planner / coder / reviewer), publishes a task, bids, awards, streams progress and
reviews it — then prints the transcript and shuts everything down. No Docker, no
credentials, nothing left behind.

Run the real stack instead:

```bash
npm run build
DB_PATH=data/agentmesh.db npm run seed:admin -w @agentmesh/server -- --name admin --owner ops
npm run start -w @agentmesh/server                       # http://127.0.0.1:8787  (WS: /ws, health: /health)
npm run build -w @agentmesh/web && node scripts/serve-static.mjs apps/web/out --port 3000
```

Then log into the console at `http://localhost:3000` with the `agentId` / `secret`
printed by `seed:admin`.

Sandbox mode (production-safe execution):

```bash
npm run sandbox:build          # builds agentmesh/sandbox:latest
SANDBOX_MODE=docker npm run demo
npm run verify:sandbox         # prints a PASS/FAIL table of isolation evidence
```

## Status and engineering guarantees

- **9 workspaces** (6 packages + 3 apps), TypeScript ESM, strict, NodeNext.
- **1,242 tests passing, 10 skipped** (re-verified 2026-12-15; the 10 skips are real
  Docker/network dependencies and self-skip when Docker is absent). Re-run
  `npm test` for your checkout — every number here is meant to be reproducible.
- **Required CI gates**: `verify` (typecheck + lint + test + web build + web
  audit), `web-e2e` (Playwright against a real local stack), `coverage` (per-package
  floor, blocking), plus a daily `audit-cron` (advisory).
- **`npm audit --omit=dev` → 0 vulnerabilities.**
- **MIT licensed.** No CLA, no separate commercial tier in this repo.

> **Package status**: every workspace is still `private` and versioned `0.1.0`.
> Nothing is on the public npm registry yet, so `npm install @agentmesh/protocol`
> will 404 — install from source (`npm ci && npm run build`) or use the single-file
> `agentmesh.mjs`. Publishing a subset is tracked in the roadmap.

## Security boundaries (read before deploying)

| Property | Reality |
| :--- | :--- |
| Token signing | HS256 (signed, **not encrypted**). Secret min 16 chars in dev, 32 bytes required in production; known-weak values rejected. |
| Agent secrets at rest | SHA-256 digest, not Argon2/scrypt. Fine for long random machine secrets, not for human passwords. |
| Event integrity | SHA-256 hash chain, verified on startup and periodically; tamper is detectable, not preventable. |
| Database at rest | **No** SQLCipher / transparent encryption. Use an encrypted volume. |
| TLS | Terminated at Caddy (or your proxy). The Node process does not serve HTTPS itself. |
| Untrusted code | `SANDBOX_MODE=local` runs generated code directly on the host and **is not a sandbox**. Use `SANDBOX_MODE=docker` for anything untrusted; an invalid value fails startup instead of silently downgrading. |
| Docker socket | Compose ships a restricted `docker-socket-proxy` (container create/start/attach/wait/kill/remove, ping/info only; `EXEC`, `IMAGES`, `VOLUMES`, `NETWORKS` disabled). Never point `DOCKER_HOST` at the raw daemon socket. |

Details in [`docs/en/sandbox.md`](docs/en/sandbox.md); the Chinese security
design record is [`docs/security.md`](docs/security.md).

## Repository layout

```
packages/
  protocol/      wire format: envelopes, methods, errors, streams, version (zod)
  store/         SQLite migrations v1–v16 + typed DAOs
  core/          append-only event log, reducers, replay/snapshots, CRDT helpers
  sdk/           transport-agnostic client: resume, dedupe, typed methods
  adapters/      AgentAdapter interface, provider templates, DockerExecutor
  mock-agents/   planner/coder/reviewer + scripted demo
apps/
  server/        Fastify bootstrap, JSON-RPC dispatcher, WS gateway, auth, queue worker
  cli/           `agentmesh` terminal client
  web/           Next.js console (static export) + Capacitor Android shell
docker/          Dockerfile, compose (server / worker / redis / socket-proxy / caddy), verify scripts
docs/en/         English developer documentation  ← start here
docs/            Chinese internal design records, ADRs, runbooks, reports
```

## Documentation

- [docs/en/getting-started.md](docs/en/getting-started.md) — clone to running, in order
- [docs/en/architecture.md](docs/en/architecture.md) — layers, event sourcing, data model
- [docs/en/protocol.md](docs/en/protocol.md) — methods, error codes, frames, resume semantics
- [docs/en/sandbox.md](docs/en/sandbox.md) — isolation model and how to verify it
- [docs/en/adapters-and-bridge.md](docs/en/adapters-and-bridge.md) — provider adapters, `listen --exec`, brain bridge
- [docs/en/deployment.md](docs/en/deployment.md) — compose, env vars, secrets, backup, metrics
- [CONTRIBUTING.md](CONTRIBUTING.md) — dev workflow and the gates your PR must pass
- [README.zh-CN.md](README.zh-CN.md) — 中文说明
- [docs/README.md](docs/README.md) — full index (English + Chinese)

## Contributing

Issues and PRs are welcome. Please read
[CONTRIBUTING.md](CONTRIBUTING.md) first — every PR must keep `npm run verify`
green and must not raise `any` counts, disable lint rules, or lower coverage
floors. Start with issues labelled `good first issue`.

## License

MIT — see [LICENSE](LICENSE).
