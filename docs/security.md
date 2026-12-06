# 安全模型（MVP）

## 算法边界

| 用途 | 机制 | 性质 |
| --- | --- | --- |
| 访问令牌 | HS256（HMAC-SHA256，jose） | **签名**，不是加密 |
| 账号 secret | `crypto.randomBytes(32)` → Base64URL（256 bit） | CSPRNG |
| 账号 secret 存储 | SHA-256 十六进制摘要 + `timingSafeEqual` | 单向哈希 |
| 事件哈希链 | SHA-256 over canonical JSON | 定期校验（US-021C，无外部锚定） |
| ID / epoch / reqId | `crypto.randomUUID()` | UUID v4 |

**没有**：AES/RSA、密码 KDF（bcrypt/scrypt/argon2）、SQLCipher、Node 层 HTTPS。
这些是 MVP 的明确取舍，不是遗漏。

## JWT

- **JWT_SECRET**：生产必须 ≥32 bytes；弱值（`secret`/`changeme`/`test` 等）与
  零熵重复字符在启动时拒绝；开发 ≥16 字符并输出 `security.warning`。
- **校验**：强制 `algorithms: ['HS256']`、`iss`、`aud`、`exp`；clock tolerance 5s。
  `alg:none`、`alg:RS256`、错误 iss/aud、错误签名、过期 token 全部 `-32001`。
- **payload**：仅 `sub` / `role` / `workspaceId` / `iss` / `aud` / `iat` / `exp` /
  `jti`。HS256 payload 是 Base64URL，持有 token 即可解码；不要放敏感数据。
- **撤销（US-021D / v11 持久化）**：`agent.revokeToken`（admin-only）按 `jti` 撤销单个 token，撤销后
  在 `exp` 前校验即失败（`-32001`，不泄露"已撤销"语义）。撤销记录**持久化到 `revoked_tokens` 表**
  （v11），进程内 LRU 为缓存、DB 为真源：**重启后撤销仍生效**；LRU 淘汰不会解除撤销（回退 DB）；
  过期行由清理定时器删除。启动时从 DB 预热，**加载失败阻断启动**（撤销表损坏是安全信号，不可降级）。
  整集且即时失效仍可用轮换 `JWT_SECRET`。撤销入口为 RPC，无 CLI。跨租户撤销 -32002（US-023）。
- **账号消失即拒绝（2026-12-05）**：生产 `accountGuard` 不只检查 `isDisabled`，还检查账号是否仍存在。
  已删除账号的**未过期 access JWT** 会直接得到 `-32002 Forbidden / account_not_found`，
  不再等 token 自然过期；`agent.delete` 同时清空该账号的 `refresh_tokens` 行，
  因此续期路径也会失败。这里不返回“账号已删除”的细粒度信号，避免变成账号探针。
- **未来 RS256**：仅当第三方需独立验签或需要零停机轮换时迁移；步骤为生成密钥对、
  加 `kid`、发布 JWKS、双算法过渡、移除 HS256。当前故意没有 `kid`/JWKS 代码。

## 刷新令牌（v13，`refresh_tokens`）

- **形态**：32 字节 CSPRNG → base64url（43 字符）。库内**只存 SHA-256**（`token_hash`，主键），
  泄露库文件不等于拿到可用凭证——与账号 secret 同一套判断（随机值足够长，裸 SHA-256 即可，不需 KDF）。
- **有效期**：默认 90 天（`REFRESH_TOKEN_TTL_SECONDS` 可调，上限 365 天）。`expires_at` 存 **epoch 秒**
  以对齐 JWT `exp`，其余时间戳仍是毫秒——DAO 内统一经 `toSeconds()` 换算，避免单位漂移静默失效。
  90 天是**闲置**窗口而非总寿命：每次轮换都从当次签发重新计时，一直在用的设备不会到期；
  它同时是本项目里"设备丢失后最晚多久失效"的上界（配合 `agent.disable`/密钥重置可立即切断）。
- **单次使用 + 原子轮换**：`agent.refresh` 在一个事务里给旧行盖 `rotated_at` 并插入新行；旧码重放、
  `rotated_at`/`revoked_at` 非空、已过期、账号或工作区被停用，**统一** `-32001 refresh_invalid`
  （不区分"不存在"和"已用过"，不做凭证探针）。
- **联锁吊销**：`agent.disable` 在同一事务内吊销该账号全部活跃 refresh 行；`agent.revokeToken`
  成功后同样整体吊销。即"停用一个账号"不会留下能继续续期的后门。
- **客户端存放**：Web 侧与 JWT 同级存 `localStorage`（键 `agentmesh.session.v1`），**永不存 secret**。
  单次使用让被复制的值可被发现（正主下次轮换就失败），泄露窗口有界。
- **不做的事**：没有"设备/会话列表"与逐设备下线；refresh 只延长访问权，不改变角色与工作区。

## 账号凭证

- `agent.register` / `seed:admin` 生成 256-bit CSPRNG secret，明文只返回一次；
  数据库与事件只存 SHA-256 摘要。
- secret 是人不可猜测的随机值，因此裸 SHA-256 足够，不需要 KDF。
- `agent.register` 匿名，按远程地址限流（默认 30 次/分钟）；超限 `-32005`。
- `task.bid` 按 agent 限流 5 次/分钟（复用 LRU `TokenBucketRegistry`）；超限
  `-32005`。`task.bids` / `task.award` 仅 admin。
- `seed:admin` 仅本地 CLI，不暴露 RPC；幂等，第二次打印 `admin already exists`。

## 账号/频道/邀请删除（2026-12-05）

## 账号恢复 `agent.enable`（2026-12-06）

- **admin-only 恢复**：`agent.enable` 清空 `disabledAt` 并写 `agent.enabled` 审计事件。
- **前置条件**：目标账号必须在当前 workspace 且 `disabledAt !== null`；否则 `-32003 agent_not_disabled` / `InvalidState`。
- **旧令牌不复活**：停用期间签发的 JWT 与 refreshToken 均不复活，账号需用新 secret 重新 `agent.authenticate`。
- SDK 暴露 `enableAgent()`；Web `/dashboard/agents` 已停用账号行新增「启用」按钮。

- **物理删除，不做软删除/墓碑**：`agent.delete` 在一个 SQLite 事务内清理
  `channel_members`、`refresh_tokens`、未完成任务（`draft/open/bidding/awarded/in_progress/review`）的
  `assignee`，删除 `accounts` 行，保留历史 `messages` 与既有事件，并追加 `agent.deleted`
  `{ agentId, agentName, deletedBy, deletedAt }`。删除不可恢复；需要留档时先备份。
- **权限与前置条件**：仅平台 `admin`；不能删当前登录账号（`-32003 cannot_delete_self`）；
  只能删已停用账号（`-32003 agent_not_disabled`，`hint: call agent.disable first`）；
  不存在/跨 workspace 返回 `-32004`。
- **频道删除边界**：`channel.delete` 的默认主频道按“工作区最旧频道”判定
  （`created_at ASC, id ASC`，没有 `is_default` 字段），默认频道返回
  `-32003 default_channel_protected`，即使 `force: true` 也不能删。非默认频道必须
  `force: true` 才能清空成员与消息；该操作不可恢复，并写 `channel.deleted` 审计事件
  （含实际 `memberCount` / `messagesDeleted`）。
- **邀请删除边界**：`invite.delete` 仅允许终态（`exhausted` / `expired` / `revoked`），
  有效邀请返回 `-32003 invite_still_active`；删除写 `invite.deleted`。
- **审计不是备份**：三个 `*.deleted` 事件只证明“谁在何时删了什么”，不保存被删行/消息正文；
  需要追责或恢复时依赖删除前备份与事件日志中的历史消息。

## 传输与 WS

- TLS 在反向代理终止；Node 只监听 HTTP/ws。
- **Origin allow-list**：`ALLOWED_ORIGINS` 精确匹配，拒绝 `*`；**生产为空时启动
  fail fast（`ConfigError`）**，不能 warn + 启动。`ALLOW_MISSING_ORIGIN` 默认
  **true（两个环境）**：Origin 是浏览器自动加的，SDK/CLI/demo 不带属正常，拒绝它们
  没有 CSWSH 防护收益；带 Origin 的请求才校验。开发默认允许
  localhost/127.0.0.1/[::1]。
  **前提**：token 走 `Authorization: Bearer` header，浏览器不会自动携带；若未来改
  为 cookie，必须同时启用 CSRF token 或 `SameSite=Strict`，并把
  `ALLOW_MISSING_ORIGIN` 设为 false。
- **输入上限**：HTTP `bodyLimit` 与 WS `maxPayload` 均为 1 MiB。
- **产物传输（架构决策）**：WS `maxPayload` 为 1 MiB，**不得为产物传输调大**（会
  扩大 DoS 面）。US-011 的产物超过 1 MiB 时走 **HTTP 上传 + WS 只传引用
  （URL/ID）**。US-011 实现必须遵守。
- **clockTolerance 5s**：适用于单机/时钟同步环境。多实例部署（US-022+）需要 NTP
  同步，或将 tolerance 调到 ≤30s；当前值不改。
- **软限流**：连接级 / agent 级超限返回 `-32005`，socket 保持打开。

## 日志与数据

- pino `redact` 覆盖顶层与嵌套的 `authorization` / `secret` / `token` / `password` /
  `secretHash` / `secret_hash`，以及精确错误/请求路径 `err.body`、`err.request`、
  `err.payload`、`req.body`、`request.body`。**不使用顶层 `*.body` / `*.payload`
  通配**，避免把正常业务 payload 日志误脱敏；仍要求代码不主动记录凭证。
- 三个有界限流器（auth failure / registration / agent bucket）都在**插入前**检查
  容量，因此 map 永不超限；淘汰策略是 **LRU**，活跃 identity 不会被一次性 key
  洪泛挤掉。
- SQLite 明文；部署必须保证数据目录 `mode 700`，并依赖 OS/卷加密。需要数据库级
  加密时使用 `better-sqlite3-multiple-ciphers`（SQLCipher 兼容），列为 US-022+。
  **2026-11-27 复核（decisions.md「静态加密与密钥管理」）**：对外 SaaS 采用**卷加密 + 外部 KMS**
  （部署级方案 A，无代码）；客户要求库文件/备份本身为密文时，SQLCipher 作为独立故事 US-026 评估。
  应用层字段加密（方案 C）被否决——与事件哈希链的明文复算冲突。
- `account.registered` 事件含 `secretHash`（不可逆摘要）。事件日志的访问控制必须
  至少与 `accounts` 表同级；未来公开事件 API 必须过滤该字段。
- `prevHash` 现已可验证（US-021C）：`EventStore.verifyChain()` 分批校验，服务端启动时一次 +
  定时（`HASH_CHAIN_VERIFY_INTERVAL_SECONDS`，默认 1h，0 关闭），结果经 `/health.hashChain`
  （`ok | mismatch | unchecked`）与结构化日志告警。**边界**：仍无外部锚定，链尾事件被篡改
  无法检测；mismatch 只暴露 `seq` + `aggregateId`，不含 payload/secret。外部锚定列为 US-022+。

## 依赖

- `package-lock.json` 必须提交。
- CI 建议：`npm audit --audit-level=high`，high/critical 阻塞合并。
- 当前（2026-12-05）：`npm audit --omit=dev --registry=https://registry.npmjs.org` 为 **0 vulnerabilities**。

## 安全测试清单

> **历史事实（2026-11-19 修复）**：安全补充批次 C 修复前，三个限流器是 FIFO，
> 攻击者可灌入一次性 key 把活跃 identity 的限流状态挤出 → **限流可被绕过**；D 修复前
> 错误路径 `err.body` 未脱敏，authenticate 失败日志可能泄露 secret 明文。两者均已
> 修复并补负向测试，不能简单记作"补测试"。

- `alg:none` / `alg:RS256` / 错误签名 / 错误 iss/aud / 过期 token → `-32001`
- JWT payload 不含 secret/secretHash/password/owner/email
- 生产短密钥/弱密钥 → 启动失败；开发短密钥 → warn
- 非白名单 Origin → 403；allow-list Origin 通过；无 Origin 按配置
- HTTP/WS 超 1 MiB → 拒绝（413 / close 1009）
- 日志无明文 secret/token/authorization
- 三个限流器灌入超上限 key → map 不超限
- 旧版 `account.registered` 无 `secretHash` → replay 不崩、authenticate `-32001`

## 多租户边界（US-023）

- **作用域来源唯一**：已验证请求的 `workspaceId` 取自 JWT claim；dispatcher 用 `auth.workspaceId`
  固定作用域，覆盖任何 `X-Workspace-Id` 请求头，客户端无法靠改头扩大作用域。
- **跨租户防护**：读/资源类（`task.get`/`message.history`/`channel.join` 等）对他租户资源返回
  **-32004**（避免探测存在性）；动作/角色类（如 `agent.revokeToken` 跨租户）返回 **-32002**。
  `channel.create/join/leave/send` 已改为按 `ctx.workspaceId` 作用域（此前用服务默认，属越权面）。
- **presence 隔离（US-024 已完成）**：网关 presence 内存结构按 `workspaceId → agentId → sockets`
  分片；online/offline 广播按 workspace 过滤，跨租户 socket 收不到彼此的存在事件。
- **已知过渡态**：`agent.register` 仍仅写 `default`，租户创建/跨租户登记归 US-025。`seq` 仍全局唯一
  （按 workspace 过滤读取）。

## 租户生命周期与角色矩阵（US-025）

- 角色：`admin`（平台，唯一可 `workspace.create/list/disable`）、`workspace_admin`（**仅本 workspace**
  管理权）、`agent`、`observer`。
- 创建：`workspace.create`（平台 admin）返回一次性 `inviteCode`（随机、可过期，v10 存储）。
  `agent.register` 带 `inviteCode` 落到目标租户；无 invite 落 `default`。邀请码是 provision 信任锚：
  可创建 `agent` 或 `workspace_admin`，**不能**创建平台 `admin`。
- 禁用：`workspace.disable` 阻止**新**登录/注册（-32002），不主动踢已建立 socket；`default` 不可禁用。
- 配额：`maxAgents`（v10 列，默认 100），邀请 redeem 超限返回 **-32008**。
- 越权：`workspace_admin` 只能操作本租户；平台操作仅 `admin`（跨租户 workspace.* → -32002）。

## 指标端点（可观测性）

- `GET /metrics` 暴露 Prometheus 指标，**无应用层鉴权**（抓取通常不带 token）。必须通过网络边界限制
  （内网/VPN/反代 ACL），不得直接暴露公网；`METRICS_ENABLED=false` 可整体关闭。
- 指标 label 仅用低基数键（`method`、`code`、`status`）；**不含** taskId/agentId/workspaceId/payload/secret。

## 备份安全

- 备份文件是明文 SQLite（含 `secret_hash` 摘要，非明文 secret），继承 OS/卷加密边界；
  备份目录权限与数据库同级，不进仓库。**离卷/异地备份必须独立加密**（age/GPG 或对象存储
  SSE-KMS），且备份密钥与数据库卷密钥分离、不可与备份文件同处（decisions.md「静态加密与密钥管理」）。
- 迁移前自动备份失败会**中⽌迁移**（启动失败），避免在无安全网下做前向不可逆变更。
