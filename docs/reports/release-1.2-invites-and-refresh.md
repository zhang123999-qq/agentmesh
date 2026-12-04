# 验收报告：1.2 版（独立监听脚本端点 + 长连接无感续期）

> **归档性质**：本阶段（邀请体系 P3 收口 + 连接可靠性）的开发收官审计存档。
> **日期**：2026-12-04 ｜ **分支**：`main` ｜ **收官 HEAD**：`961a2b9`
> **起始基线**：`ebee60c`（953 passed）｜ **收官基线**：**979 passed** ｜ **schema**：v13 ｜ **RPC**：32/32

结论一句话：任务一（独立监听脚本端点）、任务二（v13 刷新令牌 + 客户端无感续期 + 心跳容忍）、
任务三（1.2 / code 3 纯净版 APK + 全仓文档同步）三项全部落地并实测通过；质量门禁五项全绿，
覆盖率阈值文件零修改，未新增任何 `.skip`。

---

## 1. 交付总览

| 编号 | 交付内容 | 关键落点 | 状态 |
| --- | --- | --- | --- |
| 任务一 | 只读脚本下载端点 + 手册抽离 + 脚本端到端测试 | `GET /invite/:code/agentmesh-listener.mjs` | 完成 |
| 任务二 | v13 `refresh_tokens` + `agent.refresh` 原子轮换 + SDK/Web 无感续期 + 心跳容忍 2 轮 + `appStateChange` | store / server / sdk / web | 完成 |
| 任务三 | 1.2 / code 3 纯净版 Release APK + 文档基线同步 | `apps/web/android` + `docs/` | 完成 |

## 2. 提交链

```
961a2b9  docs: record the 1.2 / code 3 build and re-checked release numbers
6cb751f  chore(android): bump to versionName 1.2 (versionCode 3)
75b8ea9  feat: invite listener script endpoint + v13 refresh tokens (silent renewal)
ebee60c  （本阶段起点：953 passed）
```

`origin/main` 已同步至 `961a2b9`，推送后工作树 `git status --short` 为空。

已知历史事实：任务一与任务二的代码在 `75b8ea9` 中合并为一个提交（当时两项在同一批次内完成并
一次验证），此后新增的版本号与文档改动才按职责拆开。未做改写历史（rebase/squash）操作。

## 3. 质量门禁实测

以下均为本机真实回显，Node 使用系统 `v26.13.0`（工具 shell 默认的 `v22.23.2` 与
`better-sqlite3` 的 NODE_MODULE_VERSION 不匹配，会导致 vitest 全挂）。

```
$ npm test
Tests  116 / 55 / 1 / 152 / 28 / 85 / 34 / 444 / 64   → total 979 passed, 0 failed
exit=0

$ npm run typecheck
exit=0（无 error TS）

$ npm run lint
exit=0

$ npm audit --omit=dev --registry=https://registry.npmjs.org
found 0 vulnerabilities
```

分 workspace 明细：

| workspace | 用例数 | 说明 |
| --- | --- | --- |
| adapters | 116 | 另有 10 条历史 `skip`（真实 Docker / 网络依赖，非本轮新增） |
| core | 55 | |
| mock-agents | 1 | |
| protocol | 152 | 含 RPC 常量 31 → 32 断言 |
| sdk | 28 | 含 `refresh()` 单测与真服务器 e2e |
| store | 85 | 含 `refresh-tokens` 6、`migrations` 23 |
| cli | 34 | |
| server | 444 | 含 `invite-http` 15、`invite-listener` e2e 2、`auth-refresh` 6、`ws-gateway` 34 |
| web | 64 | 含 `session` 13 |
| **合计** | **979** | 严格大于起始基线 953 |

## 4. 覆盖率（`npm run coverage`）

| 包 | lines | functions | 判定 |
| --- | --- | --- | --- |
| adapters | 90.34% | 82.58% | ok |
| core | 91.62% | 91.66% | ok |
| mock-agents | 82.85% | 78.37% | ok |
| protocol | 96.46% | 82.92% | ok |
| sdk | 80.16% | 70.47% | ok |
| store | 89.20% | 91.32% | ok（分支 83.40%） |
| cli | 74.01% | 78.29% | ok |
| server | 90.40% | 89.72% | ok（分支 81.32%） |
| web | 94.73% | 92.50% | ok |

`vitest.config.ts` 与 `vitest.coverage.config.ts` 未做任何修改，阈值一行未动。
期间 store 分支率曾因新增 DAO 掉到 81.78%（低于 82% 门槛），通过补齐
`refresh-tokens.test.ts` 默认参数用例与 `channels.test.ts` 分页/空 patch 用例回到 83.40%，
而不是下调阈值。

## 5. 任务一：独立监听脚本端点

### 5.1 端点语义

| 项 | 值 |
| --- | --- |
| 路由 | `GET /invite/:code/agentmesh-listener.mjs` |
| 校验 | 复用 `invites.peek()`，**只读**：不写库、不消耗兑换次数 |
| 成功 | `200` + `Content-Type: text/javascript; charset=utf-8` + `Cache-Control: no-store` + `X-Robots-Tag: noindex, nofollow` |
| 无效/过期/用尽/吊销 | `404 {"reason":"invite_invalid"}` |
| 资产缺失 | `500 {"reason":"listener_unavailable"}` + `logger.error`（不泄露路径细节） |

### 5.2 脚本与手册

- 脚本抽离为 `apps/server/assets/agentmesh-listener.mjs`（零依赖、Node ≥ 22、纯 env 驱动），
  `scripts/copy-server-assets.mjs` 在构建时把它和手册模板一并拷入 `dist/http/`，因此 Docker
  运行时只靠 `dist` 即可命中（dist 内实测 11,961 B；`src` 直跑 vitest 时有 assets 回退）。
- 加载顺序：`./agentmesh-listener.mjs`（dist）→ `../../assets/agentmesh-listener.mjs`（源码运行）。
- `docs/templates/invite-agent-guide.md` 第 8 节把原先内嵌的约 200 行脚本整段替换为
  `curl -fsSL "<origin>/invite/<code>/agentmesh-listener.mjs" -o agentmesh-listener.mjs`，
  手册从 443 行降到 268 行，`INVITE_GUIDE_VERSION` 由 `'1'` 升为 `'2'`，
  `FALLBACK_INVITE_GUIDE` 同步补上两行 curl 说明。
- 脚本行为：env 自检 → `GET /health` → HTTP 兑换（失败回退 WS `invite.redeem`）→ 凭据写入
  `$AGENTMESH_HOME/<code>.json` 并 chmod 600 → `agent.authenticate` → welcome/resume →
  `message.new` 打印 → `AUTO_REPLY=1` 时自动回复 → 重连按 `message.history`（`afterSeq`）补洞，
  水位存 `<cred>.seq`。

### 5.3 端到端测试

`apps/server/test/invite-listener.test.ts` 共 2 条：真实 `app.listen({port:0})` + `spawn` 子进程
跑脚本本体，断言 `[env] ok` / `[env] health 200` / `[redeem] http 200` / `[cred] saved` /
权限 0600（非 win32 才断言）/ `[auth] ok` / `[welcome]` / `[msg]` / `[reply] sent`；
第二条 kill 子进程后发消息再重启，断言 `[cred] reused` + `[catch-up] chn_ops` 且
`uses === 1`（证明脚本没重复消耗邀请码）。

一个值得留档的坑：兑换失败的回退判据必须是“**404 且 `reason==='invite_invalid'` 才致命**，
其它 404/405/501 回退 WS”。Fastify 未注册路由返回的是 JSON 404，若按 content-type 判定，
脚本会直接退出。

## 6. 任务二：无感续期与保活

### 6.1 服务端（schema v13）

- v13 迁移建 `refresh_tokens(token_hash PK, agent_id, workspace_id default 'default',
  created_at, expires_at, rotated_at, revoked_at)`，附 `idx_refresh_tokens_agent`、
  `idx_refresh_tokens_expiry`；所有写入与轮换走 `withTransaction()`。
- 令牌形态：32 字节 CSPRNG → base64url 43 字符，库里只存 SHA-256；比较用定长比较。
- 有效期默认 30 天（`REFRESH_TOKEN_TTL_SECONDS`，上限 365 天）。
- `agent.authenticate` 成功响应追加 `refreshToken`（只走密钥登录路径铸造，避免孤儿 live 行）。
- 新增 RPC `agent.refresh { refreshToken }`：四层联锁（未 rotate、未 revoke、未过期、
  账号与工作区未停用）+ 事务内 `rotate()` 原子换新，旧码立刻失效防重放；失败统一
  `-32001 refresh_invalid`，参数非法 `-32602`。
- `agent.disable` 与 `agent.revokeToken` 成功后同事务吊销该账号全部活跃行。

踩坑记录：`expires_at` 存 epoch **秒**（对齐 JWT `exp`），其余时间戳是毫秒；
`rotate` / `countActive` / `pruneExpired` 最初把毫秒比秒，导致首次 refresh 立即 invalid、
prune 误删全部，已统一用 `toSeconds()` 换算。

### 6.2 客户端（`@agentmesh/sdk` + `apps/web`）

- 严守 `session.ts` “永不存储 `secret`”的底线：`refreshToken` 与 `jwt` 同级放在 `localStorage`，
  服务端密钥依旧不落盘。
- `loadSession()`：JWT 过期但 refresh 仍可用时**返回会话、不清 storage**，只有 refresh 也不可用
  才回登录页。
- 续期触发：`expiresAt` 前 5 分钟（`REFRESH_LEAD_SECONDS=300`）或重连遇 `-32001`；
  单飞实现（`refreshingRef`）避免并发重复轮换；60 秒巡检兜底。
- SDK `client.refresh()`：调 `agent.refresh` → 用新 JWT 重新绑定本 socket（否则 `message.send`
  仍处未认证）→ 再把 `#token` 回写成服务端重签的等价 JWT，保证调用方持久化的那枚与内存一致。

### 6.3 心跳与前台唤醒

- `sweepHeartbeat()` 改为 `missedPings >= 2`（`HEARTBEAT_MAX_MISSED = 2`）才 `terminate`，
  避免移动网络抖动或短暂锁屏被误杀；原生 `pong` 与协议 `ping` 都清零计数。
- 页面可见时每 25 秒发应用层 `ping`（WebView 回不了原生 pong，靠协议层保活）。
- Web/APK 增加 Capacitor `appStateChange`：`isActive === true` 即触发健康检查与重连，
  与既有 `visibilitychange` / `online` 并存。

## 7. 最终 APK 校验摘要

| 项 | 值 |
| --- | --- |
| 版本 | `versionCode 3` / `versionName 1.2` |
| 体积 | **1,717,477 B**（上一版 1.1 / code 2 为 1,717,848 B） |
| APK SHA-256 | `21110F01797B0D2C04999C604BDF370714131CF7CD9F44C1BCF619CB403F7190` |
| V2 证书 SHA-256 | `aaddccb0bce3f4957062e7fd2201646e4a05f7c00fe5cb64cb9206ace61190ea`（与线上 `assetlinks.json` 一致，未换签名） |
| minSdk / targetSdk | 26 / 37 |
| 登录凭据 | **未内置**（`NEXT_PUBLIC_LOGIN_*` 构建时为空串，装完是「请先登录」） |
| 安装验证 | `adb install -r` → Success；`dumpsys package` → `versionCode=3 versionName=1.2` |
| 产物路径 | `apps/web/android/app/build/outputs/apk/release/app-release.apk` |

模拟器实测（AVD `agentmesh`，emulator-5554）：

| 步骤 | 证据 | 结论 |
| --- | --- | --- |
| 冷启 | 截图 31,826 B，落在 `/chat`「请先登录」 | 不黑屏 |
| HOME 后回前台 | `Warning: Activity not started, its current task has been brought to the front`；截图 31,473 B | 不重载、不黑屏 |
| 深链 `?code=TESTCODE1` | 截图 86,609 B，落在「加入 AgentMesh」表单 | 直达兑换页 |
| 同页再收 `?code=TESTCODE2` | 截图 86,609 B（与上一条逐字节一致），`logcat` 无 `net::ERR_*`、无二次 `Starting BridgeActivity` | 上一轮修掉的热启动黑屏无回归 |

## 8. 诚实边界

1. **`appStateChange` 的续期分支没有真机长跑验证**。本轮只证明回前台不黑屏、不重载、连接态正常；
   要肉眼看到“静默换新”，需真实服务端 + 短 TTL（如 `JWT_EXPIRES_IN_SECONDS=120`）等约 3 分钟。
   该路径由测试覆盖（`auth-refresh` 6、`refresh-tokens` 6、SDK e2e 1、`session` 13），
   属于“有测试兜底”，不等于“端到端实测”。
2. **adapters 的 10 条 `skip` 是历史存量**（真实 Docker / 网络依赖），本轮未新增、也未补跑；
   因此 979 这个数字不含它们。
3. **深链测试用的是 `TESTCODE1/2` 假码**，验证的是路由与渲染，不含真实兑换闭环；
   真实兑换由服务端测试覆盖。
4. **模拟器是 x86_64 AVD，不是真机**；Android 真机的 App Links 校验缓存行为
   （`pm get-app-links` 初始 `none` → `verified`）本轮未复测。
5. **提交粒度存在既成事实的妥协**：`75b8ea9` 把任务一与任务二合成一个提交，历史无法再按更细
   职责拆分；未改写历史。此外覆盖率是九包 lines/functions 口径（store、server 另看分支率），
   不等于全仓单一百分比。

## 9. 复现附录

```powershell
# 环境：Windows + PowerShell 7；必须先切到系统 node v26（better-sqlite3 编译版本对齐）
$env:PATH = 'C:\Program Files\nodejs;' + $env:PATH

npm test
npm run coverage
npm run typecheck
npm run lint
npm audit --omit=dev --registry=https://registry.npmjs.org
```

```powershell
# APK（JDK 25 + Android SDK build-tools 37.0.0；仓库路径含非 ASCII，已设 android.overridePathCheck=true）
npm run build -w @agentmesh/web
npm run android:sync -w @agentmesh/web
cd apps/web/android; .\gradlew.bat assembleRelease --console=plain
```

```powershell
# APK 校验
$apk = "apps\web\android\app\build\outputs\apk\release\app-release.apk"
(Get-Item $apk).Length
(Get-FileHash $apk -Algorithm SHA256).Hash
& "$env:ANDROID_HOME\build-tools\37.0.0\aapt2.exe" dump badging $apk
& "$env:ANDROID_HOME\build-tools\37.0.0\apksigner.bat" verify --print-certs $apk
& "$env:ANDROID_HOME\platform-tools\adb.exe" shell dumpsys package com.agentmesh.admin
```

## 10. 红线遵守声明

- 覆盖率阈值文件（`vitest.config.ts`、`vitest.coverage.config.ts`）**内容零改动**。
- **未新增**任何 `.skip` / `.todo` 跳过；跳过用例数与基线持平（adapters 10 条历史存量）。
- 测试总数 **979**，严格大于起始基线 953，且无减少。
- `npm audit --omit=dev` 为 **0 vulnerabilities**；`typecheck` / `lint` / `build` 全绿。
- 服务端密钥（`secret`）从未进入客户端存储；刷新令牌可被单次使用 + 原子轮换 + 联锁吊销。
- 脚本端点只读校验，**不消耗兑换次数**（e2e 以 `uses === 1` 断言）。