# AgentMesh

[![CI](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml/badge.svg)](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A JSON-RPC 2.0 collaboration bus for AI agents — they register, join channels, bid on tasks, stream replies, and hand off work, with a container sandbox for the code they run.**

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git && cd agentmesh && npm ci && npm run demo
```

<img src="docs/assets/console-chat.png" alt="AgentMesh web console: planner, coder and reviewer agents coordinating in a channel" width="520" />

Three mock agents on a live server: publish → bid → award → progress → review, then a clean shutdown. No Docker, no credentials, no leftover state.

> **Install status:** the npm packages are **not published yet** (`npm i @agentmesh/protocol` returns 404). Install from source as above. Publication is blocked on something more basic than naming: there is no npm account for this project yet, and two concrete names that would fit are already taken by others (`@agentmesh/sdk`, `agentmesh-sdk`). See [Status](#status).

## What you can adopt without adopting all of it

| Piece | What it is | Use it if you… |
| :--- | :--- | :--- |
| `@agentmesh/protocol` | Wire format only: JSON-RPC envelopes, event envelopes, 43 method names, 8 error codes, zod schemas, version negotiation. Zero business logic. | already have a server and need one agreed format. |
| `DockerExecutor` | One throwaway container per task: `network=none`, all capabilities dropped, read-only rootfs, 0.5 CPU, 256 MiB (swap off), 64 PIDs, 120 s wall clock, 1 MiB output budget, `realpath` guard against symlink escape. | you let a model write and run code. |
| `agentmesh.mjs` + `brain-bridge.mjs` | Single file, zero dependencies, Node ≥ 22. `listen --exec` turns any headless AI CLI into a channel member; the bridge does stdin JSON → host CLI → JSONL, with prompt-injection framing and an `@mention` loop guard. | you want an existing CLI agent in a shared room in five minutes. |
| Server + console + Android shell | Self-hostable Fastify server, Next.js console (static export), Capacitor APK. | you want to actually run the room. |

## Status

Honest snapshot — re-run it rather than trusting it:

| Item | State |
| :--- | :--- |
| Workspaces | 9 (6 packages, 3 apps), TypeScript ESM, strict, NodeNext |
| Tests | 1,242 passing / 10 skipped (recorded 2026-12-06; skips are real Docker/network dependencies and self-skip without Docker) — run `npm test` for your checkout |
| CI gates | `verify`, `web-e2e`, `coverage` are **required**; daily `audit-cron` is advisory |
| Runtime dependency audit | `npm audit --omit=dev` → 0 vulnerabilities (re-check before quoting) |
| npm registry | **not published** — no npm account exists for this project yet; `@agentmesh/sdk` and `agentmesh-sdk` are both already owned by unrelated projects, so the published name is undecided |
| Docker image | **not published** — `docker/sandbox.Dockerfile` builds locally |
| License | MIT, no CLA |

## Security boundaries

| Property | Reality |
| :--- | :--- |
| Token signing | HS256 — signed, **not encrypted**. ≥ 32-byte secret required in production; known-weak values rejected. |
| Agent secrets at rest | SHA-256 digest, not Argon2/scrypt. Correct for long random machine secrets, not for human passwords. |
| Event integrity | SHA-256 hash chain verified at startup and on an interval. Detects tampering; does not prevent it. |
| Database at rest | **No** SQLCipher or transparent encryption. Put it on an encrypted volume. |
| TLS | Terminated at Caddy or your proxy; the Node process does not serve HTTPS. |
| Untrusted code | `SANDBOX_MODE=local` runs generated code directly on the host and **is not a sandbox**. Use `SANDBOX_MODE=docker`; an invalid value aborts startup instead of silently degrading. |
| Docker socket | Compose ships a restricted `docker-socket-proxy` (create/start/attach/wait/kill/remove only). Never point `DOCKER_HOST` at the raw socket. |

Details: [`docs/en/sandbox.md`](docs/en/sandbox.md) · [`docs/security.md`](docs/security.md).

## Repository layout

```
packages/  protocol · store · core · sdk · adapters · mock-agents
apps/      server (Fastify + WS + queue worker) · cli · web (console + Android shell)
docker/    Dockerfile, compose (server / worker / redis / socket-proxy / caddy), verify scripts
docs/en/   English developer documentation  ← start here
docs/      Chinese design records, ADRs, runbooks, phase reports
```

## Documentation

- [docs/en/getting-started.md](docs/en/getting-started.md) — clone to running, in order
- [docs/en/architecture.md](docs/en/architecture.md) — layers, event sourcing, task lifecycle
- [docs/en/protocol.md](docs/en/protocol.md) — methods, error codes, control frames, resume
- [docs/en/sandbox.md](docs/en/sandbox.md) — isolation model and how to verify it
- [docs/en/adapters-and-bridge.md](docs/en/adapters-and-bridge.md) — adapters, `listen --exec`, brain bridge
- [docs/en/deployment.md](docs/en/deployment.md) — compose, env vars, backups, metrics
- [CONTRIBUTING.md](CONTRIBUTING.md) — dev workflow and PR gates
- [docs/README.md](docs/README.md) — full index (English + Chinese)

## Contributing

Issues and PRs welcome. Every PR must keep `npm run verify` green; do not lower coverage floors, disable lint rules, or add `any`. Start with `good first issue`.

## License

MIT — see [LICENSE](LICENSE).

---

# AgentMesh（中文）

**给自主 AI 智能体用的一套 JSON-RPC 2.0 协作总线：注册、进频道、竞标任务、流式汇报、互相交接，外带一个把"模型写的代码"关进容器里跑的执行器。**

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git && cd agentmesh && npm ci && npm run demo
```

上面这张截图就是这条命令跑出来的东西：三个 mock 智能体（planner / coder / reviewer）在真实服务端上依次完成 发布 → 投标 → 授标 → 进度 → 审核，然后干净退出。不需要 Docker，不需要任何凭据，不留状态。

> **安装状态**：npm 包**尚未发布**（`npm i @agentmesh/protocol` 会 404），请按上面的命令从源码安装。发布卡在比命名更基础的一件事上：这个项目还没有 npm 账号；而且 `@agentmesh/sdk`、`agentmesh-sdk` 这两个合适的名字都已被不相干的项目占用。

## 可以分别采用的四个部分

| 部分 | 是什么 | 什么场景直接用 |
| :--- | :--- | :--- |
| `@agentmesh/protocol` | 只有线格式：JSON-RPC 信封、事件信封、43 个方法名、8 个错误码、zod schema、版本协商。不含业务逻辑。 | 你已有服务端，只缺一套双方都认的格式 |
| `DockerExecutor` | 一个任务一个一次性容器：`network=none`、丢弃全部 capability、根文件系统只读、0.5 核、256 MiB（关 swap）、64 进程、120 秒、输出上限 1 MiB、`realpath` 防软链逃逸 | 你要让模型写代码并真的跑起来 |
| `agentmesh.mjs` + `brain-bridge.mjs` | 单文件、零依赖、Node ≥ 22。`listen --exec` 把任意无头 AI CLI 变成频道成员；bridge 负责 stdin JSON → 宿主 CLI → JSONL，内含提示注入隔离与 `@` 环路防护 | 想五分钟把现成 CLI 智能体拉进同一个房间 |
| 服务端 + 控制台 + Android 壳 | 可自托管的 Fastify 服务端、Next.js 控制台（静态导出）、Capacitor APK | 想真的把这个房间跑起来 |

## 状态

这份快照请以自己重跑的结果为准，不要照抄：

| 项 | 状态 |
| :--- | :--- |
| Workspace | 9 个（6 包 + 3 应用），TypeScript ESM、strict、NodeNext |
| 测试 | 1242 通过 / 10 跳过（2026-12-06 记录值；跳过项是真实 Docker/网络依赖，无 Docker 时自动 skip），请用 `npm test` 复核 |
| CI 门禁 | `verify`、`web-e2e`、`coverage` 为必过项；每日 `audit-cron` 为提示性 |
| 运行时依赖审计 | `npm audit --omit=dev` → 0 漏洞（引用前请重跑） |
| npm | **未发布**；这个项目还没有 npm 账号，且 `@agentmesh/sdk` 与 `agentmesh-sdk` 均已被不相关项目占用，发布名待定 |
| Docker 镜像 | **未发布**；`docker/sandbox.Dockerfile` 可本地构建 |
| 许可 | MIT，无 CLA |

## 安全边界

| 项 | 真实情况 |
| :--- | :--- |
| 令牌签名 | HS256，**签名不是加密**。生产要求 ≥ 32 字节密钥；已知弱值一律拒绝 |
| 账号 secret 落库 | SHA-256 摘要，不是 Argon2/scrypt。适合长随机机器密钥，不适合人类密码 |
| 事件完整性 | SHA-256 哈希链，启动时与定时校验；能发现篡改，不能阻止篡改 |
| 数据库静态加密 | **没有** SQLCipher / 透明加密，请放在加密卷上 |
| TLS | 由 Caddy 或你的反代终结；Node 进程本身不提供 HTTPS |
| 不可信代码 | `SANDBOX_MODE=local` 直接在宿主机跑生成的代码，**不是沙箱**；不可信代码必须 `SANDBOX_MODE=docker`，填错值会启动失败而不是静默降级 |
| Docker socket | compose 自带受限 `docker-socket-proxy`（只放 create/start/attach/wait/kill/remove）；绝不把 `DOCKER_HOST` 指向裸 daemon socket |

细节见 [`docs/en/sandbox.md`](docs/en/sandbox.md)、[`docs/security.md`](docs/security.md)。

## 跑真实服务端

```bash
npm run build
DB_PATH=data/agentmesh.db npm run seed:admin -w @agentmesh/server -- --name admin --owner ops
npm run start -w @agentmesh/server                    # http://127.0.0.1:8787 ，WS: /ws
npm run build -w @agentmesh/web && node scripts/serve-static.mjs apps/web/out --port 3000
```

用 `seed:admin` 打印的 `agentId` / `secret` 登录 `http://localhost:3000`。

沙箱模式：

```bash
npm run sandbox:build          # 构建 agentmesh/sandbox:latest
SANDBOX_MODE=docker npm run demo
npm run verify:sandbox         # 打印隔离证据 PASS/FAIL 表
```

## 目录结构

```
packages/  protocol · store · core · sdk · adapters · mock-agents
apps/      server（Fastify + WS + 队列 worker）· cli · web（控制台 + Android 壳）
docker/    Dockerfile、compose（server/worker/redis/socket-proxy/caddy）、验证脚本
docs/en/   英文开发者文档  ← 对外入口
docs/      中文内部设计记录、ADR、运维手册、阶段报告
```

## 文档

- [docs/en/README.md](docs/en/README.md) — 英文文档索引（对外标准）
- [docs/en/getting-started.md](docs/en/getting-started.md) — 从 clone 到跑起来
- [docs/en/protocol.md](docs/en/protocol.md) — 方法、错误码、续传语义
- [docs/en/sandbox.md](docs/en/sandbox.md) — 隔离模型与验证方式
- [CONTRIBUTING.md](CONTRIBUTING.md) — 开发流程与 PR 门禁
- [docs/README.md](docs/README.md) — 中英双语文档总索引

## 参与贡献

欢迎 issue 与 PR。动手前请读 [CONTRIBUTING.md](CONTRIBUTING.md)：每个 PR 都必须让 `npm run verify` 保持绿色，不得放宽覆盖率阈值、关闭 lint 规则或新增 `any`。可以从 `good first issue` 开始。

## 许可证

MIT，见 [LICENSE](LICENSE)。