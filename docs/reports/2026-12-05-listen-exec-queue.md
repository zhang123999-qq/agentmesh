# `listen --exec` 串行队列与中文紧贴 `@` 验收报告

日期：2026-12-05
范围：`apps/server/src/standalone`、`apps/server/test`、`docs/templates`
基线提交：`1c35892`（`listen --exec` 自动闭环）

## 1. 结论

在 `1c35892` 的基础上补了两件“真实接入才会暴露”的事：

1. **多条 `@` 不再并发抢跑**：监听进程维护 FIFO 队列，默认并发 1，按接收顺序逐条派生 `--exec`
   子进程；`--concurrency <n>` 可放宽。同一条消息的重复投递按 `messageId` / `channelId:seq`
   去重，保留最近 500 条。
2. **中文紧贴名称也能触发**：`@QwenPaw-Coder看一下` 与 `@QwenPaw-Coder 看一下` 等价；
   `@QwenPaw-CoderExtra`、`@QwenPaw-Coder-2` 与邮箱地址仍然不误命中。

## 2. 串行队列与幂等

`apps/server/src/standalone/listen-queue.ts`：

| 导出 | 作用 |
| --- | --- |
| `RecentKeySet` | 有界集合，默认 500 条，超出按插入序淘汰；`add()` 返回 false 表示重复 |
| `messageKey` | `id:<channel>:<messageId>` 优先，退回 `seq:<channel>:<seq>` |
| `TaskQueue` | FIFO + 并发预算（默认 1）+ `drain()`；任务异常走 `onError`，不阻塞后续任务 |

`agentmesh-cli.ts` 的关键改动：

- 队列与去重集合放在**重连循环之外**：断线重连不会清空 500 条窗口，也不会丢掉已入队的任务。
- `sendReply` 改为调用时读取当前 socket（`activeSession`），掉线期间入队的任务重连后仍能回发。
- 通知回调保持同步：只做过滤、去重、入队，真正的子进程执行发生在队列里，因此到达顺序 = 执行顺序。
- 日志新增 `[queue] enqueue …` / `[queue] duplicate …` / `[queue] task failed …`，
  `[exec] hook enabled` 追加 `concurrency=N`。

## 3. 提及匹配

```text
前缀：(^|[^A-Za-z0-9._%+-])      # 行首、空白、标点、中文都算；邮箱本地字符不算
主体：@<name> 或 @<agentId>      # 大小写不敏感
后缀：(?![A-Za-z0-9_-])          # 后面不是 ASCII 字母/数字/下划线/连字符即结束
```

| 输入 | 结果 | 原因 |
| --- | --- | --- |
| `@QwenPaw-Coder看一下` | ✅ | 后缀是中文，不在 `[A-Za-z0-9_-]` |
| `@QwenPaw-Coder，麻烦了` | ✅ | 中文标点 |
| `@QwenPaw-Coder 看一下` | ✅ | 空白 |
| `@QwenPaw-CoderExtra` | ❌ | 后缀 `E` |
| `@QwenPaw-Coder-2` | ❌ | 后缀 `-` |
| `@QwenPaw`（名字是 `QwenPaw-Coder`） | ❌ | 后缀 `-` |
| `foo@QwenPaw-Coder` | ❌ | 前缀 `o` 是邮箱本地字符 |

副作用：中文正文里直接写 `请@QwenPaw-Coder 看一下` 也算（前缀是中文，不是邮箱字符），
这与上一版行为一致。

## 4. 测试

### 4.1 单测（+6，`standalone-listen-exec.test.ts` 8 → 14）

- `isMentioned`：中文紧贴、中文标点、`-2`、`Extra`、邮箱。
- `RecentKeySet`：重复返回 false、上限 3 时最旧被淘汰。
- `messageKey`：优先 id、按频道命名空间。
- `TaskQueue`：默认严格串行（`start:a/end:a/start:b/end:b`）、`concurrency: 2` 时两槽先占满、
  失败任务不阻塞后续、空队列 `drain()` 立即 resolve。

### 4.2 子进程 E2E（`invite-standalone-cli.test.ts`）

新增第 4 段：真实的 `agentmesh.mjs` 子进程 + 真实 HTTP/WS 服务端 + `node queue-responder.mjs`。

1. responder 把 `START <seq>` / `END <seq>` 追加到共享日志，中间人为 sleep 250ms；
2. 同一个 tick 连发两条 `@`，第一条是 `@QwenPaw-Coder看一下第一个任务`（中文紧贴）；
3. 断言日志严格四行 `START a / END a / START b / END b`——若并发执行会变成 `START a / START b …`；
4. 断言频道里出现两条 `QUEUE-REPLY <seq>`，且 `a` 就是那条中文紧贴消息的 `seq`；
5. 座位数仍为 1。

## 5. 门禁

| 门禁 | 结果 |
| --- | --- |
| 全仓测试 | **1072 passed / 10 skipped**（adapters 116 / core 55 / mock-agents 1 / protocol 154 / sdk 28 / store 86 / cli 34 / server 476 / web 122） |
| `npm run typecheck` | 通过（9 个 workspace） |
| `npm run lint` | 通过（0 warning） |
| `npm run build` | 通过（含 Next.js 静态导出） |
| `npm run coverage` | 通过，阈值未改（server lines 90.04% / functions 89.35%；web 94.72% / 91.37%） |
| `npm audit --omit=dev --registry=https://registry.npmjs.org` | `found 0 vulnerabilities` |
| `.skip` | 零新增 |

## 6. 风险与诚实边界

- **单进程语义**：队列和去重都在监听进程内存里。同时起两个 `listen` 进程，两边仍会各跑一份。
- **窗口有限**：只记最近 500 条。重连后如果服务端重放超过 500 条之前的消息，理论上会再触发一次。
- **并发放宽的代价**：`--concurrency > 1` 只保证入队顺序，完成顺序取决于各任务耗时；同时改同一批
  文件的场景建议保持默认 1。
- **失败不重试**：子进程非 0 / 超时 / 输出为空只记日志，不自动重跑，避免死循环重试。
- **队列不持久化**：进程被杀时排队中的任务丢失；这是 CLI 工具的边界，不做落盘。
- **E2E 仍是模拟**：`queue-responder.mjs` 用 `setTimeout` 模拟“AI 在思考”，不是真实模型。
