# @agentmesh/store

AgentMesh 的 SQLite 持久化层：迁移、表结构，以及每张表的类型化 DAO。
服务端（`apps/server`）与迁移入口（US-018）都通过它读写数据。

> 项目级文档：[../../docs/README.md](../../docs/README.md)（架构 / 安全 / 状态）。

```ts
import { openDatabase, runMigrations, createRepositories } from '@agentmesh/store';

const db = openDatabase('data/agentmesh.db'); // ':memory:' 用于测试
runMigrations(db); // 幂等，可每次启动都调用
const repos = createRepositories(db);

const task = repos.tasks.create({ id: 'tsk_1', title: 'build', status: 'open' });
repos.tasks.updateWithVersion(task.id, task.version, { status: 'awarded', assignee: 'agt_1' });
```

## 表结构

| 表 | 说明 |
| --- | --- |
| `accounts` | 账号：`skills` 为 JSON 数组，`role` 为 admin/workspace_admin/agent/observer；`disabled_at` 非空即停用（v12） |
| `workspaces` | 租户注册表（v9）：seed `default`；v10 起带 `invite_code / invite_expires_at / disabled_at / max_agents` |
| `channels` | 频道 |
| `channel_members` | 频道成员（`(workspace_id, channel_id, agent_id)` 复合主键，`add` 幂等）；v9 起主键含 `workspace_id` |
| `messages` | 消息；`seq` 与 `events.seq` 属同一全局序列空间，用于历史分页与流式去重；v3 起 `uq_messages_seq` 强制**全局唯一**；v16 加 `tool_calls_json`（流式工具步骤，可空） |
| `tasks` | 任务；`version` 用于乐观并发 CAS |
| `task_bids` | 竞标；OR-Set 元素级删除元数据 + 压缩游标 |
| `events` | 只追加事件日志；`seq INTEGER PRIMARY KEY AUTOINCREMENT`（全局单调递增、全局唯一、不复用） |
| `snapshots` | 聚合快照（迁移 v2）；`(aggregate_id, version)` 主键，`seq` 记录覆盖到的全局水位 |
| `revoked_tokens` | 撤销表（v11）：`jti` 主键、`expires_at / revoked_at / workspace_id` |
| `invites` | 一次性邀请码（v12）：`code` 唯一、`role / preset / skills / channel_ids / max_uses / uses / expires_at / revoked_at / last_redeemed_at`；v15 加 `suggested_name`（推荐注册名，可空） |
| `refresh_tokens` | 刷新令牌（v13）：`token_hash` 主键（只存 SHA-256）、`agent_id`、`expires_at`（epoch 秒）、`rotated_at`、`revoked_at` |
| `schema_version` | 迁移台账 |

所有业务表都带 `workspace_id TEXT NOT NULL DEFAULT 'default'` 与索引。v9 起多工作区可以在同一库里
共存（`channel_members` 主键含 workspace），隔离逻辑在服务端按 token claim 生效；DAO 的 `add`/`get`
仍按 workspace 作用域读写。

### 多租户（US-022 / v9 已完成）

`channel_members` 的主键在 v9 已重建为 `(workspace_id, channel_id, agent_id)`，两个工作区
可以在同一张表里共存相同的 `(channel_id, agent_id)`；v3 的过渡索引
`uq_channel_members_ws` 折叠进了新主键，不再单独存在。其余业务表自 v1 起就带
`workspace_id TEXT NOT NULL DEFAULT 'default'`，v9 通过 seed `default` 工作区 + 默认值
保留既有行，无需回填。

v10 起 `workspaces` 还承载租户生命周期（`invite_code / invite_expires_at / disabled_at /
max_agents`），v12 的邀请码与 `accounts.disabled_at`、v13 的 `refresh_tokens`、
v14 的 `accounts.token_valid_after` 都按 `workspace_id` 归属（账号级水位线跟随账号所属租户）；v16 的 `messages.tool_calls_json` 跟随消息行。

## 迁移

`runMigrations(db)` 双重保证幂等：

1. `schema_version` 台账记录已应用版本；
2. 所有语句都是 `CREATE TABLE / INDEX IF NOT EXISTS`（台账被清掉也能自愈）。

返回 `{ applied: number[], version }`；`CURRENT_SCHEMA_VERSION` 为当前构建的最高版本。

版本历史：

| 版本 | 名称 | 内容 |
| --- | --- | --- |
| v1 | `initial_schema` | 7 张业务表 + 索引 |
| v2 | `snapshots_schema` | 聚合快照表 `snapshots` |
| v3 | `store_hardening` | `uq_messages_seq`（`messages.seq` 全局唯一）+ `uq_channel_members_ws` |
| v4 | `account_credentials` | `accounts.secret_hash`（nullable，仅存 SHA-256 摘要） |
| v5 | `event_log_integrity` | `uq_events_aggregate_version`：`(workspace_id, aggregate_id, version)` 唯一，防止多写者产生重复聚合版本 |
| v6 | `bid_events_per_version` | 删除 v5 全量唯一索引，改为**部分唯一索引** `uq_events_aggregate_version_status`（排除 `task.bid.placed` / `task.bid.received`），允许同一 task version 上有多条竞标事件，同时仍保证状态事件每版本唯一 |
| v7 | `task_progress_and_side_effect_events` | `tasks.progress` 列（原地更新，不递增 version）；部分唯一索引扩展到排除 `task.progress.updated` / `task.dependency.failed` |
| v8 | `task_completed_at` | `tasks.completed_at` 列（review approve 进入 done 时写入） |
| v9 | `multi_tenant_schema` | `workspaces` 表 + seed `default`；`channel_members` 主键改为 `(workspace_id, channel_id, agent_id)` |
| v10 | `workspace_lifecycle` | `workspaces.invite_code / invite_expires_at / disabled_at / max_agents`（租户配额与停用） |
| v11 | `revoked_tokens` | 撤销表 `revoked_tokens(jti PK, expires_at, revoked_at, workspace_id)` + 过期清理索引；重启后撤销仍生效 |
| v12 | `agent_invites` | `invites` 一次性邀请码表（`code` 唯一、`preset`、`max_uses/uses`、`expires_at`、`revoked_at`）+ `accounts.disabled_at` |
| v13 | `refresh_tokens` | `refresh_tokens(token_hash PK, agent_id, workspace_id, created_at, expires_at, rotated_at, revoked_at)` + `idx_refresh_tokens_agent` / `idx_refresh_tokens_expiry`；**只存 SHA-256**，`expires_at` 是 epoch **秒**（对齐 JWT `exp`），其余时间戳为毫秒 |
| v14 | `account_token_valid_after` | `accounts.token_valid_after`（epoch 秒）：`agent.resetSecret` 的 JWT 水位线，`iat < watermark` 的 token 一律 `-32001`；单调只增 |
| v15 | `invite_suggested_name` | `invites.suggested_name`（可空）：签发时钉死推荐注册名，手册据此告诉模型 `join --name` 传什么；未设置仍由受邀方自选 |
| v16 | `message_tool_calls` | `messages.tool_calls_json`（可空 TEXT）：结构化的工具调用数组；`MessagesDao` 防御式解析，坏 JSON / 非数组 / 鬼条目一律降级为“无工具卡片”，历史页永不因脏数据崩溃 |

v5 的索引是**强制约束**：如果已有数据库里存在重复的
`(workspace_id, aggregate_id, version)`，迁移会明确失败而不是静默跳过；先修复重复行再启动。
v6 起因是竞标设计要求 `tasks.version` 在竞标窗口内保持不变；bid 事件的版本与当前
task version 相同，因此必须从唯一索引中排除。

v3 只追加索引、不重建表，因此已存在的 v2 库再次 `runMigrations` 只会应用 v3 并保留原有数据；
空库则 v1→v2→v3 一次到位。

## 两个关键语义

### CAS（乐观并发）

```ts
const changes = repos.tasks.updateWithVersion(id, expectedVersion, patch);
if (changes === 0) throw new ProtocolError(JsonRpcErrorCode.VersionConflict); // -32007
```

SQL 为 `UPDATE ... SET ..., version = version + 1 WHERE id = ? AND version = ?`，
受影响行数为 0 即版本冲突，调用方不得静默覆盖（US-009 / US-013 复用）。
`tasks.update()` 是不带版本校验的普通更新，**不会**递增 `version`。

### OR-Set（竞标集合）

- `task_bids.markDeleted(id)` 只写 `tombstone = 1` + `deleted_at`，**不物理删除**；
- 默认查询隐藏 tombstone，`includeTombstones: true` 可看全量；
- `stableFrontier` 是该聚合 tombstone 已安全压缩到的逻辑游标（按行冗余，聚合值取
  `MAX(stable_frontier)`）：`getStableFrontier(taskId)` / `setStableFrontier(taskId, n)`
  （只增不减）。压缩任务本身在 US-012 增补。

## DAO 一览

`AccountsDao` / `ChannelsDao` / `ChannelMembersDao` / `MessagesDao` / `TasksDao` /
`TaskBidsDao` / `EventsDao` / `InvitesDao` / `RevokedTokensDao` / `RefreshTokensDao` /
`WorkspacesDao`，由 `createRepositories(db)` 一次性装好。
`EventsDao` 只提供 `append`，没有 update/delete —— 日志不可变。
`RefreshTokensDao` 提供 `create` / `findByHash` / `rotate` / `revokeAllForAgent` /
`countActive` / `deleteAllForAgent` / `pruneExpired`，所有轮换与吊销由服务端在
`withTransaction()` 内调用。`deleteAllForAgent` 是 `agent.delete` 的物理清理入口：
只删该账号在指定 workspace 的续期行，不做软删除。

清理相关 DAO 入口：

- `ChannelsDao.firstId(workspaceId)`：按 `created_at ASC, id ASC` 取最旧频道，作为
  “默认主频道”的判定依据（没有 `is_default` 持久字段）；`channel.delete` 用它在事务内
  拒绝默认频道。
- `ChannelsDao.delete(id, workspaceId)` / `MessagesDao.deleteByChannel(channelId, workspaceId)`：
  强制删除频道时使用；前者删频道行，后者删该频道全部消息。
- `ChannelMembersDao.deleteByChannel` / `ChannelMembersDao.deleteByAgent`：分别用于
  清空频道成员与清理被删除账号的成员关系。
- `TasksDao.clearAssigneeForAgent(agentId, workspaceId)`：把未完成任务
  （`draft/open/bidding/awarded/in_progress/review`）的 `assignee` 置空，保留任务本身与历史。
- `InvitesDao.delete`：只允许删除终态邀请（`exhausted` / `expired` / `revoked`），
  由服务端在 `invite.delete` 前校验。
