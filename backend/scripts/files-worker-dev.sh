#!/usr/bin/env bash
set -Eeuo pipefail

# Development runner for the File ingestion worker.
#
# Compiles with `tsc` rather than running through `tsx`, for the same reason `dev.sh` does
# and it is worth restating because getting it wrong fails in a confusing way: Nest resolves
# constructor dependencies from the `design:paramtypes` metadata that TypeScript's
# `emitDecoratorMetadata` writes. esbuild-based loaders such as tsx do not implement that
# emit, so every injected dependency arrives as `undefined` and the worker dies on its first
# tick with "Cannot read properties of undefined (reading 'recoverExpired')" -- which reads
# like a bug in the consumer rather than a missing compiler feature.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${ACALYS_DEV_ENV_FILE:-.env}"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Copy .env.example and fill it in before running the worker." >&2
  exit 1
fi

npx tsc -p tsconfig.build.json --watch --preserveWatchOutput &
TSC_PID=$!

cleanup() {
  kill "$TSC_PID" 2>/dev/null || true
  wait "$TSC_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 240); do
  [[ -f dist/bin/files-worker.js ]] && break
  sleep 0.5
done
if [[ ! -f dist/bin/files-worker.js ]]; then
  echo "TypeScript did not produce dist/bin/files-worker.js in time." >&2
  exit 1
fi

exec node --watch-path=./dist --env-file="$ENV_FILE" dist/bin/files-worker.js
