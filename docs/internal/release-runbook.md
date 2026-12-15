# Release runbook — v0.1.0

Everything in this file is a command a human runs. Some of them publish to the
outside world; none of them were executed by an agent, and nothing here should be
treated as done until the command actually ran.

## 0. Preconditions that are not met yet

| Blocker | State | What has to happen |
| :--- | :--- | :--- |
| npm account | **no npm account exists for this project yet** (`npm whoami --registry=https://registry.npmjs.org/` → `ENEEDAUTH` on the build machine). Nothing below can be published until an account is created. | `npm adduser --registry https://registry.npmjs.org/`, then decide who owns the package |
| npm package name | only *availability on the public registry* was checked (see §1). **Availability is not ownership** — a 404 means nobody has published that name, not that it is reserved for us. `agentmesh-sdk` is already taken (0.6.0), so the sdk package needs a different name than the obvious one. | pick a name from §1 once an account exists |
| default registry | the build machine's default is `registry.npmmirror.com`, a mirror that cannot publish | pass `--registry https://registry.npmjs.org/` or rely on the manifests' `publishConfig` |
| Docker CLI | not installed on the build machine | install Docker, or build elsewhere |
| Docker Hub repo | does not exist | create public repo `<dockerhub-owner>/agentmesh` |
| git push | this branch may be ahead of `origin/main` by any number of commits | run `git status` / `git log origin/main..HEAD` to see the real count; do not assume a fixed number |

## 1. npm publish

Name availability, checked against `https://registry.npmjs.org/` (a 404 means
"unpublished", **not** "reserved for us"):

| name | registry state |
| :--- | :--- |
| `agentmesh` | not found (404) |
| `agentmesh-protocol` | not found (404) |
| `agentmesh-client` | not found (404) |
| `agentmesh-sdk` | **taken — 0.6.0 already published** |
| `@agentmesh/sdk` | **taken — 0.1.2, unrelated project** |

So the sdk package cannot be called `agentmesh-sdk`. Workable bare-name sets:

- `agentmesh` + `agentmesh-protocol` + `agentmesh-client` (cleanest, but the
  unscoped name is the most likely to be squatted later)
- a scope you create yourself (`@<your-npm-user>/…`), which guarantees availability
  but lengthens every install command

Do not assume any of these is yours until you have published it. Availability at
one moment says nothing about who will take it tomorrow.

Pick one, apply it to `packages/protocol`, `packages/sdk`, `apps/cli` (and their
importers), then:

```bash
# 1. sanity: what actually ships
npm pack --dry-run -w @agentmesh/protocol
npm pack --dry-run -w @agentmesh/sdk
npm pack --dry-run -w @agentmesh/cli

# 2. publish in dependency order
npm publish -w @agentmesh/protocol --access public
npm publish -w @agentmesh/sdk      --access public
npm publish -w @agentmesh/cli      --access public
```

All three manifests already carry `publishConfig: { access: public, registry:
https://registry.npmjs.org/ }` and `engines.node >= 22`, so publishing from a
npmmirror-configured machine still goes to the public registry.

Verify each, then record the URL:

```bash
npm view <name> version dist.tarball
```

If `0.1.0` is already taken for the chosen name, bump to `0.1.1` before publishing —
do not republish over an existing version.

## 2. Docker image

`docker/Dockerfile` is already multi-stage, runs as uid 10001, ships a healthcheck,
and exposes 8787. `docker/sandbox.Dockerfile` is the image the executor spawns.

```bash
# server image
docker build -f docker/Dockerfile -t <dockerhub-owner>/agentmesh:0.1.0 .
docker tag  <dockerhub-owner>/agentmesh:0.1.0 <dockerhub-owner>/agentmesh:latest
docker push <dockerhub-owner>/agentmesh:0.1.0
docker push <dockerhub-owner>/agentmesh:latest
```

The sandbox image is built under a **local** tag and pushed under a **Hub**
tag — the executor's default image name is `agentmesh/sandbox:latest`, which is
not a Hub repository path. Build it locally, retag to the Hub name, then push:

```bash
# sandbox image — build local, retag, push
docker build -f docker/sandbox.Dockerfile -t agentmesh/sandbox:latest .
docker tag  agentmesh/sandbox:latest <dockerhub-owner>/agentmesh-sandbox:0.1.0
docker tag  agentmesh/sandbox:latest <dockerhub-owner>/agentmesh-sandbox:latest
docker push <dockerhub-owner>/agentmesh-sandbox:0.1.0
docker push <dockerhub-owner>/agentmesh-sandbox:latest
```

Note the push fails with "tag does not exist" if you skip the two `docker tag`
lines — the build tag and the push tag must match, and here they deliberately
differ so the local name stays the one the executor expects.

After pushing, point the executor at the Hub image. There is **no `SANDBOX_IMAGE`
environment variable** — the image is selected by `DockerExecutorOptions.image`,
whose default is the hard-coded `agentmesh/sandbox:latest` (see
`packages/adapters/src/docker-executor.ts`, `DEFAULTS.image`). So the reliable
path, without changing code, is to pull the Hub image under the local name:

```bash
docker pull <dockerhub-owner>/agentmesh-sandbox:latest
docker tag  <dockerhub-owner>/agentmesh-sandbox:latest agentmesh/sandbox:latest
```

`docker/verify-sandbox.mjs` also hard-codes `agentmesh/sandbox:latest`, so
retagging is what makes both the runtime and the verification script agree.

If you would rather deploy the Hub tag directly, that means changing
`DEFAULTS.image` (or passing `image` where the executor is constructed) — a code
change, not a runtime toggle.

Then re-run the two verifications that were impossible here:

```bash
SANDBOX_MODE=docker npm run verify:sandbox
npm run verify:docker
```

### Pulls: how to read the number, honestly

Public pull count comes from the Docker Hub API, not from the web page:

```bash
curl -s https://hub.docker.com/v2/repositories/<dockerhub-owner>/agentmesh/ | jq .pull_count
```

Record it weekly with the date attached — a bare number is worthless without a
timestamp. Suggested cadence: every Monday, one line in `docs/status.md`:

```
2026-12-21  docker pulls: <n>  (agentmesh:latest)
```

Never write a pulls number that came from anywhere but that endpoint.

## 3. Git push, tag, Release

```bash
git push origin main
git tag -a v0.1.0 -m "v0.1.0 — first public release"
git push origin v0.1.0

gh release create v0.1.0 \
  --title "v0.1.0" \
  --notes-file docs/internal/release-notes-v0.1.0.md
```

`CHANGELOG.md` at the repo root is the source of truth for the notes; the file
above is the release-page rendering of it. Keep them in sync by editing CHANGELOG
first.

## 4. After publishing

- Add the npm and Docker badges to `README.md` **only after** the URLs resolve.
- Replace the "Install status" note in the README (currently: packages unpublished)
  with the real install command.
- Update the `Status` table: `npm` and `Docker image` rows go from *not published*
  to the versions actually published.