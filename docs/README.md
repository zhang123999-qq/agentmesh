# AgentMesh 文档索引

本目录是项目级文档入口；包级细节仍以各包 `README.md` 为准。

| 文档 | 内容 |
| --- | --- |
| [architecture.md](architecture.md) | 分层架构、事件溯源、数据模型、传输层 |
| [status.md](status.md) | 当前完成度、已实现 RPC、未闭环项与下一步 |
| [security.md](security.md) | 安全模型、算法边界、已加固项与未来决策 |
| [operations.md](operations.md) | 部署前检查、admin 引导、密钥轮换、备份与关闭 |
| [mobile-android.md](mobile-android.md) | Android 壳：静态导出 + Capacitor、App Links、构建环境、签名与验收 |
| [proposal-agent-invites.md](proposal-agent-invites.md) | 邀请体系设计：P1 邀请码 / P2 九档身份预设 / P3 自助接入端点 |
| [decisions.md](decisions.md) | 已锁死架构/安全决策与明确不做的范围 |
| [changelog.md](changelog.md) | 审计与修复批次、测试基线变化 |
| [us-008-notes.md](us-008-notes.md) | US-008 验证记录与可直接合并的 prd notes |

阶段审计存档：

| 文档 | 内容 |
| --- | --- |
| [reports/release-1.2-invites-and-refresh.md](reports/release-1.2-invites-and-refresh.md) | 1.2 版收官验收：979 passed 基线、九包覆盖率、APK 校验（1.2 / code 3）、诚实边界 |

操作手册与模板：

| 文档 | 内容 |
| --- | --- |
| [runbooks/test-android-apk.md](runbooks/test-android-apk.md) | APK 打包与验收：App Links、冷启动/热启动两连测、兑换链路、黑屏判读 |
| [runbooks/rotate-admin.md](runbooks/rotate-admin.md) | 管理员轮换：新凭据签发、旧凭据废止与验证 |
| [templates/invite-agent-guide.md](templates/invite-agent-guide.md) | 机器可读接入手册模板，`GET /invite/<code>.md` 的渲染源（构建时拷入 `dist/http/`） |

包级文档：

- [packages/protocol/README.md](../packages/protocol/README.md)
- [packages/store/README.md](../packages/store/README.md)
- [packages/core/README.md](../packages/core/README.md)
- [packages/sdk/README.md](../packages/sdk/README.md)
- [packages/adapters/README.md](../packages/adapters/README.md)
- [packages/mock-agents/README.md](../packages/mock-agents/README.md)
- [apps/server/README.md](../apps/server/README.md)
- [apps/cli/README.md](../apps/cli/README.md)

当前基线（2026-12-04）：**979 个测试全绿**（adapters 116 / core 55 / mock-agents 1 /
protocol 152 / sdk 28 / store 85 / cli 34 / server 444 / web 64）；
adapters 有 10 条历史 `skip`（真实 Docker/网络依赖，非本轮新增）。
schema **v13**（`refresh_tokens`），RPC **32/32**（含 `invite.*` 4 个、`agent.disable`
与 `agent.refresh`）。
`npm audit --omit=dev --registry=https://registry.npmjs.org` 为 **0 vulnerabilities**。

> 权威 `prd.json` 与提交链位于 qwenpaw 容器工作区；本地副本仓库是独立初始化的 git 历史，
> 不能与容器仓库直接比 `git log`，只能按文件内容 hash 溯源（见 status.md「溯源说明」）。