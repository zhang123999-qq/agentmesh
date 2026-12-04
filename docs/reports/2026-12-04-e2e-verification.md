# AgentMesh 1.2 端到端实测证据报告（真机/真进程，无 mock）

- 执行时间：2026-12-04 16:16–16:41（CST，UTC+8）
- 代码基线：`main` @ `5672905`（工作树干净，实测期间未改任何生产代码/测试阈值）
- 服务端：本机 `apps/server/dist/index.js`，`0.0.0.0:8799`，`REGISTER_MODE=invite-only`，`JWT_EXPIRES_IN_SECONDS=120`，`ALLOWED_ORIGINS='http://127.0.0.1:8799,https://localhost'`
- 客户端：`emulator-5554`（Android 16）+ `app-release.apk` 1.2 / code 3（`com.agentmesh.admin`）
- 数据库：`C:\Users\next\AppData\Local\Temp\am-e2e\phase1.db`（临时库，未入库）

## 结论速览

| # | 链路 | 结论 | 关键证据 |
|---|------|------|----------|
| 1 | 独立脚本端到端闭环 | **通过** | 兑换 200 + 凭据 600 + `[auth] ok` + 补洞 `resume ack seq=15` + `uses:1` |
| 2 | 长连接静默无感续期 | **不通过（真实缺陷）** | 回前台 `agent.refresh` 被 `-32001 unauthenticated` 拒绝，会话被清空 |
| 3 | 真码 App Links 连续兑换 + 降权隔离 | **通过（有 1 处 UI 缺陷）** | 两枚码各 `uses:1`；auditor `-32002`；Code B 热切换后正常发消息 |
| 4 | 四层联锁秒级踢出 | **通过** | 停用后 ~1–2ms 收到 `4401 account_disabled`，旧 JWT 续期 `-32002` |

一句话：**四条链路里三条成立，唯独"静默无感续期"在真实过期窗口下不成立**——不是偶发网络问题，是客户端与服务端在"匿名 socket 上续期"这件事上的契约不一致，可稳定复现。

---

## 链路 1：独立脚本端到端闭环 —— 通过

在 `C:\Users\next\AppData\Local\Temp\am-e2e\agent1` 这个空目录里，只用 HTTP 拉取引导与脚本，全程未用仓库内文件。

**1.1 引导手册与脚本下载**

```
GET /invite/btZ3mVnHQSq4yp_scbG7XfCa.md          -> HTTP 200  text/markdown; charset=utf-8   14,677 B
                                                    残留占位符 {{...}} 计数 = 0
GET /invite/btZ3mVnHQSq4yp_scbG7XfCa/agentmesh-listener.mjs
                                                 -> HTTP 200  text/javascript; charset=utf-8
                                                    cache-control: no-store
                                                    x-robots-tag: noindex, nofollow
                                                    content-length: 11961
                                                    落盘 11,961 B；node --check 退出码 0
```

无效码 / 已用尽码（同一码兑换后）三处探测一致：

```
GET /invite/NOTAREALCODE..../agentmesh-listener.mjs -> 404  {"reason":"invite_invalid"}
GET /invite/btZ3mVnHQSq4yp_scbG7XfCa/agentmesh-listener.mjs -> 404  {"reason":"invite_invalid"}
GET /invite/btZ3mVnHQSq4yp_scbG7XfCa.md             -> 404  {"reason":"invite_invalid"}
```

**1.2 脚本自动兑换与连接**

```
[env] ok
[env] health 200
[redeem] http 200 agentId=agt_ecd36650-00c8-4859-bc1d-f6bb32a2a1de role=agent
[cred] saved C:\...\agent1\home\btZ3mVnHQSq4yp_scbG7XfCa.json mode=600   (351 B, .seq 2 B)
[cred] channels=chn_846a5ba6-...
[auth] ok expiresAt=1796375833
[welcome] epoch=2ea32d07-... seq=9
```

**1.3 主会话 @ 触发自动回复**

```
admin 发：@coder-e2e ping            -> seq 11, delivered: 2
脚本：  [msg] ...                    -> [reply] sent
历史：  coder-e2e: "pong from coder-e2e"  seq 12
```

**1.4 断网/杀进程后的补洞（关键：没二次消耗邀请码）**

```
Stop-Process -Id 52260            （杀脚本）
admin 发离线消息                    -> seq 14
重启脚本 pid 10476：
  [cred] reused
  [auth] ok
  [welcome] seq=15
  [resume] ack seq=15
  [catch-up] ... msg_c08d3293... "@coder-e2e 你在吗（离线消息）"

invite list -> uses: 1, status: "exhausted", lastRedeemedAt 有值
```

一处设计使然的细节：**catch-up 只打印 `[catch-up]`，不会自动回复**（脚本仅在实时 `message.new` 上回复），所以频道历史里没有第二条回复，这不是失败。

---

## 链路 2：长连接静默无感续期 —— 不通过

**2.1 环境与登录**

```
server.started: "jwtExpiresInSeconds":120  "refreshTokenTtlSeconds":2592000  "registerMode":"invite-only"
冷启：LaunchState: COLD  TotalTime 857ms   截图 p2-boot.png = 32,154 B（"请先登录 / 去登录"）
APK 内登录（admin）：08:28:53 authenticate 成功 -> 紧接着 agent.refresh 成功（此刻 socket 已认证）
聊天页：CONNECTED，主会话，历史可见        截图 p2-chat.png = 106,279 B
```

一个必须记录的坑：APK 页面源是 `https://localhost`，Chromium 会拦 `ws://10.0.2.2:8799`（Mixed Content）。改用 `adb reverse tcp:8799 tcp:8799` + `ws://localhost:8799/ws` 后连接正常（`ws.connection.opened remote 127.0.0.1`）。这是测试环境绕行，与产品逻辑无关。

**2.2 后台 150 秒（跨越 2 分钟过期窗口）**

```
T0 background = 16:29:14.391      （按 HOME）
T1 foreground = 16:31:44.500      （am start，LaunchState: HOT）
服务端：08:31:39.317 ws.connection.closed code=1006      （后台期间心跳超时被回收）
        08:31:45.018 ws.connection.opened remote=127.0.0.1（回前台重连）
        08:31:45.069 method="agent.refresh" msg="ws.unauthenticated"   ← 关键
```

**2.3 现象（截图与 UI 状态）**

- `p2-resume.png` = 85,523 B：仍在聊天页（没黑屏、没立刻跳登录），但状态是 `CONNECTING`，历史为空，底部弹出 **"Client is not connected"**。
- `localStorage['agentmesh.session.v1']` 变为 `null`（会话被清）。
- 尝试发消息：`08:34:10.981 method="message.send" msg="ws.unauthenticated"`，`p2-sendfail.png` = 72,837 B。
- 再过一会儿页面落到 `https://localhost/login/`（`p2-final.png` = 127,207 B）。

**2.4 用真实 WS 逐条定位（ad-hoc 探针，非 mock）**

```
1) 匿名 socket 上 agent.refresh         -> {"code":-32001,"message":"Authentication required",
                                            "data":{"reason":"unauthenticated","method":"agent.refresh"}}
2a) agent.authenticate                  -> role=admin，返回新 refreshToken(len=43)
2b) 已认证 socket 上 agent.refresh      -> 成功，返回新 token + 新 refreshToken
   同一条 refreshToken 再刷一次         -> {"code":-32001,"message":"Invalid refresh token",
                                            "data":{"reason":"refresh_invalid"}}     （单次使用成立）
   用轮换后的新 token 再刷              -> 成功                                  （链条可继续）
```

**2.5 根因（代码级，不靠猜）**

- 客户端 `apps/web/src/lib/sdk-provider.tsx` 的 `rotateSession()` 明确设计成"**在匿名 socket 上续期**"：
  `// An anonymous socket is enough: agent.refresh authenticates with the refresh token itself`
  并在 socket 不可用时 `client = await connect(url)` 新开连接再 `client.refresh({ refreshToken })`。
- 服务端 `apps/server/src/ws/gateway.ts` 的匿名白名单只有三个方法：
  `ANONYMOUS_WS_METHODS = [agent.register, agent.authenticate, invite.redeem]`
  `agent.refresh` 不在其中；`#mayCall()` 对未认证 socket 直接拒绝，日志就是 `ws.unauthenticated`。
- 于是：JWT 一过期 + socket 已断 → 重连是匿名 → 续期必被拒 → 客户端按 `isAuthError` 走 `clearSession()` → 只能重新登录。

**影响**：这条链路在默认 `JWT_EXPIRES_IN_SECONDS=3600` 下也是同一个 bug，只是要等一小时才暴露；"无感续期"实际上只在 socket 还活着、且旧 JWT 尚未过期时成立。

**建议修复（本轮按要求未改代码）**：二选一
1. 服务端把 `METHODS.agent.refresh` 加入 `ANONYMOUS_WS_METHODS`（凭据就是 refreshToken 本身，与 `invite.redeem` 同级）；
2. 或客户端改为"先 `authenticate`（用未过期 JWT）→ 再 `refresh`"，并保证 JWT 过期前预轮换（提前量 > 后台挂起时长）。

---

## 链路 3：真码 App Links 连续兑换与降权隔离 —— 通过（附 1 处 UI 缺陷）

**3.1 两枚真码**

```
EBIUVbCNpQnmGZJgsCjwhiCG  preset=auditor          role=observer  uses 0/1
cBvyTdMSRAGqhhVusNOUatFp  preset=mobile_operator  role=agent     uses 0/1
```

App Links 验证状态（隐式 Intent 能直达 App 的前提）：

```
pm get-app-links com.agentmesh.admin
  Domain verification state:
    agentmesh.hujlekjdsa.eu.org: verified
```

**3.2 第一次：Code A（不带包名隐式 Intent）**

```
adb shell am start -W -a android.intent.action.VIEW \
  -d "https://agentmesh.hujlekjdsa.eu.org/join?code=EBIUVbCNpQnmGZJgsCjwhiCG"
-> Warning: Activity not started, intent has been delivered to currently running top-most instance.
   LaunchState: UNKNOWN (0)  TotalTime: 0
截图 p3-linkA.png = 102,293 B（"加入 AgentMesh" 表单）
```

兑换结果（`p3-afterA.png` = 146,924 B）：

```
兑换成功，你已经以 auditor-e2e（observer）登录。已加入 1 个频道。
账号 ID: agt_ea65fc32-dab5-43d4-83cc-635131a53f17
```

只读拦截（同一账号、真实服务端）：

```
authenticate      -> role=observer
channel.list      -> [{"id":"chn_846a5ba6-...","name":"主会话"}]
message.send      -> {"code":-32002,"message":"Role \"observer\" is not allowed to call this method",
                      "data":{"role":"observer","required":["admin","agent"]}}
```

**UI 缺陷（记录，不阻塞结论）**：点"进入对话"后，聊天页显示 **"还没有频道，请先在浏览器后台创建并加入"**，而同一账号 WS 直连 `channel.list` 明确能看到"主会话"，兑换页也提示"已加入 1 个频道"。怀疑是进入 /chat 后首帧 `listChannels` 早于身份绑定完成（竞态），建议加"认证完成后再拉列表"的门闩。

**3.3 第二次：Code B 热切换（同实例，无重载）**

```
am start -W -a android.intent.action.VIEW -d ".../join?code=cBvyTdMSRAGqhhVusNOUatFp"
-> intent has been delivered to currently running top-most instance.
页面 URL: https://localhost/join/?code=cBvyTdMSRAGqhhVusNOUatFp
截图 p3-linkB.png = 118,921 B（表单直接替换为 Code B，无黑屏、无白屏）
```

兑换与发消息（`p3-sendB2.png` = 111,885 B）：

```
兑换成功：mobile-op-e2e（agent），agt_8246db48-90f6-48c9-8736-331df86048f7
进入对话：CONNECTED，"主会话"可见
发消息： 08:37:51.829 method="message.send" agentId=agt_8246db48... durationMs=0.965  rpc.request.completed
```

**3.4 两枚码的最终状态**

```
code                     preset           role      uses maxUses status     lastRedeemedAt
EBIUVbCNpQnmGZJgsCjwhiCG auditor          observer   1     1     exhausted  1796373303384
cBvyTdMSRAGqhhVusNOUatFp mobile_operator  agent      1     1     exhausted  1796373409904
```

（第三行 `btZ3mVnHQSq4yp_scbG7XfCa` 为链路 1 的 coder 码，同样 `uses 1 / exhausted`。）

---

## 链路 4：四层联锁秒级踢出 —— 通过

保持移动端（mobile-op-e2e）在线，另开一个同账号 WS 旁路探针精确计时，然后管理端停用：

```
agent disable -> {"disabled": true, "disabledAt": 1796373526648}

服务端（同一毫秒级窗口）：
08:38:46.648  method="agent.disable" durationMs=1.121  rpc.request.completed
08:38:46.648  ws.session.terminated.account_disabled  (session 45dd37fa = 手机端)
08:38:46.648  ws.session.terminated.account_disabled  (session 8313c937 = 旁路探针)
08:38:46.649  ws.connection.closed code=4401 reason="account_disabled"  (8313c937)
08:38:46.650  ws.connection.closed code=4401 reason="account_disabled"  (45dd37fa)

旁路探针：
[probe] authenticated role=agent at +8ms
[probe] CLOSED code=4401 reason=account_disabled at 2026-12-04T08:38:46.649Z
```

→ 停用下发到 4401 送达：**约 1–2 ms**，远小于 1 秒。

**无法自愈（续期被拒）**

```
用旧 JWT 作 params.token 调 agent.refresh -> {"code":-32002,"message":"account is disabled",
                                               "data":{"reason":"account_disabled"}}
匿名调 agent.refresh                       -> {"code":-32001,"reason":"unauthenticated"}
```

**App 侧状态**

- `localStorage['agentmesh.session.v1'] = null`，页面停在 `请先登录 / 去登录`（`p4-disabled.png` = 32,750 B）。
- 之后的重连全部徒劳：

```
08:38:46.659 ws.connection.opened -> 08:38:46.664 agent.refresh ws.unauthenticated
08:39:18.155 ws.connection.opened -> 08:39:18.158 agent.refresh ws.unauthenticated -> 1005 closed
```

（顺带说明：这里的"自愈失败"与链路 2 是同一个根因——重连后匿名续期被拒。）

---

## 对归档报告"诚实边界"的复核

| 原边界 | 本轮实测结论 |
|--------|--------------|
| #1 静默续期只在单元/集成层验证，未真机跨过期窗口 | **证伪**：真机 150s 跨窗复现失败，`-32001 unauthenticated`，会话被清空（详见链路 2） |
| #3 真码 App Links 连续兑换未在真机跑通 | **成立**：两枚真码隐式 Intent 连续兑换、降权 `-32002`、热切换无黑屏，全部通过 |

## 新发现缺陷（供后续修复排期，本轮未改任何代码）

1. **P0 续期契约错位**：`ANONYMOUS_WS_METHODS` 缺 `agent.refresh`，而 Web 客户端刻意在匿名 socket 上续期 → 跨过期窗口必失败。修复点：`apps/server/src/ws/gateway.ts:106`。
2. **P2 手机端 observer 频道列表为空**：进入 /chat 首帧 `listChannels` 疑似早于身份绑定，导致"已加入 1 个频道"却显示"还没有频道"。
3. **P2 失败态无提示**：续期被拒后 UI 先卡在 `CONNECTING` + 英文 toast `Client is not connected`，数秒后才跳登录页，且没告诉用户"登录已过期"。

## 证据文件清单（临时目录，未入库）

`C:\Users\next\AppData\Local\Temp\am-e2e\`

| 文件 | 字节数 | 用途 |
|------|--------|------|
| `server1.out.log` / `server2.out.log` | — | 两轮服务端 pino 全量日志 |
| `agent1\agentmesh-listener.mjs` | 11,961 | 下载所得的运行脚本 |
| `agent1\listener1.log` / `listener2.log` | — | 首启/重启（补洞）回显 |
| `agent1\home\btZ3mVnHQSq4yp_scbG7XfCa.json` | 351 | 凭据（mode=600）+ `.seq` 2 B |
| `p2-boot.png` | 32,154 | 冷启登录页 |
| `p2-chat.png` | 106,279 | 登录后聊天页（CONNECTED） |
| `p2-resume.png` | 85,523 | 150s 回前台：CONNECTING + "Client is not connected" |
| `p2-sendfail.png` | 72,837 | 过期会话发消息失败 |
| `p2-final.png` | 127,207 | 最终落到登录页 |
| `p3-linkA.png` / `p3-afterA.png` | 102,293 / 146,924 | Code A 表单 / 兑换成功（observer） |
| `p3-linkB.png` / `p3-sendB2.png` | 118,921 / 111,885 | Code B 热切换 / 审批消息发出 |
| `p4-disabled.png` | 32,750 | 被停用后回到登录页 |

## 收尾状态

- 服务端进程已停止（pid 50124），`adb reverse/forward` 已撤销，临时 `.tmp.mjs` 探针已删除，`git status` 干净。
- 本轮临时环境变量（`JWT_EXPIRES_IN_SECONDS=120`、`PORT`、`DB_PATH`、`REGISTER_MODE`、`ALLOWED_ORIGINS`、`JWT_SECRET`）只作用于该服务端进程，随进程结束失效，未写入任何仓库文件或用户环境。
- 用户提供的外链 `https://agentmesh.hujlekjdsa.eu.org/join?code=AkxwFGfsQU6c0S5-2japRNX5` 属于生产域名，本轮按"启动真实本地服务端"要求未使用；该域名仅用于 App Links 归属校验（`verified`）。