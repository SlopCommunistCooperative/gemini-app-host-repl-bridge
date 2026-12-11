#!/bin/sh
set -eu

DATA_DIR="${HOST_REPL_DIR:-/data}"
TOKEN_FILE="${DATA_DIR}/token"

mkdir -p "${DATA_DIR}"

if [ ! -f "${TOKEN_FILE}" ]; then
  GENERATED_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  printf '%s\n' "${GENERATED_TOKEN}" > "${TOKEN_FILE}"
  chmod 600 "${TOKEN_FILE}"
  echo "[host-repl-hub] Generated initial bearer token and saved to ${TOKEN_FILE}" >&2
  echo "[host-repl-hub] Token: ${GENERATED_TOKEN}" >&2
fi

exec node /app/dist/cli/server.js "$@"
