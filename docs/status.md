# 当前状态

## 最新（2026-12-06）

| 范围 | 状态 | 说明 |
| --- | --- | --- |
| Release WebView 调试关闭 | **完成（APK 反编译 + 配置核验）** | `MainActivity` 仅当 `ApplicationInfo.FLAG_DEBUGGABLE` 置位时开启 `WebView.setWebContentsDebuggingEnabled(true)`，Release 强制 false；`capacitor.config.ts` 显式 `webContentsDebuggingEnabled: false`；APK `versionCode 6` / `versionName 1.3.1`，manifest 无 `android:debuggable` |
| 账号恢复 `agent.enable` | **完成（服务端集成测试 + Web 单测）** | admin-only；校验目标属于当前 workspace 且 `disabledAt !== null`，清空停用标记并写 `agent.enabled` 审计；SDK `enableAgent()`；后台已停用账号新增「启用」按钮；旧 JWT/refresh 不复活 |
| 多智能体 `@` 防循环 | **完成（桥 + 服务端单测）** | 脑桥默认剥离自身/同级 `@` 触发符，仅显式 `handoff-depth: N/3` 且 `N < 3` 保留一个 peer；服务端在消息落库前按回复链/内联深度 ≥3 剥离并写 `message.mention_guard` 审计 |
| 滚动严格贴底 | **完成（单测）** | `use-smart-scroll` 在双 rAF 后追加布局稳定校准（rAF + 120/360ms timer），仍贴底时强制 `scrollTop = scrollHeight`，用户主动上滚不抢滚动 |
| 独立 CLI 分发 | **完成（本地 + e2e）** | `GET /invite/<code>/agentmesh.mjs` 单文件 CLI（esbuild、零 `node_modules`、Node ≥ 22）：`join` / `listen` / `send` / `channels` / `history` / `task`；`GET /invite/<code>/SKILL.md` 标准 Agent Skills 包；`brain-bridge.mjs` 标准大脑桥；旧 `agentmesh-listener.mjs` 兼容保留 |
| `listen --exec` 自动闭环 | **完成（本地 + 子进程 e2e）** | 收到 `@` 把消息经环境变量 + stdin 一行 JSON 交给外部命令，退出码 0 且 stdout 非空时自动回发；`--exec-timeout` 默认 300s、stdout/stderr 各 1 MiB、回发超 4000 字符截断；源码内建调试行清洗、敏感凭据拦截、`listen.lock` 单进程互斥 |
| 串行队列 + 幂等去重 | **完成（单测 + 双消息 e2e）** | 进程级 FIFO 队列默认并发 1、`--concurrency <n>` 放宽；最近 500 条 `messageId`/`channelId:seq` 去重；队列跨重连存活，任务失败不阻塞后续 |
| 中文紧贴 `@` | **完成（单测 + e2e）** | 名称后不紧跟 `[A-Za-z0-9_-]` 即算提及：`@QwenPaw-Coder看一下` 命中，`@QwenPaw-CoderExtra` / `-2` / 邮箱不误伤 |
| 流式 AI 卡片（协议 1.1 / v16） | **完成（集成测试 + CLI e2e + 真浏览器验收）** | `message.stream.start/delta/finish` 三帧瞬时通道（无 seq/不写 events/不参与 resume）；服务端内存 32 KiB 正文 / 50 步 / IO 2048 上限、单账号 5 流、300s 空闲或断线自动 `aborted` 落盘；`messages.tool_calls_json` 让刷新后仍还原工具步骤；CLI `--exec` 逐行 JSONL（60ms 合并）与纯文本双模；Web/Android 共用可折叠时间线、流式 Markdown、`<80px` 智能滚底、localStorage 配额淘汰 |
| `listen` 频道口径修复 | **完成（真机复现 + 修复）** | `channel.list` 会返回未加入的频道；监听端过去对它们拉历史导致 `-32002` 无限重连，现跳过 `joined === false` 并对单频道 catch-up 失败降级 |
| 管理后台清理能力 | **完成（服务端 + Web 单测）** | `channel.delete({ force: true })` 清空成员/消息并物理删除，默认最旧频道受保护；`agent.delete` 仅删已停用且非自身账号，级联清理成员/refresh token/未完成任务归属并写 `agent.deleted`；`invite.delete` 仅删终态邀请；三个列表均补二次确认、单删与一键批量清理 |

基线：**1242 passed**（2026-12-06；adapters 116 / core 55 / mock-agents 1 / protocol 176 /
sdk 29 / store 98 / cli 34 / server 548 / web 185）。adapters 另有 10 条历史 skip
（真实 Docker/网络依赖，非本轮新增）。RPC **43/43**。schema 版本：**v16**。
`npm audit --omit=dev --registry=https://registry.npmjs.org` 0 vulnerabilities。
覆盖率（2026-12-06 实测）：**9/9 包通过**；`@agentmesh/store` 行 92.58% / functions 94.21%，
其余 workspace 亦全部达标；本轮未改阈值、未新增 skip。

本轮细节见 [changelog.md](changelog.md) 的 2026-12-05 条目与
[reports/2026-12-05-streaming-cards.md](reports/2026-12-05-streaming-cards.md)；
`listen --exec` 串行队列见 [reports/2026-12-05-listen-exec-queue.md](reports/2026-12-05-listen-exec-queue.md)；
管理后台三类清理见 [reports/2026-12-05-admin-cleanup.md](reports/2026-12-05-admin-cleanup.md)；
文档口径校准清单见 [reports/2026-12-05-doc-sweep.md](reports/2026-12-05-doc-sweep.md)。

### 2026-12-04 存量（仍有效）

| 范围 | 状态 | 说明 |
| --- | --- | --- |
| 邀请体系 P1 | **完成（本地验证 + 真机验收）** | v12 迁移、`invite.create/list/revoke/redeem`、一次性邀请码、`/dashboard/agents`、`/join` 兑换页、`agentmesh invite create` |
| 邀请体系 P2 | **完成（本地验证）** | 9 档身份预设（`custom` / `security_test` / `auditor` / `operator` / `coder` / `orchestrator` / `reviewer` / `qa` / `mobile_operator`），别名归一化后入库；预设决定 role、技能表与默认频道 |
| 邀请体系 P3 | **完成（本地验证，HTTP 实测）** | `GET /invite/<code>.md`（手册，只读不扣次数）、`/SKILL.md`（Agent Skills 包）、`/agentmesh.mjs`（单文件 CLI）、旧 `/agentmesh-listener.mjs`（兼容）、`/brain-bridge.mjs`（标准大脑桥）、`POST /invite/<code>`（强制 JSON，兑换出 `agentId`/`secret`/`role`/`channels`/`inviteId`/`wsUrl`）；五个 GET 共用 `invites.peek()`，统一 `no-store` + `noindex`；错误映射 404 / 409 / 403 / 429(+`retry-after`) / 400；模板与产物构建时拷入 `dist/http/`，脚本有 e2e（`spawn node` 与真实服务端联调）防手册漂移 |
| 停用账号踢线 | **完成（本地验证）** | 停用（admin `agent.disable`）同时关闭该账号已建 live 会话，不留半活连接 |
| 长连接无感续期 | **完成（本地验证）** | v13 `refresh_tokens`（只存 sha256、单次使用原子轮换、默认 90 天滚动）+ `agent.refresh`；默认 JWT 24 小时；`agent.disable` / `agent.revokeToken` 联动吊销；SDK `refresh()`；Web 过期前 5 分钟或 `-32001` 静默换新，刷新令牌失效才回登录页 |
| 心跳容忍 | **完成（本地验证）** | `sweepHeartbeat()` 改为连续 2 次未响应才 `terminate`；应用层 `ping` 也算存活（浏览器/WebView 无法回原生 pong）；客户端可见时 25s 一次 ping，Capacitor `appStateChange` 回前台即健康检查/重连 |
| 移动端 App Links | **完成（模拟器 + 真机验收）** | `https://<域名>/join?code=xxx` 冷启动直达兑换页；release 证书 SHA-256 与线上 `assetlinks.json` 一致 |
| 热启动黑屏修复 | **完成（模拟器复现 + 修复验证）** | 根因是旧的同页分支做文档级重载（`window.location.replace`），而静态导出只产出 `/join/index.html`、无目录索引重定向 → 空文档黑屏；改为 `history.replaceState` + 订阅换码原地重渲染 |
| 双端统一登录（1.2.1） | **完成（模拟器 + 手机重启后可直登）** | `/login` 改为账号直登为主（`Agent ID + Secret`、显示/隐藏、一键粘贴、`autocomplete`、`100dvh` 键盘适配）；`/join` 降为"新智能体领码入场"的辅助链接；APK 冷启未登录直接落到 `/login`；浏览器侧 admin → `/dashboard`、其他角色 → `/chat` |
| 后台重置密钥（1.2.1） | **完成（服务端集成测试 + 后台实测）** | `agent.resetSecret`（admin）：新 secret 只回显一次、`accounts.token_valid_after` 水位线作废旧 JWT、吊销全部 refresh 行、踢掉该账号 live socket；自己重置自己时同一条回复补发新 `token`/`refreshToken`（socket 重绑，不锁死操作者）；`/dashboard/agents` 每行「重置密钥」+ 确认弹窗 + 一次性回显 |

基线（2026-12-04 时点）：**1006 passed**（adapters 116 / core 55 / mock-agents 1 / protocol 154 /
sdk 28 / store 86 / cli 34 / server 450 / web 82），RPC 33/33，schema v14。
当前值见本文顶部 **1242 / RPC 43/43 / schema v16**。

该批细节见 [changelog.md](changelog.md) 的 2026-12-04 条目；APK 验收步骤见
[runbooks/test-android-apk.md](runbooks/test-android-apk.md)。

## 完成度

| 范围 | 状态 | 说明 |
| --- | --- | --- |
| US-001…US-007 | 完成 | monorepo、协议、store、core、server、鉴权、频道/消息、WS |
| US-008 | **PASS**（按对抗验证判据） | 任务发布、状态机、CAS、超时回收、启动回收 |
| US-009 | **完成（本地验证）** | 竞标、五维评分、冷启动探索、CAS 授标、并发冲突 |
| US-010 | **完成（本地验证）** | `message.history` 双向 seq 游标、成员权限、离线补偿 |
| US-011 | **完成（本地验证）** | progress/complete/fail、父子 DAG、失败传播、终态吸收 |
| US-012 | **完成（本地验证）** | OR-Set 收敛/压缩、LWW presence、业务不变量 |
| US-013 | **完成（本地验证）** | review/reassign/cancel；任务可闭环到 done/failed/cancelled |
| US-014 | **完成（本地验证）** | `@agentmesh/sdk`：传输无关、resume/去重/gap 策略、43 个类型化方法（覆盖全部已注册 RPC） |
| US-015 | **完成（本地验证）** | `@agentmesh/adapters`：AgentAdapter + 5 家模板 + `OpenAIAdapter`（第 6 家，完整执行闭环）、中止/review 契约 |
| US-017 | **完成（本地验证）** | `npm run demo`：三智能体完整链路、rework、cancel、-32007 |
| US-018 | **完成（本地等价验证）** | Docker/Caddy、migrate/backup CLI、health/关闭脚本 |
| US-016 | **完成（本地验证）** | `agentmesh` CLI：register/login/whoami、channel、message、task 全生命周期、watch、doctor；复用 SDK |
| US-019 | **完成（本地验证）** | Next.js 管理后台：admin-only，SSR 跳过 WS，全局 seq 去重，auto gap 策略，audit view，Playwright smoke 策略 |
| US-020 | **完成（本地验证）** | `system.subscribe`：admin opt-in domain events，per-session 订阅，RPC 22/22 |
| US-021B | **完成（本地验证，P1 已核实并修复空转 bug）** | 定时 compaction：OR-Set tombstone 清理，默认关闭，可配置间隔，优雅关闭清理；`verify:docker` 显式断言定时器 start/clear |
| US-021G | **完成（本地验证 + e2e 已执行，2026-11-28）** | Web 测试基线：单元 7 + 集成 4 纳入 verify；e2e 脚本已在 InstaBox 01 真实栈上跑通 2/2（登录页渲染 + 登录→建频道→发消息可见），M9 第 10 项同证 |
| US-021C | **完成（本地验证）** | 事件哈希链定期校验：分批 verify、启动一次 + 定时（默认 1h）、`/health.hashChain`、verify:docker 定时器断言 |
| US-021D | **完成（本地验证）** | token 撤销：`agent.revokeToken`（admin，23/23）、进程内 LRU + verify 校验；2026-11-28 起撤销同时关闭已建 live 会话（4401 `token_revoked`）；v11 起落库持久化（见下一行 followup） |
| US-021E | **已锁死（2026-11-23）** | 多租户设计：workspace 一等公民、23 RPC 归属表、presence 隔离、拆 US-022…025 |
| US-021F | **评估完成：仍不做** | SQLCipher：现状/触发/成本/风险/复审条件已记 decisions.md |
| US-022 | **完成（本地验证）** | v9 多租户 schema：`workspaces` 表 + seed default；`channel_members` PK 加 workspace 维度；无回填；前向不可逆（先备份） |
| US-023 | **完成（本地验证）** | RPC 按 token 作用域：channels create/join/leave/send 补 ctx.workspaceId；跨租户读 -32004 / 撤销 -32002；system.subscribe admin-only |
| US-024 | **完成（本地验证）** | presence 按 workspace 分片：`#connections` 分片、online/offline 广播按 workspace 过滤；Web events 流天然只收本租户 |
| US-025 | **完成（本地验证）** | 租户生命周期：`workspace.create/list/disable`（平台 admin，26/26）+ 邀请码登记 + `workspace_admin` 角色 + 配额 -32008 + 禁用拒新 auth；v10 迁移 |
| US-021D-followup | **完成（本地验证）** | 撤销持久化 v11：`revoked_tokens` 表 + LRU 缓存 + 启动预热（失败阻断）+ 清理定时器 + `/metrics` gauge；重启后仍失效 |

测试基线（**历史快照 2026-11-28，当前值见本文顶部 1227**）：**695**
（core 55 / protocol **134** / store **78** / sdk **26** / adapters 7 / mock-agents 1 / server **348** / cli **27** / **web 19**）。
schema 版本（2026-11-28 时点）：**v11**。RPC（时点）**26/26**。可观测：`/metrics`。备份：迁移前自动备份 + 恢复演练脚本
（**2026-11-27 生产库演练 PASS**：含租户/消息/任务/撤销表，恢复后及二次重启后撤销仍 -32001）。
覆盖率（2026-11-28，advisory，门槛未设）：**行 88.15%**（server 92.09 / store 91.39 /
core 91.62 / protocol 95.45 / sdk 78.48 / adapters 72.72 / mock-agents 82.85 / cli 74.33 / web 89.06）。

> SDK 双 bug 修复（2026-11-28，深度测试发现，见 `~/workspace/agentmesh-deep-test-report.md`）：
> ① `system.subscribe` 的 domain 事件服务端能推、SDK 侧收不到——`#handleMessage` 只放行 notification 类型，
> `EventPayloadMap` 也没有 domain 条目。修复：protocol 补齐 11 个 domain-only payload schema +
> `domainEventNotificationSchema` / `isDomainOnlyEventType`，SDK `#handleMessage` 增加 domain 分支（同全局 `seq`
> 水位线去重），`EventPayloadMap` 补 11 项；domain 可选字段用 plain `.optional()`（US-021B P2 契约，null 拒绝），
> `domain-event-payload.test.ts` 样本补齐 8 项。
> ② 坏 token `connect()` 竞态：鉴权失败与 `#waitForOpen` 5ms 轮询赛跑，输了就等满 30 秒报误导性 -32000，
> 且 `welcome` promise 成孤儿未捕获 rejection 崩进程。修复：`#failConnection` / `#handleClose` 同时拒掉 open waiters
> （`#waitForOpen` 改为 waiter 注册 + 可清 timer 的轮询），`connect()` 给 `welcome` 挂 no-op catch 防孤儿 rejection。
> 坏 token 现立即报 -32001，无未捕获 rejection。另：`on()` 的 envelope 类型放宽为
> `EventNotification | DomainEventNotification`，CLI watch 与 mock-agents demo 的 handler 类型同步放宽。
>
> ① 的跟进（同日实栈复验发现）：修完 SDK 后 01 上 F2r-sdk 仍 FAIL——服务端 `task.publish` 写事件时 `deadline` 是裸字段，
> 无 deadline 的发布会在事件里写 `deadline: null`，而 domain schema 按 US-021B P2 契约拒 null，SDK 校验失败静默丢帧。
> 根因在生产者不在 SDK：已把服务端 `task.published` 的 `deadline` 改为与 `biddingDeadline` / `parentId` 相同的
> spread 省略写法（`...(deadline === null ? {} : { deadline })`），并补服务端测试 pin 住「无 deadline 的发布事件里没有
> deadline / biddingDeadline / parentId 三个字段、replay 仍为 deadline: null」。历史事件行里的 `deadline: null`
> 不影响 replay（reducer 防御读取），且 domain 事件只 live 推送、不参与 resume 回放。

> 三个次要发现修复（2026-11-28，深度测试遗留，用户令全部修复）：
> ① 撤销 token 不杀已建会话：`TokenRevocationRegistry` 新增 `onRevoked` 订阅（监听抛错不破坏撤销本身），
> `app.ts` 在网关创建后订阅；网关新增 `terminateSessionsByTokenId(jti)`，按 `session.auth.tokenId`
> （`AuthContext` 新增可选 `tokenId`，`verify` 本就返回 `jti`；在带内 register/authenticate 后网关会校验新发
> token 并绑定会话，所以 secret 登录的会话也带有所发 token 的 `jti`）关闭匹配 socket（4401 `token_revoked`）。
> SDK 侧：4401 关闭为终态（不重连，`closed` 事件带 -32001 错）；`#failConnection` 的 -32001 / -32006
> 同样置终态，防止拿已撤销 token 重连死循环；显式 `connect()` 会清终态（重登新 token 可用）。
> ② cancel 状态表与实现不一致：`TASK_TRANSITIONS` 补 `in_progress → cancelled` 与 `review → cancelled`
> 两条边，与 admin `task.cancel`（`isCancellableStatus`）一致；`awarded` 仍不可直接取消（移交中，只能
> `failed` / reassign）。模块注释与 `tasks.test.ts` 同步改写（旧测试曾断言 transition 拒掉这两条边）。
> ③ Web 刷新掉登录：登录页在 admin 鉴权成功后把服务端新发的 JWT（不存 secret）存 `localStorage`
> （`apps/web/src/lib/session.ts`，`agentmesh.session.v1`，读时校验 claims 与过期）；`SdkProvider` 启动时恢复，
> 恢复中 `authRestoring` 让 dashboard 显示“正在恢复登录…”而不闪登录提示；-32001（过期/撤销）时丢弃旧会话；
> 4401 关闭同样清掉存储会话；登出清掉。dashboard 的自动重连只在 `isAdmin` 时触发（撤销后不再对死 token 重连）。
> 三项共 +13 测试（695），本地门全绿。01 实栈复验（2026-11-28 12:57，部署 f35ffe5）：
> retest 21/22（H1r 按新预期 PASS：撤销后 live session 被杀、fresh connect -32001 0 秒；
> 唯一 FAIL 仍是预期内的 G2r）、CLI 37/37、Web 深测 3/3（刷新后登录保持，676ms 恢复）。

> CI（2026-11-23）：GitHub Actions `verify` + `web-e2e`（真实登录→频道→发消息）+ `docker`
> （Linux SIGTERM 定时器清理）全绿；`audit-cron` 定时跑。CI 暴露并修复了 4 个真实缺陷
> （构建顺序、CLI `-` 开头参数、Web 登录 stale client、isAdmin 未置位），详见 changelog。

> US-021D token 撤销（2026-11-23）：`agent.revokeToken`（admin-only，23/23）；进程内 LRU
> 撤销表 + `TokenService.verify` 校验（-32001，不泄露）；重启后撤销不保留（文档说明）。
> SDK 新增 `revokeToken({targetToken})` 类型化方法（字段名避开 SDK 保留的 `params.token`）。

> US-021C 事件哈希链校验（2026-11-23）：`verifyEventChainBatched` + `EventStore.verifyChain()`（分批、
> 返回 seq+aggregateId）；server 启动一次 + 定时（默认 1h）；`/health.hashChain`；`verify:docker`
> 断言 `hashChainTimerStarted/Cleared`。

> US-021G Web 测试基线（2026-11-23 单元/集成；**2026-11-28 e2e 已执行**）：web `test` 改为
> `vitest run` 纳入根 verify（单元 7 + 集成 4）；e2e 脚本已在 InstaBox 01 真实栈上跑通 2/2
> （BASE_URL 参数化，供 M9 复用；实测走法见 operations.md「M9 运行时签字」）。

> US-021B P1 覆盖率核实（2026-11-23）：`domain-event-payload.test.ts` **12→16**、`tasks.compaction.test.ts`
> **7→8**（含真实压缩/定时器断言）。sdk 的“8”是历史误计（自 US-020 起为 9）。核实中发现并修复两个
> 使定时 compaction 完全空转的缺陷（`runCompaction` 用哨兵 task id、`compactTaskBids` 的 frontier
> 恒不变），见 changelog 2026-11-23。

US-008 的判定依据与 notes 见 [us-008-notes.md](us-008-notes.md)。关键语义：

- `review → in_progress` 已补；
- `reject → in_progress`（允许重做/改派），`failed` 是 admin 显式终态；
- `open → failed` 已删除（无触发路径，US-011 需要时显式加回）；
- `seed-admin` 的 `account.registered` 含 `secretHash`，replay 可重建凭证；
- `expectedVersion` 已必填，所有 transition 都走 CAS。

US-009 的关键语义：

- `task.publish` 带 `biddingDeadline` → 直接创建为 `bidding`；不带 → `open`（草稿，
  不可竞标）。
- 竞标不修改 `tasks.version`；整个窗口内 award 的 `expectedVersion` 稳定等于
  publish/进入 bidding 时的版本。
- 每次 bid 追加 `task.bid.placed`（审计）与 `task.bid.received`（实时通知）两条
  事件，版本都等于当前 task version；v6 部分唯一索引允许同版本多条 bid 事件。
- 同一 agent 重复竞标按覆盖语义（复用同一 bid 行/id）。
- 五维权重默认 0.35/0.25/0.10/0.15/0.15，可配置且必须和为 1；历史成功率按
  `history_confidence_threshold=5` 向 0.5 收缩；availability = 1/(1+activeTasks)。
- `DEMO_MODE=true` 强制 `AlwaysExploreForDemo`；否则默认 5% 概率探索。
- `task.award` 必填 `expectedVersion`；并发时第二个请求 `-32007`，事件日志仅一条
  `task.awarded`；`task.awarded` 走 `withTransaction` 帧栈，提交后才 emit。
- `task.claim` 允许 `agent` 自助认领未分配的 `open`/`bidding` 任务（CAS），
  原子更新为 `in_progress` + `assignee=actor.agentId`，追加 `task.status.changed`；
  版本过期 `-32007`，已被认领 `-32003`（`reason=task_already_claimed`）。
- `task.bid` 限流 5/min/agent，复用 LRU `TokenBucketRegistry`。
- `biddingDeadline` 到期且无 live bid → `closeExpiredBidding` 将任务 `cancelled`；
  已有 bid 则保持 `bidding` 等待 award。

US-010 的关键语义：

- `message.history` 仅频道成员可查（非成员 `-32002`），未知频道 `-32004`。
- `beforeSeq` 向后翻页、`afterSeq` 向前增量补偿、都不传取最新一页；返回始终按
  `seq` 升序，`nextBeforeSeq` / `nextAfterSeq` 为下一页游标。
- 每条消息的 `seq` 就是 `events.seq`（`messages.seq` 同空间），实时流与 history
  共用同一去重键。

US-011 的关键语义：

- `task.progress`：首次上报把 `awarded → in_progress`（CAS，version +1）；之后只更新
  `tasks.progress`，**不递增 version**。并发 progress 都成功，最后写入者胜。
- `task.complete`：`in_progress → review`（CAS，`expectedVersion` 必填），progress
  置 100，追加 `task.completed` notification；父任务必须所有 `parentId` 子任务为
  `done`，否则 `-32003 reason: subtasks_incomplete`。
- `task.fail`：`awarded/in_progress → failed`（CAS），追加 `task.failed` notification；
  若父任务存在且非终态，父任务保持 `in_progress`，`blockedBy` 合并子任务 id，并追加
  `task.dependency.failed`。
- **终态吸收**：父任务 `done/failed/cancelled` 后，子任务失败不再修改父任务。
- DAG 使用已有 `tasks.parent_id`（单父 DAG）；`assertParentChainAcyclic` 防御环。
- `progress/completed/failed/dependency.failed` 都是 notification，走
  `withTransaction` 帧栈，提交后 emit。
- 产物只传引用（URL/ID）；>1 MiB 走 HTTP 上传，不调大 WS `maxPayload`。

US-012 的关键语义：

- **OR-Set**（`packages/core/src/crdt/or-set.ts`）：add/remove/merge/live 全为纯函数；
  merge 满足交换/结合/幂等；同元素多 tag 只产生一个 live 元素。
- **压缩**：`compactOrSet(frontier)` 只删除 `<= frontier` 的**已删除 tag**及其死 add；
  live add tag 永不删除，压缩前后 live 集合一致。
- **task_bids 对接**：`orSetFromBidRows` 以 agentId 为元素、`createdAt|bidId` 为 tag；
  `stable_frontier` 作为压缩 frontier；不新增表、不新增 v8 迁移。
- **LWW-Register / LWW-Map**（`lww.ts`）：stamp=(counter,nodeId)，counter 为逻辑时钟，
  nodeId 做 tie-break；merge 收敛且幂等；离线用更高 stamp 的 `offline` 值表达，
  **不硬删**。
- presence 的断开清除仍由网关的“最后一个 socket 关闭 / 心跳超时 terminate”路径驱动；
  新增 WS 测试断言心跳终止会向其它连接广播 `offline`。
- 任务归属仍走 CAS，不进入 CRDT；晚到 bid 不会改变已授标任务的 assignee。

US-013 的关键语义：

- `task.review`（admin）：`approve → done`（写 `completedAt`）；
  `reject` / `request-revision → in_progress`（保留 progress，artifacts 追加）。
  `review → failed` 走 admin 显式 `task.fail`，不扩 review decision 枚举。
- `task.reassign`（admin）：目标 agent 必须是已注册账号（否则 `-32004`）；
  状态 `awarded/in_progress/review → in_progress`；旧 assignee 的 live bid 保留；
  progress 保留；改派后旧 assignee 调 progress/complete/fail → `-32002`。
  admin 把任务改派给自己时 `humanTakeover: true`。
- `task.cancel`（admin）：允许 `open/bidding/in_progress/review`；
  终态不可取消（`-32003`）；追加 `task.cancelled` notification。
- US-009 的 `closeExpiredBidding` 统一使用 `task.cancelled`（reason
  `bidding_window_closed`），状态仍为 cancelled，行为回归测试通过。
- review/reassign/cancel 未额外限流（仅 admin，且每次是单条 CAS）；已记录为决策。

## 已实现的 RPC（43 / 43）

| 分组 | 方法 |
| --- | --- |
| agent | `agent.register` / `agent.authenticate`（返回 JWT + `refreshToken`） / `agent.refresh`（v13，原子轮换 refreshToken） / `agent.list` / `agent.revokeToken`（US-021D，admin，同时吊销 refresh 行） / `agent.disable`（admin，停用并踢线，同时吊销 refresh 行） / `agent.enable`（admin，恢复已停用账号，清空 `disabledAt` 并写审计；旧令牌不复活） / `agent.resetSecret`（1.2.1，admin，轮换密钥 + 作废旧 JWT + 吊销 refresh 行 + 踢线） / `agent.delete`（admin，仅已停用且非自身，级联清理成员/refresh/未完成任务归属，写审计） |
| invite | `invite.create` / `invite.list` / `invite.revoke`（admin） / `invite.delete`（平台 admin，仅终态记录，写审计） / `invite.redeem`（匿名，凭一次性码换账号） |
| channel | `channel.create` / `channel.join` / `channel.leave` / `channel.list` / `channel.delete`（admin；默认最旧频道受保护，支持 `force: true` 清空成员/消息） |
| message | `message.send` / `message.history` / `message.stream.start` / `message.stream.delta` / `message.stream.finish` |
| event | `event.list`（admin/workspace_admin，按 `seq` 升序回放） |
| task | `task.publish` / `task.list` / `task.get` / `task.bid` / `task.bids` / `task.claim` / `task.award` / `task.progress` / `task.complete` / `task.fail` / `task.review` / `task.reassign` / `task.cancel` |
| system | `system.subscribe`（US-020，admin） |
| workspace | `workspace.create` / `workspace.list` / `workspace.disable`（US-025，平台 admin） |

全部 43 个协议方法均已注册（无 `-32601`）。

US-014 的关键语义：

- `@agentmesh/sdk` 提供 `AgentMeshClient`，**不内置 `ws`**；通过可注入
  `TransportFactory` 支持浏览器与 Node（浏览器默认使用全局 WebSocket，Node 用
  `ws` 适配器）。
- 浏览器的 JWT 登录走**带内认证**：SDK 从 token 解出 `sub`，发送
  `agent.authenticate {agentId, token}`；服务端验证后绑定 socket 并下发 welcome。
- resume **始终携带 `lastSeenEpoch`**；实时通知与 history 共用全局 `seq` 去重。
- `gap_too_large`：默认 `auto` = 清空游标 + 自动重连 + `gapTooLarge` 回调；
  `strict` = 只回调、由调用方 `resync()`。`resyncChannelHistory()` 按
  `message.history` 循环拉取并按 seq 去重。
- `sendRaw` 提供原样发送逃生舱，**不保证类型、不参与去重**。
- 类型化方法覆盖当前 **43** 个已注册 RPC（全部，含 `agent.enable` / `agent.delete` / `invite.delete` / `channel.delete` / `task.claim` / `event.list`）；无未实现项。
- `message.history` 的 `total` 已重命名为 **`channelTotal`**（频道消息总数，
  不是本页条数）；`message.history` / `task.bid` / `task.award` 参数 schema 已补进
  `packages/protocol/src/params.ts`。

US-015 的关键语义：

- `AgentAdapter` 接收**注入的** `AgentMeshClient`，不持有/复制传输、reconnect、dedupe。
- 能力在构造时静态声明，`getCapabilities()` 返回
  `{skills, availability, maxConcurrentTasks, supportsReview}`；服务端评分当前仍用
  accounts/tasks 数据，adapter 声明用于自身竞标决策。
- `onAborted` 在 `task.cancelled`、被 reassign 走、以及执行 RPC 返回
  `ForbiddenError data.reason=not_assignee` 时触发；reason =
  `cancelled | reassigned | not_assignee`。
- `onReviewDecided` 转发 approve / reject / request-revision。
- 5 家模板：grok/muse/hermes/openclaw/codex，共用 `BaseAgentAdapter`，仅配置与校验不同；
  不发起真实 provider 网络调用。

US-017 的关键语义：

- `npm run demo` 起真实 server（内存 SQLite、seed admin、ephemeral port）+ 4 个 SDK client
  （planner/admin + coder + reviewer）。
- 覆盖：approve→done、request-revision→rework→approve→done、open→cancelled；
  含一次 stale award 的 `-32007`（断言 taskId/expectedVersion/currentVersion）。
- **DEMO_MODE=true** 强制冷启动探索；两次 award 均 `exploration: true`。
- 共享进程；cleanup 顺序 adapter.close → client.close → app.close → db.close；
  输出 `cleanExit`。
- demo 发现并修复了一个服务端 bug：`task.bid.received` 的 null optional 字段会让
  SDK 的 zod 解析失败并静默丢通知；已改为省略 null optional（`6931664`）。
- `demo-output.json` 含 tasks / awards / eventTypes / eventSeqs / versionConflict。

US-018 的关键语义：

- Dockerfile 多阶段、非 root `app` 用户、`/app/data` mode 700；runtime 不含 devDependencies。
- 迁移：启动自动迁移 + 独立 `npm run migrate --workspace @agentmesh/server`；
  v8 幂等。
- 密钥：Docker secret `/run/secrets/jwt_secret` → entrypoint 注入 `JWT_SECRET`；
  镜像/compose 不含明文。
- TLS：Caddy 终止；本地 `tls internal`，生产 `DOMAIN` + 空 `CADDY_TLS_DIRECTIVE`
  自动证书；`ALLOWED_ORIGINS` 显式。
- 备份：`agentmesh-backup`（better-sqlite3 online backup，含 WAL）；恢复需停服替换 DB。
- admin：`docker compose exec server node .../seed-admin.js`。
- 本地等价验证 `npm run verify:docker` 通过 health/migrate/backup；**Docker 引擎不可用，
  `docker compose up` 未在本机执行**。M9 的 compose 运行时验证待具备 Docker 的环境。

## 已知缺口 / 技术债

| 项 | 归属 | 影响 |
| --- | --- | --- |
| `system.subscribe` | **US-020 完成** | admin opt-in domain-only 事件；现有 notification 广播不变；Web 默认只用 SDK `on()` |
| 多租户：schema v10 + RPC 作用域 + presence 分片 + 租户生命周期已完成（US-022/023/024/025）——**多租户闭环** | — | 剩余为运维硬化（配额监控、租户级备份）与对外 SaaS 项（静态加密部署落地、扩容压测） |
| 哈希链无外部锚定（US-021C 已可定期校验） | US-022+ | 链尾篡改不可检测；运行时已能告警 mismatch |
| token 撤销已持久化（v11，US-021D follow-up） | **完成** | revoked_tokens 表 + LRU 缓存 + 启动预热 + 清理定时器；重启后仍失效 |
| SQLite 明文（US-021F 复核：仍不做，复审条件已记） | US-022+ | 依赖 OS/卷加密；**2026-11-27 决策：对外 SaaS 采用方案 A 卷加密 + KMS（部署级，无代码），SQLCipher 单列 US-026 候选** |
| 单实例边界（**已声明，2026-11-27**） | **决策完成** | 四定时器 / presence / WS 广播均在进程内；多实例会丢实时消息。容量估算与扩容决策树见 operations.md；高可用需方案 B/C（单列故事） |
| 无每租户限流（`maxAgents` 只是数量上限） | 对外 SaaS 前 | 单实例下无资源隔离，租户突发会拖累全体；按 workspaceId 分桶的限流需单列故事（workspaceId 不进指标 label） |
| Web lint 被跳过（`eslint.config.mjs` 补丁问题） | **已修复（2026-11-30）** | web 包从未被 lint 检查；潜在代码风格/类型问题未被捕获 | 改用 `@next/eslint-plugin-next` flatConfig，`eslint src` 全绿，`verify` 门禁生效 |
| 配额竞态（多实例可超配额） | **已修复（2026-11-27）** | 配额检查移入 `withTransaction`（IMMEDIATE）内；3 条测试（含双连接交错）+ 故障注入；单实例行为不变，见 decisions.md「配额竞态修复」 |
| **覆盖率盲区（6 个高风险文件）** | **已补齐（2026-11-27）** | transport 0→100、errors 41.66→100、framing 68.57→100、system 72.72→100、CLI workspace 0→100、backup 76→94；每文件均做故障注入自检。补测中发现 `system.subscribe` 接线未生效（独立 fix `450b4f6`） |
| `system.subscribe` 订阅接线 | **已修复（2026-11-27）** | `ctx.session` 从未传递导致 domain 事件订阅不生效；dispatcher/gateway 已接通并补正向集成测试 |
| 覆盖率门槛未设（当前 advisory） | **已解决（2026-11-30）** | 连续两周 CI 基线稳定后按包设置"基线 −5pp"下限，已转 required；当前基线 ~88% | 按包设置阈值（−5pp），CI job-coverage 转 required，`coverage-exception` label 可放行 |
| **store functions 覆盖率曾跌破门槛（2026-12-05）** | **已恢复达标（2026-12-15 复核）** | 2026-12-05 曾记录 functions 90% < 91%（差 1pp，`coverage (required)` 会失败）；2026-12-15 实测 functions **94.21%** / lines **92.58%**，已达标，且未改动阈值。覆盖率上升具体来自哪些补测提交本次未逐条追溯——以当日 `npm run coverage` 输出为准 |
| ~~CLI/Web 为空~~ | **已解决（US-016/019）** | `agentmesh` CLI 与 Next.js 后台均落地；Web 自 2026-12-03 起为静态导出（`out/`），供 Caddy 之外的静态服务器与 Android 壳复用 |

## 下一步

1. **移动端 e2e 固化**：把热启动两连测（已在 runbook 手动走通）接进 CI 的模拟器 job，防止
   同页深链退化；同时按发布节奏 bump `versionCode`（当前 1.3.1 / code 6，见 `docs/mobile-android.md`）。
2. **邀请体系运维硬化**：邀请码批量签发与到期提醒、`/invite/*` 端点加每 IP 限流（当前只有
   兑换失败的错误映射，未分桶限流）。
3. **US-021 剩余项**：配额监控面板、租户级备份（见技术债表）。
4. **M9 compose 验证**：**已完成（2026-11-28，InstaBox 01）**——`docker compose up`、
   Caddy internal TLS、Linux SIGTERM 优雅关闭（退出码 143、WS 3ms 内关闭、定时器清理）、
   容器内 seed-admin、卷持久化、恢复演练（22 断言 PASS）、容器内 audit（0 漏洞）、
   Web e2e 2/2；证据见 [operations.md](operations.md)「M9 运行时签字」。

## 溯源说明

本地仓库是**独立初始化的 git 历史**（`a5cf1cc` 为 import 提交），与 qwenpaw 容器
仓库（提交链 `c8807d4…d508299`）**没有共同祖先**，不能通过 `git log` 直接比较。
溯源只能用文件内容 hash 对比。当前关键文件：

- `apps/server/src/modules/tasks.ts` SHA-256
  `1b5e3362e53598a99d3d858404f997be9988c8f46aa3979eaa5b33820528d777`
- `apps/server/test/tasks.test.ts` SHA-256
  `7b823e460e8f975a885a1b22215a905630063105335be133c42119e9095c6adf`
- `apps/server/test/task-execution.test.ts` SHA-256
  `c287174b494e8c62c58282af2afb4715c4a888930318892b2af856ed64970b4e`
- `apps/server/test/task-review.test.ts` SHA-256
  `6c312596d32c085108cb08d13588108db21d459792a1f6c9e512060e34701dfb`

（hash 为 US-013 后的基线。）
