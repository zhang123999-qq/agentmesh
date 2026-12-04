# 链路 2 修复后真机复测报告（匿名 socket 续期契约 + 两项前端体验缺陷）

- 执行时间：2026-12-04 17:05–17:35（CST，UTC+8）
- 代码基线：`main` @ `5672905` + 本轮未提交改动（见文末「改动清单」）
- 服务端：本机 `apps/server/dist/index.js`，`0.0.0.0:8799`，`REGISTER_MODE=invite-only`，`JWT_EXPIRES_IN_SECONDS=120`
- 客户端：`emulator-5554`（Android 16）+ `app-release.apk` 1.2.1 / code 4（1,719,389 B，`com.agentmesh.admin`）
- 数据库：`C:\Users\next\AppData\Local\Temp\am-e2e\phase1.db`（临时库，未入库）

## 结论速览

| # | 缺陷 | 等级 | 修复后结论 | 关键证据 |
|---|------|------|------------|----------|
| 1 | 匿名 socket 上 `agent.refresh` 被 `#mayCall()` 拒成 `-32001` | P0 | **修复并实测通过** | 09:34:17.096 `agent.refresh` `agentId:null` → `account.refreshed` 1.36ms；09:34:35 同 sessionId `message.send` 成功 seq 138 |
| 2 | `/chat` 首帧误显示「还没有频道」 | P2 | **修复并实测通过** | observer 冷启 `/chat` 直接渲染 `chips:["主会话"]`，history 有内容，`at:0`（@ 按钮按权限隐藏） |
| 3 | 会话彻底失效卡 `CONNECTING` + 英文 `Client is not connected` | P2 | **修复并实测通过** | `agent.refresh` 返回 `-32002 account_disabled` → App 落 `/login/`，toast 与内联横幅均为「账号已被停用，请联系管理员」 |

一句话：上一轮「诚实边界 #1」——跨过期窗口静默续期必然失败——在最终包上已经消除；顺带修掉了复测过程中暴露的第二个真实缺陷（续期成功后聊天记录为空）。

---

## 一、P0：匿名重连状态下的 `agent.refresh` 续期契约

### 1.1 根因（与上一轮报告一致）

客户端 `sdk-provider.tsx` 的 `rotateSession()` 刻意在**未认证的匿名 WebSocket** 上调用 `agent.refresh({ refreshToken })`——凭据本身是高熵 `refreshToken`。而服务端 `gateway.ts` 的 `ANONYMOUS_WS_METHODS` 只有 `agent.register / agent.authenticate / invite.redeem`，被 `#mayCall()` 直接判 `-32001 unauthenticated`，客户端 `clearSession()` 后落回登录页。

### 1.2 改法

- `apps/server/src/ws/gateway.ts`：`ANONYMOUS_WS_METHODS` 增加 `METHODS.agent.refresh`（现 4 项），并附注释说明「凭据在 params 里、重连本身匿名、per-IP 预算兜底」。
- **安全加固**：新增 `DEFAULT_REFRESH_ATTEMPT_LIMIT_MAX = 30`、`DEFAULT_REFRESH_ATTEMPT_LIMIT_WINDOW_MS = 60_000`；`WsGatewayOptions` 增加 `refreshAttemptLimit?: { max, windowMs }`；新增字段 `#refreshLimiter`，复用 `accounts.ts` 里的 `RegistrationLimiter`（per-IP、滑动窗口）。在 `#handleRpc` 取到 `method` 之后、鉴权门之前拦截：`!session.authenticated && method === METHODS.agent.refresh` 时以 `session.remoteAddress ?? 'unknown'` 为 key，超限则 warn `ws.rate_limited`（scope `refresh`）并回 `-32005 'Too many refresh attempts'`（data 带 `scope / limit / retryAfterMs`）。
- **会话绑定**：`agent.refresh` 成功返回 `token` 后，走 gateway 既有的通用逻辑（`verify` + `#bindSession`），当前 socket 立即变为该 `agentId` 的已认证状态，紧随其后的 `message.send / channel.list` 无需二次 `authenticate`。
- 原子轮换与 `disabled_at` 拦截逻辑未改动一行。

### 1.3 真机证据（链路 2，后台 150 秒跨过期窗口）

复测参数：`JWT_EXPIRES_IN_SECONDS=120`，切后台 17:31:35 → 回前台 17:34:16（150 秒以上，JWT 必然过期两轮）。

服务端日志（`server5.out.log`，UTC）：

```
09:33:53.568Z  ws.connection.closed   code=1006  sessionId=17a51bc9-ecbd-48c5-be65-239db7a76cfc
09:34:17.059Z  ws.connection.opened   sessionId=55e6d1fe-e283-4c3c-9b2c-db765b4b4fe3  remote=127.0.0.1
09:34:17.096Z  agent.refresh  agentId=null  -> account.refreshed            durationMs=1.36   (匿名连接，无 Authorization)
09:34:29.873Z  agent.refresh  agentId=agt_2b1ebe12-…  -> account.refreshed  durationMs=1.026  (认证后的常规轮换)
09:34:35.131Z  message.send  agentId=agt_2b1ebe12-…  channelId=chn_846a5ba6-…  seq=138  delivered=1  durationMs=0.928
```

三条关键点：新 socket 打开时 `agentId` 为 `null`（确实匿名）；`agent.refresh` 在这个匿名 session 上成功；**同一个 `sessionId=55e6d1fe-…` 上随后 `message.send` 直接成功**，中间没有任何 `agent.authenticate`。

App 侧：

| 截图 | 内容 | 字节数 |
|------|------|--------|
| `p11-before.png` | 切后台前：CONNECTED + 主会话 5 条历史 | 175,031 B |
| `p11-resume.png` | 回前台：CONNECTED、历史完整（含 17:24:07 那条）、无任何 toast | 175,428 B |
| `p11-sent.png` | 17:34:34 发「最终包验证：后台150秒后续期成功」立即显示成功 | 200,271 B |

`p11-resume.png` 的 DOM 快照：`{"badge":"connected","toasts":[]}`，消息区包含 16:17–17:24 的 5 条历史。

### 1.4 复测中暴露的第二个真实缺陷（已一并修复）

第 1 轮复测回前台后状态是 CONNECTED 但消息区空。两个原因叠加：

1. history 行被 `markSeqSeen` 过滤——该 `Set` 是进程级、跨重连存活，重放的每行都判成「已看过」，整页被过滤空；
2. history 请求在 `client` 刚被轮换、状态仍是 `connecting` 时发出，抛 `Client is not connected`，且没有重试。

改法：history 不再过滤、只登记 seq；加 `sessionReady` 门闩 + 3 次退避重试。第 2、3 轮复测历史均完整。

---

## 二、P2-1：`/chat` 首帧频道竞态

**归因纠正**：真机复测证明「还没有频道」并非首帧早于认证完成，而是聊天页把 `channel.list` 与 `listAccounts` 放在同一个 `Promise.all` 里——`agent.list` 是 admin-only，observer/agent 调用返回 `-32002`，整体 reject 把已成功的频道列表一起丢掉。

改法：

- 频道列表独立请求，带 `CHANNEL_FETCH_ATTEMPTS = 3` 次重试；
- `listAccounts` 改为 best-effort，失败则 `setRosterAllowed(false)` 并隐藏 @ 按钮；
- 频道 effect 依赖 `[client, sessionReady, showToast]`，`!sessionReady` 直接 return（`sessionReady = !authRestoring && agentId && status==='connected' && client !== null`）；
- 空态文案按 `sessionReady` 区分「正在连接…／还没有频道…」。

证据：`p8-auditor.png`（194,277 B）——auditor（observer）登录后冷启 `/chat`，直接渲染 `chips:["主会话"]`，history 有内容，`at:0` 表示 @ 按钮按权限隐藏。

---

## 三、P2-2：会话彻底失效的提示与跳转

- `session.ts` 新增 `SessionFailure` 类型与 `sessionFailureReason()`：`-32001 / 4401 / reason:'refresh_invalid'` → `expired`；`-32002 / reason:'account_disabled'` → `disabled`；其他（网络类）返回 `null`，表示瞬时失败、继续重试。
- `sdk-provider.tsx` 新增 `sessionFailure` / `failSession()` / `sessionReady` / `clearSessionFailure()`；原先三处 `forgetSession()` 改为 `failSession(sessionFailureReason(err) ?? 'expired')`；rotate 的 catch 按 reason 分流，**只有终态错误才清会话**，网络错误保留重试。
- 新增 `SessionExpiryWatcher.tsx`（挂在 `layout.tsx`）：`sessionFailure` 非空时弹中文 toast + `router.replace('/login?reason=…')`；已在 /login 则不重复跳。
- 登录页读 `?reason=` 渲染内联黄色提示条（不是 fixed 浮层）。
- 新增 `ws-error.ts`：`isTransientConnectionError()`（`not connected|closing|closed` 或 code 1006）与 `describeRpcError()`（-32001/4401/-32002/-32003/-32004/-32005 中文、`account_disabled` 特判、断线提示、兜底文案），聊天页的 `listChannels / history / send` toast 全部改走它，用户不再看到英文 `Client is not connected`。

证据：把 auditor 的 `disabled_at` 直接写库 + 轮换 `JWT_SECRET` 重启（旧 JWT 立即失效），App 从 home 切回后：

- 服务端：`agent.refresh` `agentId:null` → `code:-32002 account_disabled`；
- App：直接落 `/login/`（没有停在 CONNECTING），toast「账号已被停用，请联系管理员」，登录页内联横幅同文案；
- 截图：`p10-disabled.png`（118,713 B，最终内联横幅样式）、`p9-disabled.png`（122,757 B，修复过程中的浮动版，仅留档对比）。

---

## 四、自动化测试与门禁

### 4.1 新增用例

`apps/server/test/ws-anonymous-refresh.test.ts`（3 例，全绿）：

1. 完全无 Authorization 头的新 socket 上 `agent.refresh` 成功换新 JWT + 新 `refreshToken`；旧 `refreshToken` 从另一 socket 重放得 `-32001 refresh_invalid`；新 token 仍可再用一次；**同一条 socket 紧接着 `channel.list`（含主会话）与 `message.send` 成功，全程未 `authenticate`**。
2. `disabled_at` 直接写库后匿名 refresh 得 `-32002 account_disabled`（因 `agent.disable` 会 revoke 全部 refresh 行、只能得 -32001，这条分支才可达）。
3. `refreshAttemptLimit:{max:2}` 下第 3 次得 `-32005`（scope `refresh`，带 `retryAfterMs`），socket 保持存活。

Web 侧：新增 `apps/web/test/ws-error.test.ts`（5 例），`session.test.ts` 追加 `sessionFailureReason` 3 例。

### 4.2 全仓门禁（最终代码状态，2026-12-04 17:4x 复跑）

| 包 | passed |
|----|--------|
| adapters | 116 |
| core | 55 |
| mock-agents | 1 |
| protocol | 152 |
| sdk | 28 |
| store | 85 |
| cli | 34 |
| server | 447 |
| web | 72 |
| **合计** | **990** |

- `npm test` 退出码 0，**990 passed > 979**；
- `npm run coverage` 退出码 0，各包 lines/functions 全部达标，**阈值零修改**；
- 跳过用例仍为原有的 docker 集成用例（`docker-executor.integration.test.ts` 8 skipped、`sandboxed-openai-adapter.test.ts` 2 skipped），**本轮零新增 `.skip`**；
- `npm audit --omit=dev --registry=https://registry.npmjs.org` → `found 0 vulnerabilities`。

---

## 五、诚实边界

1. 复测环境是**本机 + Android 模拟器 + `adb reverse` 端口转发**，网络路径 `ws://localhost:8799` 不跨公网；真实移动网络下的 NAT 超时、运营商 QoS 未覆盖。
2. `JWT_SECRET` 与 `JWT_EXPIRES_IN_SECONDS=120` 都是为了把过期窗口压到分钟级而做的**临时测试配置**，生产默认值未改。
3. per-IP 限流（30 次 / 60 秒）只在单测里以 `max:2` 验证了路径，**真机未做压测**；反向代理后 `remoteAddress` 是否取到真实客户端 IP，取决于 `trust proxy` 部署配置，本轮未在反代后面验证。
4. 复测耗时约 30 分钟，三轮真机（第 1 轮暴露 history 过滤缺陷、第 2 轮验证修复、第 3 轮验证最终包），只有第 3 轮对应已提交的 APK 产物。
5. `disabled_at` 是**直接写库**制造的停用态，不是走 `agent.disable` RPC；后者会 revoke 全部 refresh 行，导致返回 -32001 而非 -32002，所以 `-32002` 分支只能这样构造。
6. 上一轮报告里链路 3 的「UI 缺陷」与本轮 P2-1 是同一处代码（`Promise.all` 混合 admin-only 调用），本轮已修，但**没有为链路 3 重跑完整的双码兑换流程**。

---

## 改动清单

已修改：`apps/server/src/ws/gateway.ts`、`apps/web/src/app/chat/page.tsx`、`apps/web/src/app/layout.tsx`、`apps/web/src/app/login/page.tsx`、`apps/web/src/lib/sdk-provider.tsx`、`apps/web/src/lib/session.ts`、`apps/web/test/session.test.ts`、`apps/web/android/app/build.gradle`（versionCode 4 / versionName "1.2.1"）。

新增：`apps/server/test/ws-anonymous-refresh.test.ts`、`apps/web/src/components/SessionExpiryWatcher.tsx`、`apps/web/src/lib/ws-error.ts`、`apps/web/test/ws-error.test.ts`、本报告。

产物：`apps/web/android/app/build/outputs/apk/release/app-release.apk`（1,719,389 B，`aapt dump badging` = `versionCode='4' versionName='1.2.1'`）。