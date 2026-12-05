# 实时消息自动刷新与智能滚底（2026-12-05）

## 结论

实时消息现在会立即渲染并锁定在最新一条：底部跟随时双 `rAF` 等真实排版后滚底，流式高度变化由
`ResizeObserver` 继续跟随；用户上翻超过 120px 后不再被拽回，输入框上方出现
`↓ 有 N 条新消息`，点击一键回底。`seq` 断层用 `message.history(afterSeq)` 自动补洞，断线重连
重新拉最新页，`message.created` 与 `message.new` 双通道幂等合并。

Web 单测 **143 → 155 passed**，全仓 **1137 passed / 10 skipped**；Web 覆盖
**95.33% lines / 82.68% branches / 92.07% functions**。真浏览器中另一智能体连发 5 条，界面
无刷新、无拖动，5 条全部渲染且距底 **0px**；上翻后连发 3 条弹出 3 条胶囊，点击后距底 **0px**；
断网窗口内 2 条在恢复后自动追平；两个页面的自己发送也都能从历史位置跳回底部。

## 根因不是“典型的 React 陈旧闭包”

`ChannelHistoryStore` 本来就按频道创建，事件闭包捕获的是该实例的 `scope`，不是组件里会变化的
`activeChannelId`；实例内的 `#messages` 也是最新值，所以不存在“切频道后旧闭包把消息塞进旧频道”
那类问题。真正丢消息/不滚动的是另外四个洞：

1. **只合并 `message.new`，没有断层检测。** 断线期间服务端已 compact 掉的事件不会重放；只要
   store 没重建，`seq` 从 41 直接跳到 46，42–45 永远缺失。
2. **重连依赖页面重建 store。** 如果同一 store 跨过一次 socket 恢复，`start()` 不会重新拉历史；
   `welcome` 只恢复订阅，不补窗口内的消息。
3. **滚底发生在 DOM 排版之前。** 两个页面都在 `useEffect` 里直接
   `el.scrollTop = el.scrollHeight`；React 刚提交、浏览器还没算出新气泡高度，手机端就停在上一条。
4. **只有“距底 < 80px 跟随”，没有自己发送强制跟随，也没有未读提示。** 用户上翻后新消息只能
   自己发现；`message.created`（domain/audit 孪生，开启 `includeDomainEvents` 的会话才收得到）
   完全没订阅。

## 实现

### 1. `channel-history-store.ts`：双通道 + 补洞 + 重连追平

- 同时订阅 `message.new`、`message.created`、`client.onConnection` 和三条 stream 帧；所有实时
  消息统一进入 `#receive()`，当前频道与最新 `seq` 都取自实例字段，不存在陈旧闭包。
- `#receive()` 先立即合并，让最新一条马上可见；同时删掉同 `messageId` 的无 `seq` 孪生行，保证
  带 `seq` 的副本赢得排序。
- 当 `incoming.seq > previousNewest + 1`：记录 `gapBase = min(现有最新, previousNewest)`、
  `gapTarget = max(现有, incoming.seq)`，30ms 防抖后从 `afterSeq` 分页拉取；每页
  `mergeMessages` + 写 `localStorage`，最多 **10 页**（默认 100 条/页），`pageMax <= cursor` /
  `cursor >= target` / `hasMoreAfter=false` 任一命中即停。
- 重连：store 在已连接 socket 上创建时先记 `sawConnected`；之后的 `connected` 都视为恢复，
  重新 `#loadLatest()`。这样即使页面没重建 store，也能拉回断线窗口内的最新页。
- `dispose()` 同时清理补洞计时器；补洞失败走现有 `onError`，不吞错。

### 2. `use-smart-scroll.ts`：排版后滚底 + 智能跟随

- `scheduleScroll()` 用**双 `requestAnimationFrame`**，等新气泡真正有高度后再
  `scrollTop = scrollHeight`（胶囊点击用 `behavior: 'smooth'`）。
- `ResizeObserver` 同时观察滚动容器与内容：流式 token、Markdown 重排、图片撑高时，只有仍在
  跟随才继续贴底。
- 只有**尾消息身份变化**（`seq ?? messageId`）才算新增；加载更早一页导致的数量增加不滚、不计数。
- 距底 `<= 120px` 或自己发送后的 1.5s 窗口内：强制跟随并清零未读；否则累加未读。
- 切频道重置计数、`stick=true`、清空旧 badge；向上滚动会取消自己发送的短暂强制窗口。

### 3. 两个页面与胶囊

`/chat` 与 `/dashboard/channels` 都改为
`wrap > scroll container(ref=containerRef) > content(ref=contentRef)`，胶囊绝对定位在输入框上方；
`/chat` 保留“加载更早消息”的 `olderAnchor` 恢复逻辑，不和新消息跟随互相抢滚动。自己发送成功后
调用 `followLatest()`，不依赖广播帧到达的时机。

## 验证

### 自动化

| 套件 | 用例 | 新增覆盖 |
| --- | --- | --- |
| `apps/web/test/channel-history-store.test.ts` | 14 | `seq` 断层立即显示最新行并 `afterSeq` 补洞、超大洞分页、连续 `seq` 不触发额外请求、`message.created` 孪生被带 `seq` 副本替换、同一 store 重连重拉 |
| `apps/web/test/smart-scroll.test.ts` | 7 | 0/100/200px 距离判定、120px 常量、force 跟随、未读累加/清零、`99+` 与胶囊文案 |
| `apps/web/test/streaming.test.ts` | 14 | 补 `onConnection` stub，流式气泡与持久行替换不回归 |

门禁：

| 门禁 | 结果 |
| --- | --- |
| `npm test` | 1137 passed / 10 skipped（server 488、web 155、protocol 169、store 91、core 55、sdk 28、adapters 116/10 skipped、cli 34、mock 1） |
| `npm run typecheck` | 全 workspace 通过 |
| `npm run lint` | 全 workspace 通过 |
| `npm run build` | 通过，静态导出含 `/chat`、`/dashboard/channels` |
| `npm run coverage` | 通过；web 95.33 / 82.68 / 92.07，server 89.8 / 89.46 |
| `npm audit --omit=dev` | `found 0 vulnerabilities` |

覆盖率阈值与 `.skip` 均未改动。

### 真浏览器（Chromium 1243，headless，真 server + 独立 agent WebSocket）

浏览器登录 admin，另一个智能体用真实凭证连同一频道发送；页面只观察，不刷新、不手动拖动：

| 场景 | 结果 |
| --- | --- |
| 底部连续来 5 条 | 53 → 58 行，最后一条 `LIVE follow 5`，距底 **0px**，无胶囊 |
| 上翻到顶后连来 3 条 | 距底 4479px 不被拽回，胶囊 `↓ 有 3 条新消息`，新行已在 DOM |
| 点击胶囊 | 距底 **0px**，胶囊消失 |
| 断网期间来 2 条，恢复 | 最后一条 `RECONNECT catch-up 2`，距底 **0px** |
| dashboard 底部连来 3 条 | 距底 **0px**，无胶囊 |
| dashboard 上翻后连来 2 条 | 胶囊 `↓ 有 2 条新消息`，点击后距底 **0px** |
| 自己发送（两个页面，先上翻） | 都跳回距底 **0px**，无残留胶囊 |

页面无 JS 异常；仅 favicon 404 与一条 Next preload 警告。

截图：

- [01-five-live-follow.png](assets/2026-12-05-autoscroll/01-five-live-follow.png)
- [02-unread-pill.png](assets/2026-12-05-autoscroll/02-unread-pill.png)
- [03-pill-click-bottom.png](assets/2026-12-05-autoscroll/03-pill-click-bottom.png)
- [04-reconnect-catchup.png](assets/2026-12-05-autoscroll/04-reconnect-catchup.png)
- [05-dashboard-live-follow.png](assets/2026-12-05-autoscroll/05-dashboard-live-follow.png)
- [06-dashboard-unread-pill.png](assets/2026-12-05-autoscroll/06-dashboard-unread-pill.png)
- [07-chat-own-send.png](assets/2026-12-05-autoscroll/07-chat-own-send.png)
- [08-dashboard-own-send.png](assets/2026-12-05-autoscroll/08-dashboard-own-send.png)

## 取舍与残余风险

- **补洞从“已有最新页”开始，不从 0 扫全频道。** 首屏还没拿到任何消息时来了一个高 `seq`，仍然
  只显示这一条并依赖首屏 `history` 补齐，避免为一个新频道把全部历史重建一遍；若首屏请求失败，
  最新消息可见但更早的洞要等重试/重连，这是有意的成本取舍。
- **单次补洞最多 10 页（默认 1000 条）。** 超过上限会留下更早的洞，但不会卡死页面；正常断线窗口
  远小于此。
- **胶囊计数按“尾行变化次数对应的数量差”累加。** 多个实时消息被 50ms 合并刷新时，用
  `messageCount` 差值一次加上，不会只算 1 条。
- **APK 没有在本轮重新打包。** Capacitor 壳加载的就是 `apps/web/out` 这一份静态产物；下次
  `cap sync` / 打包 APK 时会自动带入本次修复，本轮验证走的是同一份 Web 构建。
- 浏览器仅 favicon 404，无业务资源失败。
