#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_LOG="${ACALYS_SMOKE_BACKEND_LOG:-/tmp/acalys-smoke-backend.log}"
FRONTEND_LOG="${ACALYS_SMOKE_FRONTEND_LOG:-/tmp/acalys-smoke-frontend.log}"
TLS_LOG="${ACALYS_SMOKE_TLS_LOG:-/tmp/acalys-smoke-tls.log}"
TLS_KEY="${ACALYS_SMOKE_TLS_KEY:-/tmp/acalys-smoke.key}"
TLS_CERT="${ACALYS_SMOKE_TLS_CERT:-/tmp/acalys-smoke.crt}"
COOKIE_JAR="$(mktemp)"
HEADERS="$(mktemp)"
BODY="$(mktemp)"
BACKEND_URL="http://127.0.0.1:4100"
FRONTEND_URL="https://localhost:3443"
EMAIL="phase1a-smoke-$(date +%s)-$$@example.com"
PASSWORD="correct-horse-battery-staple"
ORG="Phase 1A Production Smoke $$"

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
export SESSION_COOKIE_NAME="${SESSION_COOKIE_NAME:-__Host-acalys_session}"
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
  local args=(--fail --silent --show-error --max-time 2)
  [[ "$url" == https:* ]] && args+=(-k)
  for _ in $(seq 1 120); do
    if curl "${args[@]}" "$url" >/dev/null 2>&1; then return 0; fi
    sleep 0.25
  done
  echo "$label failed readiness: $url" >&2
  return 1
}

stop_cleanly() {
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
  echo "$label failed to terminate after SIGTERM" >&2
  return 1
}

cleanup() {
  local status=$?
  stop_cleanly "$tls_pid" "TLS ingress" || status=1
  stop_cleanly "$frontend_pid" "Next frontend" || status=1
  stop_cleanly "$backend_pid" "Nest backend" || status=1
  rm -f "$COOKIE_JAR" "$HEADERS" "$BODY" "$TLS_KEY" "$TLS_CERT"
  if [[ $status -ne 0 ]]; then
    echo "--- backend production log ---" >&2; cat "$BACKEND_LOG" >&2 || true
    echo "--- frontend production log ---" >&2; cat "$FRONTEND_LOG" >&2 || true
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

curl_secure=(--silent --show-error -k)
origin=( -H 'Origin: https://localhost:3443' )

status="$(curl "${curl_secure[@]}" -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -c "$COOKIE_JAR" \
  "${origin[@]}" \
  -H 'Content-Type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Phase\",\"lastName\":\"Smoke\",\"organizationName\":\"$ORG\"}" \
  "$FRONTEND_URL/api/acalys/auth/signup")"
[[ "$status" == "201" ]] || { echo "Signup through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }
grep -qi '^set-cookie: .*HttpOnly' "$HEADERS" || { echo "Signup gateway response did not carry an HttpOnly session cookie" >&2; exit 1; }
grep -qi '^set-cookie: .*Secure' "$HEADERS" || { echo "Production session cookie is not Secure" >&2; exit 1; }
! grep -qi 'sessionToken' "$BODY" || { echo "Raw session token leaked into signup JSON" >&2; exit 1; }

status="$(curl "${curl_secure[@]}" -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/auth/session")"
[[ "$status" == "200" ]] || { echo "Session bootstrap through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }
grep -Fq '"organization"' "$BODY" || { echo "Session bootstrap response is malformed" >&2; exit 1; }

status="$(curl "${curl_secure[@]}" -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" \
  "${origin[@]}" -X POST "$FRONTEND_URL/api/acalys/auth/logout")"
[[ "$status" == "200" ]] || { echo "Logout through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }

: >"$COOKIE_JAR"
status="$(curl "${curl_secure[@]}" -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -c "$COOKIE_JAR" \
  "${origin[@]}" \
  -H 'Content-Type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" \
  "$FRONTEND_URL/api/acalys/auth/login")"
[[ "$status" == "200" ]] || { echo "Login through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }
grep -qi '^set-cookie: .*HttpOnly' "$HEADERS" || { echo "Login gateway response did not carry an HttpOnly session cookie" >&2; exit 1; }

status="$(curl "${curl_secure[@]}" -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/auth/session")"
[[ "$status" == "200" ]] || { echo "Post-login session through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }

status="$(curl "${curl_secure[@]}" -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/assistants?limit=1")"
[[ "$status" == "200" ]] || { echo "Authenticated dashboard request through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }

stop_cleanly "$tls_pid" "TLS ingress"; tls_pid=""
stop_cleanly "$frontend_pid" "Next frontend"; frontend_pid=""
stop_cleanly "$backend_pid" "Nest backend"; backend_pid=""

if curl --silent --max-time 1 "$BACKEND_URL/livez" >/dev/null 2>&1; then
  echo "Backend still accepts traffic after SIGTERM" >&2
  exit 1
fi
if curl --silent -k --max-time 1 "$FRONTEND_URL/login" >/dev/null 2>&1; then
  echo "TLS/frontend still accepts traffic after SIGTERM" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# The worker deployables must boot from the same built artifacts
# ---------------------------------------------------------------------------
#
# A worker is a separate process with its own Nest container, and neither of the two ways it
# breaks is visible to any test suite. Vitest transpiles, so a named import from a CommonJS
# dependency (`twilio`) passes every suite and then fails to resolve under native ESM -- which
# is exactly how a build that was green everywhere could not boot. And a worker module that
# transitively imports the API's container drags in `AuthModule`, which needs Redis and the
# session machinery a worker deployment does not have.
#
# Booting them here, from `dist`, is what catches both. Each is started and immediately asked
# to stop; the assertion is that the container builds and the process exits cleanly.
for worker in telephony-worker files-worker; do
  worker_log="/tmp/acalys-smoke-$worker.log"
  : >"$worker_log"
  (
    cd "$ROOT/backend"
    exec node "dist/bin/$worker.js"
  ) >>"$worker_log" 2>&1 &
  worker_pid=$!
  booted=0
  for _ in $(seq 1 120); do
    if grep -q "_worker_started" "$worker_log" 2>/dev/null; then booted=1; break; fi
    if ! kill -0 "$worker_pid" 2>/dev/null; then break; fi
    sleep 0.25
  done
  if [[ "$booted" != "1" ]]; then
    echo "$worker did not report a clean start from dist/" >&2
    cat "$worker_log" >&2 || true
    kill -TERM "$worker_pid" 2>/dev/null || true
    exit 1
  fi
  stop_cleanly "$worker_pid" "$worker"
  rm -f "$worker_log"
done

echo "Production auth/gateway smoke passed with secure ingress, worker boots and clean SIGTERM shutdown."
