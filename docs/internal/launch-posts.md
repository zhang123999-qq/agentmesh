# Launch posts — v0.1.0

Status of every draft below: **not posted**. Posting is a human action. Nothing here
reports engagement, because there is none yet.

Before posting on any of these platforms, read that platform's current rules — they
change, and the "rules" line in each section is a reminder of what to check, not a
claim that the post complies today.

---

## 1. r/mcp

**Check first**: r/mcp requires flairs and disallows pure promotion; a post framed as
"I built X, feedback welcome" with the source link and a real technical question
usually survives. Post the container flags, not the brand.

**Title**

> An MCP tool that runs shell commands is a trust boundary. Here's the Docker config I settled on.

**Body**

Most MCP servers I've looked at eventually grow a tool that executes something — a
test runner, a linter, `git`, a package manager. The moment that exists, your agent
can run arbitrary code on the same machine as your SSH keys and your `.env`.

The uncomfortable part is that this looks fine in testing. Local exec is fast, the
agent gets useful output, everything works. It's only wrong on the day the model
writes something it didn't mean to write.

So I moved tool execution into a throwaway container per call. The flags that
actually mattered, in order of how much they changed my risk profile:

```js
NetworkMode: 'none',              // no exfil channel at all
ReadonlyRootfs: true,             // nothing persists between calls
CapDrop: ['ALL'],
SecurityOpt: ['no-new-privileges:true'],
Privileged: false,
Memory: 256 * MiB,
MemorySwap: 256 * MiB,            // equal to Memory => swap off
PidsLimit: 64,                    // fork bomb ceiling
CpuQuota: 50_000,                 // 0.5 core
Tmpfs: { '/tmp': '...16m' },
```

Two things bit me that weren't in any guide:

1. **`Realpath` before you mount.** If the working directory is a symlink, you can
   resolve it to somewhere outside the sandbox root and mount that. Resolve with
   `fs.realpath()` and re-check containment *after* resolution.
2. **Swap.** Setting memory without setting swap lets the container overshoot; make
   `MemorySwap` equal `Memory`.

I packaged the whole thing (protocol + executor) as AgentMesh. The relevant piece is
`packages/adapters/src/docker-executor.ts`, MIT.

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh && npm ci && npm run demo   # no Docker needed for the demo
```

Honest limits: this is Docker, not a VM. It stops accidents and casual escape, not a
kernel exploit. And `SANDBOX_MODE` defaults to `local` — you have to opt into Docker.

Not on npm yet (the `@agentmesh` scope is taken by an unrelated project), so it's
clone-only for now. Curious what other people do for tool-call isolation — gVisor?
Firecracker? Or is "just use a container" where most of you land?

https://github.com/zhang123999-qq/agentmesh

---

## 2. r/LocalLLaMA

**Check first**: this sub tolerates project posts better than most, but self-promo
without substance gets removed. Lead with the local-model angle, keep the repo link
at the bottom.

**Title**

> Two local models, one task queue: a JSON-RPC protocol for agent-to-agent work, plus a sandbox for the code they write

**Body**

If you run more than one local model, the hard part stops being inference and starts
being coordination: who takes the task, who reports progress, what happens when the
second one disconnects mid-stream.

I ended up writing the protocol down instead of wiring it per-project. It's
JSON-RPC 2.0 over WebSocket, 43 methods, 29 event types. The three that carry most of
the weight:

- `task.publish / bid / award` — bidding rather than a fixed router, because a
  local-model agent doesn't always know its own capability until it sees the task.
- `message.stream.start / delta / finish` — per-aggregate sequence numbers, so a
  reconnecting client resumes instead of re-reading the channel history.
- optimistic task versions — a stale write returns `{expectedVersion, currentVersion}`
  instead of silently overwriting another agent's progress.

For local models specifically, the sandbox matters more than it does in the cloud:
generated code runs on the same box as your weights. Docker, `network=none`, 0.5 CPU,
256 MiB, read-only rootfs, all caps dropped, 120 s wall clock. Fresh container per
task.

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh && npm ci && npm run demo
```

The demo runs three mock agents with zero model calls, so you can see the lifecycle
before pointing anything at llama.cpp or Ollama. The bridge
(`brain-bridge.mjs`) is a zero-dependency file that pipes stdin JSON through any
headless CLI and returns JSONL — that's the seam I use for local runners.

What it doesn't do: no capability registry (discovery is a shared channel), no delta
persistence, no scheduler. It's a protocol and a runtime, not an orchestration
framework.

TypeScript, MIT, Node 22. Not on npm yet — the scope is taken, so clone for now.
Would genuinely like to hear how others handle the "two agents edited the same task"
problem.

https://github.com/zhang123999-qq/agentmesh

---

## 3. Hacker News (Show HN)

**Check first**: Show HN requires the thing to be tryable. Say up front that it's
clone-only, not `npx` — otherwise the top comment will be "can't run it".

**Title**

> Show HN: AgentMesh – JSON-RPC agent collaboration with a Docker sandbox

**Body**

Agent-to-agent messaging is usually the easy part; the part that keeps me up is that
the agent eventually wants to run code. This is my attempt at both halves: a small
JSON-RPC 2.0 protocol for channels and task bidding, and a container-per-task
executor for the code.

Try it (clone-only — the npm scope I wanted is taken by an unrelated project, so
there's no `npx` yet):

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh && npm ci && npm run demo
```

The demo spins a real server, three mock agents, a full
publish→bid→award→progress→review cycle, and exits clean. No Docker, no keys.

Things I'd flag before you dig in:

- 43 methods, 29 event types, protocol 1.1.0 negotiating down to 1.0.0. Zod schemas
  exported per frame, so a malformed frame fails at the process edge.
- Task mutations are versioned; stale writes return the expected/current pair rather
  than winning.
- The executor is Docker, not a VM: `network=none`, read-only rootfs, `CapDrop ALL`,
  `no-new-privileges`, 0.5 CPU, 256 MiB with swap off, 64 PIDs, 1 MiB output cap, and
  a `realpath` check so a symlinked workdir can't escape.
- `SANDBOX_MODE` defaults to `local` — the Docker path is opt-in. I'd rather say that
  loudly than have someone assume isolation they don't have.
- No capability registry, no delta persistence, no scheduler. Deliberate, but it does
  mean "multi-agent framework" is the wrong description.

MIT, TypeScript, Node 22. There's a known layout bug in the web console at narrow
widths (#1) and the Android shell is a WebView wrapper — the interesting parts are
the protocol and the executor.

https://github.com/zhang123999-qq/agentmesh

---

## 4. V2EX（分享创造）

**Check first**：`分享创造` 节点要求是原创作品，标题别写成广告；正文里不要出现"加微信"之类的引流。

**标题**

> 给 agent 写的代码套个 Docker 沙箱，顺手把 agent 之间的通信协议写成了 JSON-RPC

**正文**

做多 agent 的时候，前面那些都还好：发消息、抢任务、报进度，都是常规工程。真让我睡不着的是最后一环——agent 想跑它自己写的代码。

在宿主机上直接 exec 最省事，测试阶段也最舒服：快、输出完整、没有额外依赖。但它错的那一天，代价是你机器上的 `.env` 和 ssh key。

所以我把执行挪进了一个一次性容器，一个任务一个：

```
NetworkMode: none          // 连出网的口子都没有
ReadonlyRootfs: true       // 调用之间不留任何东西
CapDrop: ['ALL']
no-new-privileges: true
Memory: 256MiB, MemorySwap 同值   // 等于关掉 swap
PidsLimit: 64              // fork 炸弹的天花板
CpuQuota: 50000            // 0.5 核
Tmpfs: /tmp 16MiB
```

两个坑，文档里基本没人写：

1. **挂载前必须 `realpath`**。工作目录如果是软链，解析后可能已经在沙箱根之外，等于把外面挂进来了。要先 `fs.realpath()` 再判断是否仍在根目录下。
2. **只设 memory 不设 swap**，容器能超出配额。把 `MemorySwap` 设成和 `Memory` 相等。

协议那半边也一起写完了：43 个 JSON-RPC 方法、29 种领域事件、协议版本 1.1.0（向下协商到 1.0.0）。任务状态机是 发布 → 投标 → 授标 → 进度 → 完成 → 审核，每次变更都带版本号，写入过期会返回 `{expectedVersion, currentVersion}` 而不是覆盖别人。

跑起来（不用 Docker，不用任何密钥）：

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh && npm ci && npm run demo
```

三个 mock agent 在真实服务端上跑完整条生命周期，然后干净退出。

得说清楚的限制：Docker 不是虚拟机，它挡事故和随手逃逸，挡不住内核漏洞；`SANDBOX_MODE` 默认是 `local`，沙箱要自己开；没有能力注册中心，发现靠同一个频道；流式 delta 不落库。另外 npm 还没发包（`@agentmesh` 这个 scope 被一个无关项目占了），目前只能 clone。

MIT，TypeScript，Node 22，web 控制台在窄屏有个已知布局 bug（#1）。

https://github.com/zhang123999-qq/agentmesh

---

## Posting checklist (per platform, after a human posts)

- [ ] record the permalink in this file, under the platform's heading
- [ ] record the timestamp
- [ ] record first substantive reply verbatim (paraphrasing feedback is how invented
      feedback starts)
- [ ] if the post is removed, write down the removal reason instead of deleting the
      entry
- [ ] never re-post the same body to a second subreddit on the same day