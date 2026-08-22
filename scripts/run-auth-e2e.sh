#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_PID_FILE="${ACALYS_E2E_BACKEND_PID_FILE:-/tmp/acalys-e2e-backend.pid}"
BACKEND_LOG="${ACALYS_E2E_BACKEND_LOG:-/tmp/acalys-e2e-backend.log}"
FRONTEND_LOG="${ACALYS_E2E_FRONTEND_LOG:-/tmp/acalys-e2e-frontend.log}"
TLS_LOG="${ACALYS_E2E_TLS_LOG:-/tmp/acalys-e2e-tls.log}"
TLS_KEY="${ACALYS_E2E_TLS_KEY:-/tmp/acalys-e2e.key}"
TLS_CERT="${ACALYS_E2E_TLS_CERT:-/tmp/acalys-e2e.crt}"
BACKEND_URL="${ACALYS_E2E_BACKEND_URL:-http://127.0.0.1:4100}"
FRONTEND_URL="${PLAYWRIGHT_BASE_URL:-https://localhost:3443}"

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${REDIS_URL:?REDIS_URL is required}"
: "${CREDENTIAL_MASTER_KEY_BASE64:?CREDENTIAL_MASTER_KEY_BASE64 is required}"
: "${DASHBOARD_GATEWAY_SHARED_SECRET:?DASHBOARD_GATEWAY_SHARED_SECRET is required}"
: "${AUTH_LOGIN_THROTTLE_KEY_SECRET:?AUTH_LOGIN_THROTTLE_KEY_SECRET is required}"

SHARED_SECRET="$DASHBOARD_GATEWAY_SHARED_SECRET"

export NODE_ENV=production
export HOST=127.0.0.1
export PORT=4100
export DASHBOARD_ORIGIN="${DASHBOARD_ORIGIN:-https://localhost:3443}"
export DASHBOARD_GATEWAY_SHARED_SECRET="$SHARED_SECRET"
export AUTH_LOGIN_THROTTLE_KEY_SECRET
# The serial browser suite intentionally drives many independent acceptance scenarios through one
# loopback source address. Keep production's default at 300/minute, but give this synthetic single-IP
# harness enough capacity to finish. Real Redis TTL/exhaustion semantics are tested separately by the
# backend integration suite, so this does not remove rate-limit acceptance coverage.
export EDGE_RATE_LIMIT_MAX="${EDGE_RATE_LIMIT_MAX:-600}"
export SESSION_COOKIE_NAME="${SESSION_COOKIE_NAME:-__Host-acalys_session}"
export PLAYWRIGHT_BASE_URL="$FRONTEND_URL"
export ACALYS_E2E_BACKEND_URL="$BACKEND_URL"
export ACALYS_E2E_BACKEND_DIR="$ROOT/backend"
export ACALYS_E2E_BACKEND_PID_FILE="$BACKEND_PID_FILE"
export ACALYS_E2E_BACKEND_LOG="$BACKEND_LOG"
export ACALYS_DASHBOARD_INTERNAL_URL="${ACALYS_DASHBOARD_INTERNAL_URL:-http://127.0.0.1:4100}"
export ACALYS_DASHBOARD_PUBLIC_ORIGIN="${ACALYS_DASHBOARD_PUBLIC_ORIGIN:-$FRONTEND_URL}"
export ACALYS_DASHBOARD_GATEWAY_SHARED_SECRET="$SHARED_SECRET"
export ACALYS_TRUSTED_CLIENT_IP_SOURCE_HEADER=x-forwarded-for
export ACALYS_SESSION_COOKIE_NAME="$SESSION_COOKIE_NAME"

: >"$BACKEND_LOG"
: >"$FRONTEND_LOG"
: >"$TLS_LOG"
backend_pid=""
frontend_pid=""
tls_pid=""

wait_http() {
  local url="$1"
  local label="$2"
  local curl_args=(--fail --silent --show-error --max-time 2)
  [[ "$url" == https:* ]] && curl_args+=(-k)
  for _ in $(seq 1 120); do
    if curl "${curl_args[@]}" "$url" >/dev/null 2>&1; then return 0; fi
    sleep 0.25
  done
  echo "$label did not become ready: $url" >&2
  return 1
}

terminate_pid() {
  local pid="$1"
  local label="$2"
  [[ -n "$pid" ]] || return 0
  if ! kill -0 "$pid" 2>/dev/null; then return 0; fi
  kill -TERM "$pid"
  for _ in $(seq 1 100); do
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
  if [[ -f "$BACKEND_PID_FILE" ]]; then backend_pid="$(cat "$BACKEND_PID_FILE" 2>/dev/null || true)"; fi
  terminate_pid "$tls_pid" "TLS ingress" || status=1
  terminate_pid "$frontend_pid" "Next frontend" || status=1
  terminate_pid "$backend_pid" "Nest backend" || status=1
  rm -f "$TLS_KEY" "$TLS_CERT"
  if [[ $status -ne 0 ]]; then
    echo "--- backend log ---" >&2; cat "$BACKEND_LOG" >&2 || true
    echo "--- frontend log ---" >&2; cat "$FRONTEND_LOG" >&2 || true
    echo "--- TLS ingress log ---" >&2; cat "$TLS_LOG" >&2 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj '/CN=localhost' \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
  -keyout "$TLS_KEY" -out "$TLS_CERT" >/dev/null 2>&1

(
  cd "$ROOT/backend"
  exec node dist/main.js
) >>"$BACKEND_LOG" 2>&1 &
backend_pid=$!
printf '%s' "$backend_pid" >"$BACKEND_PID_FILE"

(
  cd "$ROOT/frontend"
  exec ./node_modules/.bin/next start -H 127.0.0.1 -p 3000
) >>"$FRONTEND_LOG" 2>&1 &
frontend_pid=$!

ACALYS_TLS_KEY="$TLS_KEY" ACALYS_TLS_CERT="$TLS_CERT" node "$ROOT/scripts/https-proxy.mjs" >>"$TLS_LOG" 2>&1 &
tls_pid=$!

wait_http "$BACKEND_URL/livez" "Backend liveness"
wait_http "$BACKEND_URL/readyz" "Backend readiness"
wait_http "$FRONTEND_URL/login" "TLS/Next frontend"

if grep -R -nE 'test\.(skip|fixme)|describe\.(skip|fixme)|\.skip\(' "$ROOT/frontend/tests/e2e"; then
  echo "Mandatory Playwright suites must not contain skip/fixme markers." >&2
  exit 1
fi

(
  cd "$ROOT/frontend"
  npm run test:e2e
)
