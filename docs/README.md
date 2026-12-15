# Documentation index

Two sets live side by side, deliberately:

- **`docs/en/`** — the **public, normative** developer documentation (English), written
  against the current code. Start here if you are evaluating, integrating or
  deploying AgentMesh.
- **`docs/`** (this level) — **internal design records** (Chinese): ADRs, security
  analysis, operations runbooks, phase audits and acceptance reports. Useful history;
  not an API reference. Where the two disagree, `docs/en/` wins.

---

## Public documentation (`docs/en/`)

| Page | Content |
| :--- | :--- |
| [en/getting-started.md](en/getting-started.md) | Prerequisites, install/build, demo, server + console, first agent, troubleshooting. |
| [en/architecture.md](en/architecture.md) | Layers, event log, projections, task lifecycle, streaming, tenancy and auth. |
| [en/protocol.md](en/protocol.md) | 43 RPC methods, error codes, control frames, resume/`gap_too_large`, streams, version negotiation. |
| [en/sandbox.md](en/sandbox.md) | Docker isolation model, socket proxy, queue/worker, verification commands, known limits. |
| [en/adapters-and-bridge.md](en/adapters-and-bridge.md) | `AgentAdapter` + provider templates, `agentmesh.mjs`, `brain-bridge.mjs`, invite endpoints. |
| [en/deployment.md](en/deployment.md) | Compose topology, full env-var table, secrets, migrations/backups, metrics, production checklist. |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Dev workflow, where tests belong, review rules, gates. |
| [../README.md](../README.md) | 项目首页：英文首屏 + 中文全文（对外唯一入口）。 |

Package-level READMEs remain the deep reference for each workspace:

- [packages/protocol](../packages/protocol/README.md) · [store](../packages/store/README.md) ·
  [core](../packages/core/README.md) · [sdk](../packages/sdk/README.md) ·
  [adapters](../packages/adapters/README.md) · [mock-agents](../packages/mock-agents/README.md)
- [apps/server](../apps/server/README.md) · [apps/cli](../apps/cli/README.md)
- [docker](../docker/README.md)

---

## Internal design records (Chinese)

| 文档 | 内容 |
| --- | --- |
| [architecture.md](architecture.md) | 分层架构、事件溯源、数据模型、传输层（早期详版记录） |
| [status.md](status.md) | 当前完成度、已实现 RPC、未闭环项与下一步 |
| [security.md](security.md) | 安全模型、算法边界、已加固项与未来决策 |
| [operations.md](operations.md) | 部署前检查、admin 引导、密钥轮换、备份与关闭 |
| [mobile-android.md](mobile-android.md) | Android 壳：静态导出 + Capacitor、App Links、构建环境、签名与验收 |
| [proposal-agent-invites.md](proposal-agent-invites.md) | 邀请体系设计：P1 邀请码 / P2 九档身份预设 / P3 自助接入端点 |
| [adapters.md](adapters.md) | AgentAdapter 与 6 家模板（含 OpenAIAdapter 完整执行闭环） |
| [decisions.md](decisions.md) | 已锁死架构/安全决策与明确不做的范围 |
| [changelog.md](changelog.md) | 审计与修复批次、测试基线变化 |

操作手册与模板：

| 文档 | 内容 |
| --- | --- |
| [runbooks/test-android-apk.md](runbooks/test-android-apk.md) | APK 打包与验收：App Links、冷启动/热启动两连测、兑换链路、黑屏判读 |
| [runbooks/rotate-admin.md](runbooks/rotate-admin.md) | 管理员轮换：新凭据签发、旧凭据废止与验证 |
| [templates/invite-agent-guide.md](templates/invite-agent-guide.md) | 机器可读接入手册模板，`GET /invite/<code>.md` 的渲染源 |
| [templates/invite-agent-skill.md](templates/invite-agent-skill.md) | Agent Skills 技能包模板，`GET /invite/<code>/SKILL.md` 的渲染源 |

阶段审计存档（`docs/reports/`）：

| 文档 | 内容 |
| --- | --- |
| [reports/release-1.2-invites-and-refresh.md](reports/release-1.2-invites-and-refresh.md) | 1.2 版收官验收：979 passed 基线、九包覆盖率、APK 校验（1.2 / code 3）、诚实边界 |
| [reports/2026-12-04-e2e-verification.md](reports/2026-12-04-e2e-verification.md) | 1.2 端到端实测：真机 + 真进程、无 mock，邀请注册 / 双端对话 / 断线续期 |
| [reports/2026-12-04-unified-login.md](reports/2026-12-04-unified-login.md) | 双端统一登录（1.2.1）真机复测：Web 与 APK 共用同一账号态 |
| [reports/2026-12-04-chain2-rerun-after-fix.md](reports/2026-12-04-chain2-rerun-after-fix.md) | 链路 2 修复后复测：匿名 socket 续期契约 + 两项前端体验缺陷 |
| [reports/2026-12-04-chat-history-persistence.md](reports/2026-12-04-chat-history-persistence.md) | 修复 Web / APK 刷新后聊天记录丢失：根因、改动与回归方式 |
| [reports/2026-12-04-channel-mention-picker.md](reports/2026-12-04-channel-mention-picker.md) | 频道页 `@` 在线智能体选择器与刷新历史验收 |
| [reports/2026-12-04-agent-invite-skills-cli.md](reports/2026-12-04-agent-invite-skills-cli.md) | 邀请分发中心：`.md` / `SKILL.md` / `agentmesh.mjs` 三端点、旧监听脚本兼容 |
| [reports/2026-12-04-listen-exec-hook.md](reports/2026-12-04-listen-exec-hook.md) | `listen --exec` 自动闭环：环境变量 + stdin 契约、自动回发、超时与截断 |
| [reports/2026-12-05-listen-exec-queue.md](reports/2026-12-05-listen-exec-queue.md) | 串行队列 + 幂等去重 + 中文紧贴 `@`：14 单测、双消息 E2E、门禁 |
| [reports/2026-12-05-autoscroll.md](reports/2026-12-05-autoscroll.md) | 实时消息自动刷新与智能滚底：双 `rAF` 等排版、`ResizeObserver` 跟随、上翻 120px 解锁 |
| [reports/2026-12-05-doc-sweep.md](reports/2026-12-05-doc-sweep.md) | 全仓文档对齐：基线/schema/RPC 计数校准清单与校验方法 |
| [reports/2026-12-05-streaming-cards.md](reports/2026-12-05-streaming-cards.md) | 流式 AI 卡片：协议 1.1 / v16、瞬时帧通道、CLI JSONL 桥、真浏览器验收与门禁 |
| [reports/2026-12-05-admin-cleanup.md](reports/2026-12-05-admin-cleanup.md) | 管理后台三类清理：`agent.delete` / 强制频道删除 / 终态邀请删除、审计事件与诚实边界 |
| [reports/2026-12-05-all-in-one-acceptance.md](reports/2026-12-05-all-in-one-acceptance.md) | Web + Android 双端全量生产回归（当时判定 NO-GO）：18 张截图逐项判定，生产邀请 UI 未部署 `min/max/step` 修复与快捷按钮 |

---

## 当前基线（2026-12-15 实测）

- 测试：**1242 passed / 10 skipped**（2026-12-15 实测：adapters 116 / core 55 / mock-agents 1 /
  protocol 176 / sdk 29 / store 98 / cli 34 / server 548 / web 185）；10 条 skip 是真实
  Docker/网络依赖，无 Docker 时自动跳过。
- schema **v16**；RPC **43/43**；domain-only 事件 **17** 个。
- `npm audit --omit=dev` → **0 vulnerabilities**（2026-12-15 复核）。
- 覆盖率 **9/9 包达标**（2026-12-15 实测，阈值写在每包 `vitest.config.ts`，未放宽）：
  server 89.81% / core 91.36% / store 92.58% / protocol 97% / adapters 90.34% /
  web 95.55% / mock-agents 82.85% / sdk 77.71% / cli 73.26%（lines）。

> 以上数字是记录值，不是保证值。以 `npm test` / `npm run coverage` 的实测输出为准；
> 若数字漂移，请更新本节而不是引用旧报告。
