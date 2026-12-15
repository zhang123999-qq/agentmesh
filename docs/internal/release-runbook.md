# Release runbook — v0.1.0

Everything in this file is a command a human runs. Some of them publish to the
outside world; none of them were executed by an agent, and nothing here should be
treated as done until the command actually ran.

## 0. Preconditions that are not met yet

| Blocker | State | What has to happen |
| :--- | :--- | :--- |
| npm package name | `@agentmesh` scope belongs to an unrelated project (`@agentmesh/sdk` 0.1.0–0.1.2, published 2026-02-01, maintainer `amitaykeisar`) | pick a scope/name, then rename in 3 manifests + imports |
| npm login | `npm whoami` → `ENEEDAUTH`; default registry is `registry.npmmirror.com` (cannot publish) | `npm login --registry https://registry.npmjs.org/` |
| Docker CLI | not installed on the build machine | install Docker, or build elsewhere |
| Docker Hub repo | does not exist | create public repo `<owner>/agentmesh` |
| git push | 2 commits ahead of `origin/main` | `git push` (see step 3) |

## 1. npm publish

Names that were verified free at the time of writing (`npm view <name>` → E404):
`agentmesh`, `agentmesh-protocol`, `agentmesh-cli`, `@agentmesh-dev/protocol`,
`@zhang123999/agentmesh-protocol`.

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
docker build -f docker/Dockerfile -t <dockerhub-owner>/agentmesh:0.1.0 .
docker tag <dockerhub-owner>/agentmesh:0.1.0 <dockerhub-owner>/agentmesh:latest
docker push <dockerhub-owner>/agentmesh:0.1.0
docker push <dockerhub-owner>/agentmesh:latest

docker build -f docker/sandbox.Dockerfile -t agentmesh/sandbox:latest .
docker push <dockerhub-owner>/agentmesh-sandbox:latest
```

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