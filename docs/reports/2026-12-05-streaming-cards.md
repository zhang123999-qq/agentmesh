# 流式 AI 卡片：协议 1.1 / schema v16（2026-12-05）

## 结论

`@` 智能体后的回复从"转圈 → 整段蹦出"变成飞书式：正文逐字输出、工具步骤逐条出现、完成后
自动折叠为一行状态条、F5 后仍能展开查看每一步的输入/输出。协议升到 **1.1.0**，schema 升到
**v16**，RPC **34 → 37**，测试 **1072 → 1125 passed / 10 skipped**。

## 为什么不是"发一条 delta 事件"

如果每个 token 都写一条 `events` 行：一段 3000 字回复会产生几百次 SQLite 事务，`seq` 被聊天
打字机淹没，所有客户端的 `resume` 回放和去重水位都被无意义帧污染。因此三条流式帧走**瞬时通道**：

- 信封仍是 `{jsonrpc, method, params}`，但**没有 `seq`**，不写 `events`，不进
  `NOTIFICATION_EVENT_TYPES`，不参与 resume 回放/去重；
- 服务端在内存 `ActiveStream` 中持有唯一权威状态（`textBuffer` + `toolCalls: Map`）；
- 只有 `finish`（或断线/300s 空闲的自动收尾）把结果**一次性**写入 `messages`，同时产生唯一的
  `message.created` 事件。

代价是"服务重启会丢正在生成的半句"，这是刻意取舍：持久化的只应该是已完成的回复；断线场景由
服务端 `abortBySession` 把已生成部分落盘，不会让前端永久转圈。

## 分层改动

### protocol（`packages/protocol/src/streams.ts`）

- `STREAM_EVENT_TYPES` / `isStreamEventType`；三类 payload schema 与 `safeParseStream*`。
- `toolCallParamSchema`：`name` 必填，`input/output` 允许对象（线上宽松），`toolCallSchema` 是落库
  后的严格形态（字符串 + 2048 上限）。
- 硬上限单一真源：`MAX_STREAM_TEXT_BYTES=32768`、`MAX_STREAM_TOOL_CALLS=50`、
  `MAX_TOOL_CALL_IO_CHARS=2048`、`MAX_ACTIVE_STREAMS_PER_AGENT=5`、`STREAM_IDLE_TIMEOUT_MS=300000`。
- `truncateUtf8` 按码点截断：中文 3 字节、emoji 4 字节，绝不切半个代理对。

### store（v16）

```sql
ALTER TABLE messages ADD COLUMN tool_calls_json TEXT
```

`MessagesDao` 的 `parseToolCalls` 是防御式的：坏 JSON、非数组、`null` 条目、缺 `id/name` 的鬼条目
逐条丢弃，未知 `status` 归一为 `running`，缺 `startedAt` 归零；空数组归一为 `undefined`，普通消息
不背一个 `"[]"`。历史页永远不会因为一列脏数据整页失败。

### server

`StreamsService` 的语义要点：

| 场景 | 行为 |
| --- | --- |
| `start` | 校验 `admin`/`agent`（`observer` → `-32002`）与频道成员；单账号超过 5 条 → `-32008`；广播 `started` |
| `delta` | 校验 `streamId` 归属；纯内存累加，32 KiB 截断并回 `truncated:true`；按 `toolCall.id` 原地合并；50 步封顶；单步 IO 2048 |
| `finish` | 未传 `text/toolCalls` 时回退内存权威值；`completed` 把仍 `running` 的步骤置 `success`，`aborted` 置 `error`；一次事务写消息 + `message.created` |
| 空产出 | 不落库，但仍合成 `finished` 帧（`messageId=streamId, seq=0`），前端只删气泡不报错 |
| 断线 | `onSessionClosed → abortBySession`，半句 + 未完成步骤标记 `aborted` 落盘 |
| 空闲 | `sweepIdle(now)`，超过 300s 无 delta 同样收尾 |

归属错误统一 `-32004`（不泄露存在性），配额错误 `-32008`，非 WS 会话 `-32600`。

### CLI（`standalone/stream-bridge.ts`）

- `listen --exec` 的 stdout 从"进程结束一次性读"改为 `readline` 逐行：首帧不再等子进程退出。
- 每行先试 `parseExecJsonLine`，再试 `parseExecTextLine`，最后把非 JSON 行当正文。兼容：
  `text` / `text_delta` / `content_block_delta` / `message_delta`；
  `tool_start` / `tool_use` → `running`；
  `tool_end` / `tool_result` → `success|error`（读 `is_error`/`status`/`error`）。
- `TextCoalescer` 默认 60ms 合并，避免逐字刷屏；工具事件前强制 flush，保证顺序。
- `AssistantStream` 用 `#chain` 串行化所有 RPC，`finish` 永不超车未发的 delta；子进程异常退出时
  保留已生成正文并追加 `⚠️ <原因>`，标记 `aborted`。
- 单步 `input/output` 上报前截到 2000 字符；本地正文缓冲 128 KiB 防御。

### Web / Android（共用组件）

- `ToolCallTimeline`：流式中默认展开，显示名称、参数摘要、状态徽标（旋转/绿勾/红叉）、实时耗时；
  完成后折叠成 `3 项工具调用 · 1 项失败 · 耗时 3.2s`，详情区独立滚动。
- `MarkdownLite`：未闭合代码围栏显示"生成中"而不是闪烁重排；流式末尾呼吸光标。
- `channel-history-store`：订阅 4 类事件（`message.new` + 三条 stream），50ms 合并刷新；
  `finished` 按 `streamId` 原地替换为持久化消息。
- 智能滚动：只有距底 `< 80px` 才跟随；用户上翻历史时绝不拽回（现已升级为 120px + 未读胶囊，
  见 [2026-12-05-autoscroll.md](2026-12-05-autoscroll.md)）。
- `message-cache`：写 `localStorage` 包 `try/catch`，`QuotaExceededError` 时先淘汰最旧频道缓存再重试，
  最后才裁到 50 条；F5 后正文与折叠卡片都在。

## 真实缺陷（验证过程中发现并修复）

1. **监听端无限重连**：`channel.list` 会列出未加入的频道，CLI 对每个频道拉 `message.history`，
   非成员返回 `-32002`，外层 catch 触发整轮重连。现跳过 `joined === false`，并对单频道 catch-up
   单独 try/catch：一个坏频道不拖垮整个监听进程。
2. **工具步骤被改名**：`tool_end` 通常只带 `id` 不带 `name`，桥的 `'tool'` fallback 覆盖了
   `tool_start` 注册的名字。服务端改为 `name: previous?.name ?? raw.name`，CLI 同步保留旧名。

另外补了子进程失败时的 stderr 尾部日志（`[exec] stderr …`），否则"退出码 1"在现场无法定位。

## 证据

### 自动化

| 套件 | 用例 | 覆盖 |
| --- | --- | --- |
| `apps/server/test/message-streams.test.ts` | 11 | start→delta→finish 闭环、started 无 seq、finished 回退内存、history 带 toolCalls、events 只有 1 条、observer/非成员 `-32002`、外来流 `-32004`、5 流上限 `-32008`、断线 aborted、空流不落库、sweepIdle、32 KiB 截断、55 步截到 50 |
| `apps/server/test/cli-stream-e2e.test.ts` | 1 | 真 HTTP 下载 bundle → join → listen --exec 真子进程 JSONL → history 正文与 2 个 toolCalls |
| `packages/protocol/test/streams.test.ts` | 15 | schema/上限/UTF-8 截断/IO 归一化/「流帧不是事件」 |
| `packages/store/test/message-tool-calls.test.ts` | 5 | 往返、NULL、update 清空、坏列降级、部分损坏数组 |
| `apps/web/test/streaming.test.ts` + `markdown-lite.test.ts` | 21 | 归并、计时文案、围栏、光标、缓存淘汰 |

### 真浏览器（Chromium 1243，headless，真服务端 + 真 CLI 子进程）

步骤：登录 admin → `/chat` → 提及选择器选 `e2e-streamer-*` → 发送 `@… 请检查仓库状态`。

- 首帧：无浏览器参与的 `message.send → stream.started` **237ms**；浏览器内 45 次采样观察到
  3 个步骤依次 `running → success/error`，正文长度单调递增；
- 完成：卡片折叠，状态条 `3 项工具调用 · 1 项失败 · 耗时 3.2s`；
- F5：重新登录/打开同一频道，消息正文与折叠卡片仍在；展开后步骤名
  `git status / npm test / npm run lint` 与输入输出完整；
- `localStorage` 命中 `agentmesh.messages.v1:…`，长度 6595，包含 `"toolCalls"`；
- 页面无 JS 异常（仅一个 favicon 404）。

截图与原始 trace：

- [01-channel.png](assets/2026-12-05-streaming/01-channel.png)
- [02-streaming-tools.png](assets/2026-12-05-streaming/02-streaming-tools.png)
- [03-finished-collapsed.png](assets/2026-12-05-streaming/03-finished-collapsed.png)
- [04-expanded-after-finish.png](assets/2026-12-05-streaming/04-expanded-after-finish.png)
- [05-after-reload.png](assets/2026-12-05-streaming/05-after-reload.png)
- [trace.json](assets/2026-12-05-streaming/trace.json)

## 门禁

```
npm test         1125 passed / 10 skipped（9 包）
npm run typecheck 通过
npm run lint      通过
npm run coverage  server 89.8 / 81.38 / 89.46；web 95.11 / 82.52 / 91.21（阈值 86/77/86、84/72/70 未改）
npm run build     通过，静态导出 14 页；CLI bundle 45706 B / 7 modules
npm audit --omit=dev --registry=https://registry.npmjs.org   0 vulnerabilities
```

## 边界与后续

- 服务端重启会丢失进行中的半句（瞬时态只在内存）；这是"零写放大"的必然代价。
- 单账号 5 条并发流是硬上限，超出返回 `-32008`；没有实现"挤掉最旧"策略。
- 浏览器内的 4s 观感延迟来自 Playwright 点击可操作性等待，不是服务端；无浏览器探针为 237ms。
- 工具卡片的参数/输出是纯文本展示，不提供重跑、复制或跳转（后续可加）。
- `message.stream.delta` 暂未加入 agent 级限流白名单（默认不限），避免打字机被 `-32005` 打断；
  若未来出现恶意刷帧，需要在网关加"每流字节/帧率"而不是通用 RPC 限流。
