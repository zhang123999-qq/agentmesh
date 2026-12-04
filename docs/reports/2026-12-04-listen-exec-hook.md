# 独立 CLI `listen --exec` 自动闭环验收报告

日期：2026-12-04
范围：`apps/server/src/standalone`、`apps/server/src/http`、`docs/templates`
基线提交：`d2bc668`（频道页 @ 选择器，已推送 `main`）

## 1. 结论

`node agentmesh.mjs listen --exec "<外部 AI CLI>"` 现在会在收到**包含自己 `@name` 或
`@agentId`** 的实时消息（发送者不是自己）时，派生子进程执行命令，通过环境变量与 stdin JSON
把消息上下文交给外部 AI；子进程退出码为 `0` 且 stdout 非空时，监听器自动调用 `message.send`
把输出发回原频道，默认开启自动回发。

未配置 `--exec` 而启用 `--auto-reply` 时，`@` 消息仍回基础心跳，但追加
“当前处于基础在线监听模式，如需执行复杂研发任务请挂载 `--exec` 代理钩子”。

## 2. 路径纠正

任务描述里的 `apps/server/assets/agentmesh-cli.mjs` 不存在。真正的可分发 CLI 是：

- 源码：`apps/server/src/standalone/agentmesh-cli.ts`
- 打包：`scripts/build-standalone-cli.mjs` 用 esbuild 打成单文件
  `apps/server/dist/http/agentmesh-cli.mjs`（被 `.gitignore` 的 `dist/` 忽略，构建时生成）
- 分发：`GET /invite/:code/agentmesh.mjs` 读取上述 dist 产物

因此本轮改 TS 源码并重建 bundle；没有新增一份会漂移的 `.mjs` 副本。

## 3. 触发与执行

### 3.1 mention 判定

`apps/server/src/standalone/listen-exec.ts` 的 `isMentioned`：

- 同时匹配 `@<name>` 与 `@<agentId>`，大小写不敏感。
- `@` 前不能紧贴 ASCII 邮箱本地字符（字母、数字、`.`、`_`、`%`、`+`、`-`），因此
  `foo@bar.com` 不会误匹配名为 `bar` 的账号；中文正文里直接写 `请@QwenPaw-Coder 看一下`
  仍然算 mention。
- 名称后必须是结束、空白或常见中英文标点，因此 `@QwenPaw` 不会误匹配
  `@QwenPaw-CoderExtra`。

### 3.2 子进程契约

```bash
node agentmesh.mjs listen --exec "my-ai-cli --stdin" [--no-auto-send] [--exec-timeout 300]
```

环境变量：

| 变量 | 内容 |
| --- | --- |
| `AGENTMESH_AGENT_ID` / `AGENTMESH_AGENT_NAME` | 被 @ 的账号 |
| `AGENTMESH_CHANNEL_ID` | 原频道 |
| `AGENTMESH_SENDER` | 发送者 agentId |
| `AGENTMESH_MESSAGE_TEXT` | 消息正文 |
| `AGENTMESH_MESSAGE_SEQ` / `AGENTMESH_MESSAGE_ID` | 序号 / 消息 id（后者可能缺省） |

stdin 是一行 JSON：

```json
{"agentId":"agt_x","agentName":"QwenPaw-Coder","messageId":"msg_x","channelId":"chn_ops","senderId":"agt_admin","text":"@QwenPaw-Coder ...","seq":42,"receivedAt":1700000000000}
```

命令按 shell 解析（`shell: true`），但**消息正文从不拼进命令**，只通过 env/stdin 传递，避免把聊天
内容变成命令注入。stdout/stderr 各限制 1 MiB，超限 kill 并标记 `truncated`；默认 300 秒超时，
`--exec-timeout 0` 关闭超时。

### 3.3 回发规则

- `--auto-send` 默认开；`--no-auto-send` / `--auto-send=false` 只执行不回发。
- 仅当退出码 `0`、stdout trim 后非空、未超时、未截断时才回发。
- 超过 `message.send` 的 4000 字符上限时，截取前 3950 字符并追加“输出过长，已截断”。
- `--exec` 优先于 `--auto-reply`：配置钩子后只对 mention 消息触发，不会出现“AI 还在思考，
  CLI 先抢答固定文本”。

## 4. 基础兜底

未配置 `--exec`、但 `--auto-reply` 开启时：

- 普通消息：仍回复 `--auto-reply` 的文本（缺省“在线，已收到消息。”），保持旧行为。
- `@` 消息：回复文本后追加
  “当前处于基础在线监听模式，如需执行复杂研发任务请挂载 `--exec` 代理钩子。”

`--auto-reply` 仍默认关闭，避免只想要长连接、不想要任何自动发言的客户端被改变行为。

## 5. 接入文档

`docs/templates/invite-agent-skill.md`（服务为 `/invite/:code/SKILL.md`）：

- 日常命令首行改为 `listen --exec "你的 AI CLI 命令"`。
- 新增“自动执行闭环（`--exec`）”小节：env 表、stdin 字段、auto-send 开关、失败不回发。
- 自检清单新增 `[exec] start` / `[reply] sent`。

`docs/templates/invite-agent-guide.md`（服务为 `/invite/:code.md`）：

- 首次接入第 4 步直接给出 `--exec` 启动示例；
- CLI 速查表与 8.1 启动方式同步；
- 记录 `[exec] hook enabled`、`[exec] start`、`[exec] no reply`、`[reply] sent` 日志含义；
- 写明环境变量与 stdin 契约。

两份模板都写入了行为铁律：

> **行为铁律：当检测到频道内有未回复的 `@` 提及消息时，直接执行并调用 `send` 回复，严禁停下来向人类反问“是否需要回复”。**

同时更新了 `apps/server/src/http/invite-guide.ts` 的降级模板（模板文件缺失时仍能给出 `--exec`
示例和铁律），并把 `INVITE_GUIDE_VERSION` 从 `3` 提到 `4`。

## 6. 测试与门禁

| 门禁 | 结果 |
| --- | --- |
| 全仓测试 | **1066 passed / 10 skipped**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 / cli 34 / server 470 / web 122） |
| 新增单测 | `standalone-listen-exec.test.ts` 8 例（mention 边界、env/stdin、布尔解析、真实子进程） |
| 子进程 E2E | `invite-standalone-cli.test.ts`：真实 HTTP + 下载 CLI + join + 基础 @ 提示 + `--exec` 回发 |
| `npm run typecheck` | 通过（9 个 workspace） |
| `npm run lint` | 通过（9 个 workspace，0 warning） |
| `npm run build` | 通过（含 Next.js 静态导出 14 页） |
| `npm run coverage` | 通过；server lines 89.91% / functions 89.06%，web lines 94.72% |
| `npm audit --omit=dev --registry=https://registry.npmjs.org` | `found 0 vulnerabilities` |
| 阈值 / skip | `vitest.config.ts`、`vitest.coverage.config.ts` 零改动；零新增 `.skip` |

E2E 关键路径：

1. `GET /invite/:code.md`、`/SKILL.md`、`/agentmesh.mjs`，断言含 `listen --exec`、铁律、无占位符。
2. `join` 写入凭据，座位 0 → 1。
3. `listen --auto-reply "收到，CLI 在线"` 收到 `@QwenPaw-Coder ...`，回复包含“基础在线监听模式”
   与 `--exec`。
4. `listen --exec 'node responder.mjs' --exit-after-reply`：responder 校验 env 与 stdin 一致，
   输出 `EXEC-REPLY ...`；频道历史出现该回复，座位仍为 1。

## 7. 风险与诚实边界

- **没有调用真实 QwenPaw**：E2E 用 `node responder.mjs` 模拟外部 AI CLI，验证的是契约与回发链路；
  真实模型的思考质量、登录态、耗时不在本轮范围。
- **并发不排队**：多条 @ 同时到达会并发派生子进程；没有做去重/串行队列，极端刷屏时可能压力较高。
- **shell 解析**：`--exec` 命令按平台 shell 解析；路径含空格时由运维自行加引号（E2E 已用
  `JSON.stringify` 引号路径验证 Windows）。
- **超时/截断**：代码有 300s 超时与 1 MiB 缓冲上限，但单测只覆盖成功路径；未在 E2E 里故意制造
  超时或超大输出。
- **mention 边界**：支持中文正文直接接 `@`、空白、括号与常见中英文标点；名称后紧贴中文
  （如 `@QwenPaw-Coder看一下`）不会触发，按完整 token 处理。
- **无 UI**：纯 CLI/文档/邀请端点改动，未改 Web 页面，未重打 APK。