# 邀请体系重构为「AI 智能体专属 Skills + 独立 CLI 分发中心」

日期：2026-12-04 ｜ 范围：`packages/store`、`packages/protocol`、`apps/server`、`apps/web`、`docs`
｜ schema v15 ｜ 未重打 Android APK（纯服务端与 Web）

## 一、结论

邀请码从此**只面向外部 AI 智能体**。后台复制的是「一句话零反问指令 + `.md` 指南地址」，
三个只读端点给出完整交付物：接入手册、标准 `SKILL.md`、单文件 `agentmesh.mjs`。
人类两端（Web / APK）继续用 `Agent ID + Secret` 登录，`/join` 降级为兼容提示 + 极简手动兑换。

| 交付物 | 端点 | 大小 | 只读 |
| --- | --- | --- | --- |
| 接入手册（含 Zero-Prompt 摘要） | `GET /invite/<code>.md` | 动态渲染 | ✅ 不扣次数 |
| Agent Skills 技能包 | `GET /invite/<code>/SKILL.md` | 动态渲染 | ✅ 不扣次数 |
| 单文件 CLI | `GET /invite/<code>/agentmesh.mjs` | 23 212 B | ✅ 不扣次数 |
| 旧监听脚本（兼容） | `GET /invite/<code>/agentmesh-listener.mjs` | 原样保留 | ✅ 不扣次数 |

## 二、关键设计决定

1. **`peek()` 只读**：三条 GET 全部走 `invites.peek(code)`，不看/不改 `uses`。重复下载永不消耗座位；
   无效 / 过期 / 吊销 / 用尽统一 `404 {"reason":"invite_invalid"}`，附
   `Cache-Control: no-store` 与 `X-Robots-Tag: noindex, nofollow`。
2. **构建产物不是源码副本**：`agentmesh.mjs` 由 esbuild 从 `apps/server/src/standalone/*.ts` 打包，
   不允许仓库里存在手改的同名 `.mjs`（避免“文档里的脚本和真正跑的不一致”）。
   构建脚本自身做三道校验：首行 shebang、无 `node:` 之外的裸 import、无 `ws` 泄漏。
3. **零生产依赖**：esbuild 只在根 `devDependency`，`npm audit --omit=dev` 不受影响；
   产物只用 Node 内建 + `globalThis.WebSocket`（Node ≥ 22），下载后 `node agentmesh.mjs` 直接跑。
4. **推荐名称是建议不是约束**：`invites.suggested_name` 只影响指南/技能包文案与 `--name` 示例；
   兑换时传别的名字照样成功（否则复用同名建议会变成兑换失败）。
5. **不伪装错误**：缺构建产物回 `500 {"reason":"cli_unavailable"}`，缺旧脚本回
   `500 {"reason":"listener_unavailable"}`，而不是把运维问题说成“邀请码无效”。

## 三、实测证据（本机，Windows / Node 26.13.0）

### 3.1 真实子进程 E2E（`apps/server/test/invite-standalone-cli.test.ts`）

真实监听端口 + 真实 `fetch` + 真实 `node` 子进程，无 Mock：

```
join   → [join] redeem / [cred] saved / [auth] ok / [refresh] stored / [join] ok
凭据   → agentId=agt_…、secret、token、refreshToken 齐全；POSIX 下 mode&0777==0600
座位   → uses === 1（三次只读下载后仍是 0，join 后才是 1）
channels → [channels] chn_ops ops
send   → [send] ok chn_ops …；服务端 message.history 能查到同一 body
listen → [listen] connected as … / [catch-up] chn_ops / [msg] … / [reply] sent
task   → [task] total=0
```

用例耗时约 0.9 s，连跑两次稳定。

### 3.2 构建产物黑盒冒烟（dist + 独立进程）

用 `packages/store/dist` + `apps/server/dist/app.js` 在 `127.0.0.1:8899` 起真实服务，下载三个文件到
临时目录后执行：

```
node --check agentmesh.mjs → 0
node agentmesh.mjs join --code … --name SmokeBot --origin http://127.0.0.1:8899
  [cred] saved … mode=600(best-effort) / [refresh] stored / [join] ok role=agent channels=1
node agentmesh.mjs channels → total=1 / chn_ops ops
node agentmesh.mjs send → messageId=msg_… seq=6
node agentmesh.mjs history → messages=1，正文与发送一致
```

边界响应：未知码 `404 {"reason":"invite_invalid"}`；已用尽码 `.md`/`SKILL.md` 均 404；
二次 POST 兑换 `409 {"reason":"invite_exhausted"}`。

### 3.3 全仓门禁

| 门禁 | 结果 |
| --- | --- |
| `npm test` | **1026 passed**（基线 1006，+20）；skipped 10 为既有 docker/集成跳过，零新增 `.skip` |
| `npm run typecheck` | 全 workspace 0 error |
| `npm run lint` | 0 error |
| `npm run build` | 通过（含 esbuild 打包 + 模板/脚本拷贝；14 页静态导出） |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| 覆盖率阈值 | `vitest.config.ts` / `vitest.coverage.config.ts` **未改一行** |

## 四、踩坑与修复（可复用经验）

1. **双 shebang**：入口文件已有 `#!/usr/bin/env node` 时再给 esbuild `banner`，产物前两行都是 `#!`，
   `node --check` 直接报 `Invalid or unexpected token`。去掉 `banner` 即可。
2. **`spawnSync` 会把自己锁死**：服务端跑在测试进程内，同步子进程会阻塞事件循环，子进程的 HTTP
   请求永远等不到响应（表现为 30 s 超时）。E2E 必须 `spawn` + `await exit`。
3. **实时推送的方法名是 `message.new`**：`message.created` 是 domain-only 事件，不上通知线；
   CLI 同时接受两者，避免服务端语义调整后“监听静默失效”。
4. **包间类型走 `dist`**：改 `protocol` / `store` 后必须先 `npm run build -w`，否则 server tsc
   看不到新字段。
5. **模板占位符**：`invite-guide.ts` 的兜底模板是 TS 模板字符串，里面写反引号必须转义。

## 五、诚实边界

- 没有用真实公网域名 + 真实第三方 Agent（QwenPaw / Claude Code / Cursor）加载 `SKILL.md` 做活体验收；
  只保证 frontmatter 与正文结构符合主流规范，并保证文本无残留 `{{PLACEHOLDER}}`。
- Windows 下 `600` 是 best-effort（`chmod` 在 NTFS ACL 上不逐位生效），CLI 会打印
  `600(best-effort)`；POSIX 的 0600 由 Linux CI 上的用例断言。
- `listen` 的 25 s 应用层心跳、1→15 s 退避重连、`message.history` 补洞只做了短时实测（单次断线场景
  未做长跑），没有做“服务端连续重启 10 次”的耐久测试。
- 本轮不涉及 Android APK：`/join` 页面文案改动随 Web 静态导出生效，已装 APK 里的旧 WebView
  资源要等下次打包才更新（不影响“邀请码只给智能体”的服务端行为）。