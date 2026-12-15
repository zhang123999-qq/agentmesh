# Internal records

Everything in this directory (and in `docs/`, `docs/reports/`, `docs/runbooks/`) is an
**internal working record**, not public API documentation.

## The rule

| Audience | Where | Language |
| :--- | :--- | :--- |
| External users, reviewers, integrators | [`../../README.md`](../../README.md), [`../en/`](../en/) | English |
| Maintainers, contributors doing design archaeology | `docs/`, `docs/reports/`, `docs/runbooks/` | Chinese |

**The public README and `docs/en/` must not contain internal identifiers** —
requirement numbers (`US-###`), milestone sign-off labels (`M9`), container/workspace
names, or PRD references. Those belong here, where a reader has already opted into
project history.

Verified state at the time of writing:

```bash
# must print nothing
grep -nE "US-[0-9]+|M9|prd\.json" README.md docs/en/*.md
```

## Where the internal notation actually lives

| Notation | Meaning | Canonical location |
| :--- | :--- | :--- |
| `US-###` | Requirement/story identifier used during development | [`../status.md`](../status.md), [`../reports/`](../reports/) |
| `M1`…`M9` | Milestone sign-off checkpoints; `M9` = runtime sign-off on real Docker | [`../operations.md`](../operations.md) |
| `schema vN` | SQLite migration version | [`../status.md`](../status.md), `packages/store/src/migrations.ts` |
| `RPC 43/43` | Registered-method coverage count | `packages/protocol/src/methods.ts` |

Phase reports under [`../reports/`](../reports/) are append-only: they record what was
true on a given date, including numbers that have since drifted. Do not "fix" an old
report to match today's baseline — add a new one.

## When something becomes public

If an internal record starts being cited by `docs/en/`, promote the *content* into
`docs/en/` (rewritten for an outside reader, without the identifiers) and leave the
original here as history. The two must not be edited in parallel.

## Files in this directory

| File | Purpose |
| :--- | :--- |
| [`release-runbook.md`](release-runbook.md) | Release procedure for v0.1.0: preconditions, tag steps, sandbox image build/push, rollback |
| [`release-notes-v0.1.0.md`](release-notes-v0.1.0.md) | Draft release notes, kept in sync with `CHANGELOG.md` |
| [`launch-posts.md`](launch-posts.md) | Draft posts for r/mcp, r/LocalLLaMA, HN and V2EX — **none published** |