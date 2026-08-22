#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="${1:-acalys-checkpoint}"
OUT_DIR="${2:-$ROOT/..}"
ZIP="$OUT_DIR/${NAME}.zip"
SHA="$ZIP.sha256"

cd "$ROOT"
bash scripts/verify-repository.sh

rm -f "$ZIP" "$SHA"
mkdir -p "$OUT_DIR"

zip -qr "$ZIP" . \
  -x '.git/*' \
     '*/node_modules/*' \
     '*/.next/*' \
     '*/dist/*' \
     '*/build/*' \
     '*/coverage/*' \
     '*.tsbuildinfo' \
     '*/.env' \
     '*/.env.local' \
     '*/.env.development.local' \
     '*/.env.test.local' \
     '*/.env.production.local' \
     '*.zip' \
     '*.zip.sha256'

(
  cd "$OUT_DIR"
  sha256sum "$(basename "$ZIP")" > "$(basename "$SHA")"
)

printf 'Created %s\n' "$ZIP"
printf 'Checksum: '
cat "$SHA"
