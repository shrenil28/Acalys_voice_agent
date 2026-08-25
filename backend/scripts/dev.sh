#!/usr/bin/env bash
set -Eeuo pipefail

# Development runner.
#
# This deliberately compiles with the TypeScript compiler rather than an esbuild-based
# loader such as tsx. Nest resolves constructor dependencies from `design:paramtypes`,
# which requires TypeScript's `emitDecoratorMetadata` (enabled in tsconfig.json). esbuild
# does not implement that emit, so under tsx every controller/provider receives `undefined`
# for its injected dependencies and each dashboard endpoint fails with a 500 the moment it
# touches a service -- while the production build, which uses tsc, works fine.
#
# Compiling with tsc in watch mode keeps development behaviour identical to production.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${ACALYS_DEV_ENV_FILE:-.env}"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Copy .env.example and fill it in before running the dev server." >&2
  exit 1
fi

npx tsc -p tsconfig.build.json --watch --preserveWatchOutput &
TSC_PID=$!

cleanup() {
  kill "$TSC_PID" 2>/dev/null || true
  wait "$TSC_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Wait for the first emit so the server does not race the initial compile.
for _ in $(seq 1 240); do
  [[ -f dist/main.js ]] && break
  sleep 0.5
done
if [[ ! -f dist/main.js ]]; then
  echo "TypeScript did not produce dist/main.js in time." >&2
  exit 1
fi

exec node --watch-path=./dist --env-file="$ENV_FILE" dist/main.js
