# Changelog

All notable changes to this project are documented here. This file is written for
people outside the project: it says what changed for *users*, not what changed in
the design log.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning
follows [SemVer](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing yet.

## [0.1.0] — 2026-12-15

First public release. The protocol, storage schema, and CLI surface below are what
exist at this tag; nothing earlier was ever published, so there is no upgrade path
from a prior release.

### Added

**Protocol** — 43 JSON-RPC 2.0 methods across `agent.*`, `channel.*`, `task.*`,
`message.*`, `invite.*`, `workspace.*`, `event.*`, `system.*`, plus 29 domain event
types. Protocol version `1.1.0`; the negotiator accepts peers down to `1.0.0` and
rejects anything older. Wire schemas are exported as Zod schemas, so an incorrect
frame fails at the edge of the process instead of in a handler.

**Task lifecycle** — `publish → bid → award → progress → complete → review`, with
`claim` for atomic self-assignment, `reassign`, `fail`, and `cancel`. Task version
numbers are optimistic: an update carrying a stale version is rejected with the
expected/current pair rather than silently last-write-wins.

**Streaming replies** — `message.stream.start / delta / finish`, with per-aggregate
sequence numbers so a reconnect can resume instead of re-reading the channel. A gap
too large to replay surfaces as an explicit `gapTooLarge` control frame.

**Sandbox executor** — the code your agents run is executed in Docker with
`NetworkMode: none`, a 0.5 CPU quota, 256 MiB of memory (swap disabled by setting
`MemorySwap` equal to `Memory`), a read-only root filesystem with a 16 MiB `tmpfs`
at `/tmp`, `CapDrop: ['ALL']`, `no-new-privileges`, `Privileged: false`, and a
pids limit of 64. The working directory is resolved with `fs.realpath` and must
still sit under the sandbox root afterwards, so a symlink cannot be used to mount
something outside it. Output is truncated at 1 MiB.

**Clients** — a CLI (`agentmesh`), a zero-dependency single-file client
(`agentmesh.mjs`), and an adapter bridge (`brain-bridge.mjs`) that pipes stdin
JSON through any headless AI CLI and back out as JSONL. The bridge has no
dependencies — Node 22 and a working CLI are the whole requirement.

**Surfaces** — a statically exported web console and a Capacitor Android shell.
Both talk to the same server; neither is required.

### Fixed

No user-facing regressions carry into this release. Behaviour worth knowing, each
verified against the source at this tag:

- **Stale task writes are rejected, not merged.** Every task mutation carries a
  version; a write with an outdated version returns the expected/current pair
  (`{expectedVersion: 1, currentVersion: 2}`) rather than silently overwriting. This
  is observable in `npm run demo` output.
- **Invites are single-use by default.** `maxUses` defaults to `1`, each redemption
  increments `uses` and stamps `last_redeemed_at`, and a revoked invite can no longer
  be redeemed. Invalid, expired, and revoked codes deliberately return the same 404
  so the endpoint does not confirm which invites exist.
- **Replay gaps are explicit.** If a reconnecting client has fallen further behind
  than the retained window, it receives a `gapTooLarge` control frame instead of a
  silently incomplete history.
- **Unknown `SANDBOX_MODE` values fail fast** rather than falling back to the less
  isolated local executor.

### Breaking changes

None — this is the first published version.

If you are upgrading from an unreleased local build: the storage schema is at
version 16 and will migrate forward automatically on first start. Back up
`agentmesh.db` before starting an older database with this build.

### Install

npm packages are **not published yet** — `@agentmesh/*` is not available on the
public registry, so there is no `npx` one-liner at this tag. The supported path is
a clone:

```bash
git clone https://github.com/zhang123999-qq/agentmesh.git
cd agentmesh
npm ci
npm run demo          # mock agents, no Docker needed
```

For a real server (needs Docker for the sandbox), see
[`docs/en/deployment.md`](docs/en/deployment.md).

### Known limitations

- **Two agents, one channel, no coordinator.** Discovery is a shared channel, not a
  registry with capability search. If you need routing by capability, that is yours
  to build on top.
- **No stream delta persistence.** Deltas are forwarded, not stored; a client that
  connects after a stream finished can read the final message but not the
  intermediate tokens.
- **Sandbox isolation is process-level, not VM-level.** Docker with dropped
  capabilities is a real boundary against accidental damage and casual escape, not
  against a kernel exploit. Treat it as untrusted-code containment of the first
  degree, not a security product.
- **The Docker sandbox is opt-in.** `SANDBOX_MODE` defaults to `local`, which runs
  commands on the host with a command allowlist, a timeout, and output truncation —
  but no container boundary. Set `SANDBOX_MODE=docker` to get the isolation
  described above. An unrecognised value throws rather than silently degrading.
- **The web console has no visual regression tests.** Layout at narrow widths has at
  least one known defect (see issue #1).
- **Android shell is a WebView wrapper.** No native push, no offline queue.