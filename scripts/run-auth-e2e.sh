#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_PID_FILE="${ACALYS_E2E_BACKEND_PID_FILE:-/tmp/acalys-e2e-backend.pid}"
BACKEND_LOG="${ACALYS_E2E_BACKEND_LOG:-/tmp/acalys-e2e-backend.log}"
FRONTEND_LOG="${ACALYS_E2E_FRONTEND_LOG:-/tmp/acalys-e2e-frontend.log}"
BACKEND_URL="${ACALYS_E2E_BACKEND_URL:-http://127.0.0.1:4100}"
FRONTEND_URL="${PLAYWRIGHT_BASE_URL:-http://localhost:3000}"

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${REDIS_URL:?REDIS_URL is required}"

export NODE_ENV=production
export HOST=127.0.0.1
export PORT=4100
export DASHBOARD_ORIGIN="${DASHBOARD_ORIGIN:-http://localhost:3000}"
export SESSION_COOKIE_NAME="${SESSION_COOKIE_NAME:-__Host-acalys_session}"
export PLAYWRIGHT_BASE_URL="$FRONTEND_URL"
export ACALYS_E2E_BACKEND_URL="$BACKEND_URL"
export ACALYS_E2E_BACKEND_DIR="$ROOT/backend"
export ACALYS_E2E_BACKEND_PID_FILE="$BACKEND_PID_FILE"
export ACALYS_E2E_BACKEND_LOG="$BACKEND_LOG"
export ACALYS_DASHBOARD_INTERNAL_URL="${ACALYS_DASHBOARD_INTERNAL_URL:-http://127.0.0.1:4100}"

: >"$BACKEND_LOG"
: >"$FRONTEND_LOG"

backend_pid=""
frontend_pid=""

wait_http() {
  local url="$1"
  local label="$2"
  for _ in $(seq 1 120); do
    if curl --fail --silent --show-error --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
  done
  echo "$label did not become ready: $url" >&2
  return 1
}

terminate_pid() {
  local pid="$1"
  local label="$2"
  [[ -n "$pid" ]] || return 0
  if ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  kill -TERM "$pid"
  for _ in $(seq 1 80); do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      return 0
    fi
    sleep 0.1
  done
  echo "$label did not stop after SIGTERM" >&2
  return 1
}

cleanup() {
  local status=$?
  if [[ -f "$BACKEND_PID_FILE" ]]; then
    backend_pid="$(cat "$BACKEND_PID_FILE" 2>/dev/null || true)"
  fi
  terminate_pid "$frontend_pid" "Next frontend" || status=1
  terminate_pid "$backend_pid" "Nest backend" || status=1
  if [[ $status -ne 0 ]]; then
    echo "--- backend log ---" >&2
    cat "$BACKEND_LOG" >&2 || true
    echo "--- frontend log ---" >&2
    cat "$FRONTEND_LOG" >&2 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

(
  cd "$ROOT/backend"
  exec node dist/main.js
) >>"$BACKEND_LOG" 2>&1 &
backend_pid=$!
printf '%s' "$backend_pid" >"$BACKEND_PID_FILE"

(
  cd "$ROOT/frontend"
  exec ./node_modules/.bin/next start -H localhost -p 3000
) >>"$FRONTEND_LOG" 2>&1 &
frontend_pid=$!

wait_http "$BACKEND_URL/livez" "Backend liveness"
wait_http "$BACKEND_URL/readyz" "Backend readiness"
wait_http "$FRONTEND_URL/login" "Next frontend"

if grep -R -nE 'test\.(skip|fixme)|describe\.(skip|fixme)|\.skip\(' "$ROOT/frontend/tests/e2e"; then
  echo "Mandatory Playwright suites must not contain skip/fixme markers." >&2
  exit 1
fi

(
  cd "$ROOT/frontend"
  npm run test:e2e
)
