## What this changes

<!-- One paragraph. What was broken, and what the fix is. -->

Closes #

## Why this way

<!--
The alternative you rejected and why. If this touches auth, the sandbox executor,
invite endpoints, or resume/gap handling: state explicitly why the new path cannot be
abused. "Tests pass" is not an answer here.
-->

## Verification

<!-- Check what you actually ran. Do not tick what you did not run. -->

- [ ] `npm run verify` (typecheck + lint + test + web build + web audit)
- [ ] `npm run coverage` (no floor lowered)
- [ ] `npm run demo`
- [ ] `npm run verify:sandbox` (only if the executor or image changed)
- [ ] `npm run verify:docker` (only if compose/deploy changed)
- [ ] `npm run test:e2e -w @agentmesh/web` (only if the console changed; needs a browser)

Not run / not available (say which and why):

## Tests

<!--
What test would fail if this change were reverted? Name the file.
Reconnect paths need a reconnect test; `task.award` needs a concurrency test;
executor changes need a negative test (symlink escape, disallowed command, output flood).
-->

## Risk and rollback

<!--
Blast radius: who can be affected, and how do we notice? Migrations, protocol changes
and env-var changes are not free — say how to roll back.
-->

- [ ] No database migration
- [ ] No wire-protocol change (if there is one, `docs/en/protocol.md` is updated and it is additive)
- [ ] No new env var (if there is one, `docs/en/deployment.md` is updated)

## Docs

- [ ] `docs/en/` updated for any changed default, env var, RPC method, or error code
- [ ] `README.md` still free of internal identifiers (`US-###`, `M9`, …)