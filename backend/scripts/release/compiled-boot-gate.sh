#!/usr/bin/env bash
# Boot the COMPILED artifact, the way production runs it.
#
# Release Gate R1 spent two rounds chasing a failure that existed only in a tsx-based probe: the
# module graph resolves differently under that loader, and Nest could not construct a service
# whose dependency came back undefined. Production runs `node dist/main.js` from the tsc build,
# where the same graph is fine.
#
# So the boot gate compiles and runs the real artifact. A TypeScript-loader approximation is not
# a boot test.
#
#   usage: scripts/release/compiled-boot-gate.sh <database-name> [port]
set -euo pipefail
cd "$(dirname "$0")/../.."

DB="${1:?usage: compiled-boot-gate.sh <database-name> [port]}"
PORT_OVERRIDE="${2:-3196}"

# `.env` is sourced FIRST and the overrides applied after, or .env's own PORT silently wins and
# the probe ends up talking to whatever else is listening.
set -a; . ./.env; set +a
export DATABASE_URL="$(echo "$DATABASE_URL" | sed "s|/[^/]*$|/${DB}|")"
export PORT="$PORT_OVERRIDE"

npm run build >/dev/null
LOG="$(mktemp)"
node dist/main.js > "$LOG" 2>&1 &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT

for _ in $(seq 1 40); do
  sleep 1
  grep -q "successfully started" "$LOG" && break
done

READY="$(curl -s -o /tmp/boot-gate-ready.json -w '%{http_code}' --max-time 8 "http://127.0.0.1:${PORT_OVERRIDE}/readyz" || echo 000)"
LIVE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:${PORT_OVERRIDE}/livez" || echo 000)"

echo "boot:   $(grep -c 'successfully started' "$LOG" || true)"
echo "livez:  ${LIVE}"
echo "readyz: ${READY}"
cat /tmp/boot-gate-ready.json 2>/dev/null; echo

# Readiness is the gate, not boot. A process that starts against an incompatible schema is
# supposed to stay alive and refuse traffic, so `livez` 200 with `readyz` 503 is a correct
# outcome -- it is simply not a deployable one.
[ "$LIVE" = "200" ] || { echo "FAIL: not alive"; exit 1; }
[ "$READY" = "200" ] || { echo "FAIL: not ready (see body above)"; exit 1; }
echo "COMPILED BOOT GATE GREEN"
