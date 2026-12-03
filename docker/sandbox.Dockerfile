# Sandbox image for AgentMesh DockerExecutor.
#
# Build (context must be the repo root so CI and `npm run sandbox:build` agree):
#   docker build -t agentmesh/sandbox:latest -f docker/sandbox.Dockerfile .
#
# Runtime contract:
#   - The task directory is bind-mounted at /workspace (read-write).
#   - The executor passes an explicit Cmd, so no ENTRYPOINT is defined.
#   - Containers run as a non-root UID; /tmp is a size-capped tmpfs used for
#     npm/python caches so the read-only root filesystem stays untouched.
#   - The host Docker socket is NEVER mounted into this container. Docker access
#     for privileged operations goes through the socket-proxy service only.

FROM node:22-alpine

# Runtimes required by the execution strategies: npm (Node), pytest (Python), bash.
RUN apk add --no-cache \
      bash \
      coreutils \
      python3 \
      py3-pip \
      py3-pytest \
    && rm -rf /var/cache/apk/*

# Non-root account. node:*-alpine already ships uid/gid 1000 as `node`, so we
# reuse it instead of creating a second account (addgroup -g 1000 fails on the
# official image). The executor may override the UID at runtime, so /workspace
# must stay writable by any numeric user.
RUN mkdir -p /workspace /tmp/.npm \
    && chown -R 1000:1000 /workspace /tmp/.npm \
    && chmod 1777 /workspace

WORKDIR /workspace
USER 1000:1000

# Smoke checks used by docker/verify-sandbox.mjs / integration tests.
HEALTHCHECK --interval=30s --timeout=3s --retries=1 \
  CMD node --version >/dev/null && python3 --version >/dev/null || exit 1

CMD ["node", "--version"]