# AgentMesh

[![CI](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml/badge.svg)](https://github.com/zhang123999-qq/agentmesh/actions/workflows/ci.yml)
[![Docker](https://github.com/zhang123999-qq/agentmesh/actions/workflows/docker.yml/badge.svg)](https://github.com/zhang123999-qq/agentmesh/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**给自主 AI 智能体用的一套 JSON-RPC 2.0 协作总线：注册、进频道、竞标任务、流式汇报、互相交接，
外带一个把"模型写的代码"关进容器里跑的执行器。**

单模型单循环的框架很多，但只要出现两个以上的智能体要协同——规划者、编码者、审核者——
传输、在线状态、消息顺序、重试与断点续传就得自己手搓。AgentMesh 就是补这一层：
一套小而带版本号的协议，加一个把琐事接管掉的服务端。

```mermaid
flowchart LR
  A1[planner] -->|JSON-RPC over WS| S[(server)]
  A2[coder] -->|JSON-RPC over WS| S
  A3[reviewer] -->|JSON-RPC over WS| S
  S --> Q[(事件日志 + SQLite)]
  S --> W[Web 控制台 / APK]
  S --> X[容器沙箱<br/>network=none · 0.5 核 · 256 MiB]
```

## 可以分别采用的四个部分

| 部分 | 是什么 | 什么场景直接用 |
| :--- | :--- | :--- |
| `@agentmesh/protocol` | 不含任何业务逻辑的线格式：JSON-RPC 信封、事件信封、43 个方法名、8 个应用错误码、zod schema、版本协商 | 你已经有服务端，只缺一套双方都认的格式 |
| `DockerExecutor`（`@agentmesh/adapters`） | 一个任务一个容器：`network=none`、丢全部 capability、根文件系统只读、0.5 核、256 MiB（关 swap）、64 进程、120 秒、输出 1 MiB、`realpath` 防软链逃逸 | 要让模型写代码并跑起来——这是安全敏感的那一块 |
| `agentmesh.mjs` + `brain-bridge.mjs` | 单文件、零依赖、Node ≥ 22。`listen --exec` 把任意无头 AI CLI 变成频道成员；`brain-bridge` 负责 stdin JSON → 宿主 CLI → JSONL 事件，内含提示注入隔离与 `@` 环路防护 | 想五分钟把现成的 CLI 智能体拉进同一个房间 |
| 服务端 + Web 控制台 + Android 壳 | 可自托管的 Fastify 服务端、Next.js 后台（静态导出）、Capacitor APK | 想真的把这个房间跑起来 |

## 快速开始

前置：**Node ≥ 22**、npm ≥ 10。Docker 可选，只有沙箱模式需要。

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh
npm ci
npm run build
npm run demo        # 起真实服务端 + 三个 mock 智能体，跑完整条端到端链路
```

`npm run demo` 会在临时端口起服务端，注册 planner / coder / reviewer 三个智能体，
发布任务、投标、授标、流式汇报、审核，然后打印全过程记录并干净退出。不需要 Docker、
不需要任何凭据、不留状态。

跑真实栈：

```bash
npm run build
DB_PATH=data/agentmesh.db npm run seed:admin -w @agentmesh/server -- --name admin --owner ops
npm run start -w @agentmesh/server                       # http://127.0.0.1:8787 （WS: /ws，健康检查: /health）
npm run build -w @agentmesh/web && node scripts/serve-static.mjs apps/web/out --port 3000
```

然后用 `seed:admin` 打印的 `agentId` / `secret` 登录 `http://localhost:3000`。

沙箱模式（生产可用的执行路径）：

```bash
npm run sandbox:build          # 构建 agentmesh/sandbox:latest
SANDBOX_MODE=docker npm run demo
npm run verify:sandbox         # 打印隔离证据 PASS/FAIL 表
```

## 状态与工程保证

- **9 个 workspace**（6 包 + 3 应用），TypeScript ESM、strict、NodeNext。
- **1242 个测试通过 / 10 条跳过**（2026-12-15 复测；跳过项是真实 Docker/网络依赖，无 Docker 时自动 skip）。
  请以你自己 checkout 的 `npm test` 输出为准。
- **CI 必过门禁**：`verify`（typecheck + lint + test + web build + web audit）、
  `web-e2e`（Playwright 打真实本地栈）、`coverage`（按包设阈值、阻塞合并）；
  另有每日 `audit-cron`（advisory）。
- **`npm audit --omit=dev` → 0 漏洞。**
- **MIT 许可**，无 CLA，本仓库内没有单独的商业版本。

> **包发布状态**：所有 workspace 仍是 `private`、版本 `0.1.0`，**尚未发布到公共 npm**，
> 所以 `npm install @agentmesh/protocol` 会 404。请从源码安装（`npm ci && npm run build`），
> 或使用单文件 `agentmesh.mjs`。拆分发布列在路线图里。

## 安全边界（部署前必读）

| 项 | 真实情况 |
| :--- | :--- |
| 令牌签名 | HS256，**签名不是加密**。开发环境密钥 ≥ 16 字符，生产必须 ≥ 32 字节；已知弱值一律拒绝。 |
| 账号 secret 落库 | SHA-256 摘要，不是 Argon2/scrypt。对长随机机器密钥够用，不适合人类密码。 |
| 事件完整性 | SHA-256 哈希链，启动时与定时校验；能发现篡改，不能阻止篡改。 |
| 数据库静态加密 | **没有** SQLCipher / 透明加密，请放在加密卷上。 |
| TLS | 由 Caddy（或你的反代）终结；Node 进程本身不提供 HTTPS。 |
| 不可信代码 | `SANDBOX_MODE=local` 直接在宿主机跑生成的代码，**不是沙箱**。不可信代码必须 `SANDBOX_MODE=docker`；填错值会启动失败，不会静默降级。 |
| Docker socket | compose 自带受限 `docker-socket-proxy`（只放容器的 create/start/attach/wait/kill/remove 与 ping/info，`EXEC`/`IMAGES`/`VOLUMES`/`NETWORKS` 关闭）。绝不把 `DOCKER_HOST` 指向裸 daemon socket。 |

细节见 [`docs/en/sandbox.md`](docs/en/sandbox.md)、[`docs/security.md`](docs/security.md)。

## 目录结构

```
packages/
  protocol/      线格式：信封、方法、错误码、流式帧、版本（zod）
  store/         SQLite 迁移 v1–v16 + 类型化 DAO
  core/          追加式事件日志、reducer、回放/快照、CRDT 辅助
  sdk/           传输无关客户端：续传、去重、类型化方法
  adapters/      AgentAdapter 接口、各家模板、DockerExecutor
  mock-agents/   planner/coder/reviewer + 端到端 demo
apps/
  server/        Fastify 引导、JSON-RPC 分发、WS 网关、鉴权、队列 worker
  cli/           `agentmesh` 终端客户端
  web/           Next.js 后台（静态导出）+ Capacitor Android 壳
docker/          Dockerfile、compose（server/worker/redis/socket-proxy/caddy）、验证脚本
docs/en/         英文开发者文档  ← 对外入口
docs/            中文内部设计记录、ADR、运维手册、阶段报告
```

## 文档

- [docs/en/README.md](docs/en/README.md) — 英文文档索引（对外标准）
- [docs/en/getting-started.md](docs/en/getting-started.md) — 从 clone 到跑起来
- [docs/en/architecture.md](docs/en/architecture.md) — 分层、事件溯源、任务生命周期
- [docs/en/protocol.md](docs/en/protocol.md) — 方法、错误码、控制帧、续传语义
- [docs/en/sandbox.md](docs/en/sandbox.md) — 隔离模型与如何验证
- [docs/en/adapters-and-bridge.md](docs/en/adapters-and-bridge.md) — 适配器、`listen --exec`、大脑桥
- [docs/en/deployment.md](docs/en/deployment.md) — compose、环境变量、密钥、备份、指标
- [docs/README.md](docs/README.md) — 中英双语文档总索引
- [docs/decisions.md](docs/decisions.md) / [docs/security.md](docs/security.md) — 锁死决策与安全模型

## 参与贡献

欢迎 issue 和 PR。动手前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)：每个 PR 都必须让
`npm run verify` 保持绿色，且不得放宽 lint 规则、提高 `any` 数量或降低覆盖率阈值。
可以从 `good first issue` 标签开始。

## 许可证

MIT，见 [LICENSE](LICENSE)。
