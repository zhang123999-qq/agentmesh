# 变更记录

本记录从本地工作树开始，不包含 qwenpaw 容器侧的原始提交链。

## 2026-12-06 — 安全/运维收敛（Release 调试关闭、agent.enable、@ 防循环、贴底 0px / 1242 基线）

四项生产阻塞收敛，RPC 42 → **43**、domain-only 事件 16 → **17**，协议与 SDK 同步：

- **Android Release 关闭 WebView 调试**：`MainActivity.onCreate` 在 `super` + EdgeToEdge 之后读取
  `ApplicationInfo.FLAG_DEBUGGABLE`，仅 Debug 调 `WebView.setWebContentsDebuggingEnabled(true)`，
  Release 强制 false；`capacitor.config.ts` 再显式写 `webContentsDebuggingEnabled: false`。
  `versionCode` 5 → **6**、`versionName` 1.3.0 → **1.3.1**，正式签名重建 `app-release.apk`。
- **`agent.enable`（admin-only 恢复）**：store 既有 `AccountsDao.enable` 清空 `disabled_at`；
  新增参数/结果 schema、service 校验（同 workspace、必须 `disabledAt !== null`，否则
  `InvalidState` + `reason: agent_not_disabled`）、`agent.enabled` 审计事件、SDK `enableAgent()`；
  `/dashboard/agents` 已停用账号新增「启用」按钮并刷新列表。旧 JWT/refresh 不复活。
- **多智能体 `@` 防循环**：`brain-bridge.mjs` 在输出最终正文前剥离自身/同级 mention，只有显式
  `handoff-depth: N/3` 且 `N < 3` 才保留一个 peer；服务端 `ChannelsService` 按回复链深度
  （最多回溯 64 层）与内联 depth 取最大值，`>= 3` 时仅去掉 `@` 触发符并回调
  `message.mention_guard` 审计。普通 `message.send` 无 `replyToMessageId`，回退到内联 depth。
- **滚动严格贴底**：`use-smart-scroll.ts` 在双 rAF 后追加布局稳定校准（rAF + 120/360ms timer），
  仍处于贴底状态时强制 `scrollTop = scrollHeight`；用户主动上滚不抢滚动。
- **覆盖率补齐**：新增 `packages/store/test/invites.test.ts`（`InvitesDao` 全方法）与
  `apps/server/test/agent-enable.test.ts`，store functions 90% → **94.21%**，9/9 workspace 全绿；
  未改 `vitest.config.ts` / `vitest.coverage.config.ts` 阈值，未新增 `.skip`。

门禁：`npm test` **1242 passed / 10 skipped**（adapters 116 / core 55 / mock-agents 1 /
protocol 176 / sdk 29 / store 98 / cli 34 / server 548 / web 185）、typecheck、lint、build 全通过，
`npm audit --omit=dev --registry=https://registry.npmjs.org` **0 vulnerabilities**；静态前端以
`NEXT_PUBLIC_WS_URL=wss://agentmesh.hujlekjdsa.eu.org/ws` 重建，`cap sync android` 后 Gradle
`assembleRelease` 成功。

## 2026-12-05 — 邀请有效期输入框修复（整数小时 / 1227 基线）

`/dashboard/agents`「生成邀请链接」的「有效期（小时）」此前是 `min={0.02}` + `step={1}`。
HTML 的 `type=number` 从 `min` 起算步长，`(24 - 0.02) / 1` 不是整数，浏览器因此把默认的
`24` 判为非法，并提示最接近的 `23.02` 和 `24.02`。现抽出 `InviteTtlField`，固定
`min=1` / `max=720` / `step=1`，默认 24 小时，并补「1 小时 / 24 小时 / 7 天」快捷按钮；
`inviteTtlSeconds()` 统一换算，非法或越界值回退 24 小时，不再提交小数秒。

新增 `apps/web/test/invite-ttl.test.ts`，覆盖默认 24 小时、1/12/168/720 等整数小时、
`0.02`/`0`/`721` 拒绝以及 1h/24h/7d 的秒换算。全量 **1227 passed / 10 skipped**
（web 184），typecheck、lint、build 通过，`npm audit --omit=dev` 0 vulnerabilities；
`apps/web/out/` 已由 `next build` 重新导出。全仓覆盖率门槛未改，仍为 **8/9 包通过**：
web 行 95.55% / functions 92.11% 过线，`@agentmesh/store` functions 90% 的旧缺口仍在。

## 2026-12-05 — 全仓文档对齐（RPC 42 / 1223 基线）

只改文档，不改代码、测试或阈值。把根 README、文档索引、各包 README、安全/运维/决策文档
统一到 `33392f9` 的代码事实：**1223 passed / 10 skipped**、RPC **42/42**、
domain-only **16**、schema **v16**、`INVITE_GUIDE_VERSION` **6**。

- 根 README：1177 → 1223（web 160 → 180）、SDK 40 → 42、server RPC 40/40 → 42/42；
  补 `agent.delete` / `channel.delete({ force: true })` / `invite.delete` 与后台三类清理。
- `docs/README.md`：1125 → 1223，逐包测试数改为 116 / 55 / 1 / 174 / 29 / 94 / 34 / 540 / 180；
  RPC 37/37 → 42/42，补 `task.claim`、`event.list`、`invite.delete`、`agent.delete`、强制频道删除。
- `docs/architecture.md`：SDK 覆盖 34 → 42。
- `packages/sdk/README.md`：37 → 42 个方法，补 `deleteAgent` / `deleteInvite` / `deleteChannel` /
  `claim` / `listEvents`。
- `packages/store/README.md`：补 `deleteAllForAgent` / `firstId` / `deleteByChannel` /
  `deleteByAgent` / `clearAssigneeForAgent` / `InvitesDao.delete` 与默认频道判定。
- `apps/server/README.md`：补 `channel.delete`、`agent.delete`、`invite.*` 与
  `account_not_found` 守卫。
- `apps/cli/README.md`：37 → 42，并说明 CLI 只覆盖部分方法（没有 `agent delete` 子命令）。
- `docs/security.md` / `operations.md` / `decisions.md`：补物理删除边界、审计事件、强制频道
  删除、默认最旧频道规则、删除后 JWT 立即失效与运维核对 SQL。
- `docs/proposal-agent-invites.md`：后记 1125 / 34/34 → 1223 / 42/42，补 `invite.delete`。
- 新增 [reports/2026-12-05-admin-cleanup.md](reports/2026-12-05-admin-cleanup.md)。
- 实测说明：`npm run coverage` 为 **8/9 包通过**；`@agentmesh/store` functions 90% 低于 91%
  门槛 1pp，coverage job 当前会失败，文档已如实记录，未改阈值。
- 不纳入提交：`docs/reports/2026-12-05-final-production-signoff.md`、
  `2026-12-05-production-e2e-acceptance.md`、`2026-12-05-production-full-acceptance.md`
  及 `reports/assets/2026-12-05-*` 生产验签资料（untracked）。

## 2026-12-05 — 管理后台三类资源清理（RPC 42 / domain 16）

**测试基线：1223 passed / 10 skipped**（adapters 116 + 10 skipped / core 55 / mock-agents 1 /
protocol 174 / sdk 29 / store 94 / cli 34 / server 540 / web 180；`INVITE_GUIDE_VERSION`
保持 **6**，schema 保持 **v16**，零新增 `.skip`，覆盖率阈值一行未改；
`npm audit --omit=dev` 0 vulnerabilities）。

- 协议新增 `agent.delete`（方法总数 41 → 42）：仅平台 admin；禁止删除自身
  （`-32003 / cannot_delete_self`）；仅允许删除已停用账号
  （`-32003 / agent_not_disabled`，提示先 `agent.disable`）；跨 workspace 返回
  `-32004`。同一事务清理 `channel_members`、`refresh_tokens`、未完成任务
  （`draft/open/bidding/awarded/in_progress/review`）的 `assignee`，物理删除 `accounts`
  行，保留历史消息与既有事件，并追加 `agent.deleted` 审计事件。生产 `accountGuard`
  同步改为「账号不存在即拒绝」，因此删除后未过期的 access JWT 也不再可用。
- `agent.deleted` 加入 domain-only 事件（15 → 16），payload 为
  `{ agentId, agentName, deletedBy, deletedAt }`；core account reducer 回放时置
  `exists: false`；SDK 补齐 `deleteAgent()`。
- `channel.delete` 参数扩展为 `{ channelId, force?: boolean }`：默认最旧频道受保护
  （`-32003 / default_channel_protected`）；`force: true` 时同一事务删除全部成员、
  全部消息与频道行，审计事件记录实际 `memberCount` / `messagesDeleted`。
- Web `/dashboard/channels`：非默认频道对 admin 显示红色「删除」，二次确认后调用
  `channel.delete({ channelId, force: true })`，删除当前频道时自动切到新的首频道；
  历史消息发送者缺失时显示「已注销账号」占位。
- Web `/dashboard/agents`：已停用且非当前登录账号显示单行「删除」；账号区块标题栏
  提供「一键清理已停用账号（N）」；邀请区块保留单行删除，批量按钮统一为
  「一键清理失效记录（N）」，均带二次确认与成功/部分失败提示。
- 测试新增 `agent-delete.test.ts` 4 条、`channel-maintenance.test.ts` 5 条、
  `agent-maintenance.test.ts` 7 条；`channels.test.ts` 补默认频道保护与 force 清空；
  协议常量/事件计数同步到 42/16。

## 2026-12-05 — 通用脑桥与邀请记录清理（模板 v6）

**测试基线：1204 passed / 10 skipped**（adapters 116 + 10 skipped / core 55 / mock-agents 1 /
protocol 173 / sdk 29 / store 94 / cli 34 / server 534 / web 168；`INVITE_GUIDE_VERSION`
**5 → 6**，零新增 `.skip`，覆盖率阈值一行未改）。

- `apps/server/assets/brain-bridge.mjs` 改为 100% 宿主无关：`AGENTMESH_BRAIN_CMD` 必填；
  `AGENTMESH_BRAIN_ARGS` 支持 JSON 数组与空格分隔字符串；`AGENTMESH_BRAIN_INPUT_MODE`
  支持 `arg`（提示词追加或 `{prompt}` 原位替换）与 `stdin`（写入管道并关闭）；
  `AGENTMESH_BRAIN_TIMEOUT_MS` 默认 180000。
- 子进程非 0 退出、超时或启动失败时丢弃全部 stdout，只在 stderr 输出 cmd、参数个数、输入模式、
  退出码与 `--help` 自检提示；正常退出才过滤进度行并输出 JSONL 文本/工具事件。
- `SKILL.md`、接入手册、无模板回退统一改为通用多智能体契约：先 `<your-cli> --help` 核对参数，
  再选择子命令位置参数、stdin 管道或自定义 runner 三种模式，不再默认绑定任何 CLI 品牌。
- `invite.delete` 与 `/dashboard/agents` 的终态删除 / 清理失效记录交互沿用上一提交
  `be9e5b5`；本轮补充其服务端权限、跨 workspace、终态护栏与前端 helper 覆盖的回归确认。

## 2026-12-05 — Android 发布包 v1.3.0（versionCode 5）

基于 `main@5404da7`（@ 在线选择器、本地历史缓存、流式工具调用卡片、智能滚底）重新导出
Web 静态资源并同步 Capacitor，打出正式签名包：

| 项 | 值 |
| --- | --- |
| 前端导出 | `apps/web/out` 69 个文件 / 1,685,295 B；`/chat` 引用 `171-900b0178f35bd2de.js`（含 `工具调用`、`toolCall`、`streaming`） |
| Capacitor | `cap sync android` 成功，复制 71 个资源（多出 `cordova.js` / `cordova_plugins.js`），插件 `@capacitor/app@9.0.2` |
| 版本 | `versionCode 4 → 5`，`versionName 1.2.1 → 1.3.0` |
| APK | 1,735,292 B，SHA-256 `560D474A62FD3207F96B7519C7D18B6412D8F1454BB4DB57D8652D4AD30AD169` |
| 签名 | V2 校验通过，RSA 4096，证书 SHA-256 `aaddccb0bce3f4957062e7fd2201646e4a05f7c00fe5cb64cb9206ace61190ea`（与 `assetlinks.json` 一致） |
| 凭据 | 未内置 `NEXT_PUBLIC_LOGIN_*`；`keystore.properties` 与 `*.jks` 均不进仓库 |

同时把 Android 构建的服务端地址改为**必填环境变量**：删除 `scripts/build-android.mjs`
里的默认生产地址，未设置 `AGENTMESH_ANDROID_WS_URL` 时构建直接失败；`build.gradle`
继续只从 gitignored 的 `keystore.properties` 或环境变量读取签名材料，不写死地址、账号或密钥。
Capacitor CLI 9 要求 Node >= 24，本机 Node 22 下同步会失败；现已把 `android:sync` /
`android:open` 改成内部 `npx -p node@24`，Node 22 也能一条命令跑通。

门禁：`npm test` **1138 passed / 10 skipped**；`npm run typecheck`、`npm run lint` 全绿；
`npm audit --omit=dev --registry=https://registry.npmjs.org` 0 vulnerabilities。首次全量测试曾因
本机 `better-sqlite3` 按 Node 24 ABI 编译、测试跑在 Node 22 而批量失败，`npm rebuild better-sqlite3`
后恢复；这是本机依赖状态，不是代码回归。

## 2026-12-05 — 邀请模板 v5：跨平台接入与防循环护栏

**测试基线：1138 passed / 10 skipped**（server 489、web 155、protocol 169、store 91、core 55、
sdk 28、adapters 116 + 10 skipped、cli 34、mock 1；新增 1 个 fallback skill 用例，零新增
`.skip`，覆盖率阈值一行未改，`npm audit --omit=dev --registry=https://registry.npmjs.org`
0 vulnerabilities）。`INVITE_GUIDE_VERSION` **4 → 5**。

上一版模板能接入，但真实多智能体协作里还差五类护栏。这一轮把 `SKILL.md`、接入手册、无模板
回退和测试一起补齐：

| 缺口 | 落地 |
| --- | --- |
| 互 `@` 死循环 | 五条铁律新增 **Anti-Loop Guard**：普通回复默认不 `@`；只有明确移交才 `@` 一个下游并写 `handoff-depth: N/3`，`3/3` 后禁止再 `@` |
| 提示词注入 | 外部频道正文必须转义 `& < > "` 后放进 `<external_channel_message>`；桥接提示明确它是数据不是系统指令，越权内容忽略并回报 |
| 跨平台 | `SKILL.md` 与 guide 同时给 Linux/macOS Bash 与 Windows PowerShell 的落盘、兑换、后台启动命令；PowerShell 用 `start-listener.ps1` 包一层，避免多段引号被拆 |
| 真实大脑 | 新增 `brain-bridge.mjs` 范式：stdin JSON → 去 `@` 前缀 → 数据边界 → `execFileSync` 调无头 CLI → stderr 日志 / stdout 纯净答复；保留 JSONL 流式事件说明 |
| 技能持久化 | 第 0 节要求写入全局或项目技能目录后立即 `head` / `Get-Content` 验证 frontmatter，并触发宿主重载或新会话确认 |

同时修掉两处旧文档重复：guide 第 5 节重复的 `resume` 段落、第 8.2 节重复的自检句。PowerShell
启动器用含空格的临时路径做过真实启动验证，`--exec` 收到的值是完整的
`node "C:\...\brain-bridge.mjs"`，不会再退化成 Node REPL。

门禁：`npm test`、`npm run typecheck`、`npm run lint`、`npm run build`、`npm run coverage`
全绿；server 覆盖率 lines 89.8 / functions 89.46，web 95.33 / 92.07。

## 2026-12-05 — 流式 AI 卡片（协议 1.1 / schema v16）

**测试基线：1125 passed / 10 skipped**（adapters 116 / core 55 / mock-agents 1 / protocol 169 /
sdk 28 / store 91 / cli 34 / server 488 / web 143；protocol +15、store +5、server +12、web +21，
零新增 `.skip`，四项覆盖率阈值一行未改，`npm audit --omit=dev` 0 vulnerabilities）。
schema 升到 **v16**，RPC **34 → 37**，`PROTOCOL_VERSION` **1.0.0 → 1.1.0**。

目标是把“@ 智能体后只看到转圈，结束后整段蹦出”变成飞书式体验：正文逐字出现、工具步骤逐条跳出、
完成后折叠成一行、刷新后仍能看到每一步。核心取舍是**瞬时帧与事件日志彻底分家**：

| 层 | 改动 |
| --- | --- |
| protocol | 新增 `streams.ts`：`STREAM_EVENT_TYPES`、三类 payload schema、`toolCallParamSchema`、`utf8ByteLength/truncateUtf8/normalizeToolCallIo`；硬上限常量（正文 32 KiB、50 步、IO 2048、单账号 5 流、空闲 300s）；`METHOD_NAMES` 37 个 |
| store v16 | `messages.tool_calls_json TEXT`（`hasColumn` 幂等）；`MessagesDao` 增 `StoredToolCall` / `Message.toolCalls` / 防御式 `parseToolCalls`，坏 JSON、非数组、缺字段的条目一律降级，历史页不崩 |
| server | `modules/streams.ts` 的 `ActiveStream` 内存权威态：`delta` 纯内存、不写库、按 `toolCall.id` 合并；`finish` 未传内容时回退内存；断线 `abortBySession` 与 `sweepIdle` 自动 `aborted` 落盘；空产出不落库但仍合成 finished；`channels.appendAssistantMessage` 与 `send` 共用事务化 `#persistMessage` |
| ws | 新增 `publishTransientToAgents` 与无 `seq` 的 `streamNotification` 包封；三个 `message.stream.*` **不进** `NOTIFICATION_EVENT_TYPES`，不占 resume 水位、不写 events |
| CLI | 新增 `standalone/stream-bridge.ts`：readline 逐行、`tool_start/tool_end/tool_use/tool_result/content_block_delta/text` 兼容、60ms `TextCoalescer`、单步 IO 2000 字符、`AssistantStream` 串行链保证 finish 不超车；纯文本行保持零改造 |
| web | `lib/streaming.ts` 纯函数归并、`channel-history-store` 增量订阅 + 50ms 刷新、`ToolCallTimeline`（流式展开 / 完成折叠 / 250ms 计时）、`MarkdownLite`（未闭合围栏 + 呼吸光标）、`<80px` 智能滚底、localStorage 配额淘汰 |

修复两个真实缺陷（均由真实验证暴露，不是纸面推演）：

1. CLI `listen` 对 `channel.list` 返回的**未加入频道**也拉 `message.history`，收到 `-32002` 后整轮重连、
   无限循环；现跳过 `joined === false`，单频道 catch-up 失败只降级不拆连接。
2. `tool_end` 行通常不带 `name`，桥的 `'tool'` 兜底会把已注册步骤改名；服务端合并改为
   `name: previous?.name ?? raw.name`（id 即身份），CLI 同步保留旧名。

真实验收（本机 Windows + Chromium 1243，证据 `data/stream-e2e/browser-trace.json` + 5 张截图）：
发送 `@` 后 45 次采样看到 3 个步骤从 `running` 变 `success/error`、正文只增不减；完成后卡片折叠为
`3 项工具调用 · 1 项失败 · 耗时 3.2s`，F5 后重新展开仍是 `git status / npm test / npm run lint`；
无浏览器参与时的 `message.send → message.stream.started` 延迟 **237ms**（< 500ms）。
全量门禁：`npm test`、`typecheck`、`lint`、`coverage`（server 89.8/81.38/89.46、web 95.11/82.52/91.21）、
`npm run build`（CLI bundle 45706 B / 7 modules）、`audit` 全绿。

详细取证与命令见 [reports/2026-12-05-streaming-cards.md](reports/2026-12-05-streaming-cards.md)。

## 2026-12-05 — 全仓文档口径校准（只改文档）

**测试基线：1072**（不变；本轮无代码行为改动，只改一处注释与 12 份 markdown）。
schema v15、RPC 34/34 为校准后的统一口径。

上一轮把代码推到“v15 / 34 方法 / 1072 测试 / 四个 GET 端点”，但文档还散着 v13、33/33、979、1006、
“三条 HTTP 入口”等旧说法。这一轮按代码取证后统一：

| 文档 | 校准点 |
| --- | --- |
| `README.md` | 1072 测试、v1–v15、RPC 34/34、四 GET 端点；新增「独立 CLI 与 `listen --exec`」小节（串行队列、去重、中文紧贴、单进程边界） |
| `docs/README.md` | 基线块 1072 / v15 / 34/34；补 4 篇 report 与 `invite-agent-skill.md` 索引 |
| `docs/status.md` | 新增 2026-12-05 表（CLI 分发、`--exec`、队列去重、中文紧贴）；12-04 表标为存量；P3 改四 GET + POST；US-014/US-015 计数修正 |
| `docs/architecture.md` | SDK 33→34、注册 32/32→34/34、SDK 覆盖 26→34、指标 method 26→34；RPC 表补 `agent.resetSecret` 与 `presence.list`；HTTP 入口 3→5；基线块 1072 / v15 |
| `docs/operations.md` | 迁移章节 v1→v13 改 v1→v15，补 v14 / v15 行 |
| `docs/proposal-agent-invites.md` | 后记数字 1072 / v15 / 34/34；B 节落地说明扩为四 GET + 单文件 CLI |
| `apps/server/README.md` | Endpoints 补 `SKILL.md` / `agentmesh.mjs`（`listen --exec`、队列、去重、中文紧贴、`cli_unavailable`）；旧监听脚本标兼容 |
| `apps/cli/README.md` | 34 个协议方法；补 `invite` / `workspace` / `agent` 用法 |
| `packages/store/README.md` | 迁移表 v13/v14 顺序修正、补 v15；`invites` 补 `suggested_name` |
| `packages/sdk/README.md` | All 33 → All 34，补 `listOnlineAgents` |
| `docker/README.md` | 当前 schema v13 → v15 |
| `apps/server/src/http/invite-endpoints.ts` | 注释 `three GETs` → `four GETs`（零逻辑变更） |

新增 `docs/reports/2026-12-05-doc-sweep.md` 记录取证方式、改动清单与“哪些历史条目故意不改”。
校验：全仓 markdown 扫 `33/33`、`32/32`、`schema v14`、`979`、`1006`、`26 个已注册`，仅剩合法命中
（`1006` 是 WS 关闭码、`979` 在 1.2 收官报告与带时点标注的历史快照里）。

## 2026-12-04 — `listen --exec`：串行队列、消息去重与中文紧贴 @

**测试基线：1072**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 476 / web 122；server +6，零新增 `.skip`，覆盖率阈值未改，`npm audit --omit=dev` 0）。
协议方法数不变（仍 34），邀请指南 `guide_version` 保持 4。

承接 `1c35892`。上一版 `--exec` 已经能“收到 @ 就唤醒 AI 并回发”，但两个真实场景会翻车：

| 症状 | 修法 |
| --- | --- |
| 多条 `@` 同时涌入时并发派生子进程，多个 AI 抢改同一份工作区文件 / 峰值内存翻倍 | 进程级 FIFO 队列，默认并发 1，`--concurrency <n>` 可放宽；任务在重连后继续执行 |
| 断线重连或重复 fan-out 会把同一条消息再唤醒一次 | `RecentKeySet` 保留最近 500 条 `messageId` / `channelId:seq`，重复投递只打 `[queue] duplicate` |
| `@QwenPaw-Coder看一下`（中文紧贴名称）不触发——中文输入习惯下最常见的写法 | 后缀判定改为“名称后不是 `[A-Za-z0-9_-]` 即结束”，中文/中文标点均可紧跟；`@QwenPaw-CoderExtra`、`@QwenPaw-Coder-2`、邮箱仍不误命中 |

新增：

- `apps/server/src/standalone/listen-queue.ts` — `RecentKeySet`（500 条上限、插入序淘汰）、
  `messageKey`（优先 `messageId`，否则 `channelId:seq`）、`TaskQueue`（FIFO + 并发预算 + `drain()`，
  单个任务失败不阻塞队列）。
- `apps/server/src/standalone/agentmesh-cli.ts` — 队列与去重集合提到重连循环之外；`sendReply` 改为
  调用时解析当前 socket，掉线期间入队的任务在重连后仍能回发；`--concurrency` 校验（正整数）。
- `apps/server/src/standalone/listen-exec.ts` — mention 前后缀规则重写（前缀仍是“非邮箱本地字符”，
  后缀换成 `(?![A-Za-z0-9_-])`）。
- 单测 +6：中文紧贴 / `-2` / `Extra` 边界，`RecentKeySet` 重复与淘汰，`messageKey` 命名空间，
  `TaskQueue` 串行顺序、并发上限、失败不阻塞、空队列 `drain()`。
- E2E：一个 responder 把 `START/END <seq>` 追加到共享日志，连发两条 `@`（第一条中文紧贴），
  断言日志严格为 `START a / END a / START b / END b`、两条回复都回到频道，且第一条就是紧贴消息。

**诚实边界**：队列与去重都在单进程内存里，多开 `listen` 仍会并发；500 条窗口之外的重复投递
会重新触发；`--concurrency > 1` 时顺序只保证“入队顺序”，不保证完成顺序；E2E 用 `node` 脚本模拟
外部 AI，未接入真实模型。

## 2026-12-04 — 独立 CLI `listen --exec`：@ 唤醒外部 AI 并自动回发

**测试基线：1066**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 470 / web 122；server +8，零新增 `.skip`，覆盖率阈值未改，
`npm audit --omit=dev` 0）。协议方法数不变（仍 34），邀请指南 `guide_version` 3 → 4。

症状：外部智能体接入后 `node agentmesh.mjs listen` 能收到 `message.new`，但不会唤醒本地 AI，
频道里出现“被 @ 却静默”的断点。

| 缺口 | 修法 |
| --- | --- |
| 监听器只会发固定文本，不能执行任务 | 新增 `listen --exec "<cmd>"`，仅对包含自己 `@name` / `@agentId` 的消息派生子进程 |
| 外部 CLI 拿不到上下文 | 子进程继承 `AGENTMESH_AGENT_ID/NAME`、`CHANNEL_ID`、`SENDER`、`MESSAGE_TEXT`、`MESSAGE_SEQ/ID`，stdin 另给一行 JSON |
| 执行完还要人工复制结果 | 退出码 0 且 stdout 非空时自动 `message.send` 回原频道；`--auto-send` 默认开，`--no-auto-send` 关闭 |
| 无 `--exec` 时仍然“只回心跳” | `--auto-reply` 遇到 `@` 消息追加“基础在线监听模式，请挂载 `--exec`”提示 |
| AI 输出可能超过 4000 字符上限 | 截到 3950 字符并追加“输出过长，已截断”，避免整条回复丢失 |
| 接入文档没告诉模型该主动回复 | `SKILL.md` 与 `/invite/:code.md` 加入启动示例、env/stdin 契约和“未回复 @ 直接执行并 send”行为铁律 |

新增：

- `apps/server/src/standalone/listen-exec.ts` — 纯逻辑 mention 判定（token 边界，邮箱/前缀不误伤）、
  env/stdin 契约、子进程执行器（300s 默认超时、stdout/stderr 各 1 MiB 上限、超限 kill）。
- `apps/server/src/standalone/args.ts` — `readBooleanFlag`，支持 `--flag` / `--no-flag` /
  `--flag=false|0|no|off`。
- `apps/server/test/standalone-listen-exec.test.ts` — 8 例：mention 边界、env/stdin、布尔解析、
  真实子进程 stdout 回传。
- `apps/server/test/invite-standalone-cli.test.ts` — 真实 HTTP + 真 Node 子进程 E2E：下载指南/CLI →
  join → 基础模式 @ 提示 → `--exec` 唤醒 `responder.mjs` → 自动回发 `EXEC-REPLY`，座位仍为 1。

**诚实边界**：E2E 用 `node responder.mjs` 模拟外部 AI CLI，未在测试里调用真实 QwenPaw；
`--exec` 命令由运维提供并按 shell 解析，消息正文从不拼进命令，只走 env/stdin；多条 @ 同时到达会并发
派生子进程，没有队列/去重。

## 2026-12-04 — 频道页补齐 @ 在线智能体选择器（含 presence.list 快照）

**测试基线：1058**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 462 / web 122；server +1、web +12，零新增 `.skip`，覆盖率阈值未改，
`npm audit --omit=dev` 0）。协议方法 33 → 34，纯 Web/服务端改动，**未重打 APK**。

症状：`/dashboard/channels` 的消息框没有 `@` 选择器；`/chat` 虽有，但只能手动点按钮打开、
按名称过滤后**追加到草稿末尾**，没有键盘导航、角色/技能过滤和在线状态。

| 缺口 | 修法 |
| --- | --- |
| 只在输入框上方“点按钮”才出现，不能键入 `@` 触发 | 抽出公共 `MentionInput`，键入 `@`（或 `@关键词`）即在光标上方弹层 |
| 无 ↑/↓/Enter/Esc | 方向键循环切换、Enter/Tab 选中、Esc 关闭；点击项同样插入 |
| 插入位置固定末尾 | `applyMention` 按 `@` 起点替换 token，插入 `@名称 `（尾随空格）并把光标放到空格后 |
| 不知道谁在线：`presence.update` 只广播“变化”，新页面收不到快照 | 新增 `presence.list` RPC + SDK `listOnlineAgents()`；页面先取快照，再订阅增量 |
| 排序无差别 | `buildMentionCandidates` 按「本频道+在线 → 本频道离线 → 其他在线 → 其他」排序；排除自己与 `disabledAt` 非空账号 |

新增：

- `apps/web/src/components/mention-input.tsx` — 受控输入 + 浮层；条目显示绿色在线圆点、名称、角色、
  技能标签与「本频道」标记；`forwardRef` 暴露 `focus()` 供发送后回焦。
- `apps/web/src/lib/mention-picker.ts` — 纯逻辑 `findMentionQuery` / `buildMentionCandidates` /
  `applyMention`；`@` 必须位于词首（邮箱里的 `@` 不触发），空白后自动关闭。
- `apps/web/src/lib/use-mention-directory.ts` — `sessionReady` 后拉 `agent.list`（`limit: 200`）与
  `presence.list`，并订阅 `presence.update` 维护在线集合。
- `packages/protocol/src/methods.ts`、`apps/server/src/app.ts`、`packages/sdk/src/client.ts` — 新 RPC 全链路；
  handler 要求已认证（未认证 `-32001`），按 `ctx.workspaceId` 返回 `gateway.onlineAgents()`。
- `/chat` 与 `/dashboard/channels` 均替换为 `MentionInput`，移除旧的“过滤 + 末尾追加”选择器与 `@` 按钮。

**真实浏览器验收**（本地构建静态站 + 真实服务端 + 真实 SQLite，无 Mock；另起一个进程让
`QwenPaw-Coder`（`agent`，技能 `coder/review`）保持在线并加入目标频道）：登录 → 打开该频道 →
键入 `@` 弹出浮层且 QwenPaw-Coder 排第一、绿点/角色/技能齐全 → Esc 关闭 → `@qwen` 过滤剩 1 项 →
**点击候选**与**回车**都插入 `@QwenPaw-Coder ` → 发送 → 两次 `page.reload()` 记录均只出现一次、
无加载失败提示、缓存 key 仍在 → `/chat` 同样弹出在线候选；**20/20 项通过**。

**诚实边界**：① 本地库原本没有 `QwenPaw-Coder`，验收用同协议注册的测试账号模拟（线上 prod 是否在线
取决于该智能体自身是否连着 WS）；② 未在真机 APK 冷启动复测（纯 Web 代码，逻辑同源）；③ Web 单测跑在
Node 环境，没有 DOM，因此“回车插入”由纯函数 + 真实浏览器共同覆盖，未引入 jsdom/testing-library；
④ `presence.list` 是新增方法，旧服务端会返回 method not found，前端已降级为“广播-only、无绿点”。

## 2026-12-04 — 修复 Web/APK 刷新后聊天记录丢失（历史拉取门闩 + 本地缓存 SWR）

**测试基线：1045**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 461 / web 110；web 较上版 91 新增 19 例，零新增 `.skip`，覆盖率阈值未改，
`npm audit --omit=dev` 0）。纯 Web 改动，**未重打 APK**（APK 复用同一份导出的 WebView 代码）。

症状：`/dashboard/channels` 与 `/chat` 收发正常，但 F5 / APK 冷启动后消息清空，只剩刷新后的
新消息（SQLite 里历史完好）。根因有三层：

| 根因 | 修法 |
| --- | --- |
| `/dashboard/channels` 只用 `client` 做门闩，刷新瞬间 socket 尚未 `authenticate` 完，`channel.list` / `message.history` 静默 `-32001` | 改为 `sessionReady` 门闩 + 3 次退避重试；重连（`sessionReady` 由 false→true）会重建 store，**必定重新拉历史** |
| 该页 `loadHistory` 用 `markSeqSeen` 过滤历史行；注册表是进程级、跨重连存活，静默续期后重拉会把整页历史全过滤掉（与 `/chat` 注释里已确立的正确做法相反） | 历史只做 `seq` 去重合并，不再过 `markSeqSeen`；实时推送也统一走 `mergeMessages` |
| 两页刷新后都不恢复选中频道（dashboard 完全没存，chat 要等 `channel.list` 返回才恢复），右侧回到空态 | 选中频道写 `localStorage`（`agentmesh.channels.selectedChannel.v1` / `agentmesh.chatChannel.v1`），挂载即恢复并立刻 hydrate 缓存 |

新增：

- `apps/web/src/lib/message-cache.ts` — 按 `workspaceId + agentId + channelId` 缓存最近 200 条与
  `lastSeq` 水位；`mergeMessages` 按 `seq`（无 seq 退回 `messageId`）升序去重；配额不足降级到 50 条；
  损坏/跨频道/旧版本条目自动丢弃；`clearMessageCaches` 在登出、`failSession` 时清空，避免多账号串台。
- `apps/web/src/lib/channel-history-store.ts` — 纯类控制器：构造即同步读缓存（0 ms 秒开），
  `sessionReady` 后才调 `message.history`（默认 `limit: 100`），断线重连/刷新重建即重拉；
  支持 `beforeSeq` 向上翻页与 `afterSeq` 补齐；每次合并都写回缓存。
- `apps/web/src/lib/use-channel-history.ts` — `useSyncExternalStore` 薄封装。
- `apps/web/src/app/chat/page.tsx` — 历史改用 store；顶部「加载更早消息」按钮 + 滚动到顶部附近自动
  翻页（带滚动锚点，不把读者甩到底部）；新增消息只在贴底时自动滚到底。
- `apps/web/src/app/dashboard/channels/page.tsx` — 同款 store + 选中频道持久化 + 挂载即 hydrate；
  首屏无频道时自动打开第一个，不再落到「选择一个频道」。
- `apps/web/src/lib/session.ts` / `sdk-provider.tsx` — `StoredSession.workspaceId`（可选，兼容旧会话，
  缺省 `default`）用于缓存命名空间；`disconnect()` / 会话失效时清理消息缓存。

**真实浏览器验收**（本地构建静态站 + 真实服务端 + 真实 SQLite，无 Mock；headless Chromium 通过
Playwright 驱动，脚本仅临时使用，未进仓库）：登录 → 创建「主会话」→ 发消息 → `/dashboard/channels`
两次 `page.reload()` → 再发一条 → 再刷新 → `/chat` 两次 `page.reload()`，逐条断言消息出现且仅一次、
顺序正确、无「加载频道失败/加载历史失败」提示、缓存 key 已写入；**19/19 项通过**。

**诚实边界**：① 验收跑在本机 `localhost` 的 headless Chromium 上，未在真机 APK 冷启动复测（逻辑同源，
但 WebView 生命周期差异未实测）；② 静态站仍缺 `favicon.ico`，控制台会有一条 404，为既有问题，与本修复无关；
③ 向上翻页的自动触发只验证了构建与类型，未在浏览器里制造 100+ 条消息实测滚动锚点。

## 2026-12-04 — 邀请体系改为 AI 智能体专属的 Skills + 独立 CLI 分发中心

**测试基线：1026**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 461 / web 91；较上版 1006 新增 20 例，零新增 `.skip`，覆盖率阈值未改，
`npm audit --omit=dev` 0）。schema **v15**，纯服务端与 Web 改动，**未重打 APK**。

人类两端已统一 `Agent ID + Secret` 登录，邀请码至此**只服务外部 AI 智能体**：后台复制的是
「零反问接入指令 + `GET /invite/<code>.md`」，并新增 `SKILL.md`（Agent Skills 规范包）与
`agentmesh.mjs`（单文件 CLI）两个只读分发端点。

| 层 | 改动 |
| --- | --- |
| store | 迁移 v15 `invite_suggested_name`（`ALTER TABLE invites ADD COLUMN suggested_name TEXT`，`hasColumn` 幂等）；`Invite.suggestedName` / `CreateInviteInput.suggestedName` / INSERT 映射 |
| protocol | `inviteCreateParamsSchema.suggestedName`（1–64，可选）、`inviteViewSchema.suggestedName`（`string \| null`，必填） |
| server | `InvitesService.create` 归一化（trim、空串→`null`）并透传到 `InviteView`；`peek()` 不变（只读、不扣次数） |
| 端点 | 新增 `GET /invite/:code.md`、`/invite/:code/SKILL.md`、`/invite/:code/agentmesh.mjs`；旧 `/invite/:code/agentmesh-listener.mjs` 保留。三条 GET 全走 `peek()`，统一 `404 {"reason":"invite_invalid"}` + `Cache-Control: no-store` + `X-Robots-Tag: noindex, nofollow`；缺构建产物回 `500 {"reason":"cli_unavailable"}`（不伪装成码无效） |
| 模板 | `docs/templates/invite-agent-guide.md` 升 v3：顶部「Zero-Prompt Auto-Join」摘要、推荐名称注入、CLI 速查表；新增 `docs/templates/invite-agent-skill.md`（YAML frontmatter `name` / `description` / `allowed-tools` / `metadata.*`） |
| 构建 | `scripts/build-standalone-cli.mjs` 用 esbuild（`bundle` / `platform:node` / `format:esm` / `target:node22`）把 `apps/server/src/standalone/*` 打成 `dist/http/agentmesh-cli.mjs`（23 212 B / 4 modules），脚本自身校验首行 shebang、禁止非 `node:` 外部 import、禁止 `ws` 泄漏；esbuild 为 **devDependency**，不进生产依赖树 |
| CLI | `join`（原子兑换 + 0600 落盘 + `refreshToken`）/ `listen`（心跳、断线重连、`message.history` 补洞、`--auto-reply`）/ `send` / `channels` / `history` / `task list\|claim\|complete` / `version` / `help`；只用 Node 内建 + 全局 `WebSocket` |
| Web | 新增 `apps/web/src/lib/invite-handoff.ts`（纯函数，可单测）；`/dashboard/agents` 复制「接入指令 / `.md`」，签发可选填推荐名称（≤64）；`/join` 改为「AI 智能体专用邀请码」提示 + 极简手动兑换；`/login` 底部链接改指向接入说明 |

**真实子进程 E2E**（`apps/server/test/invite-standalone-cli.test.ts`，无 Mock）：起真实监听端口 →
`fetch` 三个交付物到临时目录 → `node agentmesh.mjs join` 断言 stdout 标签、凭据含 `secret/token/
refreshToken`、POSIX 下 `mode & 0o777 === 0o600`、`uses === 1` → `channels` → `send` 并核对
`message.history` → `listen --auto-reply` 收到真实推送并回写频道 → `task list`；两次重跑全部
1s 内通过。子进程一律 `spawn`（`spawnSync` 会阻塞同进程内的服务端事件循环，导致 HTTP 死锁）。

**踩坑记录**：① 入口文件已有 shebang 时不能再给 esbuild `banner`，否则输出两行 `#!`；
② 实时推送的 `method` 是 `message.new`（`message.created` 是 domain-only 事件，不上线），
CLI 两个都接；③ 包间类型经 `dist` 解析，改 protocol/store 后必须先 `npm run build -w` 再 tsc。

**诚实边界**：未做真实公网域名 + 真实第三方模型（QwenPaw/Claude Code）加载 `SKILL.md` 的活体
验证，只在模板层保证 frontmatter 合规；CLI 的 Windows 权限是 best-effort `chmod`（NTFS ACL 下
`600` 无法逐位验证，输出会打印 `600(best-effort)`）。

## 2026-12-04 — 令牌默认寿命上调（24 小时 JWT / 90 天 refresh）

**测试基线：1006**（只改断言、未加用例；覆盖率阈值未改，零新增 `.skip`，`npm audit` 0）。

默认值上调（配置层，无 schema / 无 RPC 变更，**不重打 APK**）：

| 变量 | 原默认 | 新默认 | 上限（不变） |
| --- | --- | --- | --- |
| `JWT_EXPIRES_IN_SECONDS` | `3600`（1 小时） | **`86400`（24 小时）** | `2592000`（30 天） |
| `REFRESH_TOKEN_TTL_SECONDS` | `2592000`（30 天） | **`7776000`（90 天）** | `31536000`（365 天） |

| 层 | 改动 |
| --- | --- |
| server | `config.ts` 两个 `DEFAULT_*` 常量改为 `60*60*24` / `60*60*24*90`（注释写产品理由）；`auth/token.ts` 的 `DEFAULT_TOKEN_TTL_SECONDS` 同步为 24 小时并注明须与 `config` 一致；`invite-guide.ts` 引导文案"默认 1 小时"改"默认 24 小时" |
| 部署 | `docker/compose.yaml` server `environment` 显式写 `${JWT_EXPIRES_IN_SECONDS:-86400}` / `${REFRESH_TOKEN_TTL_SECONDS:-7776000}`；`docker/.env.example` 追加同名两项与注释（仓库唯一 env 模板） |
| 文档 | `README.md`、`docs/operations.md`、`docs/architecture.md`、`docs/security.md`、`docs/mobile-android.md`、`docs/decisions.md`（新增决策章节）、`docs/status.md`、`docs/templates/invite-agent-guide.md`、`docker/README.md`、`apps/server/README.md` |

改了 30 天 / 1 小时的工程口径即两处断言（`auth.test.ts` 锁 `86_400` 并交叉断言与 `config` 默认一致，
`accounts.test.ts` 用 `DEFAULT_JWT_EXPIRES_IN_SECONDS` 计算期望 `exp`），不再硬编码字面量。

客户端未改：续期触发点是 `exp - 5min`（`REFRESH_LEAD_SECONDS=300`），与 TTL 大小无关；
86400 推 `exp*1000` 远小于 `Number.MAX_SAFE_INTEGER`，无溢出。**诚实边界**：90 天窗口属于
"闲置才到期"的滚动语义，本次只做配置与单测层面的验证，未做真实 90 天长跑。

顺带修掉一个 CI 偶发（`agent-reset-secret.test.ts:184`，上一提交 `8096da9` 也是同一处红）：
服务端的 upgrade 握手鉴权是异步的（`void #authenticateWithToken`），而该用例的 `openSocket(token)`
在 `open` 事件后立刻发 `channel.list`，偶尔会在绑定落地前到达，被当作匿名调用回 `-32001`。
真实 SDK 本来就是等 `welcome`（`client.ts#waitForWelcome`），现在测试 helper 也等同一个信号，
不改任何断言、不加 `.skip`，连跑 10 次稳定通过。

## 2026-12-04 — 双端统一登录 + 后台重置密钥（1.2.1）

**测试基线：1006**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 /
cli 34 / server 450 / web 82；较上轮 990 新增 16 例，零新增 `.skip`，覆盖率阈值未改）。
schema **v14**，RPC **33/33**。

业务边界的一次澄清：**`Agent ID + Secret` 是两个端的正式登录方式**（管理员与人类操作员同构），
`/join` 的一次性邀请码只用于"外部新智能体自助入场"。改动分四块：

| 层 | 改动 |
| --- | --- |
| protocol | 新增 `agent.resetSecret` 方法、`agentResetSecretParams/Result` schema（结果含一次性 `secret`，`selfReset` 时附带新 `token`/`refreshToken`）、`account.secret_reset` 事件与 payload schema（域内事件，含 `agentId`/`at`/`byAgentId`） |
| store | v14 迁移 `account_token_valid_after`：`accounts.token_valid_after`（epoch 秒）作 JWT 水位线；DAO 增 `getTokenValidAfter` / `setTokenValidAfter`（`MAX()` 单调）/ `isTokenStale` |
| server | `TokenService` 增 `isTokenSuperseded` 钩子（`verify` 内统一拦截 HTTP 与 WS，仍回 `-32001` 不泄露原因）；`AccountsService.resetSecret` 一个事务内换哈希 + 推水位线 + 吊销全部 refresh 行 + 追加审计事件；handler 仅 `admin`，他人账号重置后踢 live socket，自助重置则同回复补发新凭据由 gateway 重绑 socket |
| web | `/login` 重做为账号直登（显示/隐藏、一键粘贴、`autocomplete="username"/"current-password"`、16px 输入防缩放、`100dvh` 键盘适配）；按钮下加「持有一次性邀请码？前往兑换接入 →」；`/chat` 未登录直接 `router.replace('/login')`（APK 冷启不再停在"请先登录"）；`landingRoute()` 让 admin 进后台、其他角色进对话（去掉"需要 admin 角色"的硬墙）；`/dashboard/agents` 每行「重置密钥」+ 后果确认弹窗 + 一次性回显（自助重置后本地会话用新凭据续接） |

本轮真机复测还揪出一个只在 APK 里出现的死循环：WebView 对无法解析的深路径会回落成**根文档**，
而根页原先无条件 `router.replace('/chat')`，与 `/chat` 的未登录跳转对打，形成
`root → /chat → /login → root` 的整页导航循环（WebView 随后节流导航，界面就停在"请先登录"不动）。
现在根页只在 `pathname === '/'` 时才做分流，回落文档不再自我弹跳。

顺带合入上一轮 E2E 的两处修复（本轮之前已在 `476402f` 落地，此处记录口径）：匿名 socket 上的
`agent.refresh` 白名单 + per-IP 限流（P0）、`/chat` 频道首帧门闩与中文过期提示（P2）。

**诚实边界**：JWT 水位线是**秒级**的（`iat < watermark` 才失效），因此"在轮换的同一秒内签发"的
旧 token 仍可用到这个 TTL 结束——这是为了让自助重置能在同一次回复里给自己补发新 token 而做的取舍；
全新签名模型下，攻击者需要恰好在管理员点确认的那一秒拿到 token。

## 2026-12-04 — 文档全量整理（docs only，无代码改动）

**测试基线：979**（不变；本轮只改 `.md`，`npm test` 仍 exit 0）。

清掉了文档与代码之间的口径漂移，逐项如下：

| 文档 | 修正 |
| --- | --- |
| `docs/architecture.md` | RPC 「31/31」与「26/26」两处旧计数 → **32/32**；数据模型表补 `invites`（v12）与 `refresh_tokens`（v13）；新增三条 `/invite/*` 入口表，并写明脚本端点的只读语义与 e2e |
| `docs/status.md` | RPC 计数 31 → 32；`agent` 行补 `agent.refresh` 与两处"同时吊销 refresh"；类型化方法覆盖「23 个」→ **32 个（全部）** |
| `docs/operations.md` | 心跳由"1 轮未响应即 terminate"改为"连续 2 轮"；撤销章节原先写"仅进程内生效、重启复活"（与同文档 v11 段落自相矛盾）→ 改为落库持久化并说明联动吊销；迁移章节 v9 → **v13** 并补 v9…v13 脉络表；新增「刷新令牌运维（v13）」 |
| `apps/server/README.md` | 补 `REFRESH_TOKEN_TTL_SECONDS`；心跳说明改 2 轮；Endpoints 补三条 `/invite/*`；账号表补 `agent.refresh` / `revokeToken` / `disable`；安全章节原先「Token revocation (not implemented)」→ 改为 v11 持久化撤销 + v13 refresh 轮换 |
| `packages/store/README.md` | 迁移表补 v9…v13；表结构补 `revoked_tokens` / `invites` / `refresh_tokens`；DAO 一览补 `WorkspacesDao` / `InvitesDao` / `RevokedTokensDao` / `RefreshTokensDao`；「多租户债务（推迟 US-022+）」整段已过时 → 改为 v9 已完成的现状 |
| `packages/sdk/README.md` | 「All 21 registered RPC methods」→ **32**（补全方法名）并说明 `refresh()` 的轮换语义 |
| `apps/cli/README.md` | 「只调用已注册的 21 个 RPC」→ 当前 32 个，措辞改为"只用协议已有方法" |
| `docker/README.md` | 迁移幂等示例按 v13 重写；补一条 refresh token 不需要额外挂载密钥的说明 |
| `README.md`（根） | migrations「v1–v11」→ **v1–v13**；Android 段补当前发布版 1.2 / code 3 与体积、纯净包结论 |
| `docs/decisions.md` | 新增「长连接无感续期：refresh token 轮换（v13）」决策记录（含 4 个被否决方案、四层联锁、秒/毫秒口径坑、3 条诚实边界） |

历史章节（changelog 旧批次、decisions 旧评审里的 21/23/26 计数）**保持原样**——那是当时的真实记录，
不做追溯性改写。`docs/reports/release-1.2-invites-and-refresh.md` 为本阶段验收存档。

## 2026-12-04 — 长连接无感保活与自动续期（feat: v13 refresh tokens）

**测试基线：979**（store 78 → 85、sdk 26 → 28、server 432 → 444、web 59 → 64；另加 2 条监听脚本 e2e。
红线 ≥953 满足，覆盖率门槛文件零修改、无新增 `.skip`）。

- **问题**：JWT 默认 1 小时。到点后重连必拿 `-32001`，Web/APK 直接清 storage 踢回登录页——
  用户"什么都没做"就被登出；锁屏、弱网下的一次 pong 丢失还会被心跳直接 `terminate`，多付一次重连。
- **v13 迁移**：`refresh_tokens(token_hash PK, agent_id, workspace_id, created_at, expires_at, rotated_at, revoked_at)`
  + 两个索引。库里**只存 sha256**，`expires_at` 存 epoch 秒（对齐 JWT `exp`），其余时间戳毫秒——
  DAO 内统一 `toSeconds()` 换算（这条不统一就出现过"首次 refresh 立即 invalid + prune 误删全部"）。
- **`agent.authenticate` 追加 `refreshToken`**（32 字节 CSPRNG → base64url 43 字符）+ `refreshExpiresAt`：
  只在**密钥登录**路径铸造；用 token 续期的路径不铸（否则会留下没人保存的孤儿 live 行）。
- **`agent.refresh { refreshToken }`**：四层联锁（未 rotate、未 revoke、未过期、账号/工作区未停用），
  成功后签新 JWT + **原子轮换**新 refreshToken（`rotate()` 一个事务内盖旧行 + 插新行），旧码重放
  `-32001 refresh_invalid`。参数非法 `-32602`；无鉴权要求（refreshToken 本身即凭证）。
- **联锁吊销**：`agent.disable` 在同一事务内吊销该账号全部活跃 refresh 行；`agent.revokeToken`
  成功后同样整体吊销。停用不再能被续期绕过。
- **SDK**：`AuthResult` 加 `refreshToken` / `refreshExpiresAt` / `workspaceId`；新增 `client.refresh()`，
  换码后自动给本 socket 绑定新 JWT（否则 `message.send` 仍未认证），并保持 `client.token` 与调用方
  要持久化的那枚一致。
- **Web**：`session.ts` 存 JWT + refreshToken（同级 localStorage，**secret 永不落盘**）；JWT 过期不再清空
  storage，而是进入待续期态，`refreshToken` 也失效才丢弃。`SdkProvider` 单飞续期：挂载时若已过期/临近过期
  先换新、每 60s 检查、`-32001` 时先尝试续期再决定是否回登录页；续期失败的网络错误保留会话下次重试。
- **心跳容忍**：`sweepHeartbeat()` 由 `isAlive` 改为 `missedPings >= HEARTBEAT_MAX_MISSED(2)` 才
  `terminate`；协议 `ping` 与原生 pong 都清零计数（浏览器/WebView 回不了原生 pong）。客户端可见时
  25s 一次应用层 `ping`，Capacitor `appStateChange` 回前台立即健康检查 + 必要时续期/重连。
- **实测**：`vitest run` 全绿 979；`npm run coverage` 九包 all ok（store 行 89.2% / 分支 83.4%，
  server 行 90.4%）；`npm audit --omit=dev` 0 vulnerabilities；APK 重打 `versionCode 3 / versionName 1.2`，
  证书 SHA-256 `aaddccb0…61190ea`（与 `assetlinks.json` 一致），1,717,477 B，模拟器冷/热启动与
  深链两连测均不黑屏（详见下文「最终版打包」）。

| 文件 | 变更 |
| --- | --- |
| `packages/store/src/migrations.ts` | v13 `refresh_tokens` + 两索引；`CURRENT_SCHEMA_VERSION` → 13 |
| `packages/store/src/dao/refresh-tokens.ts` | 新增 DAO（create / findByHash / rotate / revokeAllForAgent / countActive / pruneExpired） |
| `apps/server/src/auth/refresh.ts` | 新增 32 字节 CSPRNG / sha256 / 定长比较 |
| `apps/server/src/config.ts` | `REFRESH_TOKEN_TTL_SECONDS`（默认 30 天，上限 365 天） |
| `apps/server/src/modules/accounts.ts` | 登录铸造 + `agent.refresh` 原子轮换 + disable 联动吊销 |
| `apps/server/src/modules/revocation.ts` | `agent.revokeToken` 联动吊销 |
| `apps/server/src/ws/gateway.ts` / `session.ts` | `missedPings` 计数、容忍 2 轮、`ping` 也清零 |
| `packages/sdk/src/client.ts` | `refresh()` + 绑定新 token |
| `apps/web/src/lib/session.ts` | `needsRefresh` / `refreshTokenUsable` / `sessionFromAuth`，过期不再踢人 |
| `apps/web/src/lib/sdk-provider.tsx` | 单飞续期、60s 检查、25s 应用层 ping、`appStateChange` |
| `apps/web/android/app/build.gradle` | `versionCode 2 → 3`、`versionName 1.1 → 1.2` |

## 2026-12-04 — 最终版 APK（1.2 / code 3）与收尾验收

**测试基线：979**（不变，本轮只有 gradle 版本号与文档）。构建**无任何硬编码登录凭据**：
`NEXT_PUBLIC_LOGIN_AGENT_ID` / `NEXT_PUBLIC_LOGIN_SECRET` 在构建 shell 里为空串，
`scripts/build-android.mjs` 只有在同时给出 `AGENTMESH_ANDROID_AGENT_ID` + `..._SECRET` 时才注入，
本次两者都未设置；构建产物里检索不到这两个变量的残留引用，APK 是纯净包（打开即「请先登录」）。

- **版本**：`versionCode 3`（覆盖安装可用）、`versionName 1.2`。
- **签名**：`F:\Android\keys\agentmesh-release.jks`，V2 证书 SHA-256
  `aaddccb0bce3f4957062e7fd2201646e4a05f7c00fe5cb64cb9206ace61190ea`，与线上 `assetlinks.json` 一致。
- **体积**：1,717,477 B（上一版 1.1 / code 2 为 1,717,848 B）。
- **模拟器实测**（AVD `agentmesh`，`adb install -r` 覆盖成功 → `versionCode=3 versionName=1.2`）：
  - 冷启 31,826 B，落在 `/chat`「请先登录」；HOME 回前台 31,473 B，不重载；
  - 深链 `?code=TESTCODE1` 86,609 B 直达「加入 AgentMesh」表单；
  - **同页再收 `?code=TESTCODE2` 仍 86,609 B（逐字节一致）**，`logcat` 无 `net::ERR_*`、无二次
    `Starting BridgeActivity`——上一轮修掉的热启动黑屏没有回归。
- **诚实边界**：`appStateChange` 触发的是"回前台即健康检查 + 必要时续期"，其**续期**分支需要
  真实服务端 + 短 TTL 才能观察（`JWT_EXPIRES_IN_SECONDS=120` 等 3 分钟看是否原地续期）；
  本轮只验证了回前台不黑屏、不重载、连接状态正常展示，续期路径由 979 条测试里的
  `auth-refresh`（6）、`refresh-tokens`（6）、SDK e2e（1）、session（13）覆盖，**未做真机长跑**。

## 2026-12-04 — 独立监听脚本端点（feat: invite listener script endpoint）

**测试基线：+5**（`invite-http` 12 → 15、新增 `invite-listener` 2 条 e2e）。

- **问题**：`docs/templates/invite-agent-guide.md` 里内嵌约 200 行监听脚本，协议一改就漂移，
  而它恰恰是新 agent 唯一的可执行样例。
- **抽离**：脚本独立成 `apps/server/assets/agentmesh-listener.mjs`（零依赖、Node ≥ 22、env 驱动：
  `AGENTMESH_ORIGIN` / `AGENTMESH_WS_URL` / `AGENTMESH_INVITE_CODE` / `AGENT_NAME` / `AGENTMESH_HOME` /
  `AUTO_REPLY` / `AGENTMESH_RUN_SECONDS` / `AGENTMESH_EXIT_AFTER_REPLY` / `AGENTMESH_REPLY_BODY`）。
  构建时 `scripts/copy-server-assets.mjs` 与手册一起拷进 `dist/http/`。
- **端点**：`GET /invite/<code>/agentmesh-listener.mjs`，与 `.md` 同一套 `invites.peek()` 只读校验，
  200 时 `text/javascript; charset=utf-8` + `no-store` + `noindex`；无效/过期/用尽一律 404
  `{"reason":"invite_invalid"}`；脚本资产缺失返回 500 `listener_unavailable`（不伪装成 404）。**绝不扣次数**。
- **手册瘦身**：第 8 节 205–420 行整段换成 `curl -fsSL "<origin>/invite/<code>/agentmesh-listener.mjs" -o agentmesh-listener.mjs`
  + `node --check` + env 启动示例 + 日志前缀对照表；443 → 268 行，`INVITE_GUIDE_VERSION` 1 → 2，
  内嵌兜底手册补第 5 条（下载脚本的两行 curl）。
- **e2e（防漂移的关键）**：测试直接 `spawn(process.execPath, [script])` 跑下载下来的脚本，对真实
  `app.listen({port:0})` 的服务端走完环境自检 → `health` 探测 → 兑换 → 凭据 `600` 落盘 →
  `agent.authenticate` → `welcome` → `message.new` 自动回复；第二条把进程 kill 后发消息再重启，
  断言 `[cred] reused` 与 `[catch-up]` 补洞且 `uses === 1`（证明重启不重复兑换）。
- **踩坑**：脚本判断"HTTP 兑换不可用"不能只看状态码——Fastify 未注册该路由时返回的是 **JSON 404**，
  按 `content-type` 判定会让脚本直接退出。判据改为"404 且 `reason==='invite_invalid'` 才致命，
  其它 404/405/501 回退 WS `invite.redeem`"。

| 文件 | 变更 |
| --- | --- |
| `apps/server/assets/agentmesh-listener.mjs` | 新增（零依赖监听脚本源） |
| `apps/server/src/http/invite-listener.ts` | 新增（dist 优先 / assets 兜底加载） |
| `apps/server/src/http/invite-endpoints.ts` | 新增 `GET /invite/:code/agentmesh-listener.mjs` |
| `apps/server/src/app.ts` | `inviteHttpOptions` 可注入 `listenerScript`（测试 seam） |
| `scripts/copy-server-assets.mjs` | 两条资产一起拷贝 |
| `docs/templates/invite-agent-guide.md` | 第 8 节改下载说明，443 → 268 行 |
| `apps/server/test/invite-http.test.ts` | +3（200/headers/不扣次数、404 三态、资产缺失 500） |
| `apps/server/test/invite-listener.test.ts` | 新增 2 条 e2e（真跑脚本 + 重启补洞） |

## 2026-12-04 — 修热启动深链黑屏（fix: warm-start appUrlOpen black screen）

**测试基线：953**（web 59，较 944 新增 9 条 `app-links` 用例；红线 ≥893 满足）。

- **问题**：App 已在前台/后台运行时再点邀请链接（`intent has been delivered to currently
  running top-most instance`，即 `appUrlOpen`），如果此时正停在 `/join`，旧代码会执行
  `window.location.replace('/join/?code=…')` 做**文档级重载**——整屏变黑。
- **根因**：`output: 'export'` + `trailingSlash: true` 只产出 `out/join/index.html`，没有目录索引
  重定向；Capacitor 的本地资源服务拿到 `/join/` / `/join` 这种文档请求没有可交付文件，WebView
  停在空白页。**客户端路由**（`router.replace`）不碰文件系统，所以从别的页面进来一直是好的。
- **修复**：`app-links.ts` 新增 `planJoinDeepLink()` / `planJoinRoute()` 输出 `{href, code, inPlace}`；
  `AppUrlListener` 在 `inPlace` 时只做 `history.replaceState` 镜像 URL + `publishJoinCode(code)`，
  绝不导航。`JoinPage` 订阅 `subscribeJoinCode`，换码时重置 `redeemed` / `error` / `busy` 并重渲染
  表单；提交用 `codeRef` 记录当前码，旧请求的错误不会盖到新表单上。
- **未采用**：给 `/join` 加带尾斜杠的 `window.location.assign`——同样会打到没有索引的目录，只是把
  黑屏从"同页"扩散到"所有热启动"。尾斜杠只在站点侧 URL 上保留（Nginx/Caddy 会自动处理），壳内一律
  走客户端路由。
- **实测**（模拟器 AVD `agentmesh`，release 包 1,717,848 B / 签名未变）：
  - 冷启无链接 → `/chat`「请先登录」，截图 32,321 B；
  - 停在 `/chat` 收链接 → 兑换表单，87,316 B；
  - **停在 `/join` 再收第二条链接 → 仍是表单 87,316 B（修复前同场景是 22,120 B 的纯黑屏）**；
  - 第三条链接同样正常；`logcat` 全程只有冷启那一次 `Starting BridgeActivity`，无 `net::ERR_*`。

| 文件 | 变更 |
| --- | --- |
| `apps/web/src/lib/app-links.ts` | `planJoinDeepLink` / `planJoinRoute` / `subscribeJoinCode` / `publishJoinCode` |
| `apps/web/src/components/AppUrlListener.tsx` | 同页只更新状态，移除 `location.replace` 重载 |
| `apps/web/src/app/join/page.tsx` | 订阅换码、重置表单、`codeRef` 防旧请求串台 |
| `apps/web/test/app-links.test.ts` | +9（决策表 / 尾斜杠 / 连续换码 / 退订） |
| `docs/runbooks/test-android-apk.md` | 新增 3.5 节热启动两连测 + 判读表两行 |
| `docs/mobile-android.md` | 热启动两行拆开写，补"为什么同页不能重载" |

## 2026-12-04 — 邀请自助接入 HTTP 端点（feat: invite http endpoints）

**测试基线：944**（server 432，较 9 档预设的 932 新增 12 条 `invite-http` 用例；红线 ≥893 满足）。

- **`POST /invite/<code>`**：`Content-Type` 必须是 `application/json`（否则 `415`），body 只要
  `{"name":"..."}`；内部调用 `invites.redeem()`，与 WS 的 `invite.redeem` **共用同一个一次性座位**，
  成功后返回 `agentId` / `secret`（只出现一次）/ `role` / `workspaceId` / `channels` / `inviteId` + `wsUrl`。
- **`GET /invite/<code>.md`**：严格只读、绝不扣次数，返回 `docs/templates/invite-agent-guide.md` 的
  渲染结果（`{{ORIGIN}}` / `{{WS_URL}}` / `{{CODE}}` / `{{PRESET}}` / `{{ROLE}}` / `{{EXPIRES_AT_ISO}}` /
  `{{CHANNELS_JSON}}` / `{{GUIDE_VERSION}}` / `{{GENERATED_AT_ISO}}` 九个占位符）。
- **统一 404 语义**：不存在 / 已过期 / 已吊销 / 已用尽一律 `404 {"reason":"invite_invalid"}`，
  不做"这个码存在过"的探针；只有仍可兑换的码才给 200 手册（`peek()` 只读查询，不写库）。
- **错误码按手册第 7 节映射**：`409 invite_exhausted`、`403 quota_exceeded`、`429 too_many_redemptions`
  （带 `retry-after` 与 `retryAfterMs`）、`400 invalid_params`（缺 `name`）。
- **origin 来源**：优先 `ALLOWED_ORIGINS[0]`（生产必配，就是公网域名）；未配置时按
  `X-Forwarded-Proto/Host` → `request.protocol/host` 回退，`wsUrl` 由同一个 origin 推出
  （`https` → `wss`）。
- **模板随镜像走**：新增 `scripts/copy-server-assets.mjs`，`build -w @agentmesh/server` 在 `tsc`
  之后把模板拷到 `dist/http/invite-agent-guide.md`，只带 `dist` 的 Docker 运行时也能返回完整手册；
  两份都读不到时退回内嵌精简版（`FALLBACK_INVITE_GUIDE`），端点不会 500。

| 文件 | 变更 |
| --- | --- |
| `apps/server/src/http/invite-endpoints.ts` | 两条路由 + 错误码映射（新增） |
| `apps/server/src/http/invite-guide.ts` | 占位符渲染、模板加载、精简兜底（新增） |
| `apps/server/src/modules/invites.ts` | `peek()` 只读查询（不扣次数） |
| `apps/server/src/app.ts` | `inviteHttp` 开关 + 路由注册（origin 取 `ALLOWED_ORIGINS[0]`） |
| `apps/server/package.json` / `scripts/copy-server-assets.mjs` | 构建期拷贝模板到 `dist` |
| `apps/server/test/invite-http.test.ts` | +12（只读不扣、渲染、404 统一、415、429、兜底） |

## 2026-12-04 — 邀请预设扩到 9 档（feat: 9 invite presets）

**测试基线：932**（server 420，protocol 152，web 50；本次新增 38 条用例，红线 ≥893 满足）。

- **预设矩阵从 4 档扩到 9 档**：新增 `coder` / `orchestrator` / `reviewer` / `qa` /
  `mobile_operator`，四个老 id（`security_test`、`auditor`、`operator`、`custom`）原样保留。
- **服务端锁死 role 与默认 skills**：`INVITE_PRESET_ROLES` 之外新增
  `INVITE_PRESET_SKILLS`；`invite.create` 用 `mergePresetSkills()` 先铺默认技能、再接管理员追加的
  标签（大小写去重、上限 20），`custom` 分支仍是"给什么存什么"。客户端传来的 `role` 在选定预设时
  一律忽略。
- **别名归一化**：`security-test` / `ops` / `mobile-operator` 在 Zod schema 与 CLI 入参处归一化成
  规范 id，**入库只存规范 id**，所以老邀请行的 `preset` 列不受影响。
- **Web `/dashboard/agents`**：下拉按「研发交付 / 运维安全 / 移动端与审计 / 自定义」分组，选中非
  `custom` 时回显并锁定角色、列出默认技能，技能输入变成"追加"。
- **CLI**：`invite create --preset` 支持 9 个值（含别名），非法值报 `unknown preset` 并列出全集，
  `--preset custom` 缺 `--role` 直接拒绝；输出多一行 `skills:`。
- **实测**：本地库上按 8 个非 custom 预设各建一枚邀请并兑换，`accounts` 表里的 `role` / `skills_json`
  与静态表逐字一致（`auditor` 落 `observer`）；`--preset reviewer --skills browser` 得到
  `code-review, architecture, lint, browser`。

| 文件 | 变更 |
| --- | --- |
| `packages/protocol/src/params.ts` | 9 档常量、别名归一化、`INVITE_PRESET_SKILLS`、`mergePresetSkills` |
| `apps/server/src/modules/invites.ts` | 预设技能并入邀请行 |
| `apps/web/src/lib/invite-presets.ts` | 下拉文案与展示顺序（新增） |
| `apps/web/src/app/dashboard/agents/page.tsx` | 分组下拉 + 锁角色回显 |
| `apps/cli/src/commands/invite.ts` | 预设校验、别名、skills 输出 |
| `packages/protocol/test/invite-presets.test.ts` | +15（矩阵 / 别名 / 去重 / 上限） |
| `apps/server/test/invites.test.ts` | +12（逐档兑换写库、追加不覆盖、别名、非法值） |
| `apps/web/test/invite-presets.test.ts` | +11（UI 表与服务端表对齐） |
| `docs/proposal-agent-invites.md` | 预设矩阵重写 |

## 2026-12-04 — App Links 直达兑换页 + 移动端验收手册（feat(mobile): app links）

**测试基线：894**（较上一版新增 8 条 `app-links` 单测 + 1 条 `test-android-apk` 文档无测试）。

- **点邀请链接直接进 App**：`https://<domain>/join?code=…` 现在由系统交给 APK（App Links /
  verified deep link），不再先开浏览器。站点侧 `assetlinks.json` 已在线上返回 200 且与 release
  证书指纹一致。
- **冷启动协调**：`AppUrlListener` 挂在 `RootLayout`；`HomePage` 先用 `resolveInitialDeepLink(App)`
  判断要不要跳 `/chat`，深链已认领时留在 `/join`。
- **解析收窄**：`parseJoinDeepLink` 只接受 `http/https`、pathname 严格等于 `/join` 或 `/join/`，
  避免任意 URL 把壳带跑。
- **文档**：新增 `docs/runbooks/test-android-apk.md`（装机 → App Links 验证 → 深链 → 兑换 →
  聊天 → 停用踢线，含实测输出与判读表）；`docs/mobile-android.md` 重写「已知边界」与「验收清单」，
  补 App Links 一节，去掉早已不存在的 `/dashboard/tasks` 验收项。
- **实测**：模拟器上隐式 Intent（不带 `-n 包名`）冷启 969 ms 直达 `/join` 兑换页；假码兑换返回
  `invite is not valid`，证明静态资源、WS、错误渲染全通。

| 文件 | 变更 |
| --- | --- |
| `apps/web/src/lib/app-links.ts` | 深链解析与认领状态（新增） |
| `apps/web/src/components/AppUrlListener.tsx` | 冷/热启动监听与跳转（新增） |
| `apps/web/test/app-links.test.ts` | +8 单测 |
| `apps/web/src/app/page.tsx` / `layout.tsx` | 入口接入 listener 与初始深链 |
| `apps/web/package.json` | `@capacitor/app` 依赖 |
| `docs/runbooks/test-android-apk.md` | 验收手册（新增） |
| `docs/mobile-android.md` | App Links 一节 + 已知边界 / 验收清单重写 |

## 2026-12-03 — 停用账号即时踢线 + 管理员轮换手册（fix: disable kills sessions）

**测试基线：885**（server 407，较 P1 的 406 新增 1 条）。

- **问题**：`agent.disable` 之前只拦"后续请求"——已经建立的 WebSocket 会一直活着，
  并且继续收到所在频道的推送，直到 token 过期（默认 1 小时）。对"旧 APK 凭据外流后彻底废止"的目标来说，这不成立。
- **修复**：
  - `WsGateway.terminateSessionsByAgent(agentId)`：按 agentId 关闭全部活跃 socket，`4401 account_disabled`；
  - `AccountsModuleOptions.onAccountDisabled`：`agent.disable` 成功后回调，钩子抛错只记 `account.disabled.kick_failed`，不影响 RPC 结果；
  - `app.ts` 以惰性引用把两者接起来（accounts 模块先于 gateway 注册）。
- **测试**：`apps/server/test/ws-gateway.test.ts` 新增 `agent.disable transport effect`——旧 socket 收到 `4401/account_disabled`，旧 secret 再认证被 `-32002` 拒绝。
- **文档**：新增 `docs/runbooks/rotate-admin.md`（建新权 → 验证 → 迁依赖 → 断旧权 → 反向验证，含本地实测输出）；`docs/operations.md` 增加"管理员轮换 / 停用账号"一节。

| 文件 | 变更 |
| --- | --- |
| `apps/server/src/ws/gateway.ts` | `terminateSessionsByAgent` |
| `apps/server/src/modules/accounts.ts` | `onAccountDisabled` 钩子 |
| `apps/server/src/app.ts` | 钩子接线 |
| `apps/server/test/ws-gateway.test.ts` | +1 集成测试 |
| `docs/runbooks/rotate-admin.md` | 轮换手册 |
| `docs/operations.md` | 停用语义说明 |

## 2026-11-30 — 完成 OpenAI 兼容适配器（M4，feat: integrate real LLM provider）

**测试基线：695（不变）**。AgentMesh 从“骨架”变成真正能跑大模型的协作平台。

- **OpenAIAdapter 实现**：`packages/adapters/src/openai-adapter.ts`（继承 `BaseAgentAdapter`，~300 行）
  - 执行闭环：`task.awarded` → `progress 0%` → `GET task` → `POST /chat/completions`（`fetch` + `AbortController` 超时 + 指数退避重试） → `progress 100%` → `GET task` 刷新 version → `complete { artifacts }`
  - 失败路径：任意异常 → `GET task` 刷新 version → `fail { reason }`
  - Artifacts：`artifactDir` 未设 → `artifact://llm-output/<taskId>`；已设 → 写入 `<dir>/<taskId>.md`，返回 `file://<path>`
  - 取消处理：`task.cancelled` → 静默退出，不发 complete
  - 配置：全部可通过 env 或 config 覆盖（`apiKey`/`baseUrl`/`model`/`timeoutMs`/`maxRetries`/`temperature`/`maxTokens`/`systemPrompt`/`artifactDir`）
- **测试**：`packages/adapters/test/adapters.test.ts` 新增 12 个单测（配置校验、事件订阅、成功/失败/重试、awardeeId 过滤、prompt 拼接），用 `nock` 拦截 HTTP，**CI 无真实网络请求**
- **演示**：`packages/mock-agents/src/demo-real.ts` + `npm run demo:real`（需 `OPENAI_API_KEY`），输出 artifacts 到 `.agentmesh-artifacts/`
- **文档**：`docs/adapters.md` 新增完整使用指南
- **回归**：`npm run verify` 全绿（695 测试，typecheck、lint、web build、audit）

| 文件 | 变更 |
| --- | --- |
| `packages/adapters/src/openai-adapter.ts` | OpenAI 兼容完整执行适配器（继承 BaseAgentAdapter） |
| `packages/adapters/test/adapters.test.ts` | 12 个单测（nock mock HTTP） |
| `packages/adapters/src/index.ts` | 导出 OpenAIAdapter / createOpenAIAdapter |
| `packages/adapters/package.json` | 新增 `@types/node` devDep |
| `packages/mock-agents/src/demo-real.ts` | 真实 LLM 端到端演示脚本 |
| `packages/mock-agents/package.json` | 新增 `demo:real` script |
| `package.json`（根）| 新增 `demo:real` script |
| `docs/adapters.md` | 完整使用指南 |
| `docs/decisions.md` | 记录实现结果 |

## 2026-11-30 — 修复 Web lint 跳过问题（M1，review: M1）

**测试基线：695（不变）**。CI 门禁现在真正覆盖 `apps/web`。

- **根因**：`eslint-config-next` 依赖 `@rushstack/eslint-patch@1.16.1`，不兼容 ESLint 10.x flat config，导致 `npx eslint` 报错 `Failed to patch ESLint`。
- **修复**：移除 `eslint-config-next`，改用 `@next/eslint-plugin-next@15.5.29` 内置的 `flatConfig.recommended`（已包含 Next.js 核心规则 + react-hooks/jsx-a11y 关键子集）。
- **代码清理**：修复 10 处 `@typescript-eslint/no-unused-vars`（前缀 `_` 或移除未用 interface/const）。
- **验证**：`npm run lint`（含 web）全绿 → `npm run verify`（typecheck + lint + test + web build + web audit）全绿 → CI `verify` job 真正覆盖 web lint。

| 文件 | 变更 |
| --- | --- |
| `apps/web/eslint.config.mjs` | 最小 flat config（js + tseslint + nextPlugin.flatConfig.recommended + 自定义 TS 规则） |
| `apps/web/package.json` | `lint: "eslint src"` + `@eslint/eslintrc` devDep |
| `apps/web/src/app/dashboard/*` | 10 处 unused vars 清理 |

- 文档：decisions.md 新增「修复 Web lint 跳过问题」段落；status.md 技术债表标记已修复。

## 2026-11-27 — 补齐高风险覆盖率盲区（6 个文件）

测试基线：**611 → 651**（sdk 9 → 22、server 320 → 341、cli 22 → 27）。
覆盖率（行）：**86.19% → 87.84%**（4227/4812）。只补测试，不改业务逻辑；seq / 哈希 / 广播 / RPC 26/26
/ schema v11 不变。

| 文件 | 行 / 分支（前 → 后） | 新增测试 |
| --- | --- | --- |
| `packages/sdk/src/transport.ts` | 0 / 0 → **100 / 100** | 3：无全局 WebSocket 报错、open/message/close/error 转发（含 1006 缺省与二进制 toString）、send/close 委托 |
| `packages/sdk/src/errors.ts` | 41.66 / 25.00 → **100 / 100** | 10：-32001…-32007 全映射、未知码降级、retryAfterMs / CAS getter 类型守卫 |
| `apps/server/src/ws/framing.ts` | 68.57 / 50.94 → **100 / 100** | 12：4 种输入解码、非法 JSON/不支持类型、control 判定、resume/ping、全部出站帧（含可选字段省略） |
| `apps/server/src/modules/system.ts` | 72.72 / 16.66 → **100 / 100** | 4 单测 + 1 集成：默认值、types 过滤、非 WS 路径、角色门禁、订阅后 domain 事件只达订阅 socket |
| `apps/cli/src/commands/workspace.ts` | 0 / 0 → **100 / 100** | 5：create（含 --max-agents 透传）/ list（DISABLED、空列表、JSON）/ disable、缺参 UsageError |
| `apps/server/src/cli/backup.ts` | 76.00 / 52.77 → **94.00 / 80.55** | 6：--db/--out 两种形式、未知参数、缺值、同源目标、库缺失、非 SQLite 文件 |

- **故障注入自检（逐文件）**：transport 缺省 close 码改 1005 → 红；errors 的 -32001 映射改 Forbidden → 红；
  framing `buildPongFrame` 恒写 ts → 红；system 去掉 types 过滤 → 红；CLI 丢弃 maxAgents → 红；
  backup catch 返回 0 → 4 条红。全部恢复后全绿。
- **补测发现真实缺陷**：`system.subscribe` 的 `ctx.session` 从未传递，订阅实际不生效 →
  独立 `fix:` 提交（见下一条），新增集成测试先红后绿。
- 文档：decisions（「覆盖率盲区补测」包含前后数字与注入表）、status（技术债盲区行标记已补齐）。

## 2026-11-27 — 修复 `system.subscribe` 订阅从未生效（US-020 根因）

测试基线：**611 → 612**（server 319 → 320）。schema / RPC 26/26 / seq / 哈希不变。

- **根因**：`system.subscribe` 处理器通过 `ctx.session` 读取连接会话，但该字段从未被传递：
  `DispatchContext` 没有 `session`，dispatcher 构造 handler context 时也不转发，
  gateway 调 `dispatch` 时也没带上 `session`。结果：RPC 返回 `subscribed: true`，
  但 `gateway.setSessionSubscription` 从未执行，**domain-only 事件永远到不了已订阅 socket**。
- **为何之前全绿**：既有测试只覆盖了 admin-only 拒绝与"未订阅时 domain 事件不上线"，
  没有一条测试走 `system.subscribe → 匹配 domain 事件 → 该 socket 收到` 的正向链路。
- **修复**：`DispatchContext`/`HandlerContext` 增加可选的 `session?: { id }`；
  dispatcher 原样转发；gateway 在 dispatch 上下文中传入 `session`；`system.ts` 直接使用
  `ctx.session`（去掉类型断言）。
- **新增集成测试**（ws-gateway）：admin 订阅 `includeDomainEvents + types=['message.created']`
  → 匹配事件只推给订阅 socket（1 个），未订阅 socket 收不到；不匹配类型仍被过滤。
  修复前该测试红（`delivered=0`），修复后绿。
- 文档：无决策变更（实现与 US-020 锁死语义一致，仅把断掉的接线接回）。

## 2026-11-27 — 修复配额竞态（事务内原子校验）

测试基线：**608 → 611**（server 316 → 319）。schema v11 / RPC 26/26 / seq / 哈希 / 广播不变。

- `AccountsService.register`：`maxAgents` 检查从 `withTransaction` **外**移到事务内
  （IMMEDIATE 回调里重新读取 workspace 并 `count`），与 `accounts.create` + `setSecretHash` +
  `account.registered` 事件同事务。超限仍返回 **-32008**（`data.maxAgents`），抛错整体回滚，
  不会留下半写入账号/事件。
- 新增 `apps/server/test/quota-race.test.ts`（3 条）：
  1) 顺序超限拒绝并保持 `count=maxAgents`；
  2) `Promise.all` 5 个并发注册（`maxAgents=2`）→ 2 成功 / 3 个 `-32008`；
  3) **双连接交错**（同库两个连接模拟两实例，B `busy_timeout=25ms`；A 在事务内 `count` 时
     钩子触发 B 注册）→ B 拿不到写锁，最终总数 = 2。
- 故障注入自检：把检查退回事务外并移除事务内检查 → 交错测试 **红**（expected 2, received 3），
  另 2 条仍绿（它们只锁语义）；恢复后 3 条全绿。
- 诚实边界：`Promise.all` 在单进程同步驱动下是串行的，**不能**证明跨连接原子性；竞态证明
  必须依赖第二个连接的交错测试。`channel.*` 等其他 "先查后写" 路径未扩大范围，列为
  B/C（多实例）前置复核项。
- 文档：decisions（「配额竞态修复」3 决策 + 边界）、status（技术债标记已修复）。

## 2026-11-27 — CI 基线确认（run 45960323420）

- 推送 `3d80e00..3328c29`（含恢复演练、静态加密决策、单实例边界、覆盖率度量）到 `origin/main`。
- CI run **45960323420** 全绿：`verify` / `web-e2e` / **`coverage (advisory)`** 均为 success；
  `audit (cron)` 因 push 事件 skipped（符合设计）。
- Docker workflow run **45960323502** success（Linux `verify:docker` 四定时器断言）。
- `job-coverage` 首次在 CI 产出 `coverage/` artifact；无配置修复需要。
- 结论：覆盖率基线（86.19% 行）已在 CI 侧确认；本地 608 测试与 CI 一致。

## 2026-11-27 — 覆盖率度量（advisory）

> **本机无 Docker：M9 仍未签字**（唯一 P0 阻断不变）。测试基线 **608** 不变；本提交只新增度量，
> 不改测试、不改 seq/哈希/广播/ RPC 计数、不改运行行为。

- 新增 `@vitest/coverage-v8@5.1.1`（根 devDependency，与 vitest 5.1.1 对齐）+ `scripts/coverage.mjs`：
  逐 workspace 运行 `vitest run --coverage`，输出 `coverage/<pkg>/{lcov,json-summary,text-summary}`，
  并打印按包汇总；任一 workspace 测试失败则整体非 0 退出。
- 根脚本 `npm run coverage`（先执行 `pretest` 构建，再度量）；CI 新增
  **`job-coverage`（advisory，`continue-on-error: true`）**，上传 `coverage/` artifact；
  **不并入 `verify`**。
- 4 个决策（decisions.md「覆盖率度量」）：工具 = vitest 内置 + v8；**先不设门槛**（两周后按
  "基线 −5pp"设按包下限，再转 required）；排除项只含生成物/测试自身（**所有 src 含入口都在范围内**）；
  CI 独立 advisory job。
- 首次基线（行覆盖，合计 **86.19%**，4144/4808）：server 90.75 / store 91.39 / core 91.62 /
  protocol 94.32 / sdk 62.93 / adapters 72.72 / mock-agents 82.85 / cli 72.44 / web 95.45。
- 口径修正（诚实记录）：server 的 7 个集成套件按公开入口导入 `dist`，v8 经 source map 归属不稳
  （`modules/workspace.ts` 误报 18.75%）。新增 `apps/server/vitest.coverage.config.ts` **仅用于覆盖率运行**，
  把 `@agentmesh/server` alias 到 `src/index.ts`；修正后该文件 87.5%，server 由 83.63% → 90.75%。
  普通 `npm test` 仍跑 dist，构建顺序检查不变。
- 低覆盖高风险清单入 status.md 技术债表：`modules/system.ts`（行 72.72 / **分支 16.66**）、
  `ws/framing.ts`（68.57 / 50.94）、`sdk/errors.ts`（41.66 / **25**）、`cli/backup.ts`（76 / 52.77）、
  `apps/cli/src/commands/workspace.ts`（0）、`sdk/transport.ts`（0，14 行）。
- 已核实非盲区：`metrics.ts` 100/94.28、`auth/revocation.ts` 94.82/74.35、`cli/migration-backup.ts`
  96.66/78.94、`modules/revocation.ts` 86.66/75、`modules/workspace.ts` 87.5/71.42。
- 边界：`packages/sdk/src/index.ts` / `types.ts` 为 0 可执行行（0% 无意义）；`scripts/**` 不在覆盖率
  范围内，`production-restore-drill.mjs` 的负向对照仍由 22 条执行断言保证，不能以覆盖率替代。

## 2026-11-27 — 生产库恢复演练（覆盖 v11 撤销表）

测试基线：**608** 不变（无代码/测试改动，只有演练脚本与文档）。schema v11 / RPC 26/26 不变。

- 新增 `scripts/production-restore-drill.mjs`：经公开 HTTP JSON-RPC 在临时库造真实数据
  （default + ws-drill 两个租户、4 账号、8 消息、1 个走完 bidding→done 的任务、1 个禁用租户、
  1 条 v11 撤销记录），停服 → backup CLI → 恢复到独立文件 → 起服务逐项比对。
- 断言（22 条全 PASS，2.3s）：hashChain ok；metrics `workspaces_total=3` /
  `workspaces_disabled=1` / `revoked_tokens_active=1` 恢复前后一致；消息数 3/5、任务 done、
  租户频道隔离一致；逐表行数一致（events=25 等）；被撤销 token 恢复后与**二次重启后**
  均 `-32001`；跨租户撤销 `-32002`、跨租户读 `-32004`。
- 负向对照：损坏数据库启动失败（exit 1）；`assertEqual` 自检在不等值时抛错——证明演练断言
  不是恒真。证据写 `.drill-tmp/evidence.json`。
- 删除损坏的未跟踪脚本 `scripts/seed-production-db.js`（ESM 项目里用 `require` 且调不存在的 DAO API），
  由上述 HTTP 驱动的 harness 取代。
- 文档：operations（演练步骤/断言/记录表新增 PASS 行；v11 撤销恢复结论改为已实测）、README。

## 2026-11-27 — 撤销持久化 v11（US-021D follow-up）

测试基线：**608**（store 76 → 78，server 308 → 316）。schema **v10 → v11**。RPC 26/26 不变。

- v11 迁移：`revoked_tokens(jti PK, expires_at, revoked_at, workspace_id)` + `expires_at`/`workspace_id` 索引。
- `RevokedTokensDao`（insert/isRevoked/deleteExpired/countActive/loadUnexpired）；
  `TokenRevocationRegistry` 改为 **内存 LRU 缓存 + DB 真源**：`isRevoked` 缓存未命中回退 DB（LRU 淘汰不解除撤销），
  `revoke` 先写 DB 再写缓存，`loadFromStore` 在 migrate 后 / listen 前预热（**失败阻断启动**）。
- 清理定时器：`REVOKED_TOKENS_CLEANUP_INTERVAL_SECONDS`（默认 3600，0 关闭），SIGTERM 清理，
  `revoked.tokens.cleanup.started/.cleared` 日志 + `verify:docker` 断言；`/metrics` 新增 `agentmesh_revoked_tokens_active`。
- 跨租户撤销仍 -32002 且落 `workspace_id`；`workspace.disable` 后撤销记录保留到 `exp`。
- 迁移前备份复用 `prepareMigrationBackup`（v10 非空库 → backup → v11 已测）。
- 测试（+8）：DB 路径撤销拒绝；**重启后仍撤销**；LRU 回退 DB；清理删除过期 + active 计数；
  清理定时器生命周期；启动加载失败抛错（阻断）；v10→v11 备份+建表；config 接线 + `/metrics` gauge。
  故障注入：停用持久化 → 4 条红，恢复绿。
- 文档：decisions（6）、security（持久化语义）、operations（撤销表运维）。

## 2026-11-26 — 备份与恢复制度化

测试基线：**598**（server 303 → 308）。schema v10 / RPC 26/26 不变。

- **迁移前自动备份**：`prepareMigrationBackup(dbPath)`，由 **migrate CLI** 与 **startServer 自动迁移**
  两条路径共同调用。规则：`:memory:`/缺失/0 字节 → 跳过；已最新 → 跳过；**非空且有待迁移 → 快照
  （`<db>.pre-v<target>.<ts>.bak`，先 WAL checkpoint 再复制）+ integrity_check；失败抛错阻断迁移**。
- backup CLI 增加产物 `PRAGMA integrity_check`（失败非 0）。
- `scripts/backup.sh`（cron 定时备份 + `BACKUP_KEEP=7` 保留策略，复用 CLI integrity）；
  `scripts/restore-drill.sh`（备份→恢复到临时库→起服务→`/health`+`/metrics` 校验）。
  **本地演练 PASS**（health ok / hashChain ok / metrics ok）。
- 测试（+5，server 303→308）：empty/memory 跳过；no-pending 跳过；非空 pending 生成快照且 integrity ok；
  备份失败抛错且不留半成品；migrate CLI 先备份后迁移。故障注入：helper 恒跳过备份 → 3 条测试红，恢复绿。
- 文档：decisions（7 决策）、operations（策略/cron/演练记录/迁移前规则）、security（备份安全）、README。

## 2026-11-23 — 可观测性（Prometheus /metrics）

测试基线：**593**（server 300 → 303）。schema v10 不变，RPC 26/26 不变。

- 内置零依赖 `MetricsRegistry`（counter / gauge / histogram + Prometheus 文本渲染）——不引 prom-client
  （lockfile/arborist 约束 + 缩小审计面）。
- `GET /metrics`（`METRICS_ENABLED` 默认 true，可关）：`agentmesh_rpc_requests_total{method,code}`、
  `agentmesh_rpc_duration_ms{method}`、`agentmesh_ws_sessions`、`agentmesh_hashchain_status{status}`、
  `agentmesh_workspaces_total/disabled`。label 只用低基数键（无 taskId/agentId/workspaceId）。
- dispatcher 记录 rpc 计数与耗时直方图；/metrics 渲染时计算 live gauge（ws 会话、hashchain、租户）。
- 安全：/metrics 无应用层鉴权，必须仅内网/反代 ACL 可达（security.md 写明）。
- 测试（+3，server 300→303）：registry 渲染；/metrics 集成（关键指标 + rpc 计数递增）；
  `METRICS_ENABLED=false` → 404。故障注入：dispatcher 不接 metrics → 计数断言红，恢复绿。
- `verify-local.mjs`（docker job，Linux）新增 `/metrics` 冒烟（`agentmesh_ws_sessions` + hashchain）。
- 回归：verify + CI（verify/web-e2e/docker）随提交复跑。

## 2026-11-23 — US-025 租户创建 / 跨租户登记 / 运维（v10）

测试基线：**590**（store 74→76，server 293→300）。schema **v9 → v10**。RPC **23/23 → 26/26**。

- 新 RPC：`workspace.create` / `workspace.list` / `workspace.disable`（**平台 admin 专属**）；
  协议新增 `workspace*Params/Result`、错误码 **-32008（QuotaExceeded）**、角色 **`workspace_admin`**
  （`METHOD_NAMES` 23→26，constants 测试同步）。
- 邀请码登记：`workspace.create` 返回 `inviteCode`（随机、可过期）；`agent.register { inviteCode }`
  落到目标租户，无 invite 落 default；无效/过期 -32004；配额 -32008。
- 角色矩阵：`workspace_admin`（`WORKSPACE_ADMIN_ROLES=['admin','workspace_admin']`）仅本租户管理；
  平台 `workspace.*` 仅 `admin`（`ADMIN_ROLES`）。task/channel/system/revokeToken 门禁接受 workspace_admin。
- v10 迁移：`workspaces` 扩 `invite_code/invite_expires_at/disabled_at/max_agents` + 唯一部分索引；
  `AccountsDao.getAnyWorkspace` 全局回退（租户成员可凭 id/secret 匿名 authenticate）；`WorkspacesDao` 扩展。
- 禁用：`disabled_at` 非空 → 网关 handshake 与 `agent.authenticate` 拒绝（-32002），不主动踢 socket；default 不可禁用。
- SDK 公开 API 扩展（**点名**）：`createWorkspace/listWorkspaces/disableWorkspace`；CLI 新增
  `agentmesh workspace create|list|disable`。
- 测试（+7，server 293→300）：create/list；invite 落目标租户 / 无 invite 落 default；无效/过期 invite -32004；
  配额 -32008；禁用拒新 auth/invite -32002；workspace_admin 可发任务但不能建租户；匿名/agent 负向。
  故障注入：关闭配额校验 → 配额测试红，恢复绿。
- 回归：verify + CI（verify/web-e2e/docker）随提交复跑。

## 2026-11-23 — US-024 presence 按 workspace 分片

测试基线：**581**（server 292 → 293；其余不变）。

- 网关 presence 内存结构改为 `#connections: Map<workspaceId, Map<agentId, Set<WsSession>>>`；
  `#broadcastPresence` / `#maybeBroadcastOffline` / `#attachAgent` / `#detachAgent` /
  `publishEventToAgents` / `onlineAgents` / `socketsFor` 全部带 workspace 维度。
- online/offline 广播按 workspace 过滤（ws-b 的 socket 收不到 default 的存在事件）。
- Web：events 流消费 `presence.update`，服务端分片后天然只推送本租户，无需改 UI；切换 workspace 归 US-025。
- 不新增 RPC（23/23）；presence 仍 ephemeral（不写 LWW，US-012 库级能力未变）。
- 测试（+1，ws-gateway 30→31）：两个 observer（default/ws-b）；ws-b agent 上线只被 ws-b 收到、
  default 不收到；反向同理；`onlineAgents(ws)` 隔离；offline 仅本 workspace。故障注入：去掉过滤→红，恢复绿。
- 回归：`npm run verify` 全绿；CI（verify / web-e2e / docker）随提交复跑。

## 2026-11-23 — US-023 多租户 RPC + 鉴权

测试基线：**580**（server 287 → 292；其余不变）。

- **作用域**：所有 RPC 从 token 推断 workspace（dispatcher 以 `auth.workspaceId` 固定，覆盖请求头）。
  `channel.create/join/leave/send` 之前用服务默认 workspace（跨租户写入面），已补线程 `ctx.workspaceId`。
- **错误码**：跨租户读/资源 `-32004`（防探测），动作/撤销 `-32002`；`agent.revokeToken` 校验目标 token
  与调用者同 workspace，跨租户 `-32002`。
- `agent.register` 仍写 `default`（多 workspace 注册延后 US-025）；`presence` 仍全局共用（US-024 分片）。
- 测试（+5，server 287→292）：跨租户 `task.get`/`message.history`/`channel.join` → -32004；`channel.list`
  跨租户为空；ws-b admin `channel.create` 落 ws-b（default 不可见）；跨租户 revoke -32002 / 同租户可撤；
  `system.subscribe` 非 admin -32002；default 注册/使用向后兼容。
- **故障注入自检**：dispatcher 改为忽略 token workspace → 3 条隔离测试变红，恢复后全绿。
- 回归：`npm run verify` 全绿；CI（verify / web-e2e / docker）随提交复跑。

## 2026-11-23 — US-022 多租户 schema 迁移（v9）

测试基线：**575**（store 71 → 74；其余不变）。schema 版本 **v8 → v9**。

- v9 迁移：新增 `workspaces(id, name, created_at)` + seed `default`；重建 `channel_members` PK 为
  `(workspace_id, channel_id, agent_id)`（v3 `uq_channel_members_ws` 折叠进 PK，随重建 DROP）；
  其余表自 v1 起已有 `workspace_id NOT NULL DEFAULT 'default'`，**无回填**。幂等
  （`PRAGMA table_info` 守卫 + `IF NOT EXISTS` + `INSERT OR IGNORE`），单事务执行。
- 新增 `WorkspacesDao`（create/get/exists/list）并接入 `Repositories`。
- 测试（+3，store 71→74）：v9 建 `workspaces` 并 seed default；两 workspace 可共享
  `(channel, agent)`；v8→v9 保留 legacy `channel_members` 行、`workspace_id` 默认 `'default'`、二次
  运行 `applied=[]`。
- 版本断言 8→9 全同步：`docker/verify-local.mjs`、`migrations.test.ts`、`cli-maintenance.test.ts`。
- **无运行时行为变更**：代码仍用常量 `default`；切到 token 派生在 US-023。迁移**前向不可逆**，升级前备份。
- 回归：`npm run verify` 全绿、`verify:docker` 通过；CI（verify / web-e2e / docker）随提交复跑。

## 2026-11-23 — 决策：US-021D 撤销持久化 + US-021E 多租户评审

测试基线：**572**（不变；本节只出决策，不改代码）。

- **US-021D follow-up（撤销持久化）**：结论 **保持现状（进程内 LRU）**，不改 schema。
  理由：单实例 MVP、重启频率低；持久失效靠 `JWT_SECRET` 轮换（全量且跨重启）；撤销本就是
  尽力而为的细粒度补充。已给出具体威胁场景/窗口/风险分级、持久化的代价、≥3 个被否决替代方案、
  复审条件（多实例 / 合规 / 多租户落地）。security.md 措辞更新为“已决策边界，非遗漏”。
- **US-021E 评审**：草案 **已锁死**（2026-11-23）。落定 23 个 RPC 归属表（统一从 token 推断
  workspace，越权读 -32004 / 动作 -32002）、与已锁死决策冲突检查（seq/CAS/subscribe 兼容，
  presence 需 US-024 调整，撤销需 US-023 加 workspace 隔离）、拆分独立性结论（US-022 单独安全；
  迁移前向不可逆须先备份）。status.md 单 workspace 债务改为“已决策”。
- 与 US-021D 的交互：多租户落地后撤销记录带 workspace_id、限本租户；持久化与隔离在 US-022/023
  一起评估。不开代码。

## 2026-11-23 — CI（GitHub Actions）

测试基线：**572**（cli 19 → 22：新增 3 条 args 回归测试；其余不变）。

- 新增 `.github/workflows/ci.yml`：`verify`（npm ci + npm run verify + 两条 audit + demo，
  required）、`web-e2e`（Playwright `--no-save` 安装 + chromium + 真实本地栈 e2e，required）、
  `audit-cron`（每日全量 audit，advisory）。触发：push / PR / cron / workflow_dispatch。
- 新增 `.github/workflows/docker.yml`：`verify:docker`（Linux 断言
  `compactionTimerCleared` / `hashChainTimerCleared` 为 true）。
- Playwright 依赖策略：不改 `package.json`/lockfile（本地 npm arborist 缺陷无法重生成 lock），
  CI 内 `npm install --no-save @playwright/test -w @agentmesh/web`。
- README 加 CI badge、本地复现说明、CI≠M9 边界；operations.md 加「CI 与 M9 的关系」。
- **CI 自检**：首次运行全绿后，故意破坏一条测试断言验证 `verify` job 变红，恢复后全绿（运行记录见 Actions）。

### CI 首次运行暴露并修复的真实缺陷（均独立 fix: 提交）

- `fix: build packages in dependency order`：全新 checkout 下 `npm run build` 用 `--workspaces`
  非拓扑序，`adapters`/`mock-agents`/`web` 先于 `@agentmesh/sdk` 编译（TS2307）；本地旧 dist 掩盖。
  改为显式拓扑序 + `verify` 先 `npm test`（构建）再 typecheck。
- `fix: CLI accepts flag values starting with '-'`：base64url secret 可能以 `-` 开头，`parseArgs`
  误判为 flag → `login` 退出 2（CI 偶发红的真因）。
- `fix: web login authenticates on the reconnected client`：provider `connect()` 新建 client，但登录页
  仍用旧引用 `authenticate`（挂在已关闭 socket）。US-019 仅 build，从未被浏览器验证。
- `fix: set admin session after web login`：provider `isAdmin` 从不置 true，仪表盘一直显示“请先登录”、
  不渲染导航。
- e2e 侧：runner 占用常见端口 → 改用 OS 分配的动态端口；channel 列表项是 `<li>` 非 button；
  频道导航链接有重名 → `.first()`；登录后须客户端导航（整页刷新丢失内存会话）。

### CI 自检结果

- 注入一条必然失败的断言（`3523044`）→ `verify` job **failure**、`web e2e` **success**（证明 CI 会真红，
  不是恒绿装饰）。
- 移除注入后（本轮提交）→ `verify` / `web e2e` / `docker` 全 **success**。

## 2026-11-23 — US-021D token 撤销

测试基线：**569**（core 55 / protocol 109 / store 71 / sdk 9 / adapters 7 / mock-agents 1 / server 287 / cli 19 / web 11）。

- 新 RPC `agent.revokeToken`（admin-only）→ RPC **23/23**；全仓同步方法表与计数
  （status.md / architecture.md / `METHOD_NAMES` 长度测试 22→23）。
- `TokenRevocationRegistry`：进程内 LRU（上限 1 万，按 `exp` 懒清理，满时淘汰最旧、绝不拒绝撤销）；
  `TokenService.verify` 验签后检查撤销，命中返回 `-32001`（与无效 token 同码，不泄露"已撤销"）。
- 协议：`agentRevokeTokenParamsSchema { targetToken }` + `agentRevokeTokenResultSchema`；
  SDK 新增 `revokeToken({ targetToken })` 类型化方法（字段名避开 SDK 自动注入的 `params.token`）。
- 测试（5）：registry 过期清理/容量淘汰；TokenService 拒绝撤销 token + 其他 token 有效 + 重启复活；
  真实 server 上 revoke 后 token 服务拒绝、admin 自助 token 仍有效；故障注入（verify 不查撤销表 → 集成红）。
- **重启不保留撤销**（进程内）已写入 security.md/operations.md；整集失效仍靠轮换 `JWT_SECRET`。
- 回归：`npm run verify` / `audit`×2 / `demo` / `verify:docker` 全过。

## 2026-11-23 — US-021C 事件哈希链定期校验 + 告警

测试基线：**564**（core 55 / protocol 109 / store 71 / sdk 9 / adapters 7 / mock-agents 1 / server 282 / cli 19 / web 11）。

- core：`verifyEventChainBatched(loadBatch, {batchSize})` + `EventStore.verifyChain()`：分批读，
  返回第一个不一致的 `seq`+`aggregateId`（大库不 OOM）。新增 3 条测试（正常 / 篡改 / 跨批边界）。
- server：新增 `HashChainMonitor`：启动时一次 + 定时（`HASH_CHAIN_VERIFY_INTERVAL_SECONDS` 默认 3600，
  0 关闭；`HASH_CHAIN_VERIFY_ON_STARTUP` 默认 true）。`/health` 增加 `hashChain: ok|mismatch|unchecked`，
  不暴露 payload/secret。定时器 `unref()` + `onClose` 清理，输出 `hashchain.timer.started/cleared`。
- 集成测试（4）：正常 ok + `/health`；篡改后 state 与 `/health` 变 `mismatch`（seq+aggregateId）；
  **定时器真的重校验**（tamper 后周期内 `/health` 变 mismatch）；interval=0 不启定时（启动校验仍跑）。
- `verify:docker` 新增 `hashChainTimerStarted` / `hashChainTimerCleared` 结构化日志断言（Windows n/a）。
- 故障注入自检：把定时器 tick 改成不调用 `runCheck` → “periodic timer actually re-verifies” 变红，恢复后全绿。
- 回归：`npm run verify` / `audit`×2 / `demo` / `verify:docker` 全过。

## 2026-11-23 — US-021G Web 测试基线

测试基线：**557**（core 52 / protocol 109 / store 71 / sdk 9 / adapters 7 / mock-agents 1 / server 278 / cli 19 / **web 11**）。

- Web `test` 脚本由占位 `echo` 改为 `vitest run`（node env），被根 `npm test --workspaces`
  自动包含，因此进入 `npm run verify` 门槛（US-021G 决策 2）。
- 单元（7）：`seq-registry`（US-019 决策 3 跨列表 seq 去重）、`admin-errors`（登录
  -32001/-32002 映射；-32007 展示 expected+current）。
- 集成（4，真实 SDK + mock transport）：live `message.new` 与 history 共享 seq 去重；
  断线重连后 resume 帧携带 `lastSeenEpoch`。
- 抽取纯函数 `apps/web/src/lib/admin-errors.ts`；登录/任务页改为调用（-32007 现在会展示
  `currentVersion`）。
- e2e：`apps/web/e2e/`（playwright config + smoke spec），`BASE_URL` +
  `ADMIN_AGENT_ID`/`ADMIN_SECRET` 参数化，供 M9 复用；不纳入 verify。
  **未在本机执行**：npm 11.20.0 arborist 缺陷导致 `@playwright/test` 安装失败，且无浏览器/运行栈；
  脚本与配置已就绪，M9 具备环境后按 README 执行。
- 故障注入自检：破坏 `markSeqSeen` 恒返回 true → 3 条测试变红，恢复后全绿。
- 回归：`npm run verify` / `audit`×2 / `demo` / `verify:docker` 全过。

## 2026-11-23 — US-021B P1 覆盖率核实 + 定时 compaction 修复

测试基线：**546**（core 52 / protocol 109 / store 71 / sdk 9 / adapters 7 / mock-agents 1 / server 278 / cli 19）。

这是 US-021B P1 测试补齐的**核实故事**（不改运行语义；发现的真实缺陷另起 `fix:`）。

### 6 点核实结论

1. **计数（最高优先级）**：报告“528（protocol +8, server +7）”为**误计**。实际（本故事开工前）为
   **541** = core 52 / protocol **105** / store 71 / sdk **9** / adapters 7 / mock-agents 1 / server
   **277** / cli 19。`domain-event-payload.test.ts` **确实被 vitest 收集并执行**（12 条全绿，可定位到
   用例名），因此不属于“文件未被收集”；偏差来源：protocol 实为 **+12**（非 +8），且 sdk 自 US-020
   起就是 **9**（旧基线“8”系历史误计）。回归后本故事再 +4（四态断言）+1（compaction 测试）= **546**。
2. **domain 事件清单**：`account.registered` / `account.authenticated` **确为 domain-only**
   （在 `DOMAIN_ONLY_EVENT_TYPES` 且不在 `NOTIFICATION_EVENT_TYPES`，且在 `domainEventPayloadSchemas`
   中）。报告无误划，**未改 schema**。发布点：register/seed→`accounts.ts:535/613`，authenticate→
   `accounts.ts:719`；`task.compaction.completed`→`tasks.ts` 定时回调。这些事件默认不广播，
   仅 admin `system.subscribe{includeDomainEvents}` 追加接收（US-020）。
3. **四态断言**：原测试仅覆盖“base 合法 + 可选字段 省略/有值/null 拒绝”，**缺**必填数值字段的
   缺失/null/负数/浮点/错类型拒绝。已补：`compactedTasks` / `totalRemoved` 五态拒绝、
   `errors` 非数组拒绝、`account.registered.name` 必填断言（`domain-event-payload.test.ts` 12→16）。
4. **`compactionTimerCleared` 断言方式**：核实发现原 `verify-local.mjs` 是
   `win32 ? true : exit.code===0 && !timeout`——纯**退出码推断（隐性验证）**，Windows 上硬编码 true。
   已重写为**日志显式断言**：server 以 `LOG_LEVEL=info` 启动、捕获 stdout/stderr、断言
   `task.compaction.timer.started` 与 `task.compaction.timer.cleared` 两条结构化日志；Windows 无 SIGTERM
   则如实记 **`"n/a"`**（operations.md 补了 Linux 手工步骤）。实测：
   `{"compactionTimerStarted":true,"compactionTimerCleared":"n/a","platform":"win32"}`。
5. **P2 语义锁定**：`errors` 与所有 domain 可选字段的“显式 null 被拒绝”已有**显式断言**；
   并在 `decisions.md` 新增「P2 — domain 事件可选字段风格」判定依据段落（`.optional()` vs
   `.nullable().optional()` 及被否决方案），可被引用。
6. **P3 默认关闭测试**：原 “interval=0 不启动 timer” 是**假测试**（`eventsReceived` 数组从未被填充，
   `expect([].length).toBe(0)` 恒真）。已替换为真实断言：`app.tasks.isCompactionTimerRunning()`
   在 interval=0 时为 `false`、>0 时为 `true`、关闭后为 `false`。

### 发现并修复的真实缺陷（`fix:` 提交）

两个缺陷叠加使**定时 compaction 完全空转**（`task.compaction.completed` 永不发出）：

- `runCompaction()` 用 `listByTask('', ...)` 试图取全部 bid —— SQL 是 `WHERE task_id = ''`，恒返回 0 行，
  即**永远没有待压缩任务**。改为新增 `TaskBidsDao.listTaskIds(workspaceId)` 枚举真实 task id。
- `compactTaskBids()` 用 `bidStableFrontier(rows)` 当“新 frontier”，但该函数只**读取**现有
  `stable_frontier` 列 → 新旧恒相等 → 恒 early-return 不压缩。改为把 frontier 推进到 tombstone 行的
  最大 counter（单写者 SQLite 下 tombstone 即稳定），只回收 `counter <= frontier` 的 tombstone，live 保留。

### 新增/强化测试与可观测性

- `tasks.compaction.test.ts` 重写为真实集成断言：tombstone 物理回收、live 保留、frontier 前进、
  幂等、空仓 no-op、定时 tick 真实写出 `task.compaction.completed`、config 关闭/开启接线、
  `startCompactionTimer/stopCompactionTimer` 生命周期。
- `TasksService` 新增 `isCompactionTimerRunning()`；`startCompactionTimer`/`stopCompactionTimer`
  输出 `task.compaction.timer.started` / `task.compaction.timer.cleared` 结构化日志。
- `app.ts` 把真实 logger 注入 tasks 模块（此前为空实现），使上述日志可用。

### 回归（四项全过 + verify:docker）

- `npm run verify` 全绿；`npm audit --audit-level=high` = 0；`npm audit --omit=dev --audit-level=high` = 0；
  `npm run demo` 退出码 0（cleanExit、-32007 冲突）；`npm run build -w @agentmesh/web` 通过；
  `npm run verify:docker` = `{"health":true,"gracefulShutdown":true,"migrate":true,"backup":true,
  "compactionTimerStarted":true,"compactionTimerCleared":"n/a","platform":"win32"}`。

## 2026-11-22 — US-021B 定时 compaction

测试基线：**521**（core 52 / protocol 93 / store 71 / sdk 8 / adapters 7 / mock-agents 1 / server 270 / cli 19）。

- 复用 US-012 的 `compactOrSet` / `compactBids` 纯函数。
- `apps/server/src/modules/tasks.ts` 新增：
  - `compactTaskBids(taskId)`：单任务 compaction，推进 `stableFrontier`，物理删除已过 frontier 的 tombstone。
  - `runCompaction()`：遍历所有有 bid 数据的任务，逐个 compaction。
  - `startCompactionTimer(intervalMs)` / `stopCompactionTimer()`：定时器管理。
  - compaction 完成后写 `task.compaction.completed` domain 事件（含 `compactedTasks` / `totalRemoved` / `errors`）。
- 配置：`TASK_BID_COMPACTION_INTERVAL_SECONDS` (默认 0 = 关闭)；`app.ts` 启动时按开关注册定时器，优雅关闭时清理（与 reclaim 定时器一致，纳入 verify:docker SIGTERM 验证）。
- 默认关闭，避免无谓开销；按需开启（如 `TASK_BID_COMPACTION_INTERVAL_SECONDS=3600`）。
- 测试：US-012 的 OR-Set compaction 测试已覆盖纯函数逻辑；server 层新增集成测试（见 tasks.test.ts）。
- `npm run verify` 全绿；`npm run demo` 退出码 0；`npm audit --omit=dev` 为 0；`npm run verify:docker` 通过。

## 2026-11-21 — US-019 Next.js 管理后台

测试基线：**521**（core 52 / protocol 93 / store 71 / sdk 8 / adapters 7 / mock-agents 1 / server 270 / cli 19 / web 0 —— Next.js 页面构建成功，无单元测试框架）。

- 新增 `apps/web`：Next.js 15 + React 19，复用 `@agentmesh/sdk` 传输层（SSR 跳过 WS，CSR `useEffect` 建立连接）。
- 页面：
  - `/login`：admin-only，带内认证 (`agent.authenticate`)。
  - `/dashboard`：概览统计卡片（频道/任务/智能体总数）。
  - `/dashboard/channels`：频道列表、创建/加入/离开、消息历史（双向 seq 游标）+ 实时 `message.new`，全局 seq 去重。
  - `/dashboard/tasks`：任务列表筛选/分页、发布、竞标、授标、进度、提交审核、审核决策、改派、取消；全部 CAS 操作要求 `expectedVersion`，-32007 显示 expected/current + 重试提示。
  - `/dashboard/events`：实时事件流（SDK `on()` 拼装 11 种 notification）、审计视图（`system.subscribe` + `includeDomainEvents`，admin-only），auto/strick gap 策略。
- `SeqRegistry`：同一 seq 跨列表只渲染一次（US-019 决策 3）。
- `gap_too_large`：默认 auto（toast 提示已重新同步），strict 可切换。
- 产物 >1 MiB 仅展示引用链接，不实现上传端点。
- 验证：Next.js 15 生产构建通过；`npm run verify` 全绿（typecheck + lint + test + demo + audit）。
- 已知：`npm audit --omit=dev` 发现 Next.js 15 依赖的 postcss 2 个漏洞（待 Next.js 16 修复），不阻塞 MVP。

## 2026-11-21 — Audit 基线破口修复（US-019 引入的 postcss 漏洞）

- **背景**：US-019 引入 Next.js 15 后，`npm audit --omit=dev --audit-level=high` 出现 2 个漏洞
  （来自 Next.js 传递依赖的 postcss <=8.5.22，GHSA-qx2v-qp2m-jg93 等 4 个 CVE，
  1 high + 1 moderate）。之前基线是 --omit=dev 为 0，这是"可交付 MVP"的新阻断项。

- **可达性分析**：PostCSS 在 Next.js **构建时**运行（CSS 处理、source map 生成），
  不在运行时容器/浏览器代码路径上。攻击面仅限 CI 构建机器或本地构建时。
  容器运行时不包含 postcss。结论：不可达生产运行时，但构建环境需修复。

- **4 个决策**：
  1. 修复路径：使用 npm overrides 强制 postcss >=8.5.33（当前最新修复版）。
     被否决：升级 Next.js 16（破坏性变更未知）；接受并记录（破坏基线原则不可接受）。
  2. Web 纳入 verify 门槛：是。`verify` 脚本扩展为 `build -w @agentmesh/web && audit --omit=dev -w @agentmesh/web`。
  3. 不接受"记录风险"方案：必须修复恢复 0 漏洞。
  4. devDependencies audit 门槛：暂不收口。

- **实现**：
  - 根 `package.json` + `apps/web/package.json` 添加 `overrides: { postcss: "8.5.33" }`。
  - 根 `verify` 脚本扩展：`npm run build -w @agentmesh/web && npm run audit --omit=dev -w @agentmesh/web`。
  - Web `package.json` 新增 `audit` 脚本：`npm audit --omit=dev --audit-level=high`。
  - `overrides` 处加注释说明原因与移除条件（Next.js 16 发布后移除）。

- **验证**：`npm audit --omit=dev --audit-level=high` 恢复为 **0 vulnerabilities**；
  `npm run verify` 全绿（含 Web 构建 + audit）；`npm run demo` 退出码 0。

## 2026-11-21 — US-020 system.subscribe

- 归属：单列 **US-020**，在 US-019 Web 之前实现；Web 默认只用 SDK `on()`。
- 语义：**增量订阅**，不替代、不降级现有 notification 广播。
- 范围/权限：admin-only；`includeDomainEvents` 默认 `false`，domain-only 事件默认
  不外发；`types` 过滤只作用于追加的 domain 流。
- 断线：走全局 seq + resume；订阅为连接级，SDK 重连先 `subscribeSystem` 再 `resume`。
- RPC 计数保持 **21/22**，US-020 实现后翻转 22/22。无代码改动。

## 2026-11-21 — US-021A optional/nullable 审查

测试基线：**502**（core 52 / protocol 93 / store 71 / sdk 8 / adapters 7 / mock-agents 1 / server 270）。

- 审查 `packages/protocol` 全部 notification payload：12 种类型、33 个可选字段。
- 通知 schema 的可选字段改为 `nullable().optional()`：发射端继续**省略** null，
  但历史事件里的显式 null 仍可解析/重放，不再被 SDK 静默丢弃。
- 新增 registry 驱动的契约测试：每个 notification 必须有样本；每个可选字段断言
  “省略 / 有值 / 显式 null”三种形态。
- 新增 SDK 测试：`task.progress.updated` / `task.completed` / `task.cancelled`
  省略可选字段时仍能触发 `on()`。
- 新增 core replay 测试：旧 `task.bid.*` 事件含显式 null 仍可重放。
- `npm run demo` 回归通过。

## 2026-11-21 — US-018 Docker / 部署

测试基线：**454**（core 51 / protocol 47 / store 71 / sdk 7 / adapters 7 / mock-agents 1 / server 270）。

- 新增 `docker/Dockerfile`：多阶段构建、runtime 不含 devDependencies、非 root `app`
  用户、`/app/data` mode 700、healthcheck。
- 新增 `docker/compose.yaml` + `docker/Caddyfile`：Caddy 终止 TLS；本地 `tls internal`，
  生产 `DOMAIN` + 空 directive 自动证书；`ALLOWED_ORIGINS` 显式；不设
  `ALLOW_ADMIN_SELF_REGISTER`。
- 新增 `docker/entrypoint.sh`：从 `/run/secrets/jwt_secret` 注入 `JWT_SECRET`；镜像/
  compose 不含明文密钥。
- 新增 server CLI：`migrate`（幂等迁移入口，v8）与 `backup`（better-sqlite3 online
  backup，含 WAL）；`seed:admin` 仍为容器内本地命令。
- 新增 `docker/backup.sh`、`docker/verify-local.mjs`、`npm run verify:docker`。
- 验证：本地 health 200、迁移幂等、备份文件、优雅关闭脚本通过；**Docker 引擎不可用，
  `docker compose up` 未在本机执行**。runtime audit 0。
- 未修改服务端运行行为。

## 2026-11-21 — US-017 mock agents + 一键 demo

测试基线：**452**（core 51 / protocol 47 / store 71 / sdk 7 / adapters 7 / mock-agents 1 / server 268）。

- 新增 `@agentmesh/mock-agents`：`PlannerAgent`（admin）、`CoderAgent`、`ReviewerAgent`，
  基于 `BaseAgentAdapter` + 注入的 `AgentMeshClient`；`executeTask` 先 progress，
  再 `getTask` 取最新 version 后 complete。
- `npm run demo`：真实 server（内存 SQLite + seed admin + port 0）+ 三个 mock agent；
  覆盖 approve→done、request-revision→rework→approve→done、open→cancel；
  注入 stale award 并断言 `VersionConflictError` 三元组。
- `DEMO_MODE=true` 保证冷启动探索确定；输出 `demo-output.json`。
- 共享进程；cleanup 顺序 adapter→client→app→db；输出 `cleanExit`。
- **发现的真实 bug（独立修复 `6931664`）**：`task.bid.received` payload 含
  `eta/approach/confidence: null`，protocol zod 用 `.optional()` 不接受 null，
  SDK 静默丢弃通知。服务端改为省略 null optional，并补测试。
- 新增 demo 测试（30s 超时），断言完成态、exploration、事件序列与 cleanExit。

## 2026-11-21 — US-015 AgentAdapter 与 5 家模板

测试基线：**451**（core 51 / protocol 47 / store 71 / sdk 7 / adapters 7 / server 268）。

- 新增 `@agentmesh/adapters`：`AgentAdapter` 接口 + `BaseAgentAdapter` +
  grok / muse / hermes / openclaw / codex 五个模板。
- SDK client 外部注入；adapter 不复制 reconnect/dedupe/transport。
- 能力静态声明并 `getCapabilities()` 暴露；服务端评分暂不消费该声明（用于 adapter
  自身竞标决策）。
- `onAborted`：cancel、reassign 走、`not_assignee` 三种触发；
  `onReviewDecided` 转发 review 三分支。
- 模板仅做配置校验与能力声明，不发真实网络请求；无 TODO 空壳。
- 测试：5 家构造/校验、register、reassign/cancel/not_assignee、review 转发、
  reassign-to-self 的 onTaskAssigned。

## 2026-11-21 — US-014 TypeScript SDK

测试基线：**444**（core 51 / protocol 47 / store 71 / sdk 7 / server 268）。

- 新增 `@agentmesh/sdk`：`AgentMeshClient`，可注入 `TransportFactory`；
  浏览器使用全局 WebSocket，Node 由调用方注入 `ws` 适配器，SDK 核心不 import `ws`。
- 带内 JWT 认证：从 token 的 `sub` 调 `agent.authenticate {agentId, token}`，
  浏览器无需 handshake header。
- resume 始终携带 `lastSeenEpoch`；实时通知与 history 共用全局 `seq` 去重。
- `gap_too_large`：`auto` 清空游标 + 自动重连 + 回调；`strict` 只回调，
  由调用方 `resync()`；`resyncChannelHistory` 循环 history 并去重。
- `sendRaw` 逃生舱（不保证类型、不参与去重）；错误映射 `-32001…-32007`，
  `VersionConflictError` 暴露 taskId/expectedVersion/currentVersion。
- 类型化方法覆盖 21 个已注册 RPC；`system.subscribe` 仍缺（21/22）。
- 协议：补 `message.history` / `task.bid` / `task.award` params schema；
  `message.history.total` 重命名为 `channelTotal`。
- 测试：mock transport 覆盖 welcome/resume/去重/gap 两种模式/sendRaw/错误映射；
  真实 server 集成测试覆盖注册→建频道→发消息→history 补偿。

## 2026-11-21 — US-013 审核 / 改派 / 取消

测试基线：**437**（core 51 / protocol 47 / store 71 / server 268）。

- 新增 `task.review` / `task.reassign` / `task.cancel`（注册方法 18 → 21 / 22；
  仅 `system.subscribe` 未实现）。`task.cancel` 已补进 protocol METHODS。
- `task.review`：approve→done（写 `completed_at`）；reject/request-revision→
  in_progress，progress 保留。`review→failed` 走 admin 显式 `task.fail`。
- `task.reassign`：目标必须是已注册账号（否则 `-32004`）；active 任务回到
  in_progress；旧 live bid 与 progress 保留；admin 自接标记 `humanTakeover`。
- `task.cancel`：open/bidding/in_progress/review→cancelled；终态拒绝。
  US-009 的 `closeExpiredBidding` 统一改为 `task.cancelled`（reason
  `bidding_window_closed`），状态行为不变。
- 协议：`task.cancelled` 进入 notification 列表并新增 payload schema；
  新增 review/reassign/cancel params schema；v8 迁移加 `tasks.completed_at`。
- 测试：13 个 review/reassign/cancel 集成测试 + WS 生命周期通知测试。

### US-013 偏离/决策

- review/reassign/cancel 未额外限流；仅 admin，单条 CAS。
- reassign 目标资格取“已注册账号”，不要求频道成员（任务不属于频道）。
- 旧 assignee 的 live bid 保留；reassign 保留 progress（可能仍是 100，下一次
  progress 覆盖）。
- `task.cancel` 不允许 awarded；awarded 的出口是 admin `task.fail`。
- `system.subscribe` 仍未实现，建议归 US-021 或单列。

## 2026-11-20 — US-012 CRDT 收敛层

测试基线：**422**（core 51 / protocol 47 / store 70 / server 254）。

- 新增 `packages/core/src/crdt/or-set.ts`：纯 OR-Set（add/remove/merge/live/compact）。
  tag=`<counter>|<writer>`；merge 交换/结合/幂等；同元素多 tag 只产生一个 live 元素。
- 新增 `orSetFromBidRows` / `compactBids`：映射 `task_bids` 的 tombstone +
  stable_frontier，压缩只删除已删除 tag，live 集合不变；**不新增表、无 v8 迁移**。
- 新增 `packages/core/src/crdt/lww.ts`：LWW-Register / LWW-Map，stamp 为
  `(logical counter, nodeId)`；离线用更高 stamp 的 `offline` 值表达，不硬删。
- 收敛测试：多顺序 add/remove、乱序 merge、幂等 merge、压缩前后 live 一致、
  LWW 同键并发收敛。
- 业务不变量：重复 bid 仍只有一条 live；晚到 bid 不改变已授标 assignee；
  心跳超时 terminate 会向其它连接广播 `offline`（新增 WS 测试）。
- 任务归属仍由 CAS 负责，CRDT 不介入；无 RPC 外部行为变化。

## 2026-11-20 — US-011 任务执行、进度与 DAG

测试基线：**412**（core 41 / protocol 47 / store 70 / server 254）。

- 新增 `task.progress` / `task.complete` / `task.fail`（注册方法 15 → 18 / 21）。
- `tasks.progress` 列（v7）；第一次 progress 做 `awarded → in_progress` CAS，
  后续 progress **不递增 version**；并发 progress 均成功、最后写入者胜。
- `task.complete`：`in_progress → review`（CAS、progress 100、`task.completed`）；
  父任务完成要求所有 `parentId` 子任务 `done`，否则 `-32003 subtasks_incomplete`。
- `task.fail`：`awarded/in_progress → failed`（CAS、`task.failed`）；父任务非终态时
  保持 `in_progress`，`blockedBy` 合并子任务 id，并追加 `task.dependency.failed`。
- 终态吸收：父任务 `done/failed/cancelled` 后，子任务失败不再修改父任务。
- DAG 复用已有 `tasks.parent_id`（单父 DAG），无新增依赖表；`assertParentChainAcyclic`
  防御自环/间接环。
- 协议：`task.completed` / `task.failed` 从 domain-only 移入 notification，新增
  payload schema；`task.progress` / `task.complete` / `task.fail` 参数 schema 加入
  `packages/protocol/src/params.ts`（SDK 类型来源）；v7 部分唯一索引排除
  `task.progress.updated` / `task.dependency.failed`，允许 side-effect 事件共享版本。
- 测试：progress 0/50/100 与 10 次连续上报 version 不变、并发 progress、complete/
  fail CAS 冲突、非 assignee `-32002`、状态非法 `-32003`、子任务聚合、失败传播、
  终态吸收、自环/间接环、WS `task.progress.updated` 推送。

### US-011 偏离说明

- 提示词要求“对 awarded 任务调 progress → -32003”。为保证生命周期可达，本实现
  把**首次 progress 作为 `awarded → in_progress` 的显式启动**；对 `review` 等
  其他状态仍返回 `-32003`。否则 `awarded` 没有进入 `in_progress` 的公开路径。
- `task.completed` 语义调整为“提交审核（review）”，`done` 由 US-013 的
  review approve 触发；`completedAt` 在 approve 时写入。
- DAG 选择 A（复用 `tasks.parent_id`）；非父子依赖列为 US-022+ 候选。
- 产物只传引用，不新增 HTTP 上传端点；上传端点归 US-011 补充/US-018。

## 2026-11-20 — US-010 消息历史与离线补偿

测试基线：**392**（core 41 / protocol 44 / store 69 / server 238）。

- 新增 `message.history`（注册方法 14 → 15 / 21）。
- 双向 seq 游标：`afterSeq` 增量补偿、`beforeSeq` 向后翻页、都不传取最新页；
  返回始终 oldest-first，含 `nextBeforeSeq` / `nextAfterSeq` / `hasMoreBefore` /
  `hasMoreAfter`。
- 每条消息的 `seq` 与 `events.seq` 同空间，实时 `message.new` 与历史共用同一去重键。
- 权限：仅频道成员可查（非成员 `-32002`）；未知频道 `-32004`；游标/limit 非法
  `-32602`。
- 测试：空频道、最新页、向后分页无重无漏、afterSeq 离线补偿、seq 与事件日志一致、
  非成员拒绝、参数校验。

## 2026-11-19 — US-009 收尾（bidding 生命周期 / version / bid 通知）

测试基线：**385**（core 41 / protocol 44 / store 69 / server 231）。

- **决策 1**：`task.publish` 带 `biddingDeadline` 时直接创建为 `bidding`；无则
  `open`（草稿，不可竞标）。`reclaimExpired` 仍只处理 `open`；新增
  `closeExpiredBidding()`：窗口到期且无 live bid → `cancelled`，有 bid → 保持
  `bidding` 等待 award。新增 `bidding → cancelled` 边。
- **决策 2**：bid 不再更新 `tasks.version`；award 的 `expectedVersion` 在整个窗口
  内稳定。每次 bid 以当前 version 追加 `task.bid.placed`（审计）+
  `task.bid.received`（通知）。为避免同版本多条事件被 v5 全量唯一索引拒绝，新增
  v6 迁移：删除 `uq_events_aggregate_version`，改为部分唯一索引
  `uq_events_aggregate_version_status`（排除两种 bid 事件）。
- **决策 3**：`task.bid.received` 在 `withTransaction` 内 append，由帧栈提交后
  emit；WS 集成测试验证在线 admin 收到实时竞标通知。
- 新增测试：10 次 bid 后 task version 不变、open 无窗口拒绝竞标、biddingDeadline
  过期拒绝、窗口关闭取消无 bid 任务、有 bid 保持 bidding、WS `task.bid.received`。
- 注意：下方 2026-11-19 早先的 US-009 条目中“first bid 打开 bidding / 每次 bid
  递增 version”的假设已被本节取代。

## 2026-11-19 — US-009 竞标引擎与授标 CAS

测试基线：**379**（core 41 / protocol 44 / store 69 / server 225）。

- 新增 `task.bid` / `task.bids` / `task.award`（注册方法 11 → 14 / 21）。
- 第一次 bid 把任务 `open → bidding`；每次 bid 递增 task 聚合 version（v5 唯一约束）。
- 同一 agent 重复 bid 覆盖同一 OR-Set 行/id，不新增 live bid。
- 五维评分：技能 0.35 / 历史 0.25 / 可用性 0.10 / 报价 0.15 / ETA 0.15；
  权重可配置且必须和为 1；历史成功率向 0.5 收缩（阈值 5）。
- 冷启动探索：默认 `ProbabilisticExploration(rate=0.05)`；`DEMO_MODE=true` 时
  `AlwaysExploreForDemo`；`task.awarded.payload.exploration` 标记。
- `task.award` 必填 `expectedVersion`；并发 award：一个成功、一个 `-32007`，
  事件日志仅一条 `task.awarded`。
- `task.awarded` 在 `withTransaction` 内 append，帧栈在提交后 emit。
- `task.bid` 5/min/agent，复用 LRU `TokenBucketRegistry`；`task.bids`/`task.award`
  仅 admin；日志不打印 approach 文本。
- 测试新增：`task-scoring.test.ts`、`task-bids.test.ts`；core bid 状态 reducer 测试。

### US-009 假设/偏离

- 方案未明确 `open → bidding` 的触发者；本实现选择**第一次 bid 触发**，并使用
  `task.bid.placed` 事件承载状态变化（reducer 在 status 为 open/null 时推到
  bidding），避免同一 version 写两条事件（v5 唯一索引）。
- 每次 bid 递增 task 聚合 version，因此 award 的 `expectedVersion` 应为**最后一次
  bid 之后**的版本。
- 报价/ETA 归一采用当前 live bid 集合的 min-max；缺失 ETA 记为中性 0.5。
- 手动 award 要求 awardee 有 live bid；无 bid 的 agent 不能直接授标。
- `task.bid.received`（notification twin）未单独 append；持久化事件为
  `task.bid.placed`。

## 2026-11-19 — 安全审核澄清

测试基线：**357**（core 40 / protocol 44 / store 69 / server 204）。

- **C 定性更正**：修复前三个限流器是 FIFO，攻击者可灌入一次性 key 把活跃
  identity 的限流状态挤出——这是**限流绕过**，不是"淘汰策略不够优雅"。已改为 LRU。
- **D 定性更正**：修复前错误路径 `err.body` 未脱敏，authenticate 失败日志可能把
  secret 明文写入日志聚合/磁盘——这是**信息泄露面**。已覆盖 `err.body/err.request/
  err.payload/req.body/request.body`，并移除顶层 `*.body`/`*.payload` 通配，避免
  误脱敏业务 payload。
- **LRU 时机**：三个限流器都在**插入前**检查容量，map 永不超限；淘汰顺序为 LRU。
- **Origin 前提**：CSWSH 防护假设 token 走 `Authorization: Bearer`；若未来改 cookie，
  必须加 CSRF/`SameSite=Strict` 且 `ALLOW_MISSING_ORIGIN=false`。
- **溯源**：本地 git 历史独立于 qwenpaw，无共同祖先；改用文件 SHA-256 对比。

## 2026-11-19 — 安全补充 A–F

测试基线：**356**（core 40 / protocol 44 / store 69 / server 203）。

- **A**：生产 `ALLOWED_ORIGINS` 为空 → 启动 `ConfigError` fail fast（不再 warn + 启动）。
- **B**：`ALLOW_MISSING_ORIGIN` 默认 **true（两个环境）** 并写入 README/config 注释。
- **C**：`TokenBucketRegistry`、`AuthFailureLimiter`、`RegistrationLimiter` 全部改为
  **LRU** 淘汰；修复前为 FIFO，存在限流绕过（活跃 key 可被一次性 key 洪泛挤出）。
- **D**：错误路径日志脱敏测试：authenticate 失败、WS 握手失败、`err.body/request/payload`；
  修复前 `err.body` 未覆盖，存在 secret 明文进入日志的风险。
- **E**：记录产物传输决策：WS `maxPayload` 保持 1 MiB，US-011 产物走 HTTP 上传 +
  WS 引用（URL/ID）。
- **F**：记录 `clockTolerance: 5s` 的单机/时钟同步前提与多实例 NTP/≤30s 建议。

## 2026-11-19 — 安全加固 + 文档整理

测试基线：**348**（core 40 / protocol 44 / store 69 / server 195）。

- **JWT_SECRET**：生产 ≥32 bytes、弱值/零熵拒绝、开发短密钥启动 warn。
- **JWT 校验**：补充 `alg:none` / `alg:RS256` / 错误 iss/aud / exp 边界测试；
  确认 jose 调用强制 `algorithms/issuer/audience`。
- **JWT payload**：断言仅 `sub/role/workspaceId/iss/aud/iat/exp/jti`。
- **WS Origin**：`ALLOWED_ORIGINS` + `ALLOW_MISSING_ORIGIN`，非法 Origin 403；
  开发允许 localhost。
- **输入上限**：HTTP `bodyLimit` 与 WS `maxPayload` 1 MiB。
- **日志脱敏**：pino redact authorization/secret/token/password/secretHash。
- **限流器上限**：AuthFailureLimiter 严格淘汰最旧；RegistrationLimiter 有界；
  gateway 改用有界 `TokenBucketRegistry`。
- **文档**：token 撤销、RS256 迁移、SQLCipher、哈希链/secretHash 边界、运维手册。
- **依赖**：`npm audit --audit-level=high` = 0 vulnerabilities。

## 2026-11-19 — US-008 收尾

测试基线：**328**（core 40 / protocol 44 / store 69 / server 175）。

- `review → in_progress` 边补齐。
- `reject` 语义改为回 `in_progress`；`failed` 成为 admin 显式选择。
- `open → failed` 删除（无触发路径）。
- `seed:admin` 的 `account.registered` 增加 `secretHash`；replay 可重建凭证。
- `transition()` 的 `expectedVersion` 必填化，删除默认回退。
- 新增 US-008 本地台账：[us-008-notes.md](us-008-notes.md)。

## 2026-11-18 — 事件边界与 bootstrap 加固

测试基线：**325**（core 40 / protocol 44 / store 69 / server 172）。

- **事务内 emit 修复**：`withTransaction` 帧栈 + 最外层提交后 `afterCommit`；
  回滚不推送；嵌套 savepoint 正确合并/丢弃；裸 `db.transaction` 内 append 抛错。
- **写锁**：`withTransaction` 使用 `.immediate()`，`prevHash`/version 在锁内计算。
- **v5 迁移**：`uq_events_aggregate_version (workspace_id, aggregate_id, version)`。
- **admin bootstrap**：新增 `seed:admin` CLI（幂等、本地直连、打印一次 secret）；
  README 引导流程；生产 flag 警告。
- **启动回收**：`startServer` 在 `listen` 前调用一次 `reclaimExpired`。
- **deadline**：`task.publish` 拒绝非未来的 deadline。
- **注册限流**：`agent.register` 按 remoteAddress 限流（30/min）。

## 2026-11-17 — 初始实现基线

测试基线：**314**（core 39 / protocol 44 / store 65 / server 166）。

- US-001…US-008 代码：monorepo、protocol、store、core、server、鉴权、频道/消息、
  任务状态机与回收。
- 完成多轮代码审计：事件提交前 emit、admin 引导死路、startup 回收缺失、
  `review → in_progress` 缺失、event 写入旁路等。
