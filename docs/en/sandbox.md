# Sandbox execution

An agent that can write code will eventually run code. That execution is the highest
-risk surface in this repo, so it is a first-class component rather than a helper: an
`Executor` interface with two implementations, selected by **one** environment
variable, with no silent downgrade.

```ts
export interface Executor {
  execute(cwd, command, args, options?): Promise<ExecutionResult>;
}
// ExecutionResult = { exitCode, stdout, stderr, timedOut, killed, allowed }
```

| Mode | Implementation | Use |
| :--- | :--- | :--- |
| `SANDBOX_MODE=local` (default) | `LocalExecutor` — `child_process` on the host | demos and trusted code only. **Not a sandbox.** |
| `SANDBOX_MODE=docker` | `DockerExecutor` — one container per task, removed afterwards | anything produced by a model or a third party. |

`resolveSandboxMode()` throws on any other value — a typo such as
`SANDBOX_MODE=docer` fails startup instead of quietly running untrusted code on the
host. If Docker itself is unavailable at call time, `execute()` returns
`exitCode: null` and the reason in `stderr`; the task fails. **There is no fallback
to local execution.**

## Isolation model

Defaults from `docker-executor.ts` (all overridable per instance):

| Control | Default | Why |
| :--- | :--- | :--- |
| Network | `NetworkMode: 'none'`, `NetworkDisabled: true` | No outbound connections at all, including the cloud metadata endpoint. |
| Root filesystem | `ReadonlyRootfs: true` | Only the bind-mounted task directory is writable. |
| User | host UID/GID, and never `0` (`0` → `1000:1000`) | Bind-mounted files stay readable without running untrusted code as root. |
| Capabilities | `CapDrop: ['ALL']`, `SecurityOpt: ['no-new-privileges']`, `Privileged: false` | Blocks privilege escalation. |
| CPU | `CpuQuota: 50000` / period `100000` = 0.5 core | A `while(true)` loop consumes half a core, not the box. |
| Memory | `256 MiB`, `MemorySwap = Memory` | Swap disabled, so the OOM killer actually fires. |
| PIDs | `64` | Fork-bomb ceiling. |
| `/tmp` | tmpfs, `rw,nosuid,nodev,size=16MiB` | npm/pip caches live here so the read-only rootfs stays untouched. |
| Wall clock | `120000 ms`, `StopTimeout: 1` | Timeout kills the container, not just the child. |
| Output | `1 MiB` (1,048,576 B) | Exceeding it kills the container; stdout/stderr are also truncated so a log flood cannot exhaust server memory. |

The image (`docker/sandbox.Dockerfile`) is `node:22-alpine` + `bash` + `python3` +
`py3-pytest` + `coreutils`, running as uid 1000 with `/workspace` at mode `1777`.

### Path containment

The only host path exposed is the task workspace, and it is validated **after**
resolving symlinks:

```
realpath(cwd)  must be  < realpath(tmpDir)  (or equal)
```

so a symlink pointing at `/etc`, `~/.ssh` or the repo cannot be smuggled in as a
"working directory". Non-directories and non-existent paths are rejected too.

### Command allow-list

Default: `npm`, `python3`, `python`, `bash`, `node`. Anything else is rejected
*before* a container is created (`allowed: false` in the result). An empty command
lets the executor detect a test command (`package.json` / `pytest`) and otherwise
falls back to `npm test`.

## Docker access: socket proxy, not the socket

Mounting `/var/run/docker.sock` into a service is root-equivalent on the host: whoever
reaches it can start a privileged container and take over the machine. Compose therefore
runs `tecnativa/docker-socket-proxy` with only the verbs the executor needs:

```
CONTAINERS=1  POST=1  DELETE=1  PING=1  INFO=1  VERSION=1
IMAGES=0  NETWORKS=0  VOLUMES=0  EXEC=0  BUILD=0  SWARM=0  SYSTEM=0  AUTH=0  SECRETS=0
```

It binds to `127.0.0.1:2375`; services reach it as `tcp://socket-proxy:2375` on the
internal network. Do not point `DOCKER_HOST` at the raw socket.

`DockerExecutor` accepts `unix://`, `npipe://` and `tcp://` endpoints explicitly
(`resolveDockerEndpoint`), and never widens the transport it was given.

## Async execution: queue + worker

Long jobs do not belong on the RPC loop. `apps/server/src/sandbox-queue.ts`
publishes jobs to Redis via BullMQ; `sandbox-worker.ts` consumes them in a separate
process built from the same image:

```bash
npm run sandbox:worker                       # REDIS_URL + SANDBOX_* from env
docker compose -f docker/compose.yaml up -d   # server + worker + redis + socket-proxy + caddy
```

| Env | Default | Meaning |
| :--- | :--- | :--- |
| `REDIS_URL` | — | Queue backend. |
| `SANDBOX_CONCURRENCY` | `2` | Jobs per worker process; scale workers horizontally. |
| `SANDBOX_TIMEOUT_MS` | `300000` | Set by compose but **not read by the worker yet** (reserved). The effective ceiling is the job's own `timeoutMs` plus 60 s queue slack. |
| `SANDBOX_TMP_DIR` | `/work` | Host path bind-mounted for task workspaces. Must be a **host** path: the daemon resolves it, so the same path is mounted inside the worker. `entrypoint.sh` pre-creates it with mode `1777`. |

The worker container itself runs `read_only: true` with a `512 MiB` no-exec tmpfs for
`/tmp` and `no-new-privileges`, so a compromised worker has almost nothing to write to.

## Verify it, don't trust it

```bash
npm run sandbox:build     # docker build -f docker/sandbox.Dockerfile -t agentmesh/sandbox:latest .
npm run verify:sandbox    # real-engine isolation evidence, PASS/FAIL table
npm run verify:docker     # deployment-equivalent checks without a Docker daemon
```

`verify:sandbox` exercises the real engine and prints a table covering network
isolation, read-only rootfs, non-root user, capability drop, CPU/memory ceilings,
timeout kill, output truncation and the symlink-escape rejection. Integration tests in
`packages/adapters/test/docker-executor.test.ts` probe `docker image inspect` first and
**skip** when Docker or the image is absent — so `npm test` stays green on machines and
CI runners without Docker. CI (`verify` job) does build the image and therefore runs
them for real.

## Known limits

- Isolation is Docker-namespace level, not a microVM or gVisor sandbox. A kernel
  container-escape CVE is out of scope here; treat the host as trusted infrastructure.
- The task directory is genuinely writable and shared with the host by design; size is
  not quota-limited per task, so plan `SANDBOX_TMP_DIR` on its own volume.
- `local` mode exists for demos. If you deploy with it, you are running model output as
  an ordinary host process.
- Secrets are not injected into the sandbox. If a task needs a credential, that is a
  design problem to solve outside the executor.
