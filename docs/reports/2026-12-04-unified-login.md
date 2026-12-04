# 双端统一登录（1.2.1）真机复测报告

- 执行时间：2026-12-04 18:04–18:24（CST，UTC+8）
- 代码基线：`main` @ `476402f` + 本轮工作树改动（提交见文末）
- 服务端：`apps/server/dist/index.js`，`0.0.0.0:8799`，`REGISTER_MODE=invite-only`，
  `JWT_EXPIRES_IN_SECONDS=120`，`JWT_SECRET=e2e-third-secret-…`，
  `ALLOWED_ORIGINS='http://127.0.0.1:8799,http://127.0.0.1:8080,http://localhost:8080,https://localhost'`
- 静态托管：`node scripts/serve-static.mjs apps/web/out --port 8080`（与 APK 同源的 `out/` 产物）
- 浏览器：无头 Edge（`--headless=new --remote-debugging-port=9333`）
- 客户端：`emulator-5554`（Android 16）+ `app-release.apk` **versionCode 4 / versionName 1.2.1**
  （1,721,633 B，SHA-256 `A94537F9…5F4A1741`，签名 `F:\Android\keys\agentmesh-release.jks`）
- 数据库：`C:\Users\next\AppData\Local\Temp\am-e2e\phase1.db`（临时库，v14，未入库）

## 结论速览

| # | 链路 | 结论 | 一句话证据 |
|---|------|------|------------|
| 1 | 浏览器 + APK 同号直登、双向同步 | **通过** | 双端各自 `Agent ID + Secret` 登录，`18:18:13` 浏览器发、APK 立刻收到；`18:18:26` APK 回信、浏览器 10 行里立现 |
| 2 | APK 后台 150 秒跨过期窗口续期 | **通过** | 退后台 150 s 后回前台：新 socket 上 `agent.refresh` 以 `agentId:null`（匿名）成功，随后 `agent.authenticate` 绑定，界面仍留聊天页、历史完整 |
| 3 | 后台重置密钥（他人 + 自助） | **通过** | 他人：新密钥一次性回显、吊销 2 个续期凭据、旧密钥 `-32001`；自助：吊销 73 个凭据并自动续接，APK 退回 `/login` 并提示「登录已过期，请重新登录」，新密钥即登可用 |
| 4 | 工程红线（测试/覆盖率/审计/零硬编码） | **通过** | 1006 passed（>979）、`coverage` exit 0 无阈值报错、`npm audit --omit=dev` 0 漏洞、APK 资源中检索不到 admin 凭据 |

---

## 链路 1：浏览器与 APK 同号直登 + 双向同步

**1.1 登录页（双端一等公民）**

桌面 1200×900 与移动 390×844 两版渲染一致：标题、`账号 ID（Agent ID）`、`密钥（Secret）`
（右侧「显示/隐藏」+ 标签行「一键粘贴」）、`登录` 主按钮、按钮下轻链接
「持有一次性邀请码？前往兑换接入 →」、折叠的「服务器地址」。
移动版输入框 16 px 字号、按钮 44 px 高、`100dvh` 可滚动，键盘不遮按钮。

- `w2-login-desktop.png`（46,166 B）
- `w3-login-mobile.png`（40,567 B）

**1.2 APK 冷启直接落到表单（清空应用数据后）**

```
adb shell pm clear com.agentmesh.admin
adb shell am start -n com.agentmesh.admin/.MainActivity
-> WebView 地址 https://localhost/login/，表单三个输入框就位
```

- `a2-login.png`（133,545 B，标题为 `AgentMesh`，非浏览器的 `AgentMesh Admin`）

**1.3 浏览器直登（admin）**

`https://…/login/` 填 `Agent ID + Secret` 提交 → `/dashboard/`，badge `connected`。

- `w1-login.png`（45,603 B）

**1.4 双向收发（同号两处在线）**

| 时间 | 方向 | 结果 |
| --- | --- | --- |
| 18:18:13 | 浏览器 → 频道 | 浏览器 9 行；APK 侧 `rows=9`，末条正是这条 |
| 18:18:26 | APK → 频道 | APK `rows=10`；浏览器 `rows=10`，末两条分别为浏览器发送与 APK 回信 |

- `a5-apk-receive.png`（239,439 B，APK 收到浏览器消息）
- `a6-apk-sent.png`（247,169 B，APK 发出回信）
- `w4-chat-sync.png`（71,267 B，浏览器 10 行含双端消息）

---

## 链路 2：150 秒跨过期窗口续期（`JWT_EXPIRES_IN_SECONDS=120`）

操作与时间戳（本地 CST）：

```
18:18:42  adb shell input keyevent KEYCODE_HOME      # APK 退后台
18:21:12  am start -n com.agentmesh.admin/.MainActivity   # 回前台，间隔 150 s
```

服务端日志（`server7.out.log`，UTC）：

```
10:21:08.769  ws.heartbeat.timeout  missedPings=2
10:21:08.770  ws.connection.closed  1006            # 旧 socket 已在后台被系统回收
10:21:13.102  ws.connection.opened  896d8d90…       # 回前台新建 socket
10:21:13.121  agent.refresh  agentId:null  -> account.refreshed
10:21:13.167  agent.authenticate  agentId:agt_2b1e…  role:admin
```

关键点是 `agent.refresh` 那一行的上下文 `agentId` 为 **null**：续期发生在**尚未认证的匿名 socket**
上，正是上一轮 P0（`ANONYMOUS_WS_METHODS` 放行 `METHODS.agent.refresh` + per-IP 限流）要保障的契约。
续期拿到的 JWT 由同 socket 的 `agent.authenticate` 落定，界面**没有**退回 `/login`、也没有卡在
`CONNECTING`，历史 10 条完整。

- `p12-resume-1.2.1.png`（246,810 B，CONNECTED + 10 条历史）

---

## 链路 3：后台「重置密钥」（`/dashboard/agents`，仅 admin）

**3.1 他人账号（coder-e2e）**

确认弹窗逐条列出后果（旧密钥立即失效 / 旧 JWT 全部作废 / 已登录设备断开 / 新密钥只显示一次），
确认后一次性回显新密钥：

```
新密钥已生成 · coder-e2e
agt_ecd36650-00c8-4859-bc1d-f6bb32a2a1de
已吊销 2 个续期凭据
```

用新密钥直连 `agent.authenticate`：

```
OK  {"agentId":"agt_ecd36650-…","role":"agent","hasToken":true}
```

- `w5-reset-result.png`（100,709 B）

**3.2 自助重置（admin，即当前登录账号）**

弹窗多出一条自助特例说明「这是你自己的账号：当前浏览器会自动用新密钥续接，其他设备需重新登录」，
结果回显：

```
已吊销 73 个续期凭据 · 当前浏览器已用新密钥自动续接
```

- `w6-admin-reset.png`（102,813 B）

**3.3 轮换是否真的"钥匙换了"**

```
旧 secret  agent.authenticate -> ERROR -32001 invalid_credentials
新 secret  agent.authenticate -> OK role:admin, hasToken:true
```

**3.4 手机侧的行为（这正是"丢手机/换设备"的用例）**

admin 完成自助重置后冷启 APK，落在 `/login` 并显示内联黄色横幅
**「登录已过期，请重新登录」**（不是英文错误、不是空转的 CONNECTING）：

- `a7-after-reset.png`（143,176 B）

用新密钥登录 → 进 `/chat` → 发「测试3 重置密钥后 APK 用新密钥登录 18:23:07」，
浏览器（自助重置后自动续接的会话）**11 行**末条即它：

- `a8-relogin.png`（256,249 B）
- 浏览器侧读取：`{"path":"/chat/","badge":"connected","rows":11,"last":"测试3 重置密钥后 APK 用新密钥登录 18:23:07"}`

---

## 链路 4：工程红线

```
npm test                                        -> exit 0，9 suites，合计 1006 passed（> 979）
npm run coverage                                -> exit 0；日志中 "ERROR: Coverage|threshold" 命中 0 次
npm audit --omit=dev --registry=https://registry.npmjs.org -> found 0 vulnerabilities
```

逐包：adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 / cli 34 / server 450 / web 82。
本轮新增 16 例（`apps/server/test/agent-reset-secret.test.ts` 3 例、`apps/web/test/login-form.test.ts` 10 例、
store/protocol/server 既有用例增补 3 例），**零新增 `.skip`**，覆盖率阈值零修改。

零硬编码凭据：构建时清空 `AGENTMESH_ANDROID_*` 与 `NEXT_PUBLIC_LOGIN_*`，随后在
`android/app/src/main/assets/public/**/*.js` 中检索 `agt_2b1ebe12` / `XJmRFM412`，命中 0 处。

---

## 本轮顺带修掉的一个 APK 专属缺陷（诚实记录）

复测中把 APK 的 WebView 手动导航到 `/login/` 时，界面卡在「请先登录」并出现大量
`Throttling navigation to prevent the browser from hanging`。定位结论：

1. Android 壳对**无法解析的深路径**会回落成根文档（实测 `fetch('/login/')` 返回的 HTML 与
   `out/index.html` 逐字节同哈希 6100:−636692753，而 `out/login/index.html` 是 7663:1330768324）；
2. 根页 `apps/web/src/app/page.tsx` 原先无条件 `router.replace('/chat')`；
3. `/chat` 未登录又 `router.replace('/login')`；
4. 于是 `root → /chat → /login → root` 整页导航死循环，WebView 节流后停在过渡帧。

修复：根页只在 `pathname === '/'` 时才分流（`/join` 早已单独放行）。修后重建重装，
冷启稳定落在登录表单（`a2-login.png`），上面所有用例均在新包上重跑。

---

## 诚实边界

- **JWT 水位线是秒级**：`iat < token_valid_after` 才判死，重置那一秒内签发的旧 token 能活到自身 TTL
  （≤120 s）。这是"自助重置要在同一条回复里给自己补发新 token"的代价，已写入 `docs/decisions.md`。
- **自助重置与"他人重置"的提示不同源**：自助不踢线，客户端下次发现 token 失效走的是 `expired`
  分支，因此横幅是「登录已过期，请重新登录」；只有**他人重置**才会 `4401 secret_reset` 并显示
  「密钥已重置，请用新密钥重新登录」。后者由 `apps/server/test/agent-reset-secret.test.ts` 的
  真实 listening server 用例覆盖，本轮未再拿第二台设备做真人演示。
- **150 秒用例的"后台回收"依赖系统行为**：本次旧 socket 是被心跳超时清掉的（`missedPings=2`），
  真实手机厂商冻结策略更激进，回收只会更早、不会更晚；若后台期间 socket 侥幸存活，则走的是
  "同一 socket 续期"，同样不掉线。
- **`/join` 仍是邀请码入口**：本轮只把它降级为辅助链接（登录页一行轻链接、`/join` 顶部回链），
  兑换流程本身未改动。
- 证据截图与临时脚本都在 `C:\Users\next\AppData\Local\Temp\am-e2e\`（不入库）：
  `cdp.mjs` / `navlog.mjs` / `submit-watch.mjs` / `auth-probe.mjs` / `shot-edge.mjs`。

## 附：本轮改动文件

- 服务端能力：`packages/protocol/src/{methods,params,events}.ts`、
  `packages/store/src/{migrations.ts,dao/accounts.ts}`、
  `apps/server/src/{auth/token.ts,app.ts,modules/accounts.ts}`、`packages/sdk/src/client.ts`
- Web：`apps/web/src/app/login/page.tsx`、`apps/web/src/app/chat/page.tsx`、
  `apps/web/src/app/page.tsx`（本轮追加的回落保护）、`apps/web/src/app/dashboard/agents/page.tsx`、
  `apps/web/src/app/join/page.tsx`、`apps/web/src/lib/login-form.ts`
- 测试：`apps/server/test/agent-reset-secret.test.ts`、`apps/web/test/login-form.test.ts`（新增）；
  `packages/store/test/{accounts,migrations,refresh-tokens}.test.ts`、
  `packages/protocol/test/{constants,events,domain-event-payload}.test.ts`、
  `apps/server/test/{accounts,cli-maintenance}.test.ts`（增补）
- 文档：`README.md`、`docs/{status,architecture,changelog,decisions,proposal-agent-invites}.md`、
  `apps/{cli,server}/README.md`、`packages/{sdk,store}/README.md`