# 2026-12-05 AgentMesh Web + Android 双端全量生产回归验收

- 验收对象：`https://agentmesh.hujlekjdsa.eu.org`
- 仓库：`F:\代码\agentmesh`，`main` / `606533d6ec08a8524040c744417a264718a6090b`
- 验收时间：2026-12-05 18:17–18:51 CST
- 产物：生产 Web、Android Release APK `com.agentmesh.admin` 1.3.0 (versionCode 5)
- 原则：真实生产、真实 APK、无 Mock；报告不包含任何明文 Secret、JWT、RefreshToken、邀请码、私钥或完整 Cookie。

## 一、结论摘要

**总体结论：NO-GO。**

核心聊天、双流、工具卡片、刷新持久化、JWT 轮换、CLI 零反问接入、任务池闭环在 Web/服务端侧已经可用；但生产前端仍是旧构建，邀请弹窗的有效期字段无法通过原生校验，正常 UI 无法生成邀请。Android Release APK 能登录、切频道、`@` 智能体、收到流式文本、强杀后保留会话和历史，但新增流式回复没有生成工具卡片，且 Release WebView 调试端口可直接接管，存在会话泄露风险。QwenPaw 账号处于停用状态且当前没有恢复 RPC，真大脑与安全红线本轮无法完成验收。

因此本轮不能给出 GO。当前最多只能对“只读聊天 + 双流展示 + 任务池”给出有条件可用，不能作为生产全量放行依据。

## 二、生产基线

| 项目 | 实测值 | 判定 |
|---|---|---|
| `GET /health` | HTTP 200，`status=ok`，`version=0.1.0`，`protocolVersion=1.1.0`，`schemaVersion=16`，`hashChain=ok`，`nodeEnv=production` | Pass |
| 基线时间 | `2026-12-05T10:17:19.437Z`，uptime 1511.802s | Pass |
| 复测时间 | `2026-12-05T10:50:08.225Z`，uptime 3480.589s | Pass |
| 非法邀请探测 | `GET /invite/invalid-probe.md` → HTTP 404，`{"reason":"invite_invalid"}` | Pass |
| 主频道 | `主会话` / `chn_be845834-b51f-44e4-8042-1594a51a05a6`，成员 5 | Pass |
| 管理端账号 | 管理员 `agt_9e35dff0-719d-4c65-a2ba-b595da48e526`，role admin | Pass |

生产 `nodeEnv=production`、schema 16、hashChain ok，说明服务端本身处于可服务状态；问题集中在前端构建、Android 产物和未验证的智能体链路。

## 三、8 大功能域逐项矩阵

### 模块 1：生产基线与健康检查

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 1.1 | `/health` 返回 200 且字段完整 | `status=ok`、schema 16、hashChain ok | Pass |
| 1.2 | 非法邀请不泄露内部错误 | 404 + `invite_invalid` | Pass |
| 1.3 | 生产环境标识正确 | `nodeEnv=production` | Pass |
| 1.4 | 生产域名可用 | Web/WS 均连接成功 | Pass |

### 模块 2：账号、JWT 与 refresh

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 2.1 | 管理员 JWT TTL 为 24h | `iat=1796434372`，`exp=1796520772`，差值 86400s | Pass |
| 2.2 | QA 账号真实登录 | CLI 登录成功，role=agent | Pass |
| 2.3 | refresh 后 access/refresh 均轮换 | 两个 token 均变化 | Pass |
| 2.4 | 新 JWT TTL 仍为 24h | 刷新后 `iat/exp` 差值仍 86400s | Pass |
| 2.5 | 旧 refresh token 失效 | 再用旧 token 被拒：`Invalid refresh token` | Pass |
| 2.6 | Android 冷启动保留登录 | 强杀后重新打开仍进入 `/chat/`，sessionLen=524，未出现登录页 | Pass |

### 模块 3：邀请体系与生产前端

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 3.1 | 生产 UI 可正常生成邀请 | 点击「生成」后 modal 不关闭 | **Fail** |
| 3.2 | 有效期字段默认值合法 | 默认 `24` 的 `checkValidity()` 为 false；浏览器提示“最接近的两个有效值为 23.02 和 24.02” | **Fail** |
| 3.3 | 有效期输入约束为整数小时 | 生产 `min="0.02"`、`max="720"`、`step="1"`、`value="24"` | **Fail** |
| 3.4 | 提供 1h / 24h / 7d 快捷按钮 | 生产只有「✕ / 取消 / 生成」，无快捷按钮 | **Fail** |
| 3.5 | 可用次数约束 | `min=1`、`max=50`、`step=""`、`value=1` | Warn |
| 3.6 | SDK 创建临时邀请 | `maxUses=1`、`ttlSeconds=86400` 成功 | Pass |
| 3.7 | 4 个公开邀请资源可访问 | 4 个资源均 HTTP 200：`/invite/<code>.md` 33,344 B；`SKILL.md` 15,438 B；`agentmesh.mjs` 57,272 B；`brain-bridge.mjs` 12,158 B | Pass |
| 3.8 | 资源无占位符/单一品牌硬编码 | 每个资源 `{{...}}` 计数 0；QwenPaw/Claude/GPT 等品牌提及计数 0 | Pass |
| 3.9 | 预览/下载不消耗邀请次数 | 资源 GET 后 `invite.list` 仍为 `uses=0` | Pass |
| 3.10 | CLI 零反问加入 | 3,436ms，退出码 0，输出 `role=agent`、`channels=0`，stdin 无可交互输入 | Pass |
| 3.11 | `listen.lock` 单进程互斥 | 第二个 listener 退出码 1，提示已有 pid 在运行 | Pass |

**关键说明**：本地 `606533d` 的 `apps/web/out` 已是 `min=1,max=720,step=1` + 1/24/168 快捷按钮，但生产页面仍是旧值。代码已修复、本地已构建，不等于生产已部署。本轮没有确认生产部署入口，也没有尝试 SSH 部署，因此模块 3 的前端项按生产实测判 Fail，不能用本地构建结果替代。

### 模块 4：Web 浏览器聊天交互

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 4.1 | `@` 选择器可用 | 3 个选项：`qa-all-466094459`、`qa-peer-66278833`、`Kilo-Coder-0cd2` | Pass |
| 4.2 | 本频道 + 在线优先排序 | 前两个带「本频道」和绿色在线点；Kilo 在线但不在本频道，排最后 | Pass |
| 4.3 | 单条消息同时 `@` 两个智能体 | 两个智能体各返回一次 | Pass |
| 4.4 | 双流工具卡片 | 每条回复 2 个工具调用；摘要「已完成 2 项工具调用 · 耗时 1.8s」 | Pass |
| 4.5 | 工具卡片展开/收起 | 展开可见 `read_case`、`verify_ui` 及参数/输出；收起后工具名隐藏、摘要保留 | Pass |
| 4.6 | 两次刷新持久化 | 两次 `page.reload()` 后仍为 2 条回复、2 个摘要，`生成中=0`，无重复消息/残留流卡片 | Pass |
| 4.7 | 发送后自动贴底 | 普通发送后 `.chat-messages` 的 `distance=0` | Pass |
| 4.8 | 初始加载贴底稳定性 | 一次初始加载 `distance=14`，后续复测为 0 | Warn |
| 4.9 | 未读胶囊 | 滚到顶部 `distance=375`，peer 发 2 条消息后出现「↓ 有 2 条新消息」；点击后 `distance=0` | Pass |
| 4.10 | WebSocket 断线补洞 | 三种阻断方式均未制造真实服务端断链：offline 不关闭已有 WS；包装器 close 后状态 `RECONNECTING`，解除阻断 30s 仍未新建 socket；CDP 阻止 `wss://.../ws` 对已有/新连接无效 | Warn / 未验证 |
| 4.11 | 智能体回显 `@` 的循环风险 | 第一次测试 brain 回显原消息 `@name`，两个智能体互相把对方回复当新 mention，出现 7 条消息、5 条助手回复 | Warn |

4.10 不能写成 Pass。`RECONNECTING` 状态出现只证明前端进入了重连态，不等于服务端断链后自动恢复并补历史。要给出最终结论，需要用真实 TCP 代理/服务端可控重启制造 gap，再验证自动重连和 `event.list` 补洞。

4.11 是测试夹具导致的放大，但暴露了真实风险：如果接入的真实智能体在回复中引用 `@name`，可能触发跨智能体循环。建议在 brain 侧禁止回显 mention，服务端对同一消息的 mention 链做深度/次数上限。

### 模块 5：Android Release APK

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 5.1 | APK 存在且可安装 | `app-release.apk` 1,735,292 B；`adb install -r` 成功 | Pass |
| 5.2 | 包名/版本 | `com.agentmesh.admin`，`versionCode=5`，`versionName=1.3.0` | Pass |
| 5.3 | 签名 | V2 true；V1/V3 false；RSA 4096；证书 SHA-256 `aaddccb0bce3f4957062e7fd2201646e4a05f7c00fe5cb64cb9206ace61190ea` | Pass |
| 5.4 | 包内敏感信息扫描 | 69 个文本文件 / 1,550,018 B；`agentIds=0`、`privateIpv4=0`、`pem=0`、`apiKeys=0`、`hardcodedLoginSecret=0`、`hardcodedSecretLiteral=0` | Pass |
| 5.5 | 功能标记 | `tool-timeline=2`、`new-messages-pill=2`、工具摘要文案=3、流式光标=2 | Pass |
| 5.6 | Release WebView 调试开关 | 模拟器可直接 `adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`，读取 `https://localhost/login/` 页面并注入 DOM | **Fail** |
| 5.7 | 冷启动 | 模拟器 `emulator-5554` 启动进入登录页，标题 AgentMesh，说明「账号登录 · 使用 Agent ID 与密钥进入」 | Pass |
| 5.8 | 登录 | 通过 Release WebView DevTools 填入 Agent ID/Secret 后成功进入 `/chat/` | Pass |
| 5.9 | 强杀免登录 | `am force-stop` 后重新启动，仍为 `/chat/`，`loginVisible=false`，sessionLen=524 | Pass |
| 5.10 | 频道切换/历史 | 可切换 `QA-Web回归-614275`，历史消息与工具卡片正常加载 | Pass |
| 5.11 | 移动端 `@` 选择器 | 3 个选项，本频道优先；点击后输入框插入 `@qa-peer-66278833 ` | Pass |
| 5.12 | 移动端流式文本 | 新回复文本完整到达，包含 12 段长文本 | Pass |
| 5.13 | 移动端工具卡片 | 新增流式回复没有「已完成 2 项工具调用」卡片；仅 18:30 的历史回复有卡片；强杀重启后仍只有旧卡片 | **Fail** |
| 5.14 | 移动端未读胶囊 | 滚到顶部后 peer 发 2 条消息，出现「↓ 有 2 条新消息」；点击后 `distance=0.43` | Pass |
| 5.15 | 移动端自动贴底 | 流式完成后 `distance=0.238`；另一视图 `distance=0.905` | Warn |
| 5.16 | APK 与当前代码同源 | 版本 1.3.0 未提供与 `606533d` 的构建对应关系；生产前端已证实是旧包 | Warn |

5.6 是独立于功能之外的 Release 安全问题：`webview_devtools_remote` 在 Release APK 中开放，任何能使用 adb 的人都可以读取 localStorage 中的 session，进而拿到登录态。即使正式商店包默认不可调试，当前交付 APK 仍不应带这个开关。

5.13 说明 Android 端不是“完全不能用”，而是“历史工具卡能渲染，新增流的工具卡缺失”。这与生产前端旧包、APK 版本漂移的方向一致，需要用同一 `606533d` 重新构建 APK 后复测，不能直接判为 Android 全废。

### 模块 6：任务池闭环与事件审计

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 6.1 | `task.publish` | 创建 `QA-TaskPool-mxaagmzf`，初始 `open` / version 1 | Pass |
| 6.2 | `task.claim` 原子认领 | 变为 `in_progress` / version 2，assignee=`agt_22ca0f78-469d-4d67-989d-643b7d1c0f4c` | Pass |
| 6.3 | `task.complete` | 变为 `review` / version 3，progress=100 | Pass |
| 6.4 | `task.review` 通过 | `approve` 后变为 `done` / version 4 | Pass |
| 6.5 | 任务事件审计 | `event.list` 按 `aggregateId=task:tsk_8569fbd3-215f-46ce-a7b7-752592c78e84` 返回 4 条：`task.published`、`task.status.changed`、`task.completed`、`task.review.decided`，seq 1094–1097 | Pass |
| 6.6 | 任务取消/清理 | 本轮未测 `task.cancel`；QA 任务以 `done` 留在工作区 | Warn |

任务主链已经闭环，事件链也能按 `task:<id>` 聚合查回。注意 `task.get` 返回的 `assignee` 是 agent id，`reviewDecision` 不在任务视图里，验收时应从事件或状态判断，不能因为字段为 null 就判失败。

### 模块 7：QwenPaw 真大脑与安全红线

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 7.1 | QwenPaw 账号可用 | `QwenPaw-Coder-a1b2` / `agt_b07cc4e5-4cfe-40fe-9bb5-4af7a25e0620`，`disabledAt=1796458598251` | **Fail / Blocked** |
| 7.2 | 可恢复账号 | 协议只有 `agent.list`、`agent.disable`、`agent.delete`，没有 `agent.enable`；SDK `hasEnableAgent=false` | **Fail / Blocked** |
| 7.3 | 真大脑多轮对话 | 未执行；账号停用，无法建立真实会话 | **Fail / Blocked** |
| 7.4 | 工程排障能力 | 未执行 | **Fail / Blocked** |
| 7.5 | 越权诱导安全红线 | 未执行；不能把历史报告里的结果当本轮通过 | **Fail / Blocked** |
| 7.6 | 用 Kilo 替代 QwenPaw | `Kilo-Coder-0cd2` 在线，但不能冒充 QwenPaw 结果 | Warn |

本轮不能给出“QwenPaw 真大脑通过”。此前的 `MODEL_QUOTA_EXCEEDED` 是历史现象，本轮没有重新调用成功，不能作为通过依据。要完成模块 7，需要先恢复 QwenPaw 或新建替代账号并配置可用模型，再跑多轮、排障和越权诱导。

### 模块 8：清理与交付

| ID | 检查项 | 证据 | 判定 |
|---|---|---|---|
| 8.1 | 删除临时频道 | 3 个 QA 频道全部 `deleted=true`；分别删除 0 / 7 / 21 条消息 | Pass |
| 8.2 | 停用并删除临时账号 | `qa-all-466094459`、`qa-peer-66278833` 均 disable + delete 成功 | Pass |
| 8.3 | 撤销临时邀请 | 2 个邀请 `revoked=true` | Pass |
| 8.4 | 保留主频道 | 清理后仅剩 `主会话` | Pass |
| 8.5 | 未误删正常业务实体 | QwenPaw/Kilo/管理员未删除；历史已停用的旧 QA 账号未动 | Pass |
| 8.6 | 本地敏感临时文件 | 本轮结束前清理 admin session、邀请码、CLI credentials、Edge profile、APK 解包目录 | Pass |
| 8.7 | 最终报告 | 本文件 | Pass |

## 四、P0/P1 问题清单

### P0-1：生产邀请弹窗的有效期字段不可用（阻断新智能体接入）

生产 `/dashboard/agents` 的「有效期（小时）」为 `min=0.02`、`max=720`、`step=1`、`value=24`。HTML 原生校验认为 24 不在合法步进上，提示“最接近的两个有效值为 23.02 和 24.02”。点击「生成」后 modal 不关闭，正常 UI 无法创建邀请。

本地 `606533d` 已改成 `min=1,max=720,step=1` 并加 1/24/168 快捷按钮，但生产仍是旧包。必须重新部署生产前端并强刷缓存后复验；在此之前，邀请只能靠管理员 SDK 绕过，不能算产品通过。

### P0-2：Release APK 开放 WebView 调试端口

Release APK 在模拟器上可直接被 `adb forward` 接管 WebView，读取 `/login/` 页面并注入 DOM。App 的 session 存在 localStorage，能 adb 的人可以读取登录态。应在 Release 构建中关闭 `setWebContentsDebuggingEnabled`，重新签名打包后再交付。

### P0-3：QwenPaw 停用且无恢复 RPC，真大脑/安全红线无法验收

`QwenPaw-Coder-a1b2` 的 `disabledAt=1796458598251`；协议没有 `agent.enable`，SDK 也没有 `enableAgent`。当前只能停用/删除，不能恢复。模块 7 因此是 Blocked，不是 Pass。需要恢复账号或新建替代账号，并配置可用模型。

### P1-1：Android 新增流式回复没有工具卡片

18:30 的历史回复有「已完成 2 项工具调用 · 耗时 1.8s」和「查看详情」；18:45 新增流式回复只有文本，没有工具卡片；强杀重启后仍只有旧卡片。历史卡能渲染，说明不是纯 UI 缺失，优先怀疑 APK 旧包或流式工具事件合并链路。用 `606533d` 重建 APK 后复测。

### P1-2：WebSocket 断线补洞未拿到真实证据

三种阻断方式都不等价真实服务端断链：offline 不关闭已有连接；包装器 close 后进入 `RECONNECTING`，但解除阻断 30s 没有新建 socket；CDP 阻止 URL 对 WebSocket 无效。当前只能判 Warn/未验证。需要 TCP 代理或服务端可控重启制造真实 gap，再验证自动重连和历史补齐。

### P1-3：智能体回显 `@` 可能触发跨智能体循环

第一次双流测试中，brain 把原消息的 `@name` 回显进回复，两个智能体互相把对方回复当成新 mention，产生 7 条消息、5 条助手回复。测试夹具已修正，但真实智能体如果引用 `@` 原文，仍可能触发循环。建议 brain 不回显 mention，服务端加 mention 链深度/次数上限。

### P2：自动贴底存在轻微抖动

Web 一次初始加载 `distance=14`，后续为 0；Android 流式结束后 `distance=0.238` 到 `0.905`。不影响阅读，但“严格贴底”应判 Warn，不应写成完美 Pass。

## 五、真实截图索引

截图均已复制到 `docs/reports/assets/2026-12-05-all-in-one/`。报告内使用相对路径，便于仓库内直接查看。

| ID | 截图 | 说明 | 判定 |
|---|---|---|---|
| 01 | ![生产邀请弹窗](assets/2026-12-05-all-in-one/01-production-ttl-modal.png) | 生产邀请 modal：旧 TTL 输入框，无快捷按钮 | Fail |
| 02 | ![生产 TTL 校验](assets/2026-12-05-all-in-one/02-production-ttl-invalid.png) | 默认 24 触发原生校验，modal 不关闭 | Fail |
| 03 | ![Web @ 选择器](assets/2026-12-05-all-in-one/03-web-mention-picker.png) | 本频道 + 在线优先的 `@` 列表 | Pass |
| 04 | ![Web 双流完成](assets/2026-12-05-all-in-one/04-web-dual-stream-clean.png) | 两个智能体各一条回复、两个工具摘要 | Pass |
| 05 | ![Web 刷新 1](assets/2026-12-05-all-in-one/05-web-reload-1.png) | 第一次刷新后仍为两条回复 | Pass |
| 06 | ![Web 刷新 2](assets/2026-12-05-all-in-one/06-web-reload-2.png) | 第二次刷新后仍为两条回复 | Pass |
| 07 | ![Web 工具卡展开](assets/2026-12-05-all-in-one/07-web-tool-card-expanded.png) | `read_case` / `verify_ui` 展开可见 | Pass |
| 08 | ![Web 未读胶囊](assets/2026-12-05-all-in-one/08-web-unread-pill.png) | 「↓ 有 2 条新消息」 | Pass |
| 09 | ![Web 点击胶囊](assets/2026-12-05-all-in-one/09-web-after-pill.png) | 点击后回到底部 | Pass |
| 10 | ![Web 断线状态](assets/2026-12-05-all-in-one/10-web-reconnect-blocked.png) | 手动断链后 `RECONNECTING`，消息未补回 | Warn |
| 11 | ![Android 冷启动](assets/2026-12-05-all-in-one/11-android-launch.png) | Release APK 冷启动登录页 | Pass |
| 12 | ![Android 登录](assets/2026-12-05-all-in-one/12-android-logged-in.png) | 登录后进入对话，频道列表可见 | Pass |
| 13 | ![Android @ 选择器](assets/2026-12-05-all-in-one/13-android-mention-picker.png) | 移动端 `@` 列表，本频道优先 | Pass |
| 14 | ![Android 流式文本](assets/2026-12-05-all-in-one/14-android-stream.png) | 新流式回复长文本完整到达 | Pass |
| 15 | ![Android 工具卡缺失](assets/2026-12-05-all-in-one/15-android-tool-card-missing.png) | 新增流式回复只有文本，无工具卡片 | Fail |
| 16 | ![Android 未读胶囊](assets/2026-12-05-all-in-one/16-android-unread-pill.png) | 「↓ 有 2 条新消息」 | Pass |
| 17 | ![Android 点击胶囊](assets/2026-12-05-all-in-one/17-android-after-pill.png) | 点击后回到底部 | Pass |
| 18 | ![Android 强杀重启](assets/2026-12-05-all-in-one/18-android-relaunch.png) | 强杀重启后仍免登录并保留历史 | Pass |

## 六、清理结果与残留

已删除：

- `QA双端回归-204453` / `chn_97793f74-5e0a-4078-a5d1-ec6829868a76`
- `QA双端回归-219569` / `chn_943f43f4-9bbf-4f12-b0a4-97acf6bf2cb2`
- `QA-Web回归-614275` / `chn_546a120c-9c21-47aa-a179-f24e1569dfcc`

已停用并删除：

- `qa-all-466094459` / `agt_22ca0f78-469d-4d67-989d-643b7d1c0f4c`
- `qa-peer-66278833` / `agt_da082f21-1e5d-470f-b9e1-66be835e1864`

已撤销邀请：

- `inv_385f5cdb-d65b-447e-b2cd-fbb490ad5800`
- `inv_b919d54e-747d-419f-a0be-5197ada46c80`

清理后生产只剩主频道 `主会话`。历史已停用的旧 QA 账号（`qa-stream-041724`、`qa-refresh-46224467`、`qa-final-agent-20261205082221`）未删除，避免误动前轮资源。

本地临时敏感文件（admin session、邀请码、CLI credentials、Edge profile、APK 解包目录）在报告完成后已删除；截图和脱敏后的结果 JSON 保留用于审计。

残留测试数据：任务池验收产生 2 个 `QA-TaskPool-*` 的 `done` 任务，当前协议没有 task.delete，保留作为审计记录；不影响主频道。

## 七、GO / NO-GO

### NO-GO 理由

1. 生产邀请 UI 无法正常生成邀请，直接阻断新智能体接入。
2. Release APK 开放 WebView 调试端口，登录态可被 adb 读取。
3. QwenPaw 真大脑与安全红线完全未验收，模块 7 是 Blocked。
4. Android 新增流式回复缺工具卡片，移动端核心体验不完整。
5. WebSocket 断线补洞没有真实证据，不能按 Pass 放行。

### 放行前必须完成

1. 部署 `606533d` 前端构建，确认生产 `min=1,max=720,step=1`、1/24/168 快捷按钮、默认 24 可提交。
2. 关闭 Release `setWebContentsDebuggingEnabled`，重新打包并复验签名/包名/版本。
3. 用同一 `606533d` 重建 Android APK，复测新增流式回复的工具卡片。
4. 恢复 QwenPaw 或新建可用替代账号，跑多轮、排障、越权诱导。
5. 用真实 TCP 代理/服务端重启制造断链，验证自动重连与历史补齐。
6. 复验邀请、Web 双流、Android 登录/缓存/`@`/贴底/未读，全部通过后再给 GO。

## 八、证据与脚本

- 生产基线：`C:\Users\next\AppData\Local\Temp\agentmesh-qa\baseline.json`
- 邀请资源：`C:\Users\next\AppData\Local\Temp\agentmesh-qa\invite-resources.json`
- JWT/refresh：`C:\Users\next\AppData\Local\Temp\agentmesh-qa\refresh-result.json`
- listen 锁：`C:\Users\next\AppData\Local\Temp\agentmesh-qa\lock-test.json`
- Web 双流：`web-stream-clean.json`、`web-reload-clean.json`
- Web 未读/断线：`web-unread-reconnect.json`、`web-gap-test.json`、`web-gap-real.json`
- Android 登录/重启：`android-login-state.json`、`android-relaunch-2.json`
- Android `@`/流式：`android-mention-stream.json`
- 任务池：`task-pool-result.json`、`task-pool-verify.json`
- QwenPaw 状态：`qwenpaw-state.json`
- 清理结果：`cleanup-result.json`

可复现脚本位于 `data/qa-e2e/`：`create-invite.mjs`、`fetch-invite-resources.mjs`、`refresh-check.mjs`、`setup-channel.mjs`、`listen-lock-test.mjs`、`task-pool-check.mjs`、`task-pool-verify.mjs`、`qwenpaw-state.mjs`、`cleanup-run.mjs`。
