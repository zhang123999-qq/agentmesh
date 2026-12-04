# 频道页 `@` 在线智能体选择器与刷新历史验收报告

日期：2026-12-04
范围：`apps/web`、`packages/protocol`、`packages/sdk`、`apps/server`
基线提交：`69ecba4`（刷新丢记录修复已推送）

## 1. 结论

`/dashboard/channels` 的消息框现在键入 `@` 就会在光标上方弹出候选，支持按名称/角色/技能过滤、
`↑`/`↓` 切换、`Enter` 或点击插入 `@名称 `、`Esc` 关闭。候选来自 `agent.list`，在线集合来自新增的
`presence.list` 快照并随后由 `presence.update` 增量维护；排序为「本频道+在线 → 本频道离线 →
其他在线 → 其他」，自己的账号与 `disabledAt` 非空的账号被排除。

刷新历史沿用 `69ecba4` 的缓存 + 历史控制器，本轮在真实浏览器里与提及选择器一起重新验收：
发送提及消息后连续两次 `page.reload()`，记录均完整且只出现一次。

## 2. 为什么新增 `presence.list`

`presence.update` 只在“有人上线/下线”时广播给**当时已连接**的 socket。页面刷新后新 socket
没有历史事件，单靠订阅无法知道“先于本页连接就已在线”的智能体，绿点与在线优先排序都会失真。

因此增加只读快照 RPC：

- 协议：`METHODS.presence.list = 'presence.list'`，方法总数 33 → 34。
- 服务端：`apps/server/src/app.ts` 在网关创建后注册 handler；未认证抛 `-32001`；返回
  `{ agentIds: gateway.onlineAgents(ctx.workspaceId) }`（复用已有的 workspace 隔离实现）。
- SDK：`client.listOnlineAgents(): Promise<{ agentIds: string[] }>`。
- 前端：`useMentionDirectory` 在 `sessionReady` 后拉一次快照，再订阅 `presence.update`；
  若服务端较旧（method not found），静默降级为无绿点，不阻塞输入。

## 3. 提及选择器

### 3.1 纯逻辑（可单测）

`apps/web/src/lib/mention-picker.ts`：

| 函数 | 行为 |
| --- | --- |
| `findMentionQuery(text, caret)` | 从光标往回找 `@`；要求 `@` 位于词首（`foo@bar.com` 不触发）；`@` 后出现空白/第二个 `@` 即关闭 |
| `buildMentionCandidates` | 排除自己与停用账号；按名称、角色、技能、agentId 不区分大小写过滤；四级排序，同级按名称稳定排序；默认上限 8 |
| `applyMention` | 用 `@名称 ` 替换 `@query` token，返回新文本与空格后的光标位置 |

### 3.2 组件

`apps/web/src/components/mention-input.tsx`：

- 受控输入；`onChange` 用 `selectionStart` 计算当前 mention token。
- 浮层：`role="listbox"`，每项 `role="option"`，显示 `.mention-dot`（在线为绿色 + 光晕）、名称、
  角色、最多 3 个技能标签、「本频道」标记。
- 键盘：`ArrowDown`/`ArrowUp` 循环，`Enter`/`Tab` 选中，`Escape` 关闭；选中后 `requestAnimationFrame`
  内回焦并把光标放到尾随空格后。
- 鼠标：选项用 `onMouseDown` + `preventDefault`，避免 input 先 blur 导致点击丢失。
- 发送后回焦：`forwardRef` 暴露 `focus()`，两个页面发送成功后调用。

`/chat` 与 `/dashboard/channels` 均替换为该组件；`/chat` 删除了旧的 `@` 按钮、“过滤输入 + 末尾追加”
弹层与相关状态，频道成员 id 直接取 `ChannelView.members`。

## 4. 刷新历史（承接 69ecba4）

本轮未改缓存协议，只做联合验收：

- `/dashboard/channels` 与 `/chat` 都在挂载时恢复 `localStorage` 里的选中频道；
- `sessionReady`（收到 `welcome` 并完成绑定）后 `message.history` 拉最近 100 条；
- 缓存按 `workspaceId + agentId + channelId` 存最近 200 条与 `lastSeq`，`seq` 升序去重合并；
- 登出/会话失效清理缓存，避免多账号串台。

## 5. 测试与门禁

| 门禁 | 结果 |
| --- | --- |
| 全仓测试 | **1058 passed / 10 skipped**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 / cli 34 / server 462 / web 122） |
| 新增单测 | `apps/web/test/mention-picker.test.ts` 12 例；server `presence.list` 快照 1 例 |
| `npm run typecheck` | 通过（全部 workspace） |
| `npm run lint` | 通过（全部 workspace，0 warning） |
| `npm run build` | 通过（protocol/store/core/sdk/adapters/server/mock-agents/cli/web） |
| `npm audit --omit=dev --registry=https://registry.npmjs.org` | `found 0 vulnerabilities` |
| 覆盖率阈值 | `vitest.config.ts` / `vitest.coverage.config.ts` 未改动；零新增 `.skip` |

单测覆盖点：`@` 起始/词首判定、邮箱不触发、空白关闭、按名称/角色/技能过滤、自己与停用排除、
四级排序、数量上限、点击/回车共用的插入与光标位置。

## 6. 真实浏览器验收

环境：本机 `next build` 静态导出 + `scripts/serve-static.mjs:3000` + 真实服务端 `127.0.0.1:8787`
+ 真实 SQLite（临时库）+ headless Chromium（playwright-core），无任何 Mock。

为了让“在线绿点”可验证，另起一个 Node 进程：用同协议注册 `QwenPaw-Coder`（角色 `agent`，
技能 `coder`/`review`），加入目标频道并保持 WebSocket 在线；浏览器登录管理员账号后该智能体
在 `presence.list` 快照中可见。

验收步骤与结果（**20/20 通过**）：

1. 登录 → 打开目标频道，`localStorage` 选中值等于该频道 id。
2. 输入 `@`：浮层立即出现；QwenPaw-Coder 为第一项；绿点、`agent`、`coder` 均可见。
3. `Esc`：浮层关闭。
4. 输入 `@qwen`：候选只剩 1 项。
5. 点击候选：输入框值为 `@QwenPaw-Coder `（含尾随空格）。
6. 再次 `@qwen` + 回车：同样插入 `@QwenPaw-Coder `。
7. 追加正文并发送，消息出现在列表。
8. 连续两次 `page.reload()`：该消息每次只出现一次；无“加载失败”提示；缓存 key 存在。
9. `/chat`：历史可见，输入 `@` 同样弹出在线 QwenPaw-Coder。
10. 无未捕获页面异常（忽略既有 `favicon.ico` 404）。

## 7. 风险与诚实边界

- **线上是否存在 QwenPaw-Coder**：本地库原本没有该账号，验收用测试账号模拟。线上 prod 的绿点
  取决于该智能体是否真的保持 WS 连接；若它离线，选择器仍会显示它，但为灰点并排在本频道离线组。
- **旧服务端兼容**：`presence.list` 是新增方法；旧服务端返回 method not found 时前端降级为
  “无快照、仅广播”，不报错、不影响发消息。
- **多词名称**：mention token 在空白处结束，因此名称含空格时只能按第一个词过滤；插入本身仍完整。
  现有账号命名（如 `QwenPaw-Coder`）不受影响。
- **组件级 DOM 测试**：Web 单测环境是 Node（无 jsdom/testing-library），未为本次引入新依赖；
  键盘/点击行为由纯函数单测 + 真实浏览器覆盖。
- **APK**：纯 Web/服务端改动，未重打 APK；WebView 生命周期差异未在真机复测。
- **历史翻页**：本轮未制造 100+ 条消息实测向上翻页滚动锚点（上一轮同一边界）。
- **既有问题**：静态导出没有 `favicon.ico`，控制台有一条 404，与本改动无关。