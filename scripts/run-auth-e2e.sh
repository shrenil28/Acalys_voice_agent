#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_PID_FILE="${ACALYS_E2E_BACKEND_PID_FILE:-/tmp/acalys-e2e-backend.pid}"
BACKEND_LOG="${ACALYS_E2E_BACKEND_LOG:-/tmp/acalys-e2e-backend.log}"
FILES_WORKER_LOG="${ACALYS_E2E_FILES_WORKER_LOG:-/tmp/acalys-e2e-files-worker.log}"
FRONTEND_LOG="${ACALYS_E2E_FRONTEND_LOG:-/tmp/acalys-e2e-frontend.log}"
TLS_LOG="${ACALYS_E2E_TLS_LOG:-/tmp/acalys-e2e-tls.log}"
TLS_KEY="${ACALYS_E2E_TLS_KEY:-/tmp/acalys-e2e.key}"
TLS_CERT="${ACALYS_E2E_TLS_CERT:-/tmp/acalys-e2e.crt}"
# Ports are overridable so this harness can run alongside a developer's dev servers
# instead of silently binding the same ports and testing the wrong stack.
BACKEND_PORT="${ACALYS_E2E_BACKEND_PORT:-4100}"
NEXT_PORT="${ACALYS_E2E_NEXT_PORT:-3000}"
TLS_PORT="${ACALYS_E2E_TLS_PORT:-3443}"
BACKEND_URL="${ACALYS_E2E_BACKEND_URL:-http://127.0.0.1:${BACKEND_PORT}}"
FRONTEND_URL="${PLAYWRIGHT_BASE_URL:-https://localhost:${TLS_PORT}}"

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${REDIS_URL:?REDIS_URL is required}"
: "${CREDENTIAL_MASTER_KEY_BASE64:?CREDENTIAL_MASTER_KEY_BASE64 is required}"
: "${DASHBOARD_GATEWAY_SHARED_SECRET:?DASHBOARD_GATEWAY_SHARED_SECRET is required}"
: "${AUTH_LOGIN_THROTTLE_KEY_SECRET:?AUTH_LOGIN_THROTTLE_KEY_SECRET is required}"

SHARED_SECRET="$DASHBOARD_GATEWAY_SHARED_SECRET"

export NODE_ENV=production
export HOST=127.0.0.1
export PORT="$BACKEND_PORT"
export DASHBOARD_ORIGIN="${DASHBOARD_ORIGIN:-$FRONTEND_URL}"
export DASHBOARD_GATEWAY_SHARED_SECRET="$SHARED_SECRET"
export AUTH_LOGIN_THROTTLE_KEY_SECRET
# The browser acceptance suite intentionally creates more than ten independent accounts through
# one localhost source. Production remains 10 signup attempts/hour/IP by default; only this
# synthetic harness raises that route-specific cap. The normal 300/minute global edge limiter is
# left untouched and still runs with its production default throughout the E2E suite.
export AUTH_SIGNUP_RATE_LIMIT_MAX="${AUTH_SIGNUP_RATE_LIMIT_MAX:-100}"
# The same argument, for the same reason, one limiter up. Fifty-odd browser specs drive a real
# Chromium through a real gateway from ONE loopback address in about two minutes, which is well
# past 300 requests/minute -- production's per-IP edge ceiling. It used to fit, and the suite was
# kept deliberately close to that ceiling; it stopped fitting once the Campaign specs began
# running to completion instead of failing early, and the symptom was a 429 surfacing in whatever
# unrelated spec happened to run next.
#
# Squeezing every future test to fit a ceiling this suite does not test is the wrong trade: it
# couples unrelated specs to each other and hides real failures behind rate-limit noise. The edge
# limiter's production behaviour is proven where it belongs, by
# backend/tests/integration/edge-rate-limit.e2e.spec.ts and tests/unit/rate-limit.spec.ts, and
# nothing in the browser suite asserts it. Production keeps its 300/minute default; only this
# synthetic harness raises it.
export EDGE_RATE_LIMIT_MAX="${EDGE_RATE_LIMIT_MAX:-20000}"
export SESSION_COOKIE_NAME="${SESSION_COOKIE_NAME:-__Host-acalys_session}"
# The expiry suites age a session by a fixed interval and then assert it is rejected, so they
# only mean anything against short session lifetimes. Without these the backend defaults apply
# (7-day idle TTL) and "idle-expired session returns to login" fails for a purely environmental
# reason. These were previously set only in the CI workflow, which made a local run of this
# script disagree with CI; they live here so both agree. CI still overrides them.
export SESSION_TTL_SECONDS="${SESSION_TTL_SECONDS:-3600}"
export SESSION_IDLE_TTL_SECONDS="${SESSION_IDLE_TTL_SECONDS:-900}"
export SESSION_TOUCH_INTERVAL_SECONDS="${SESSION_TOUCH_INTERVAL_SECONDS:-60}"
# Uploaded content goes to a disposable filesystem root rather than the repository or a
# real bucket. The Files domain never learns which storage backend it got.
export FILE_STORAGE_PROVIDER="${FILE_STORAGE_PROVIDER:-filesystem}"
export FILE_STORAGE_FILESYSTEM_ROOT="${FILE_STORAGE_FILESYSTEM_ROOT:-/tmp/acalys-e2e-object-store}"
export EMBEDDING_PROVIDER="${EMBEDDING_PROVIDER:-deterministic}"
export FILE_INGESTION_POLL_INTERVAL_MS="${FILE_INGESTION_POLL_INTERVAL_MS:-500}"
export PLAYWRIGHT_BASE_URL="$FRONTEND_URL"
export ACALYS_E2E_BACKEND_URL="$BACKEND_URL"
export ACALYS_E2E_BACKEND_DIR="$ROOT/backend"
export ACALYS_E2E_BACKEND_PID_FILE="$BACKEND_PID_FILE"
export ACALYS_E2E_BACKEND_LOG="$BACKEND_LOG"
export ACALYS_DASHBOARD_INTERNAL_URL="${ACALYS_DASHBOARD_INTERNAL_URL:-http://127.0.0.1:${BACKEND_PORT}}"
export ACALYS_DASHBOARD_PUBLIC_ORIGIN="${ACALYS_DASHBOARD_PUBLIC_ORIGIN:-$FRONTEND_URL}"
export ACALYS_DASHBOARD_GATEWAY_SHARED_SECRET="$SHARED_SECRET"
export ACALYS_TRUSTED_CLIENT_IP_SOURCE_HEADER=x-forwarded-for
export ACALYS_SESSION_COOKIE_NAME="$SESSION_COOKIE_NAME"

: >"$BACKEND_LOG"
: >"$FILES_WORKER_LOG"
: >"$FRONTEND_LOG"
: >"$TLS_LOG"
backend_pid=""
files_worker_pid=""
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
  terminate_pid "$files_worker_pid" "Files ingestion worker" || status=1
  terminate_pid "$backend_pid" "Nest backend" || status=1
  rm -f "$TLS_KEY" "$TLS_CERT"
  if [[ $status -ne 0 ]]; then
    echo "--- backend log ---" >&2; cat "$BACKEND_LOG" >&2 || true
    echo "--- files worker log ---" >&2; cat "$FILES_WORKER_LOG" >&2 || true
    echo "--- frontend log ---" >&2; cat "$FRONTEND_LOG" >&2 || true
    echo "--- TLS ingress log ---" >&2; cat "$TLS_LOG" >&2 || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

# This harness serves prebuilt artifacts: the backend runs dist/main.js and the frontend runs
# `next start` against .next. Neither command compiles anything, so without this the suite
# silently exercises whatever was built last -- a stale bundle passes while the working tree is
# broken, which is precisely the failure this browser suite exists to catch. CI builds both in
# earlier steps and sets ACALYS_E2E_SKIP_BUILD=1 rather than paying for the build twice.
if [[ "${ACALYS_E2E_SKIP_BUILD:-0}" != "1" ]]; then
  echo "Building backend and frontend so the suite runs against the current working tree..."
  (cd "$ROOT/backend" && npm run build >/dev/null)
  (cd "$ROOT/frontend" && npm run build >/dev/null)
fi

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

# The File ingestion worker is a SEPARATE process in production, deliberately: it parses
# untrusted customer documents, and a document that defeats the parser's limits must be able
# to take down a worker whose lease returns its job to the queue rather than the API. Running
# it here is what lets the browser suite observe a File actually reach `ready` instead of
# asserting against a state nothing would ever advance.
(
  cd "$ROOT/backend"
  exec node dist/bin/files-worker.js
) >>"$FILES_WORKER_LOG" 2>&1 &
files_worker_pid=$!

(
  cd "$ROOT/frontend"
  exec ./node_modules/.bin/next start -H 127.0.0.1 -p "$NEXT_PORT"
) >>"$FRONTEND_LOG" 2>&1 &
frontend_pid=$!

ACALYS_TLS_KEY="$TLS_KEY" ACALYS_TLS_CERT="$TLS_CERT" ACALYS_TLS_PROXY_PORT="$TLS_PORT" ACALYS_TLS_UPSTREAM_PORT="$NEXT_PORT" node "$ROOT/scripts/https-proxy.mjs" >>"$TLS_LOG" 2>&1 &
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
  # ACALYS_E2E_SPEC narrows the run to one suite. Unset, the whole mandatory suite runs.
  if [[ -n "${ACALYS_E2E_SPEC:-}" ]]; then
    npm run test:e2e -- "$ACALYS_E2E_SPEC"
  else
    npm run test:e2e
  fi
)
