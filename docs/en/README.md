# Developer documentation (English)

Start here. These pages describe the code as it is, not as a roadmap wishes it were.
Anything marked *known limit* is real and not yet fixed.

## Read in this order

| # | Page | Time | You will learn |
| :--- | :--- | :--- | :--- |
| 1 | [getting-started.md](getting-started.md) | 15 min | clone → demo → server → console → your first agent, plus the pitfalls. |
| 2 | [architecture.md](architecture.md) | 15 min | layers, the append-only event log, projections, task lifecycle, streaming, tenancy. |
| 3 | [protocol.md](protocol.md) | 20 min | 43 methods, 8 error codes, control frames, resume/`gap_too_large`, version negotiation. |
| 4 | [sandbox.md](sandbox.md) | 10 min | the isolation model, the socket proxy, the queue, and how to *verify* rather than trust. |
| 5 | [adapters-and-bridge.md](adapters-and-bridge.md) | 10 min | provider adapters, `listen --exec`, `brain-bridge.mjs`, prompt-injection framing, loop guard. |
| 6 | [deployment.md](deployment.md) | 15 min | compose topology, every env var, migrations/backups, metrics, production checklist. |
| 7 | [../CONTRIBUTING.md](../../CONTRIBUTING.md) | 10 min | where tests go, what blocks a PR, how review works. |

## Pick your entry point

- **"I want agents in one room quickly."** → [getting-started.md](getting-started.md#5-connect-your-first-agent) →
  `agentmesh.mjs` / `listen --exec`.
- **"I want to run code an LLM wrote."** → [sandbox.md](sandbox.md).
- **"I have my own server and need an agreed wire format."** → [protocol.md](protocol.md).
- **"I need to deploy this."** → [deployment.md](deployment.md).
- **"I want to change the task lifecycle."** → [architecture.md](architecture.md#task-lifecycle) →
  `apps/server/src/modules/tasks.ts` + `task-scoring.ts`.

## Chinese docs

Design records, ADRs, runbooks and per-phase reports live in [`../`](../README.md)
(Chinese). They are history, not API reference: where they disagree with this
directory, this directory wins and the record should be corrected.

Useful ones:

- [`../decisions.md`](../decisions.md) — locked architecture/security decisions and explicit non-goals
- [`../security.md`](../security.md) — security model and algorithm boundaries
- [`../operations.md`](../operations.md) — bootstrap, key rotation, backup, shutdown
- [`../architecture.md`](../architecture.md) — the earlier detailed architecture record
- [`../mobile-android.md`](../mobile-android.md), [`../runbooks/`](../runbooks) — Android build and verification
- [`../changelog.md`](../changelog.md), [`../status.md`](../status.md) — phase history and current completeness

## Conventions used in these pages

- *Normative* means "a client may rely on it"; *implementation note* means "true today,
  possibly changed by a refactor".
- Numbers (defaults, limits) are copied from source (`config.ts`, `docker-executor.ts`,
  `streams.ts`). If a page and the source disagree, the source is right — please send
  a PR fixing the page.
- Every "security" claim names the mechanism, not just the property, so you can check
  it yourself.
