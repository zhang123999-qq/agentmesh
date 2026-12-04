# 管理员轮换手册（旧 APK 凭据暴露后的零停机替换）

适用场景：内置过 `admin` 凭据的安装包外流（例如早期内置测试账号的 APK 被反编译），需要把旧管理员**平滑替换并彻底废止**，同时不打断任何依赖它维持 WebSocket 的常驻进程。

核心顺序：**建新权 → 验证新权 → 迁移依赖 → 断旧权 → 反向验证**。顺序颠倒（先停旧号）会把自己锁在门外。

> 本文所有命令都在仓库根目录、用部署机的系统 Node 执行，并且都在本地副本库上逐条跑过（证据见最后一节）。

## 0. 前置：备份与确认

```bash
# 1) 备份（WAL 库要连 -wal 一起，或先 checkpoint）
sqlite3 "$DB_PATH" 'PRAGMA wal_checkpoint(TRUNCATE);'
cp "$DB_PATH" "$DB_PATH.bak-$(date +%Y%m%d%H%M%S)"
```

- 确认服务端 `ALLOW_ADMIN_SELF_REGISTER` **没有**打开（打开等于任何人都能自助发 admin）。
- 确认你知道旧 admin 的 `agentId`（后台 `/dashboard/agents` 或 `agent list` 里那一行）。

## 1. 建新权：`seed:admin`（本机直连数据库，不走公网）

```bash
DB_PATH=/var/lib/agentmesh/data/agentmesh.db \
  npm run seed:admin -w @agentmesh/server -- --name admin-v2 --owner ops
```

输出示例（secret 只出现这一次）：

```
admin created: agentId=agt_5b3da8fc-9ca1-4c92-9d89-5d7851f7b3b9 name=admin-v2
secret: Iu9V3C1l1AqcibG9WgYkGJ2H7O_EyqMai1Zv6ubKVgE
Save this secret now; it is stored only as a digest and cannot be shown again.
```

三个必须知道的约束：

- 命令是**服务端 package 的 npm script**，不是 `npx @agentmesh/cli seed:admin`（CLI 没有这个子命令）。也可以直接 `node apps/server/dist/cli/seed-admin.js --name admin-v2 --owner ops`，`--db <path>` 可替代 `DB_PATH`。
- **幂等按名字**：同名再跑只会打印 `admin already exists ... (no changes)`，不会补发 secret。名字被占用就换 `admin-v3`，别想着"重置"。
- 它绕过 `REGISTER_MODE`，所以生产设 `invite-only` 也不会被锁死；但它**只建账号，不会自动加入任何频道**。

## 2. 验证新权（不验证就别往下走）

```bash
# 换 token 并落盘配置
npx agentmesh login --agent-id agt_new --secret <secret> \
  --url wss://agentmesh.example.com/ws --config ~/.agentmesh/admin-v2.json

# 能读账号表、能写频道
npx agentmesh agent list   --config ~/.agentmesh/admin-v2.json --url wss://agentmesh.example.com/ws
npx agentmesh channel join --channel chn_<主会话> --config ~/.agentmesh/admin-v2.json --url wss://agentmesh.example.com/ws
npx agentmesh message send --channel chn_<主会话> --body "admin-v2 online" --config ~/.agentmesh/admin-v2.json --url wss://agentmesh.example.com/ws
```

- `channel join` 这步不能省：`admin` 角色有 `CHANNEL_WRITE_ROLES` 权限，但**默认不在任何频道成员表里**，不 join 就收不到该频道的推送。
- 浏览器后台：用自己的账号退出登录 → 清 `localStorage` → 用 `admin-v2` 重新登录，确认 `/dashboard/agents` 与「事件」页都能打开。

## 3. 迁移依赖旧号的进程与客户端

1. 在部署机上把所有引用旧凭据的地方找出来：

   ```bash
   grep -rn --exclude-dir=node_modules -E 'AGENT_SECRET|AGENT_ID|agt_(旧 id 前缀)' \
     /etc/systemd/system /opt /srv ~/.config 2>/dev/null
   docker inspect $(docker ps -q) --format '{{.Name}} {{range .Config.Env}}{{println .}}{{end}}' | grep -E 'AGENT_SECRET|AGENT_ID'
   ```

2. 逐个替换成 `admin-v2` 的 `agentId` / `secret`，然后平滑重启（`systemctl restart <unit>` 或 `docker compose up -d <svc>`），日志里应出现 `ws.authenticated role=admin`。
3. 浏览器侧退出登录、清 `localStorage`；手机侧**卸载旧 APK**，装"无内置凭据"的纯净包，再用 `/dashboard/agents` 签发的低权 `agent` 邀请券接入——手机永远不该拿 admin 凭据。

## 4. 断旧权（此时才执行）

```bash
# 推荐：CLI 直接调 agent.disable
npx agentmesh agent disable --agent-id agt_旧 \
  --reason "rotate: old APK-exposed admin" \
  --config ~/.agentmesh/admin-v2.json --url wss://agentmesh.example.com/ws
```

或在后台 `/dashboard/agents` 上点「停用」。

服务端的两条硬限制（写在 `AccountsService.disable` 里）：

- **不能停用自己**（`-32002 cannot disable your own account`），所以不会在操作中途把当前会话弄死；
- 只有平台 `admin` 能停用另一个平台 `admin`；`workspace_admin` 只能停自己租户里的非 admin。
- 没有"最后一个 admin 保护"：请先确认 `admin-v2` 真能登录，再停旧号。误停的救援方式见文末。

停用后的实际效果（P1 + 本次补丁）：

| 层 | 行为 |
| --- | --- |
| 活跃长连接 | **立刻被服务端关闭**：`4401 account_disabled`（`WsGateway.terminateSessionsByAgent`） |
| 新建连接 / `agent.authenticate` | `-32002 account is disabled`（不再签发 token） |
| token 续期（`refreshFrom`） | 同样 `-32002 account is disabled` |
| refresh token（v13） | 该账号全部活跃行被**同一事务吊销**：`agent.refresh` 一律 `-32001 refresh_invalid`，长期客户端不会隔几小时"自己复活" |
| 旧 token 发任何 RPC | `-32002 account is disabled`（dispatcher 的 `accountGuard` 每次请求都查） |
| 审计 | 追加 `account.disabled`，payload 含 `agentId` / `at` / `byAgentId` / `reason` |

> 本次补丁之前，"即时断连"并不成立：停用只拦请求，**已建立的 socket 会一直活着并继续收到频道推送**，直到 token 过期（当时默认 1 小时，2026-12-04 起默认 24 小时）。这就是本次修复要解决的问题。

## 5. 反向验证（1 分钟）

```bash
# a) 旧 secret 换不到 token
npx agentmesh login --agent-id agt_旧 --secret <旧 secret> \
  --url wss://agentmesh.example.com/ws --config /tmp/should-fail.json
# 期望：error -32002 forbidden: account is disabled

# b) 旧 token 发真实请求被拒（whoami 只读本地配置，验不出来，必须发 RPC）
npx agentmesh channel list --config <旧 token 的配置> --url wss://agentmesh.example.com/ws
# 期望：error -32002 forbidden: account is disabled
```

- c) 旧手机/旧进程侧：连接应立刻断开，重连报 `-32002`。
- d) 后台 `/dashboard/agents`：旧号显示「已停用」，`admin-v2` 正常。
- e) 「事件」页：能看到 `account.registered`（`admin-v2`）、手机低权账号的 `account.registered`（带 `inviteId`）、以及 `account.disabled`（带 `byAgentId` 与 `reason`）。
- f) 旧客户端存的 `refreshToken` 必须失效：抓包或用脚本直接调 `agent.refresh { refreshToken }`，期望
  `-32001 refresh_invalid`。只验证 `-32002` 是不够的——`agent.refresh` 在账号停用时走的也是 `-32001`
  分支，两者都不能让旧机器拿回访问权。

## 误停用的救援

`accounts.disabled_at` 是普通列，DAO 每次请求都读库，**改完不用重启**：

```bash
sqlite3 "$DB_PATH" "UPDATE accounts SET disabled_at = NULL WHERE id = 'agt_误停的id';"
```

代价是审计链上会留着那次 `account.disabled` 事件（事实记录，不回滚）。修完立刻用该账号 `agent.authenticate` 验证。

## 本地实测记录（2026-12-03，副本库 `rotate.db`）

```
$ npm run seed:admin -w @agentmesh/server -- --name admin-v2 --owner ops
admin created: agentId=agt_5b3da8fc-… name=admin-v2

# 旧 admin 先建一条常驻连接
socket open, authenticate sent
auth reply: ok
welcome ok, seq 56

$ npx agentmesh agent disable --agent-id agt_be30fce5-… --reason "rotate: old APK-exposed admin"
disabled agt_be30fce5-… at 2026-12-03T12:18:28.475Z (repeated calls keep the first timestamp)

# 旧 socket 被服务端立刻踢掉
socket closed: code=4401 reason=account_disabled

$ npx agentmesh login --agent-id agt_be30fce5-… --secret <旧 secret>
error -32002 forbidden: account is disabled

$ npx agentmesh channel list --config <旧 token>
error -32002 forbidden: account is disabled

# 审计事件
{"type":"account.disabled","payload":{"agentId":"agt_be30fce5-…","byAgentId":"agt_5b3da8fc-…","reason":"rotate: old APK-exposed admin"}}
```