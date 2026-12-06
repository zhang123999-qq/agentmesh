# 运维手册

## 部署前检查

- `NODE_ENV=production`，`JWT_SECRET` ≥32 bytes CSPRNG，通过密钥管理注入，不进代码/镜像。
- 反向代理终止 TLS；Node 只暴露 HTTP/ws。
- `ALLOWED_ORIGINS` 显式列出管理后台 origin；不要使用 `*`。
- `ALLOW_MISSING_ORIGIN=false` 可强制所有 WS 客户端带 Origin（浏览器管理端场景）。
- 数据目录 `mode 700`，并启用 OS/卷加密。
- 不设置 `ALLOW_ADMIN_SELF_REGISTER=true`；用 `seed:admin` 引导第一个 admin。
- CI 跑 `npm audit --audit-level=high`。

## 引导第一个 admin

```bash
npm run build
DB_PATH=data/agentmesh.db \
  npm run seed:admin -w @agentmesh/server -- --name admin --owner ops
```

- 输出一次 `secret: …`，只存 SHA-256 摘要；
- 用 `agent.authenticate { name, secret }` 换 JWT；
- 幂等：同名再次执行打印 `admin already exists ... (no changes)`。

## 丢失 admin secret / 账号恢复

`seed:admin` 没有 reset 模式。可选：

1. **恢复已停用账号**（推荐）：`agent.enable({ agentId })` —— admin-only，清空 `disabledAt` 并写 `agent.enabled` 审计；旧 JWT/refresh 不复活，需用新 secret 重新登录。
2. 先用 `agent.resetSecret` 重置该账号密钥（若还能以另一个 admin 登录）；
3. 若账号已无法使用且确定要放弃：先 `agent.disable`，再 `agent.delete` 物理删除，
   然后重新 `seed:admin` 同名创建；`agent.delete` 会清空未完成任务归属，但保留历史消息；
4. 不要临时打开 `ALLOW_ADMIN_SELF_REGISTER` 作为恢复捷径。

> `agent.delete` 仅能删**已停用**且非当前登录的账号；平台 admin 也不能删除自己。
> 删除前先备份数据库，审计事件 `agent.deleted` 不保存被删行内容。
> `agent.enable` 仅恢复停用标记，**不复活旧令牌**；被恢复账号需用新 secret 走 `agent.authenticate`。

## 管理员轮换 / 停用账号

- 凭据外流（旧 APK 内置 admin）后的替换顺序与验证清单见 `docs/runbooks/rotate-admin.md`。
- `agent.disable` 的效果是四层：立刻关闭该账号的活跃 socket（`4401 account_disabled`）、
  拒绝新登录与 token 续期、拒绝旧 token 的每个请求、追加 `account.disabled` 审计事件。
- 不能停用自己；平台 admin 只能由另一个平台 admin 停用；没有"最后一个 admin"保护，
  停旧号前先验证新号能登录。

## 管理后台清理（账号 / 频道 / 邀请）

入口都在 Web 后台，均有二次确认；对应 RPC 也可直接调用。删除前**先备份**，三类操作均不可恢复，
审计事件只记录操作者与资源标识，不保存被删行/消息正文。

- **已停用账号**：`/dashboard/agents` 的「删除」或 `agent.delete({ agentId })`。
  只能删已停用、非当前登录账号；同一事务清理频道成员、refresh token、未完成任务
  `assignee`，删除账号行并写 `agent.deleted`。删完该账号的未过期 access JWT 会因
  `accountGuard` 的 `account_not_found` 立即失效。
- **临时频道**：`/dashboard/channels` 的「删除」或
  `channel.delete({ channelId, force: true })`。默认主频道是工作区**最旧**频道
  （`created_at ASC, id ASC`），始终受保护；强制删除会清空该频道全部成员与消息，
  并写 `channel.deleted`（含实际 `memberCount` / `messagesDeleted`）。
- **失效邀请**：`/dashboard/agents` 邀请区单删或「一键清理失效记录」；
  `invite.delete({ inviteId })` 只接受 `exhausted` / `expired` / `revoked`，
  有效邀请需先 `invite.revoke`，删除写 `invite.deleted`。

核对清理结果：

```bash
# 账号是否还在（应无输出）
sqlite3 data/agentmesh.db "select id,name,disabled_at from accounts where id='agt_xxx';"
# 审计事件（按时间倒序）
sqlite3 data/agentmesh.db "select seq,type,ts from events where type in ('agent.deleted','channel.deleted','invite.deleted') order by seq desc limit 20;"
```

> 默认频道判定没有持久 `is_default` 字段；如果部署时第一个频道就是临时频道，它会被当成
> 主频道保护，无法通过 API 强制删除，只能改库或调整部署顺序。这是已知边界。

## JWT_SECRET 轮换

- 轮换会让**所有**已签发 token 立即失效（旧密钥无法验证新签名，新密钥无法验证旧 token）。
- 在维护窗口执行；通知所有 agent 重新 `agent.authenticate`。
- 当前没有 `kid`/JWKS/双密钥过渡；零停机轮换属于 US-022+。

## 备份与恢复

- SQLite 使用 WAL：备份 `agentmesh.db` + `-wal`/`-shm`，或先 `PRAGMA wal_checkpoint(TRUNCATE)`。
- 事件日志是事实源；快照是派生物，可删除重建。
- 恢复后 `epoch` 会变化（网关实例重启），客户端必须冷启动。

## 优雅关闭

`SIGINT`/`SIGTERM` → `app.close()`：

- Fastify `preClose` 关闭全部 WebSocket；
- reclaim 定时器 `clearInterval`；
- 自有的 SQLite 句柄关闭；
- pino 同步写 stdout，无未 flush 缓冲区。

## compaction 定时器（US-021B / `TASK_BID_COMPACTION_INTERVAL_SECONDS`）

- 默认关闭（`0`）。开启后每 N 秒运行一次 `runCompaction`，回收已过 `stableFrontier` 的
  bid tombstone（live bid 永不删除）；有实际回收时写 `task.compaction.completed` domain-only 事件。
- 定时器 start/clear 有结构化日志：`task.compaction.timer.started` / `task.compaction.timer.cleared`，
  `verify:docker` 依据这两条日志**显式断言**生命周期（不靠退出码推断）。
- **Linux 手工验证定时器清理**（Windows 上 `verify-local.mjs` 把 `compactionTimerCleared` 如实记为
  `n/a`，因为 Windows 不投递 SIGTERM）：

  ```bash
  npm run build
  PORT=18888 DB_PATH=/tmp/am.db JWT_SECRET=$(openssl rand -hex 32) \
    ALLOWED_ORIGINS=https://localhost LOG_LEVEL=info \
    TASK_BID_COMPACTION_INTERVAL_SECONDS=1 \
    node apps/server/dist/index.js > /tmp/am.log 2>&1 &
  pid=$!
  sleep 2
  grep -q 'task.compaction.timer.started' /tmp/am.log && echo 'started OK' || echo 'MISSING started'
  kill -TERM "$pid"; wait "$pid"
  grep -q 'task.compaction.timer.cleared' /tmp/am.log && echo 'cleared OK' || echo 'MISSING cleared'
  ```

## 健康检查

`GET /health` 返回 `status/version/protocolVersion/uptime/nodeEnv/timestamp/hashChain`。
WS 有心跳：连续 **2 轮**（`missedPings >= 2`）没有响应（原生 `pong` 或协议层 `ping` 任一）
才会 `terminate()`——单轮丢包或短暂锁屏不会误杀，代价是僵尸连接最多多留一个 interval
（默认 `WS_HEARTBEAT_INTERVAL_MS=30000`，即最多约 60 秒）。

### 哈希链完整性（US-021C）

- `/health.hashChain` 取值：`ok`（最近一次校验通过）/ `mismatch`（发现不一致或校验异常）/
  `unchecked`（尚未校验）。**不暴露**任何事件 payload 或 secret，仅状态。
- 校验时机：启动时一次 + 定时（`HASH_CHAIN_VERIFY_INTERVAL_SECONDS`，默认 `3600` 秒，`0` 关闭定时；
  `HASH_CHAIN_VERIFY_ON_STARTUP` 默认 `true`）。
- 结构化日志：`hashchain.verify.ok` / `hashchain.verify.mismatch`（含 `seq` + `aggregateId`）/
  `hashchain.timer.started` / `hashchain.timer.cleared`。
- **发现 mismatch 时**：服务不阻断、不停止写入（本地库可能被手动修改）。运维应：
  1) 看日志定位 `seq` + `aggregateId`；2) 从可信备份恢复（见「备份与恢复」）；
  3) 排查手动改库来源。链尾事件被篡改无法检测（无外部锚定，US-022+）。
- `verify:docker` 显式断言 `hashChainTimerStarted` / `hashChainTimerCleared`（Windows 记 `n/a`，
  Linux 必须为 true）。

## Docker 部署（US-018）

```bash
mkdir -p docker/secrets
openssl rand -base64 48 > docker/secrets/jwt_secret.txt
chmod 600 docker/secrets/jwt_secret.txt
ALLOWED_ORIGINS=https://localhost \
  docker compose -f docker/compose.yaml up -d --build
curl -kf https://localhost:8443/health
```

- **Secret**：只从 Docker secret `/run/secrets/jwt_secret` 注入；镜像/compose 不含明文。
  entrypoint 以 root 起读 600 文件后 `runuser` 降权到 `app` 再启动服务；`docker compose exec`
  的 CLI 经 `JWT_SECRET_FILE`（config 回退）读同一文件。
- **TLS**：Caddy 终止。生产设置 `DOMAIN=app.example.com`、
  `CADDY_TLS_DIRECTIVE=`（空）、`ALLOWED_ORIGINS=https://app.example.com`、
  `HTTPS_PORT=443 HTTP_PORT=80`。
- **Migrations**：启动自动迁移；独立幂等命令：
  ```bash
  docker compose exec server node apps/server/dist/cli/migrate.js --db /app/data/agentmesh.db
  ```
- **Admin**：
  ```bash
  docker compose exec server \
    node apps/server/dist/cli/seed-admin.js --name admin --owner ops
  ```
- **Backup**：
  ```bash
  docker compose exec server /usr/local/bin/agentmesh-backup
  ```
  恢复：停 server → 用备份替换 `/app/data/agentmesh.db`（先移除 `-wal`/`-shm`）→ 启动。
- **Graceful shutdown**：`docker compose stop -t 20`；`preClose` 关闭 WS、清理 reclaim
  定时器、关闭 SQLite。
- **JWT_SECRET 轮换**：替换 secret 后重启；所有 token 立即失效，需通知 agent 重新认证。
- **无 Docker 环境**：`npm run verify:docker` 等价验证 health / migrate / backup。

### 沙箱执行的生产部署（必须）

AI 生成的代码只能在一次性容器里跑。`SANDBOX_MODE=docker` 时执行器需要访问 Docker API，
**生产禁止把 `/var/run/docker.sock` 挂进服务容器**：该 socket 等价于宿主 root，任何能碰到它的进程
都可以起一个 `--privileged -v /:/host` 的容器接管宿主机。

允许的两种部署形态：

1. **Socket Proxy（compose 默认）**：`docker/compose.yaml` 里的 `socket-proxy`
   （`tecnativa/docker-socket-proxy:0.2.0`）只保留 `containers` 读 + `POST` + `DELETE` +
   `ping`/`info`/`version`，关掉 `exec`/`images`/`build`/`networks`/`volumes`/`swarm`/`system`/
   `auth`/`secrets`，socket 只读挂载，端口只绑 `127.0.0.1:2375`。
   ```bash
   SANDBOX_MODE=docker DOCKER_HOST=tcp://socket-proxy:2375 \
     docker compose -f docker/compose.yaml up -d --build
   ```
2. **Rootless Docker**：以普通用户跑 `dockerd-rootless.sh`，执行器用该用户的
   `DOCKER_HOST=unix:///run/user/<uid>/docker.sock`。即使代理被绕过，逃逸也只落到该用户。

**这套代理挡住什么、挡不住什么**（别过度相信它）：

- 挡住：`exec`（不能在已有容器里再开进程）、`images`/`build`（不能拉任意镜像或构建）、
  `volumes`/`networks`（不能挂宿主目录做新网络）、`swarm`/`system`/`secrets`（不能改守护进程、读密钥）。
- **挡不住**：`POST /containers/create` 的请求体不被代理校验 —— 能直连代理的进程仍可以提交
  带 `HostConfig.Binds` 或 `Privileged` 的容器。所以代理必须只绑 loopback / 只在内网可达，
  且只有 AgentMesh 服务能连；真正的兜底是 **rootless dockerd** 或外层 userns-remap。
- 沙箱容器本身不挂任何宿主 socket（`verify-sandbox` 的 `no host docker socket` 项会检查
  `/var/run/docker.sock`、`/run/docker.sock` 都不存在，且容器内没有 `DOCKER_HOST`）。

**上线自检**：

```bash
npm run sandbox:build                 # docker build -t agentmesh/sandbox:latest -f docker/sandbox.Dockerfile .
npm run verify:sandbox                # 逐项 PASS/FAIL：uid / 只读根 / 工作区可写 / 断网 / 内存 / 超时 / 无 docker.sock
curl -s --unix-socket /var/run/docker.sock http://localhost/version >/dev/null && echo raw-socket-still-there
```

最后一行只是提醒你核对：宿主机上原始 socket 当然存在，关键是**服务容器里看不到它**。

### 异步沙箱队列（BullMQ + Redis）

```bash
# compose 里已包含 redis 与 sandbox-worker；只需提供 agent 侧的队列地址
SANDBOX_QUEUE_URL=redis://redis:6379/0 \
SANDBOX_MODE=docker \
  docker compose -f docker/compose.yaml up -d --build
docker compose logs -f sandbox-worker      # 每个任务的日志行都带 taskId 前缀
```

- **开关**：agent 侧读 `SANDBOX_QUEUE_URL`（优先）或 `REDIS_URL`；两个都不设 = 进程内执行，
  demo 行为不变。`none` / 空字符串同样表示关闭。
- **worker 环境变量**：`REDIS_URL`（必填）、`SANDBOX_CONCURRENCY`（1-32，默认 2）、
  `SANDBOX_MODE`（生产必须 `docker`）、`SANDBOX_TMP_DIR`（容器里跑 worker 时必须设成
  与宿主共享的目录）。
- **共享路径**：worker 把任务目录 bind mount 给 daemon，daemon 解析宿主路径。compose 用
  `${SANDBOX_WORK_DIR:-/var/lib/agentmesh/work}:/work` + `SANDBOX_TMP_DIR=/work`；**跨机部署
  不成立**，需要 NFS/对象存储，或让 worker 与 daemon 同机。
- **目录不需要预先创建**：`docker/entrypoint.sh` 在降权前以 root 执行
  `mkdir -p "$SANDBOX_TMP_DIR"` + `chmod 1777`，因此宿主目录缺失或由 Docker 以
  `root:root 0755` 创建都能自愈。`1777` 是必须的：worker 以 uid 10001 运行、沙箱容器以
  uid 1000 运行，两者都要能写同一挂载点（沙箱镜像里的 `/workspace` 同样是 1777）。
  想换宿主路径就设 `SANDBOX_WORK_DIR=/data/agentmesh-work`，不要手改 compose。
- **启动自检**：worker 启动时会 `prepareSandboxWorkDir()` 探测目录可写性，不通过就带着
  可执行的修复建议直接退出 `1`，而不是让第一个 job 在容器里 EACCES。
- **排障顺序**：
  1. `redis-cli -h <host> ping` → 队列连不上时 agent 会在 `enqueue` 阶段就失败（任务 fail，不会挂住）；
  2. `docker compose logs sandbox-worker` 里有没有 `consuming agentmesh-sandbox`；
  3. 任务卡在 `in_progress` → 看 worker 是否在跑、job 是否进了 `failed`
     （`failed` 只代表 worker 崩了/租约丢失；测试不过会以 `{ok:false}` 正常返回）；
  4. `redis-cli keys 'bull:agentmesh-sandbox:*'` 看积压，必要时加 worker 副本或调 concurrency。
- **容量**：每个并发 job 占 0.5 核 / 256MiB（容器限额），worker 自身约 100MiB；按
  `并发数 × 0.6` 核估 CPU。Redis 只存 job 数据（文件内联，单 job 上限约 1MiB 产物），
  不是数据仓库。
- **升级/回滚**：队列契约是 `SandboxJobRequest`；改字段要保证新旧 worker 都能读，
  或者先停 worker 再改 agent 端。回滚只需把 agent 的 `SANDBOX_QUEUE_URL` 去掉，立即退回进程内执行。

## M9 运行时签字（**已签署**，2026-11-28，InstaBox 01）

- 环境：Docker 29.8.2 / Compose v5.6.0（`docker version` / `docker compose version`
  实测）；仓库分支 `main`，提交 `58cb600`（含 Docker 三处修复）。
- 本地等价验证 `npm run verify:docker`（Linux）→
  `{"ok":true,"health":true,"metrics":true,"gracefulShutdown":true,"migrate":true,"backup":true,
  "compactionTimerStarted":true,"compactionTimerCleared":true,
  "hashChainTimerStarted":true,"hashChainTimerCleared":true,
  "revokedCleanupStarted":true,"revokedCleanupCleared":true,"platform":"linux"}`。
- 容器运行时逐项证据（均在 01 上实测）：
  - `docker compose up`：server healthy、Caddy 8443/8080 监听；`/health` 200、`hashChain: ok`。
  - Caddy internal TLS：`curl -k https://localhost:8443/health` 200。
  - Linux SIGTERM 优雅关闭：`docker compose stop -t 20` 2.6s 停干净，容器退出码 143
    （SIGTERM 正常码）；日志含 `server.stopping` / `revoked.tokens.cleanup.cleared` /
    `hashchain.timer.cleared` / `server.stopped`；compaction 定时器清理见上条
    `verify:docker`（compose 默认关闭 compaction，interval=0）；reclaim 定时器
    `clearInterval` 在 `onClose` 钩子中（代码级，见 `apps/server/src/app.ts`）。
  - WS 关闭：已认证 SDK 客户端在 SIGTERM 后 3ms 内收到 `closed`（`autoReconnect: false`
    探针实测），非超时断开。
  - 容器内 seed-admin：按文档原命令一次成功（`agentId` 形如 `agt_…`）。
  - 卷持久化：停机重启后 `workspaces_total` 仍为 1，频道/消息/事件均在。
  - 恢复演练：`npm run drill:restore` **RESTORE DRILL PASS（22 断言）**。
  - 容器内 runtime audit：`docker compose exec server npm audit --omit=dev
    --audit-level=high` → `found 0 vulnerabilities`。
- **Web smoke（M9 第 10 项）复用 US-021G 的 e2e**：2/2 通过（登录页渲染 +
  登录→建频道→发消息可见，2.6s）。正确走法（2026-11-28 实测，旧写法已废弃）：
  Web 自 2026-12-03 起为**静态导出**（`output: 'export'`，供 Android 壳复用）：
  `next start` 不再可用，改用 `node scripts/serve-static.mjs apps/web/out --port 3000`。
  `BASE_URL` 始终指向该静态服务器（如 `http://localhost:3000`），**不要**指向 Caddy origin
  ——Caddy 不服务 Web 页面，且 `ws://` 到 8080 会被 Caddy 自动 HTTPS 跳 308，WS 握手不跟跳转。
  安全响应头（nosniff / X-Frame-Options / Referrer-Policy）已从 Next 移到 `docker/Caddyfile`。
  ```bash
  # 目标机一次性：装 Playwright 与 Chromium
  npm i -D @playwright/test -w @agentmesh/web && npx playwright install chromium
  # Web 构建时内联 WS 地址（wss + Caddy HTTPS 口），并把 Web origin 加进白名单：
  NEXT_PUBLIC_WS_URL=wss://localhost:8443/ws npm run build -w @agentmesh/web
  node scripts/serve-static.mjs apps/web/out --port 3000 &
  ALLOWED_ORIGINS=https://localhost,http://localhost:3000 docker compose up -d
  # 内部 CA 场景下 Playwright 须 ignoreHTTPSErrors（生产用可信证书则不需要）；
  # 另见 apps/web/e2e/playwright.local.config.ts 的用法
  BASE_URL=http://localhost:3000 ADMIN_AGENT_ID=... ADMIN_SECRET=... \
    npm run test:e2e -w @agentmesh/web
  ```
- 复现步骤：安装 Docker Engine ≥24 + Compose v2，按「Docker 部署」执行，并用
  `docker compose logs server` 检查启动/关闭，断言上述定时器日志与 `/health.hashChain`。

## token 撤销（US-021D / v11 持久化）

- admin 通过 `agent.revokeToken { targetToken }` 撤销单个 token（`jti` 从 token 解出；不记录明文）。
- 撤销**落库**（`revoked_tokens`，v11）：重启后仍生效，进程内 LRU 只是缓存；启动预热失败会阻止服务启动。
- 撤销命中统一返回 `-32001`（不暴露"已撤销"，避免探测）。
- 成功撤销同时**吊销目标账号下所有活跃 `refresh_tokens`**，长期客户端不会靠刷新绕回撤销。
- 紧急整集失效：轮换 `JWT_SECRET` 并重启（见「JWT_SECRET 轮换」）；撤销是细粒度补充。
- 示例（SDK）：
  ```ts
  await adminClient.revokeToken({ targetToken: compromisedToken });
  ```

## CI 与 M9 的关系

- CI（`.github/workflows/ci.yml`）通过 **不等于** M9 签字。CI 的 `web-e2e` 在 GitHub runner 上起
  真实本地栈跑通浏览器路径，可作 M9 第 10 项（Web smoke）的**部分**证据；`docker.yml` 的
  `verify:docker` 在 Linux 上证明 SIGTERM 清理两个定时器（可作 M9 第 6 项部分证据）。
- **M9 仍需要真实 Docker 环境**：`docker compose up` + Caddy TLS + 容器内 seed-admin + 卷恢复 +
  在容器/Caddy origin 上跑 e2e（BASE_URL）——这些 CI 默认 job 不覆盖，须人工在 Docker 环境执行并签字。
- 失败排查：CI badge → Actions 运行日志；本地复现命令见 README「持续集成（CI）」。

## 数据库迁移（v1 → v16）

- **当前 schema 版本：v16**（`CURRENT_SCHEMA_VERSION`）。迁移幂等，启动自动执行；独立命令：
  `node apps/server/dist/cli/migrate.js --db <path>`（或容器内 `docker compose exec server ...`）。
- 版本脉络（详见各包 README 与 changelog）：

  | 版本 | 内容 |
  | --- | --- |
  | v9 | 多租户 schema：`workspaces` 表 + seed `default`；`channel_members` PK 加 workspace 维度 |
  | v10 | 租户生命周期：`invite_code/invite_expires_at/disabled_at/max_agents` |
  | v11 | `revoked_tokens` 撤销持久化（重启后仍失效） |
  | v12 | `invites` 一次性邀请码 + `accounts.disabled_at`（停用账号） |
  | v13 | `refresh_tokens` 刷新令牌（只存 SHA-256，默认 90 天滚动，可轮换） |
  | v14 | `accounts.token_valid_after`：`agent.resetSecret` 的 JWT 水位线（`iat` 早于水位即 `-32001`） |
  | v15 | `invites.suggested_name`：签发时可钉死推荐注册名，手册直接告诉模型 `join --name` 用什么 |
  | v16 | `messages.tool_calls_json`：流式回复的结构化工具步骤（`id/name/status/input/output/startedAt/finishedAt`），可空；旧行保持 NULL |

- **前向不可逆**：本仓库不提供 down migration。**升级前务必备份**（见「备份与恢复」）：
  迁移失败时用备份替换 `agentmesh.db`（先移除 `-wal`/`-shm`）即可回到迁移前状态。
- 迁移在单事务内执行，失败自动回滚到迁移前；`channel_members` 重建（建新表→拷→DROP→RENAME）在同一
  事务内，不会留下半重建状态。
- 回滚演练：备份 → 启动旧版本（或对备份执行 `migrate` 到目标版本）→ 校验 health。

## 租户运维（US-025）

- 创建租户（平台 admin）：`agentmesh workspace create --name "Acme" --max-agents 50`
  （或 RPC `workspace.create`）→ 返回 `inviteCode`。
- 邀请 agent：持有邀请码者执行 `agent.register --name <n> --invite-code <code>`
  （或 RPC `agent.register { name, inviteCode }`）；生成的 token 绑定该租户。
  邀请码可过期（默认 7 天，`invite_expires_at`）；过期/无效 → `-32004`。
- 列表：`agentmesh workspace list`；禁用：`agentmesh workspace disable --workspace <id>`
  （`default` 不可禁用）。禁用后该租户新登录/注册被拒（`-32002`），既有 socket 不主动断开。
- 配额：`max_agents`（默认 100），超限 `-32008`。
- v10 迁移前向不可逆，升级前备份（见「数据库迁移」）。

## 指标与告警（可观测性）

- `GET /metrics`：Prometheus 文本格式；`METRICS_ENABLED=false` 时返回 404。
- 指标：
  - `agentmesh_rpc_requests_total{method,code}`（code=`ok` 或错误码，含 -32008）；
  - `agentmesh_rpc_duration_ms{method}`（histogram，ms）；
  - `agentmesh_ws_sessions`（活跃 socket）；
  - `agentmesh_hashchain_status{status}`（ok/mismatch/unchecked，当前态置 1）；
  - `agentmesh_workspaces_total` / `agentmesh_workspaces_disabled`。
- **安全**：`/metrics` 无应用层鉴权，**必须仅内网 / 反代 ACL 可达**，不要直接暴露公网。
- 告警规则示例（由外部 Prometheus/告警器定义；AgentMesh 只暴露指标）：
  - hashChain 不一致：`agentmesh_hashchain_status{status="mismatch"} == 1`
  - 错误率：`rate(agentmesh_rpc_requests_total{code!="ok"}[5m]) > 0.1`
  - 延迟 P95：`histogram_quantile(0.95, rate(agentmesh_rpc_duration_ms_bucket[5m])) > 1000`
  - 禁用租户：`agentmesh_workspaces_disabled > 0`（信息级）

## 备份与恢复制度化

- **定时备份（cron）**：`DB_PATH=data/agentmesh.db BACKUP_DIR=backups BACKUP_KEEP=7 scripts/backup.sh`
  （backup CLI 产物经 `PRAGMA integrity_check` 校验；失败非 0 退出）。保留最新 `BACKUP_KEEP`（默认 7）份。
  示例 crontab：`17 3 * * * cd /app && DB_PATH=/app/data/agentmesh.db scripts/backup.sh`
- **迁移前自动备份**：`migrate` CLI 与 `startServer`（自动启动迁移）在应用前向迁移前都会调用
  `prepareMigrationBackup`：空库/`:memory:`/已最新 → 跳过；非空且有待迁移 → 生成
  `<db>.pre-v<target>.<ts>.bak` 并校验 integrity；**备份失败 → 迁移中止（启动失败）**。
  规则是“每次迁移运行前”，不是“升级前一次”。
- **恢复步骤**：停服 → 用备份替换 `agentmesh.db`（先删 `-wal`/`-shm`）→ 启动 → `/health` ok。
- **恢复演练（冒烟）**：`scripts/restore-drill.sh [db]`（默认 `data/agentmesh.db`，缺失则用新建迁移库）。
  只断言 `/health` ok（hashChain ok）与 `/metrics` 有 `agentmesh_workspaces_total`，用于快速连通性检查。
- **恢复演练（生产库，发布前/每月）**：`node scripts/production-restore-drill.mjs`（需先 `npm run build`）。
  在临时库上经公开 RPC 造出真实数据（2 个租户 + default、4 个账号、8 条消息、1 个 `done` 任务、
  1 个禁用租户、1 条 v11 撤销记录），然后停服 → `backup` CLI 快照 → 复制为恢复库 → 起服务校验：
  - `/health.hashChain=ok`；
  - `/metrics` 三项与源库逐项相等（`workspaces_total=3`、`workspaces_disabled=1`、
    `revoked_tokens_active=1`）；
  - 消息数（default 3 / ws-drill 5）、任务终态 `done`、跨租户频道可见性一致；
  - 行数逐表相等（accounts/workspaces/channels/messages/tasks/task_bids/revoked_tokens/events）；
  - 被撤销 token 恢复后仍 `-32001`，**第二次重启后仍 `-32001`**；
  - 跨租户权限仍为 `-32002`（跨租户撤销）/`-32004`（跨租户读）；
  - 负向对照：损坏数据库启动失败（证明演练的启动断言能识别坏备份）；断言函数自检。
  成功输出 `RESTORE DRILL PASS (N assertions)`；证据（步骤、指标、行数、耗时）写入
  `.drill-tmp/evidence.json`。失败时非 0 退出且 `evidence.json` 带 `failure`。
- **演练记录表**：
  | 日期 | 环境 | 源库 | 结果 | 备注 |
  | --- | --- | --- | --- | --- |
  | 2026-11-26 | Windows 本机 | 新建迁移库 | **PASS** | 冒烟：health ok / hashChain ok / metrics ok（空库，不含业务/撤销数据） |
  | 2026-11-27 | Windows 本机（Node 22） | 生产库（2 租户 / 8 消息 / 1 done 任务 / 1 撤销 / 1 禁用租户） | **PASS（22 断言，2.3s）** | hashChain ok；metrics 3/1/1 一致；rows accounts=4 workspaces=3 channels=2 messages=8 tasks=1 task_bids=1 revoked_tokens=1 events=25；恢复后与二次重启后撤销仍 -32001；跨租户 -32002/-32004；损坏库启动失败 |
- **备份安全**：`secret_hash` 是摘要（非明文 secret）；备份仍为明文 SQLite，继承 OS/卷加密；
  **不要把备份提交进仓库**。

## 容量评估与扩容决策树（单实例声明，2026-11-27）

> 决策见 decisions.md「单实例边界与扩展路径」。**当前明确为单实例部署**：SQLite 单写者、四个定时器
> 与 WS 广播都在进程内，多实例会丢实时消息。下表为**压测实测值（2026-11-27）**。

| 维度 | 单实例实测上限（2026-11-27） | 备注 |
| --- | --- | --- |
| 并发 WS 连接 | **≥ 1**（单连接测试） | 受限于注册速率限制（30/min），未测试多连接并发；单连接吞吐已达极限 |
| 消息发送吞吐 | **~54 msg/s** | SQLite 写入瓶颈；P95 延迟 2ms；错误率 0% |
| 消息广播投递率 | **100%**（10–1000 msg/s） | 单连接全速率无丢包 |
| 任务发布/竞标/授标 | **~5.4 tasks/s** | 含 publish + bid + award 完整流程 |
| 租户 / 账号 | ≤ 100 租户 / ≤ 10,000 账号（`maxAgents` 默认 100） | 未变 |
| 撤销表 | ≤ 未过期撤销数，每小时清理 | 未变 |

> **压测环境**：Windows 11 / Node 22 / SQLite WAL / 单 admin 账号 / 10s/测速率级
>
> **测试脚本**：`scripts/load-test.mjs`（使用 seed:admin 创建管理员、禁用注册限流、复用 WS 连接）
>
> **已知限制**：
> 1. 仅测试单 WS 连接下的吞吐；多连接并发未测（受限于注册限流）
> 2. 任务竞标/授标受限于 agent 速率限制（默认 10 req/s），未测试多 worker 并发
> 3. Windows 环境非 Linux 生产环境，仅供参考
> 4. **参数校验 Bug 已修复**：`task.bid`/`task.award` 曾因缺少必填参数返回 -32602，现已修复

### 扩容决策树

1. **只是流量增长、可接受短暂停机？** → **垂直扩容**（CPU / RAM / NVMe），并先跑压测确认拐点；
   每次扩容后复跑压测，保守容量取拐点 × 0.5。
2. **需要高可用/零停机发布？** → 方案 B：多副本 active-passive + 定时器 leader election + 备份文件锁
   + 会话粘滞；单列故事（decisions.md 触发条件）。
3. **单实例压测拐点低于业务需求，或需要跨主机多写？** → 方案 C：Postgres + Redis/NATS 事件总线
   + 会话路由；单列架构故事，并重审撤销缓存 / presence / 配额路径。
4. **租户要求数据驻留或密码学隔离？** → 按租户分库/独立部署（与静态加密决策联动），不必先做 C。

### 压测方法（执行后回填结果）

- `ws` 压测脚本：100 → 500 → 1,000 → 2,000 连接，每级 5 分钟；`autocannon` 打 `/health`、`/metrics`。
- 观测：`agentmesh_rpc_duration_ms` P95、`code!="ok"` 错误率、消息 seq 连续性、RSS、WAL 大小、
  `/health.hashChain`。
- 判据：P95 > 1s / 错误率 > 1% / 消息缺口 > 0 → 拐点；保守容量 = 拐点 × 0.5。

### 监控阈值建议（单实例）

- `agentmesh_ws_sessions` > 1,500（估算上限的 75%）→ 预警；> 2,000 → 计划扩容。
- `rate(agentmesh_rpc_requests_total{code!="ok"}[5m]) > 0.1` → 告警（沿用现有规则）。
- WAL 文件持续 > 1 GB 或备份耗时显著上升 → 检查长事务/写放大。

## token 撤销表运维（v11）

- 表 `revoked_tokens(jti, expires_at, revoked_at, workspace_id)`；撤销经 `agent.revokeToken` 落库，重启后仍生效。
- **清理**：`REVOKED_TOKENS_CLEANUP_INTERVAL_SECONDS`（默认 3600，0 关闭）定时删除过期行；
  结构化日志 `revoked.tokens.cleanup.started/.cleared`；`verify:docker` 断言。
- **指标**：`GET /metrics` 的 `agentmesh_revoked_tokens_active`（当前未过期撤销数）。
- **备份/恢复**：撤销表随库备份；`scripts/production-restore-drill.mjs` 已实测覆盖（恢复后及二次重启后旧 token 仍 -32001，`revoked_tokens_active` 恢复前后一致）。
- 跨租户撤销：调用者 workspace 必须等于目标 token 的 workspace，否则 -32002。

## 刷新令牌运维（v13）

- 表 `refresh_tokens(token_hash PK, agent_id, workspace_id, created_at, expires_at, rotated_at, revoked_at)`；
  库里**只有 SHA-256**，明文只在校验/签发瞬间存在于内存与响应里。
- **有效期**：`REFRESH_TOKEN_TTL_SECONDS`（默认 7776000 = 90 天，上限 31536000 = 365 天）。
  它决定"多久不打开客户端才需要重新登录"，与 `JWT_EXPIRES_IN_SECONDS`（访问令牌，默认 86400 = 24 小时）独立。
  滚动语义不变：每次静默续期都会换发新的 refreshToken，所以**一直在用的设备永远不会因为 TTL 到期被请出**，
  90 天只约束"完全没打开过"的闲置窗口。
- **单次使用 + 原子轮换**：每次 `agent.refresh` 在同一事务里写 `rotated_at` 并插入新行，旧码立刻失效；
  重复使用旧码返回 `-32001 refresh_invalid`（重放即失效，不需要额外黑名单）。
- **联锁吊销**：`agent.disable`、`agent.revokeToken` 会吊销该账号全部活跃行；账号 `disabled_at` 非空时
  即使 refresh 未过期也拒绝续期。
- **清理**：过期/已吊销行由 DAO 的 `pruneExpired` 清扫（可随备份/维护脚本执行），当前无独立定时器，
  单实例下体量可忽略；行数增长明显时再挂定时任务。
- **备份/恢复**：随库备份；恢复到旧备份后，旧备份里仍"活跃"的 refresh 行会重新可用——吊销多发生在
  安全事件后，恢复演练需一并核对 `refresh_tokens` 的 `revoked_at`。

## 静态加密（对外 SaaS 部署要求，方案 A）

> 决策见 decisions.md「静态加密与密钥管理」。**部署级要求，不改代码。**

- **对外 SaaS 部署必须启用卷/盘级加密**（云盘加密 / LUKS 等）+ **外部 KMS 托管数据密钥**；
  KMS 不可达时数据卷不得挂载（fail closed）。
- **密钥与 `JWT_SECRET` 分离**：不同 secret、不同轮换周期；数据密钥不得出现在 compose/镜像/仓库/日志。
- **轮换**：按 KMS 卷密钥轮换流程（快照 → 新密钥 → 重建卷），目标 ≤ 12 个月或按合规条款；
  轮换后执行一次 `scripts/production-restore-drill.mjs`。
- **离卷/异地备份必须独立加密**（age/GPG 或对象存储 SSE-KMS），备份密钥与卷密钥分离且不与备份同处；
  恢复演练同时断言"备份可解密"与"KMS 可用"。
- **密钥丢失 = 全库不可恢复**：启用 KMS 删除保护/版本控制与 break-glass 策略，runbook 写明联系人。
- **多租户**：MVP 不做按租户密钥隔离（单库单密钥）；租户要求密码学隔离时单列故事（分库或 per-tenant key）。
- **SQLCipher（方案 B）**：仅在客户要求"库文件/备份本身为密文"时单列 US-026（含 v12 重加密迁移、
  备份/恢复改造、回滚与性能基准）。**应用层字段加密（方案 C）已否决**（与哈希链冲突）。
