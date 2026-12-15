# Contributing

Thanks for taking the time. This repo has an unusually strict gate for a project its
size, so this page is mostly about *what will block your PR* and how to run the same
checks locally.

## Ground rules

- **No gate may be weakened.** Do not lower coverage floors, add `eslint-disable`
  without a one-line justification, switch a required CI job to advisory, or widen
  `catch (e: any)`. A PR that improves a feature while relaxing a check will be asked
  to split.
- **`@agentmesh/protocol` is the single source of truth.** Do not hand-write a
  parallel type for a wire shape; add or change the zod schema and let the type flow.
- **Never commit secrets, tokens, `.env` files or database files.** `data/`,
  `secrets/`, `coverage/` are ignored.
- **New behaviour needs a test at the right level** (see the table below). Untested
  happy paths are the most common review comment.
- **Security-sensitive areas** (auth, sandbox executor, invite endpoints, resume/
  gap handling) need an explicit "why this cannot be abused" paragraph in the PR
  description, not just green tests.

## Dev setup

```bash
npm ci --include=dev
npm run build
npm test              # fast-ish inner loop
npm run verify        # the full local gate, identical to CI `verify`
```

Node ≥ 22 is required. `npm ci` is mandatory in CI; local `npm install` is fine but
will drift the lockfile, so revert lock changes you did not intend.

## Where tests belong

| Layer | Location | Runner | What it must cover |
| :--- | :--- | :--- | :--- |
| Schema / protocol | `packages/protocol/test` | vitest | envelope validation, method params, error mapping, version negotiation. |
| Persistence | `packages/store/test` | vitest | migrations, DAO round-trips, constraint behaviour. |
| Domain | `packages/core/test` | vitest | reducers, replay, snapshots, CRDT semantics. |
| Client | `packages/sdk/test` | vitest (real server in-process) | resume, dedupe, gap policy, typed errors. |
| Execution | `packages/adapters/test` | vitest + real Docker when available | isolation flags, path containment, timeout, output budget. Skips without Docker. |
| RPC + WS | `apps/server/test` | vitest | dispatch, auth, rate limits, lifecycle CAS, resume, hash chain. |
| CLI | `apps/cli/test` | vitest | flag parsing, config precedence, output tags. |
| Web | `apps/web/test` | vitest (node env) | seq registry, error mapping, live/history dedupe. |
| Browser e2e | `apps/web/e2e` | Playwright | login → channel → message against a real stack. Not in `verify`. |

Rules that follow from the architecture:

- Anything touching `seq`, resume or streams needs a **reconnect** test, not only a
  happy-path test.
- Anything touching `task.award` needs a **concurrency** test (two racers, one
  `-32007`).
- Anything touching the executor needs a **negative** test (symlink escape, disallowed
  command, output flood) — the failure path is the feature.

## Running individual packages

```bash
npm run build -w @agentmesh/protocol      # build one workspace (bottom-up order matters)
npm test -w @agentmesh/server             # test one workspace
npm test -w @agentmesh/server -- src/auth # pass a path filter through to vitest
npm run typecheck --workspaces --if-present
npm run coverage                          # per-package report in coverage/
```

Docker-dependent checks:

```bash
npm run sandbox:build
npm run verify:sandbox
npm run verify:docker
npm run verify:queue                      # queue + worker against Redis
```

## Commit and PR conventions

- One logical change per PR. "Fix the bug" and "rename 40 files" do not belong
  together.
- Commit subject: imperative, ≤ 72 chars (`fix(resume): send lastSeenEpoch on reconnect`).
- Body: what was broken, why this fix, what you verified. If you could not run a gate
  (no Docker, no Android SDK), say so explicitly — silently skipping is worse than
  admitting a gap.
- Reference the issue (`Closes #123`).
- Docs: if you change an env var, RPC method, error code or default, update
  `docs/en/` in the same PR. The English docs are normative; the Chinese records under
  `docs/` are design history and may lag.

## What review looks like

1. CI must be green on all four jobs (`verify`, `web-e2e`, `coverage`, and
   `docker.yml` when the executor or image changes).
2. A reviewer reads the diff for **intent**, then asks whether the tests would fail
   if the fix were reverted. A test that passes both ways is not a test.
3. Security-sensitive diffs get a second reader.
4. Anything that changes the wire format ships with a `MINOR` protocol bump note in
   `docs/en/protocol.md` and a compatibility statement.

## Reporting bugs and vulnerabilities

- Normal bugs: open an issue with the command, the version/commit, the observed
  output and the expected output. Reproducible beats detailed.
- **Security issues**: do not open a public issue. Send a private report describing
  impact and a minimal reproduction; avoid including live credentials or customer data.

## Code style

- TypeScript strict, ESM (`"type": "module"`), `moduleResolution: NodeNext` — relative
  imports must end in `.js`.
- No `any` in new code; `unknown` + narrowing instead.
- Public API changes need a doc comment explaining the *why*, not the signature.
- Prefer pure functions for anything domain-shaped (scoring, reducers) so they can be
  tested without a server.
