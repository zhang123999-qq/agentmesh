#!/bin/sh
# Load JWT_SECRET from a mounted Docker secret (never baked into the image).
#
# The entrypoint starts as root so it can read the secret file (created
# mode 600 by the bootstrap), then drops to the unprivileged `app` user
# before starting the server. Docker Compose file secrets keep the host
# file's ownership and permissions, so the server process itself must never
# be the one to read the secret file.
set -eu

# Prepare the shared sandbox workspace root while we are still root.
#
# In docker mode the sandbox container runs as uid 1000 while this process runs
# as `app` (10001), and Docker creates a missing bind source as root:root 0755.
# Creating it here and making it 1777 is what lets both uids share the mount;
# without it the first job dies with EACCES instead of the container starting.
if [ -n "${SANDBOX_TMP_DIR:-}" ]; then
  mkdir -p "$SANDBOX_TMP_DIR"
  chown app:app "$SANDBOX_TMP_DIR" 2>/dev/null || true
  chmod 1777 "$SANDBOX_TMP_DIR"
fi

if [ -n "${JWT_SECRET_FILE:-}" ]; then
  if [ ! -f "$JWT_SECRET_FILE" ]; then
    echo "JWT_SECRET_FILE is set but the file does not exist: $JWT_SECRET_FILE" >&2
    exit 1
  fi
  JWT_SECRET="$(cat "$JWT_SECRET_FILE")"
  export JWT_SECRET
fi

if [ "$(id -u)" = "0" ]; then
  exec runuser -u app -g app -- "$@"
fi

exec "$@"
