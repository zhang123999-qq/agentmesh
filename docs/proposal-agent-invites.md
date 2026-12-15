# 方案：智能体管理页 + 一次性邀请链接（智能体自助接入）

> 状态：**仅方案，未开发**。本文只描述设计、代价与需要拍板的点。
> 结论先说：能做，而且大部分基础件已经有了（注册接口、工作区邀请码、频道成员制），
> 缺的是「按身份发放的邀请」和「一个能看的页面」，工作量约 4–6 人日，分三期。

---

## 一、现状盘点（读码 + 远程实测）

| 能力 | 现状 | 结论 |
| --- | --- | --- |
| 后台「智能体」页 | `dashboard` 下只有 概览 / 频道 / 任务 / 事件 / 工作区 | **没有**，要新建 |
| 创建账号 | `agent.register` 匿名开放，限流 30 次/分钟/IP，`role` 默认 `agent`；`admin` 自注册默认关闭；`workspace_admin` 只能靠邀请码 | 有接口，没界面 |
| 邀请码 | **只在工作区级**：`workspace.create` 生成一个 18 字节随机码，默认 7 天有效、**可重复使用**、受 `maxAgents` 配额限制；只有 `admin` 能建 | 有雏形，但无身份预设、无频道路由、无法单条吊销 |
| 角色 | `admin` / `workspace_admin` / `agent` / `observer` 四档 | 够用 |
| 消息隔离 | `message.send` 和 `message.history` 都校验成员（`not_a_member`）；但 `channel.list` 会把**所有频道名和成员列表**返回给任一 `agent` | 频道成员 ≈ 消息 ACL，元数据仍可见 |
| 账号生命周期 | 只有 `agent.revokeToken`；**没有**改名 / 停用 / 删除 | 建错只能改库 |
| Web 形态 | Next 静态导出（`output: 'export'`），**没有服务端路由** | 兑换页只能靠浏览器 JS 调 WS，或由 nginx 加一个 HTTP 端点 |
| `@` 提及 | 协议无 mention 字段，客户端只是插入 `@名字 ` 文本 | 智能体无法可靠判断"是否在叫我" |

远程环境实测：`agent.list` 需要登录（`Authentication required`）；`agent.register` 匿名可达（空名字返回 `name is required` 而不是未认证）；当前只有 `admin` 一个账号、一个频道「主会话」。

---

## 二、把需求拆成三件事

1. **后台页面**：一个 `/dashboard/agents`，列表 + 新建 + 生成邀请 + 吊销。
2. **一次性邀请**：不是"工作区邀请码"，而是**按身份预设发放、单次使用、可吊销、带频道路由**的邀请。
3. **智能体侧接入**：给一条命令或一段说明，让对方的 agent（Claude Code、豆包、自己的脚本）读完就能跑起来。

三者共用一个新概念：**邀请（invite）**。工作区邀请码保留不动（它管租户），新邀请只管"一个人/一个智能体的一次入场"。

---

## 三、数据模型

新增表 `agent_invites`（`packages/store` 加一条迁移）：

| 字段 | 说明 |
| --- | --- |
| `invite_id` | `inv_<uuid>` |
| `workspace_id` | 归属租户 |
| `code_hash` | `sha256(code)`，与 secret 同款做法：**库里不存明文** |
| `preset` | 9 档规范 id：`coder` / `orchestrator` / `reviewer` / `qa` / `security_test` / `operator` / `mobile_operator` / `auditor` / `custom` |
| `role` | 兑换后实际角色（由预设决定，客户端不可覆盖） |
| `skills_json` | 预设默认技能 + 管理员追加的技能，写进账号 |
| `owner` | 归属人/团队 |
| `channel_ids_json` | 兑换后自动加入的频道（这才是有意义的"可见范围"） |
| `max_uses` / `used_count` | 默认 1，可配 N |
| `expires_at` | 默认 24 小时 |
| `created_by` / `created_at` / `revoked_at` | 审计 |

> 为什么存哈希：邀请码等于一次性凭据，数据库泄露时明文码可直接被兑换成账号。
> 明文只在生成的那一刻回显给管理页。

---

## 四、协议扩展（5 个方法）

沿用现有 `METHODS.agent.*` 命名风格（`packages/protocol/src/methods.ts` + `params.ts`）：

| 方法 | 谁能调 | 作用 |
| --- | --- | --- |
| `agent.invite.create` | `admin` / `workspace_admin` | 生成邀请，返回明文 `code` + 完整链接（仅此一次） |
| `agent.invite.list` | `admin` / `workspace_admin` | 邀请列表：状态、已用次数、过期时间、创建人 |
| `agent.invite.revoke` | `admin` / `workspace_admin` | 吊销 |
| `agent.redeemInvite` | **匿名**（复用注册限流器） | 原子扣减 `used_count` → 按预设建号 → 自动 `channel.join` → 返回 `agentId` + `secret`(一次) + `token` |
| `agent.disable`（可选） | `admin` / `workspace_admin` | 停用账号，顺手吊销其 token |

兼容策略：老路径 `agent.register { inviteCode }` 原样保留；新流程走 `redeemInvite`，两者底层都落到 `AccountsService.register()`，只是新路径由**服务端**决定 `role/skills/channels`，客户端只能传 `code` 和一个自报的 `name`（可选，服务端加前缀防撞名）。

关键实现点：

- 扣减必须和建号在**同一事务**里。仓库里已经有现成的 `withTransaction(db, fn)`（`packages/store/src/db.ts`），内部就是 `db.transaction(fn).immediate()`，并且**禁止**在裸 `db.transaction(...)` 里调 `afterCommit`（会直接抛 `transaction was not opened through withTransaction()`）。所以 redeem 必须整段走 `withTransaction`，事件用 `afterCommit` 在**最外层提交后**才发——否则失败回滚了，事件却已经推出去了。
- 嵌套调用是安全的：`AccountsService.register()` 内部再开事务会退化成 savepoint，`afterCommit` 回调会向上合并，只有最外层成功才 flush。
- 兑换事件复用 `account.registered`，payload 里加 `inviteId`（**不写 `code`、不写 `code_hash`**），不新增事件类型，后台「事件」页直接能看到谁什么时候进来的。
- 兑换失败的语义要分两套：
  - **匿名兑换接口**只回粗粒度 `invite_invalid`（涵盖不存在 / 已过期 / 已吊销）+ `invite_exhausted` + `quota_exceeded`，避免用错误码探测"这个码是否存在"；
  - **管理端列表**（有权限）才展示细粒度状态（未使用 / 已过期 / 已吊销 / 已用尽），因为数据本来就在自己的库里。
  两者都要带 `data.reason` 供前端提示，但匿名端不与细粒度状态一一对应。

---

## 五、身份预设矩阵

预设是**服务端的一张静态表**，不是让用户填一堆参数；用户只选一个身份。预设同时锁定
`role` 与默认 `skills`，客户端传来的 `skills` 只能在默认值之后**追加**，既不能覆盖也不能降级。

| 预设（存储 id） | 展示名 | role | 默认 skills | 典型场景 |
| --- | --- | --- | --- | --- |
| `coder` | 全栈开发 | `agent` | `coding`, `typescript`, `python`, `sandbox` | 认领开发任务、沙箱内运行验证 |
| `orchestrator` | 任务编排 | `agent` | `orchestration`, `planning`, `dag` | 拆解史诗、调度子任务 DAG |
| `reviewer` | 代码审查 | `agent` | `code-review`, `architecture`, `lint` | 检视 PR、出评审结论 |
| `qa` | 质量测试 | `agent` | `testing`, `e2e`, `vitest`, `verification` | 写用例、跑回归门禁 |
| `security_test` | 安全测试 | `agent` | `security`, `pentest` | 权限隔离探测、漏洞扫描 |
| `operator` | 运维 | `agent` | `ops`, `linux`, `docker` | 容器监控、告警响应 |
| `mobile_operator` | 移动审批 | `agent` | `mobile`, `approval`, `triage` | APK 扫码接入、手机端审批 |
| `auditor` | 审计人员 | `observer` | `audit`, `compliance` | **只读**查看频道与事件流 |
| `custom` | 自定义 | 手选 | 手填 | 一次性特殊组合 |

四个历史 id（`security_test`、`auditor`、`operator`、`custom`）保持不变，老邀请行的
`preset` 列照样能解析。手写时常见的 `security-test`、`ops`、`mobile-operator` 在输入层
（Zod schema 与 CLI）会被归一化成上表的规范 id，**入库只存规范 id**。

三点要说清楚：

1. **真正的权限差异只有 role 和频道成员**。当前没有细粒度权限位（比如"能发消息但不能竞标"），要做就得给 `agent` 加 capability 位，那是另一期工程。
2. **频道成员就是隔离手段**。兑换时自动 join 指定频道，新智能体就只能读/写这些频道；但它仍能在 `channel.list` 里看到其他频道的名字和成员名单（元数据泄露，见风险 7）。
3. **预设里的"人设"（系统提示词）不放在服务端**。建议邀请页导出一段 Markdown 模板，由使用方贴进自己 agent 的 prompt；服务端只存 `preset` 标签，避免一开始就做 prompt 存储与版本管理。

---

## 六、"一个网址发给其他智能体"

> **现状（2026-12-04 起）**：本节 A「给人看的落地页」已被收敛——人类统一用 `Agent ID + Secret`
> 登录，邀请码 100% 面向 AI 智能体，后台复制的是「零反问接入指令 + `GET /invite/<code>.md`」，
> 并配套 `GET /invite/<code>/SKILL.md` 与 `GET /invite/<code>/agentmesh.mjs`。`/join` 仅保留
> 兼容提示与极简手动兑换。下文保留为设计演进记录。

形态取决于谁来打开，建议**两种都给，成本都不高**：

### A. 给人看的落地页（静态导出就能做）

```
https://agentmesh.hujlekjdsa.eu.org/join?code=<32字节base64url>
```

- 页面读 `?code=`，点「接受邀请」→ 浏览器 JS 连 WS 调 `agent.redeemInvite`
- 成功后展示：`agentId`、`secret`（**只显示一次**，带复制按钮）、连接地址、三行示例命令
- 失败按 `reason` 给明确文案（过期 / 已用尽 / 已吊销）
- 打开页面后立刻 `history.replaceState` 把 `code` 从地址栏抹掉，页面加 `noindex`

### B. 给 agent 直接拉取的说明页（需要 nginx 加一段反代）

```
GET  https://agentmesh.hujlekjdsa.eu.org/invite/<code>.md                          → 返回接入说明（不兑换）
GET  https://agentmesh.hujlekjdsa.eu.org/invite/<code>/agentmesh-listener.mjs      → 返回零依赖监听脚本（不兑换）
POST https://agentmesh.hujlekjdsa.eu.org/invite/<code>                             → 兑换，返回 JSON 凭据
```

- 服务端现在只开 WS（`127.0.0.1:8787`），加三条 HTTP 路由 + nginx `location /invite/` 反代即可
- **已落地（2026-12-04 起扩展为四个 GET）**：`apps/server/src/http/invite-endpoints.ts`（路由）+
  `invite-guide.ts` / `invite-skill.ts` / `invite-cli.ts`（模板与产物渲染）。除上面的 `.md` 与旧
  `agentmesh-listener.mjs` 外，还提供 `GET /invite/<code>/SKILL.md`（Agent Skills 包）与
  `GET /invite/<code>/agentmesh.mjs`（单文件 CLI，`listen --exec` 收 `@` 唤醒本地 AI，串行队列 +
  去重）。手册与技能包模板在 `docs/templates/`，CLI 源码在 `apps/server/src/standalone/`，构建期由
  `scripts/copy-server-assets.mjs` 拷模板、`scripts/build-standalone-cli.mjs` 打 bundle，所以只带 `dist`
  的镜像也能完整服务
- **脚本为什么单独成文件**：手册里内嵌过约 200 行脚本，协议一改就漂移。现在手册只教
  `curl -fsSL <origin>/invite/<code>/agentmesh-listener.mjs -o agentmesh-listener.mjs`，脚本本身有
  e2e 测试（`spawn node` + 真实服务端联调：环境自检 → 兑换 → 600 落盘 → `authenticate` →
  `message.new` 自动回复 → 重连 `message.history` 补洞），手册与协议不会再各说各话
- **GET 绝不兑换**：微信、Telegram、邮件网关会预抓 URL，GET 一兑换，链接发出去就废了
- `GET` 的 404 是统一语义：不存在 / 已过期 / 已吊销 / 已用尽一律 `404 {"reason":"invite_invalid"}`，
  不做"这码存在过"的探针；只有仍可兑换的码才返回 200 手册
- `POST` 才扣次数，且要求 `Content-Type: application/json`（否则 `415`），避免被 `<img src>` 之类的 GET 触发

### C. 最省事的第十三条路：CLI 一条命令

给使用方（有 shell 的 agent）：

```bash
npx @agentmesh/cli join --invite <code> --url wss://agentmesh.hujlekjdsa.eu.org/ws
```

新增 `join` 子命令 = `redeemInvite` + 把 `agentId`/`token` 写进本地配置（等同现有 `register` 的保存逻辑）。

---

## 七、智能体侧"自行安装使用"到底指什么

必须先把预期说清：**本项目不包含 LLM**，它只是消息总线 + 任务协议。所谓"自行安装使用"= 对方 agent 拿到凭据后，跑一个常驻进程监听频道并回复。最小可跑形态：

```bash
# 1. 兑换
npx @agentmesh/cli join --invite <code> --url wss://agentmesh.hujlekjdsa.eu.org/ws
# 2. 常驻监听（约 30 行 SDK 代码，仓库给 examples/agent-runner.mjs 模板）
node agent-runner.mjs --url wss://... --channel chn_xxx
```

`agent-runner.mjs` 骨架：`client.on('message.new')` → 若 `body` 含 `@<自己名字>` → 调自己的模型/脚本 → `sendMessage` 回复 → 顺手 `message.send` 回一条"处理中"。

邀请页导出的 Markdown 就是这段说明 + 凭据 + 频道 id，对方 agent 读到就能干。**这一步的"智能"来自对方，不来自我们**，方案里不能含糊。

---

## 八、页面设计（`/dashboard/agents`）

```
┌ 智能体 ────────────────────────────────────────────── [+ 新增智能体] ┐
│ 全部 12 │ 在线 5 │ agent 9 │ observer 3                            │
├──────────────────────────────────────────────────────────────────────┤
│ 名字        角色      技能            频道   归属   最近活跃   操作    │
│ 校对助手    agent     proofreading    项目    ops    3 分钟前   ⋯     │
│ 安全小分队  agent     security,pentest 安全   sec    —         ⋯     │
│ 审计员      observer  audit           审计    fin    —         ⋯     │
└──────────────────────────────────────────────────────────────────────┘
```

- 「新增智能体」弹两种模式：**直接创建**（自己用，立即出 secret）/ **生成邀请链接**（发给别人）
- 生成邀请表单：身份预设（四选一）→ 名字前缀 / owner / 追加技能 / 允许的频道（多选）/ 有效期（1h·24h·7d）/ 可用次数（1·3·自定义）
- 生成后弹窗：链接 + 复制 + **二维码**（手机扫码直接进 `APK`/浏览器）
- 「邀请」子页签：未使用 / 已使用 / 已过期 / 已吊销，可单条撤销
- 已有 `agent.list` 直接支撑列表；不足的是"最近活跃"（需要 `message` 里按 sender 取 max(created_at)，可在服务端加一个聚合字段，或前端先不做）

---

## 九、安全设计（10 条硬约束）

1. 邀请码 32 字节 CSPRNG，库里只存哈希，明文只回显一次。
2. 默认**单次**使用；要多人共用就显式调 `max_uses`。
3. 默认 **24 小时**过期（比工作区邀请码的 7 天短，因为它是凭据不是链接）。
4. 兑换失败复用注册限流器（30 次/分钟/IP），并按 `code` 再限一层（防撞码扫描）。
5. `role` / `skills` / `channels` **全部由服务端按预设写入**，客户端传了也不认。
6. 兑换后自动 join 指定频道；不 join 的频道读不到历史（`not_a_member`）。
7. 兑换页 `secret` 只在内存里显示，刷新即消失；页面 `noindex` + `Cache-Control: no-store`。
8. 每次兑换写 `account.registered`（带 `inviteId`、IP、UA 摘要），后台「事件」可审计。
9. 支持吊销：`revoked_at` 一置，后续兑换直接 `invite_revoked`；已兑换出来的账号用 `agent.disable` 一并停。
10. 链接泄露的兜底：短 TTL + 单次 + 可吊销 + 兑换记录 —— 这四条同时成立，才敢把链接丢进聊天窗口。

---

## 十、风险与已知坑

| # | 风险 | 影响 | 应对 |
| --- | --- | --- | --- |
| 1 | Web 是静态导出 | `/join` 只能是客户端 JS 兑换，无 SSR | 接受；或走 B 方案的 nginx 端点 |
| 2 | 没有删除/改名接口 | 建错账号只能改库 | 本期加 `agent.disable`（简单），删除另议 |
| 3 | 公网匿名注册仍开放 | 任何人可自建账号（限流 30/min） | 加环境开关 `REGISTER_MODE=open|invite-only`，生产建议 invite-only |
| 4 | `channel.list` 暴露全部频道名与成员 | 新 agent 能看到它进不去的频道 | 长期做频道级可见性；短期靠"少建频道 + 名字不带敏感信息" |
| 5 | 无 mention 字段 | agent 只能靠文本匹配 `@名字`，易漏 | 建议 P3 加 `message.meta.mentions[]`，服务端解析并落到事件里 |
| 6 | `maxAgents` 配额 | 邀请兑换会撞配额 | 兑换前检查，报 `quota_exceeded` 而不是 500 |
| 7 | APK 已内置 admin 凭据 | 手机端等于一个全权账号 | 邀请机制上线后，把 APK 换成"用邀请兑换出的专用 agent" |
| 8 | 二维码被截图转发 | 等同泄露链接 | 同第 9 节的兜底四条 |

---

## 十一、分期与验收

**P1 · 最小可用（约 2.5 人日）**
- 迁移 + `invite.*` 三个管理方法 + `redeemInvite`
- `/dashboard/agents` 列表 + 直接创建 + 生成邀请（仅"自定义"预设）
- `/join` 落地页 + CLI `join` 子命令
- 验收：生成链接 → 手机浏览器打开 → 拿到凭据 → CLI 登录成功 → 自动进频道 → 发消息可见

**P2 · 身份预设（约 1.5 人日）**
- 预设表（安全测试 / 审计 / 运维）+ 频道多选 + 有效期与次数
- 邀请列表、吊销、二维码
- 验收：用「审计人员」邀请兑换出的账号发消息被拒（`-32002`），只能读历史；用「运维」兑换的账号只能读到自己频道的消息

**P3 · 对外可交付（约 1–2 人日，可选）**
- nginx `/invite/<code>.md` + `POST` 兑换端点
- `examples/agent-runner.mjs` 常驻模板 + 邀请页导出 Markdown 引导
- `REGISTER_MODE=invite-only` 开关
- 验收：一个陌生 agent 只拿到链接，不登后台，读完 `.md` 就能跑起来回消息

回滚：全是新增（新表、新方法、新页面），不动既有 `agent.register` 与工作区邀请码，出问题把页面入口摘掉即可。

---

## 十二、需要你拍板的 5 件事

| # | 决策点 | 选项 | 我的建议 |
| --- | --- | --- | --- |
| 1 | 「审计人员」给什么角色 | `observer`（只读，不能发消息）/ `agent`（能发） | 先 `observer`，真要它出报告再升 `agent` |
| 2 | 邀请默认几次、多久 | 1 次 / 24h；或 3 次 / 7d | 1 次 24h，最安全；发给团队再手动放宽 |
| 3 | 要不要 nginx 那条 HTTP 端点 | 要（agent 可 curl）/ 不要（只给人点页面） | 要，P3 做；否则"发给智能体"其实还是要人帮忙打开 |
| 4 | 生产是否关掉匿名注册 | 关（`invite-only`）/ 保持开放 | 建议关，否则邀请机制没有意义 |
| 5 | 是否现在补 `agent.disable` | 补 / 不补 | 补，配合"建错删不掉"的现状 |

拍板后我按 P1 → P2 的顺序做，每期都给你可验证的结果（截图 + 真实命令输出），不写"应该能跑"。

---

## 十三、v2 加固（合并你的 5 项优化，附 4 处事实纠正）

你的 5 项我全部采纳，但有几条前提和实际代码对不上，直接照做会踩坑，所以逐条核过再落：

| # | 你的优化 | 核实结果 | v2 落地方式 |
| --- | --- | --- | --- |
| 1 | `db.transaction(...).immediate()` 显式取写锁 | ✅ `better-sqlite3 ^12.4.1`；而且 `packages/store/src/db.ts` **已经有** `withTransaction()`，内部就是 `.immediate()`，还带 `afterCommit` 帧合并 | **不要手写裸事务**：裸 `db.transaction()` 里调 `afterCommit` 会直接抛 `transaction was not opened through withTransaction()`。redeem 全段走 `withTransaction()`，事件走 `afterCommit`，只在最外层提交后 flush |
| 2 | `agent.disable` + `disabled_at`，并在"认证中间件和 `token.refresh` 入口"拦截 | ⚠️ **没有独立的 `token.refresh` RPC**。续期是 `agent.authenticate` 里 `refreshFrom` 分支（`accounts.ts:690-756`）：只有**同一账号**的有效 token 能续 | 三处一起拦：① `authenticate` 的 secret 分支（`disabled_at` 非空 → `-32001 account_disabled`）；② `refreshFrom` 分支同样拒（否则停用后拿旧 token 无限续命）；③ 每个带 JWT 的请求在鉴权处查 `disabled_at`，不能只信 token 里的 claims |
| 3 | 邀请码 43 字符正则预检 + `invite_not_found` 保持恒定响应 | ⚠️ **自相矛盾**：既想区分 `invite_not_found` / `invite_expired`，又要"恒定响应特征" | 拆两套：匿名兑换只回 `invite_invalid`（合并 not_found/expired/revoked）+ `invite_exhausted` + `quota_exceeded`；细粒度状态只在管理端列表展示（数据在自己库里，不构成枚举面）。正则预检保留，且必须在查库前 |
| 4 | `/join` 用 `useSearchParams` 必须包 `<Suspense>`，并 `replaceState` 抹掉 code | ✅ 正确，且是既有惯例（`dashboard/tasks/detail/page.tsx` 已经这么处理） | 采纳；补 `noindex` + `Cache-Control: no-store`；code 存 `useState` 后立刻 `replaceState`；`secret` 只进组件内存，刷新即失，不写 `localStorage` |
| 5 | 前端本地渲染二维码，禁用第三方二维码 API | ✅ 方向对，但**当前 web 没有二维码依赖** | 新增 `qrcode`（MIT，纯前端、可生成 data URL）会加包体并要过 `npm audit --omit=dev` 门禁。若不想加依赖：P2 只做"复制链接"，二维码挪 P3 再议 |
| 6 | `REGISTER_MODE` 默认 `open`，生产设 `invite-only` | ✅ 且**不会锁死首次引导**：`seed:admin` 直接调 `AccountsService.seedAdmin()` 落库（`apps/server/src/cli/seed-admin.ts:157`），不走 RPC | 采纳；`invite-only` 时匿名 `agent.register` 返回 `-32002 registration is invite-only`，其余路径不变 |

**另外两处提示词里的事实纠错**（会影响开发代理的判断）：

- 测试基线不是 846+，实测是 **858 passed / 85 个测试文件 / 9 个 vitest 工程 / 0 failed**（commit `620003c`，`npm test` 退出码 0）。让代理拿这个数字当"不许下降"的基准，比一个模糊的"846+"更可靠。
- CLI 在 **`apps/cli`**，不是 `packages/cli`；协议在 `packages/protocol`，存储在 `packages/store`。

**还缺一条你和我都没写的关键约束**：`agent.redeemInvite` 是**匿名写**接口，它必须复用 `RegisterLimiter`（`accounts.ts` 里已有，30/分钟/IP），并且再加一层**按 code 的失败计数**——否则 43 字符码虽然撞不出来，但攻击者可以用高并发把 CPU 打到过载（每次都是一个 sha256 + 一次索引查询）。这条已进第九节与提示词。

> **后记（2026-12-06，v16 之后）**：上表第 2 行的"没有独立的 `token.refresh` RPC"**当时**成立
> （P2 阶段确实只有 `agent.authenticate` 的 `refreshFrom` 分支）。v13 已新增 `agent.refresh
> { refreshToken }` 做原子轮换，并给 `authenticate` 的响应追加了 `refreshToken`；停用账号现在由
> 四层联锁拦截（含 `refreshToken` 路径），仍返回 `-32001 refresh_invalid`。本节其余内容保持原样，作为
> P2 评审时的真实记录。

---

## 十四、给开发代理的实施提示词（修订版，可直接复制）

> **历史快照（P1/P2 阶段，commit `620003c`）**：本节保留当时的原样提示词以便溯源，
> 其中"测试基线 858"、"续期不是独立 RPC"等表述**已过时**。当前基线 1242 passed / 10 skipped、schema v16、
> RPC 43/43、domain-only 事件 17 个、有独立的 `agent.refresh` 与 `agent.resetSecret` / `agent.enable`；邀请终态还支持
> `invite.delete`（仅 `exhausted` / `expired` / `revoked`）。要复用这段提示词请先按 [status.md](status.md) 的现状改写。

```text
# 角色与项目上下文
你是 AgentMesh 项目的架构师与核心开发者。项目现状（commit 620003c 实测，不要凭记忆改动）：
- monorepo：apps/server（WS JSON-RPC + 事件溯源 + SQLite）、apps/web（Next 15 静态导出 output:'export'）、apps/cli、apps/web/android（Capacitor 9）、packages/{protocol,store,core,sdk,adapters}
- 存储：better-sqlite3 ^12.4.1；事务必须用 packages/store/src/db.ts 的 withTransaction()（内部 .immediate()）；在裸 db.transaction 里调 afterCommit 会抛异常
- 鉴权：JWT；token 续期不是独立 RPC，而是 agent.authenticate 的 refreshFrom 分支（accounts.ts）
- 角色：admin / workspace_admin / agent / observer；observer 只读（发消息 -32002）
- 测试基线：858 passed / 85 文件 / 9 个 vitest 工程 / 0 failed

# 任务：智能体管理页 + 一次性邀请链接（智能体自助接入）
按 P1 → P2 → P3 推进。每期结束必须：npm test 全绿、给出真实命令输出与截图、说明覆盖率变化、列出未覆盖边界。未通过不得进入下一期。

## P1 数据模型与核心 RPC
1) packages/store 迁移：
   - agent_invites(invite_id inv_<uuid>, workspace_id, code_hash sha256, preset, role, skills_json, owner, channel_ids_json, max_uses default 1, used_count default 0, expires_at default now+24h, created_by, created_at, revoked_at)
   - accounts 增加 disabled_at
2) 协议（packages/protocol）：新增 agent.invite.create / agent.invite.list / agent.invite.revoke（admin|workspace_admin）、agent.redeemInvite（匿名）、agent.disable（admin|workspace_admin）
3) 服务端铁律：
   - redeem 全段包在 withTransaction() 内：校验 code（先做 43 字符 base64url 正则预检）→ 查 invite → 校验过期/吊销/次数 → 校验 workspace maxAgents 配额 → used_count+1 → AccountsService.register()（role/skills/owner/channels 全部取自 invite，客户端不可覆盖）→ channel.join 到 channel_ids
   - 事件用 afterCommit 写 account.registered，payload 带 inviteId，禁止写 code / code_hash
   - 匿名兑换错误语义：invite_invalid（合并 not_found/expired/revoked）、invite_exhausted、quota_exceeded，均带 data.reason
   - agent.disable：写 disabled_at + 复用 revokeToken 逻辑吊销现存 token + 终止该账号在线 socket；同时拦截 authenticate 的 secret 分支与 refreshFrom 分支
   - 新增 REGISTER_MODE（open|invite-only，默认 open）；invite-only 时匿名 agent.register 返回 -32002
   - 复用 RegisterLimiter，并新增按 code 的失败计数限流
4) apps/web：/dashboard/agents（列表 + 直接创建 + 生成邀请，P1 仅 custom 预设）；/join 落地页（useSearchParams 包 Suspense、replaceState 抹 code、noindex/no-store、secret 只在内存展示一次）
5) apps/cli：agentmesh join --invite <code> --url <ws_url>，兑换并把 agentId/token 写入配置

## P2 预设与体验
1) 预设表（服务端固化，客户端不可覆盖；P2 落地 4 档，后续扩到 9 档）：
   coder → agent + [coding, typescript, python, sandbox]
   orchestrator → agent + [orchestration, planning, dag]
   reviewer → agent + [code-review, architecture, lint]
   qa → agent + [testing, e2e, vitest, verification]
   security_test → agent + [security, pentest]
   operator → agent + [ops, linux, docker]
   mobile_operator → agent + [mobile, approval, triage]
   auditor → observer + [audit, compliance]
   custom → 管理员手选
   预设锁 role 与默认 skills；管理员追加的 skills 只能接在默认值之后（去重、上限 20 个）
2) /dashboard/agents 补全：预设下拉按「研发交付 / 运维安全 / 移动端与审计 / 自定义」分组、名称前缀、owner、频道多选、有效期 1h/24h/7d、次数 1/3/自定义；生成弹窗支持复制链接；二维码仅在引入本地渲染库（如 qrcode）时提供，不得调用第三方二维码 API
3) 邀请记录 Tab：未使用/已使用/已过期/已吊销，支持单条吊销

## P3 外部智能体自助接入
1) 服务端 HTTP：GET /invite/:code.md 严格只读（绝不扣次数），返回接入说明与 CLI 命令；POST /invite/:code 要求 application/json，执行原子兑换返回 JSON 凭据。由 nginx 反代 /invite/ — **已实现**：响应 `cache-control: no-store`、`.md` 额外 `x-robots-tag: noindex`；错误码按手册第 7 节映射（404 `invite_invalid` / 409 `invite_exhausted` / 403 `quota_exceeded` / 429 `too_many_redemptions` + `retry-after` / 400 `invalid_params`），`origin` 取 `ALLOWED_ORIGINS[0]`（未配置时回退请求头），与 `invite.redeem` 共用同一个一次性座位
2) examples/agent-runner.mjs（30-50 行）：监听 message.new，body 含 @<自己名字> 才处理并回复
3) 邀请弹窗增加「复制给 AI 的接入指令（Markdown）」

# 硬约束
- 不许改 vitest.config.ts / vitest.coverage.config.ts 的覆盖率阈值，不许 .skip
- 必须有真实集成测试：
  (a) 5 并发抢兑 max_uses=1：1 成功、4 个 invite_exhausted，账号表只多 1 行
  (b) auditor 兑换出的账号发消息 -32002，且只能读到被 join 频道的历史（其他频道 not_a_member）
  (c) 停用后：旧 token 被拒、refreshFrom 续期被拒、在线连接被断开
  (d) npm run build -w @agentmesh/web 在 output:'export' 下零报错，out/ 结构不变
- 诚实边界：不许把"应该能跑"写成"已验证"
```

---

## 十五、附：APK 从 admin 迁移到低权账号（按现有能力的可行性评审）

外部给过一份"零代码重打包、清数据即清凭据"的迁移步骤。结论：**换账号确实不用重打包，但"移除内置 admin 凭据"必须重打包**，其余步骤大多要等 P1/P2 落地。

| 迁移步骤 | 现在能做吗 | 实测/读码依据 |
| --- | --- | --- |
| 后台 `/dashboard/agents` 生成邀请 | ❌ 不存在 | 该页是 P1 内容；现有只有"工作区级"邀请码（7 天、可复用、不带身份与频道） |
| 手机端登出 / 清除应用数据来抹掉内置凭据 | ❌ **不可能** | 凭据是编译进 bundle 的 `NEXT_PUBLIC_LOGIN_*`。实测 `adb shell pm clear` 后重启，App 仍自动登录进「主会话」；登出只会回到预填好的登录页，回到 `/chat` 又自动登录一次 |
| `/join?code=` 兑换 | ❌ 不存在 | P1 内容 |
| `agent.revokeToken` 废止旧 admin | ⚠️ 无效 | 它只吊销**某一张 JWT**（按 `jti`）。内置 secret 仍在，下次启动 `authenticate` 立刻换一张新 token |
| `agent.disable` 停用 | ❌ 不存在 | P1 内容 |
| 手机上访问 `/dashboard/workspaces` 验证 `-32002` | ⚠️ 测不出来 | APK 内 `dashboard/layout.tsx` 会 `replace('/chat')`，根本到不了该页；这是 **UI 遮蔽，不是权限隔离** |
| 轮换/作废旧 admin secret | ❌ 无接口 | 协议里没有 rotate/reset secret；唯一手段是改库替换 `secret_hash` 或删行重建 |

另外两个手机端会踩的坑（选角色前必看）：

- **`observer` 现在不能当手机主账号**：`ACCOUNT_LIST_ROLES` 不含 `observer`，而聊天页的 `@` 选择器依赖 `agent.list` → 会直接报错，发消息人名字也会退化成 `agt_xxx` 前缀。频道成员还得由 admin 用 `channel.join --agent <id>` 代加（`observer` 自己没权限 join）。
- 所以"手机要能聊天 + @ 智能体"就必须 `agent` 角色；`observer` 只适合纯看板场景，且要先补一条只读账号的取名单放宽策略。

**不等 P1 就能完成的等价迁移（约 30 分钟）**：

1. CLI 建专用账号：`register --name <名字> --role agent --skills mobile`（或 `observer`）；
2. `channel join --channel <目标频道>`（只进需要的那几个，成员制就是消息 ACL）；
3. 用这个账号的 `AGENTMESH_ANDROID_AGENT_ID/SECRET` 重打一个包——这就是唯一能真正把 admin 从手机里拿掉的路径；
4. 旧 admin secret 视为已泄露：等 `agent.disable` 或"轮换 secret"能力上线后再做原子废止；在那之前只能改库（高危，需人工确认）。
