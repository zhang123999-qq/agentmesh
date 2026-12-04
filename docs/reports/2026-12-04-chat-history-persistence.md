# 修复 Web / APK 刷新后聊天记录丢失

日期：2026-12-04 · 仓库 `F:\代码\agentmesh` · 分支 `main`

## 一句话结论

刷新/冷启动丢消息不是「服务端没存」，而是**页面在握手完成前就发了 `message.history`（被静默 `-32001` 拒掉）、
历史又被进程级 `markSeqSeen` 过滤掉、且选中频道没有持久化**。本轮把拉取时序、去重方式、选中态和本地缓存四件事
一起补齐：刷新先渲染本地最近 200 条，`sessionReady` 后自动拉最近 100 条并按 `seq` 升序合并，断线重连再拉一次。

## 改动清单

| 文件 | 作用 |
| --- | --- |
| `apps/web/src/lib/message-cache.ts` | 按 `workspaceId + agentId + channelId` 缓存 200 条 + `lastSeq`；升序去重合并；配额降级；损坏/跨频道/旧版本自动丢弃；登出清理 |
| `apps/web/src/lib/channel-history-store.ts` | 纯控制器：构造同步 hydrate 缓存 → `ready` 后拉 `message.history`（limit 100）→ 重连重建即重拉 → `beforeSeq`/`afterSeq` 翻页 → 每次合并写回缓存 |
| `apps/web/src/lib/use-channel-history.ts` | `useSyncExternalStore` 绑定，页面只消费快照 |
| `apps/web/src/app/chat/page.tsx` | 接入 store；挂载即恢复上次频道；向上翻页（按钮 + 滚动到顶自动，带锚点）；贴底才自动滚到底 |
| `apps/web/src/app/dashboard/channels/page.tsx` | `sessionReady` 门闩 + 3 次重试；选中频道持久化并在挂载时恢复；历史不再过 `markSeqSeen`；limit 100；无选中时自动打开第一个频道 |
| `apps/web/src/lib/session.ts`、`sdk-provider.tsx` | 会话新增可选 `workspaceId`（旧会话回退 `default`）；登出/会话失效清空消息缓存 |
| `apps/web/test/message-cache.test.ts` | 10 例：命名空间、往返、200 条裁剪、去重合并、旧页合并、损坏/跨频道/旧版本丢弃、配额降级、清理、单频道清理、存储全拒 |
| `apps/web/test/channel-history-store.test.ts` | 9 例：未 ready 不发请求、ready 后 limit 100 且缓存先渲染、重连重建再拉一次、瞬时错误重试、失败保留缓存、实时去重持久化、前后翻页游标、dispose 停止、无频道空快照 |

## 验收证据

- `npm test`：**1045 passed / 10 skipped**（跳过均为既有 docker 集成），web 110（原 91，+19）。
- `npm run typecheck`、`npm run lint`：全 workspace 通过。
- `npm run build`（含 `@agentmesh/web` 静态导出）：通过。
- `npm audit --omit=dev --registry=https://registry.npmjs.org`：**0 vulnerabilities**。
- `vitest.config.ts` / `vitest.coverage.config.ts` **零修改**；新增测试零 `.skip`。
- 真实浏览器（本机静态站 + 真实服务端 + 真实 SQLite，headless Chromium，无 Mock）：
  登录 → 创建「主会话」→ 发消息 → `/dashboard/channels` 两次 `page.reload()` → 再发一条 → 再刷新 →
  `/chat` 两次 `page.reload()`。逐条断言消息出现且仅一次、A 在 B 前、B 在 C 前、无失败 toast、
  缓存 key 已落盘。**19/19 通过**。

## 设计取舍

1. **历史永不过 `markSeqSeen`**：该注册表是模块级 Set，刷新会重置、但静默续期不会；用它过滤历史一定会在
   重连后把整页历史判成「已见」。现在历史与实时推送都走 `mergeMessages`（`seq` 优先，缺 `seq` 退回 `messageId`）。
2. **缓存只做展示**：服务端响应始终覆盖合并，缓存不参与「有没有更多页」的判断；`hasMoreBefore` 仅由服务端
   `hasMoreBefore` 决定（缓存非空时先乐观显示翻页按钮）。
3. **缓存 key 带 `agentId`**：需求只要求 `workspaceId + channelId`，但同一 workspace 换账号登录时仅靠
   workspace 会串台；登出与 `failSession` 亦会整体清理。
4. **选中态双 key**：`/chat` 用 `agentmesh.chatChannel.v1`（原有），`/dashboard/channels` 用
   `agentmesh.channels.selectedChannel.v1`，互不覆盖；两边都会在挂载时先恢复再 hydrate。

## 诚实边界

- 浏览器验收跑在本机 `localhost` 的 headless Chromium；**未在真机 APK 冷启动复测**（APK 复用同一份导出
  代码，WebView 生命周期差异未实测）。
- 静态站缺 `favicon.ico`，控制台有 1 条 404，属既有问题，与本修复无关（验收脚本已单独标注）。
- 向上翻页的「滚动到顶自动加载」只过了构建/类型与代码审查，未在浏览器里造 100+ 条消息实测滚动锚点；
  按钮路径已随真实会话验证。
- 未做弱网/离线模拟（SWR 的「秒开」是同步读 `localStorage` 的结构性保证，单测覆盖，未做网络节流实测）。