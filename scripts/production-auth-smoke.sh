#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_LOG="${ACALYS_SMOKE_BACKEND_LOG:-/tmp/acalys-smoke-backend.log}"
FRONTEND_LOG="${ACALYS_SMOKE_FRONTEND_LOG:-/tmp/acalys-smoke-frontend.log}"
COOKIE_JAR="$(mktemp)"
HEADERS="$(mktemp)"
BODY="$(mktemp)"
BACKEND_URL="http://127.0.0.1:4100"
FRONTEND_URL="http://localhost:3000"
EMAIL="phase1a-smoke-$(date +%s)-$$@example.com"
PASSWORD="correct-horse-battery-staple"
ORG="Phase 1A Production Smoke $$"

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${REDIS_URL:?REDIS_URL is required}"

export NODE_ENV=production
export HOST=127.0.0.1
export PORT=4100
export DASHBOARD_ORIGIN="${DASHBOARD_ORIGIN:-http://localhost:3000}"
export SESSION_COOKIE_NAME="${SESSION_COOKIE_NAME:-__Host-acalys_session}"
export ACALYS_DASHBOARD_INTERNAL_URL="${ACALYS_DASHBOARD_INTERNAL_URL:-http://127.0.0.1:4100}"

: >"$BACKEND_LOG"
: >"$FRONTEND_LOG"
backend_pid=""
frontend_pid=""

wait_http() {
  local url="$1"
  local label="$2"
  for _ in $(seq 1 120); do
    if curl --fail --silent --show-error --max-time 2 "$url" >/dev/null 2>&1; then return 0; fi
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
  stop_cleanly "$frontend_pid" "Next frontend" || status=1
  stop_cleanly "$backend_pid" "Nest backend" || status=1
  rm -f "$COOKIE_JAR" "$HEADERS" "$BODY"
  if [[ $status -ne 0 ]]; then
    echo "--- backend production log ---" >&2
    cat "$BACKEND_LOG" >&2 || true
    echo "--- frontend production log ---" >&2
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

(
  cd "$ROOT/frontend"
  exec ./node_modules/.bin/next start -H localhost -p 3000
) >>"$FRONTEND_LOG" 2>&1 &
frontend_pid=$!

wait_http "$BACKEND_URL/livez" "Backend liveness"
wait_http "$BACKEND_URL/readyz" "Backend readiness"
wait_http "$FRONTEND_URL/login" "Next frontend"

status="$(curl --silent --show-error -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -c "$COOKIE_JAR" \
  -H 'Origin: http://localhost:3000' \
  -H 'Content-Type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"firstName\":\"Phase\",\"lastName\":\"Smoke\",\"organizationName\":\"$ORG\"}" \
  "$FRONTEND_URL/api/acalys/auth/signup")"
[[ "$status" == "201" ]] || { echo "Signup through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }
grep -qi '^set-cookie: .*HttpOnly' "$HEADERS" || { echo "Signup gateway response did not carry an HttpOnly session cookie" >&2; exit 1; }
! grep -qi 'sessionToken' "$BODY" || { echo "Raw session token leaked into signup JSON" >&2; exit 1; }

status="$(curl --silent --show-error -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/auth/session")"
[[ "$status" == "200" ]] || { echo "Session bootstrap through gateway returned $status" >&2; exit 1; }
grep -Fq '"organization"' "$BODY" || { echo "Session bootstrap response is malformed" >&2; exit 1; }

status="$(curl --silent --show-error -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" \
  -H 'Origin: http://localhost:3000' -X POST "$FRONTEND_URL/api/acalys/auth/logout")"
[[ "$status" == "200" ]] || { echo "Logout through gateway returned $status" >&2; exit 1; }

: >"$COOKIE_JAR"
status="$(curl --silent --show-error -o "$BODY" -D "$HEADERS" -w '%{http_code}' \
  -c "$COOKIE_JAR" \
  -H 'Origin: http://localhost:3000' \
  -H 'Content-Type: application/json' \
  --data "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" \
  "$FRONTEND_URL/api/acalys/auth/login")"
[[ "$status" == "200" ]] || { echo "Login through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }
grep -qi '^set-cookie: .*HttpOnly' "$HEADERS" || { echo "Login gateway response did not carry an HttpOnly session cookie" >&2; exit 1; }

status="$(curl --silent --show-error -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/auth/session")"
[[ "$status" == "200" ]] || { echo "Post-login session through gateway returned $status" >&2; exit 1; }

status="$(curl --silent --show-error -o "$BODY" -w '%{http_code}' -b "$COOKIE_JAR" "$FRONTEND_URL/api/acalys/assistants?limit=1")"
[[ "$status" == "200" ]] || { echo "Authenticated dashboard request through gateway returned $status: $(cat "$BODY")" >&2; exit 1; }

stop_cleanly "$frontend_pid" "Next frontend"
frontend_pid=""
stop_cleanly "$backend_pid" "Nest backend"
backend_pid=""

if curl --silent --max-time 1 "$BACKEND_URL/livez" >/dev/null 2>&1; then
  echo "Backend still accepts traffic after SIGTERM" >&2
  exit 1
fi
if curl --silent --max-time 1 "$FRONTEND_URL/login" >/dev/null 2>&1; then
  echo "Frontend still accepts traffic after SIGTERM" >&2
  exit 1
fi

echo "Production auth/gateway smoke passed with clean SIGTERM shutdown."
