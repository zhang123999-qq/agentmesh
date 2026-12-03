# Sandbox image for AgentMesh DockerExecutor.
#
# Build:
#   docker build -t agentmesh/sandbox:latest -f docker/sandbox.Dockerfile docker
#
# Runtime contract:
#   - The task directory is bind-mounted at /workspace (read-write).
#   - The executor passes an explicit Cmd, so no ENTRYPOINT is defined.
#   - Containers run as a non-root UID; /tmp is a size-capped tmpfs used for
#     npm/python caches so the read-only root filesystem stays untouched.

FROM node:22-alpine

# Runtimes required by the execution strategies: npm (Node), pytest (Python), bash.
RUN apk add --no-cache \
      bash \
      coreutils \
      python3 \
      py3-pip \
      py3-pytest \
    && rm -rf /var/cache/apk/*

# Non-root account. The executor may override the UID at runtime, so the
# workspace must be writable by any numeric user.
RUN addgroup -g 1000 sandbox \
    && adduser -D -u 1000 -G sandbox -h /tmp -s /bin/bash sandbox \
    && mkdir -p /workspace /tmp/.npm \
    && chown -R 1000:1000 /workspace /tmp/.npm \
    && chmod 1777 /workspace

WORKDIR /workspace
USER 1000:1000

# Smoke checks used by docker/verify-sandbox.mjs / integration tests.
HEALTHCHECK --interval=30s --timeout=3s --retries=1 \
  CMD node --version >/dev/null && python3 --version >/dev/null || exit 1

CMD ["node", "--version"]