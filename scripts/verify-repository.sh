#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

for required in \
  README.md \
  docs/ENGINEERING_CONSTITUTION.md \
  docs/ARCHITECTURE.md \
  docs/IMPLEMENTATION_STATUS.md \
  docs/TESTING.md \
  docs/SECURITY.md \
  frontend/package.json \
  frontend/package-lock.json \
  frontend/.env.example \
  backend/package.json \
  backend/package-lock.json \
  backend/.env.example; do
  [[ -f "$required" ]] || fail "missing required file: $required"
done

# Release/checkpoint archives must not contain runtime environment files.
while IFS= read -r path; do
  fail "runtime environment file must not be packaged: $path"
done < <(find . -type f \( -name '.env' -o -name '.env.local' -o -name '.env.development.local' -o -name '.env.test.local' -o -name '.env.production.local' \) -print)

for generated in node_modules .next dist coverage; do
  if find . -type d -name "$generated" -print -quit | grep -q .; then
    fail "generated directory must not be packaged: $generated"
  fi
done

if find . -type f -name '*.tsbuildinfo' -print -quit | grep -q .; then
  fail "TypeScript build-info files must not be packaged"
fi

# The old website-cloning template and extracted source-site namespace are not part of Acalys.
if find frontend -maxdepth 2 -type d \( -name '.claude' -o -name '.cursor' -o -name '.windsurf' -o -name '.gemini' -o -name '.cline' -o -name '.codex' -o -name '.opencode' -o -name '.roo' -o -name '.augment' -o -name '.continue' -o -name '.kiro' \) -print -quit | grep -q .; then
  fail "AI website-template scaffolding is present"
fi

if grep -RIlE 'JCodesMore|ai-website-cloner-template|dashboard-vapi-ai-[0-9a-f]+|assistants-a1f2b3c4|root-8a5edab2' frontend/src frontend/public frontend/README.md frontend/SECURITY.md frontend/package.json frontend/Dockerfile frontend/Dockerfile.dev frontend/docker-compose.yml --exclude='package-lock.json' 2>/dev/null | grep -q .; then
  fail "website-cloner/source-site residue remains in frontend"
fi

node - <<'NODE'
const fs = require('node:fs');
for (const [dir, expected] of [['frontend','@acalys/web'],['backend','@acalys/backend']]) {
  const pkgPath = `${dir}/package.json`;
  const lockPath = `${dir}/package-lock.json`;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const lockRoot = lock.packages?.[''];
  if (pkg.name !== expected) throw new Error(`${pkgPath}: expected package name ${expected}, got ${pkg.name}`);
  if (!pkg.private) throw new Error(`${pkgPath}: application package must be private`);
  if (!pkg.engines?.node?.includes('24')) throw new Error(`${pkgPath}: Node 24 engine requirement missing`);
  if (!lockRoot) throw new Error(`${lockPath}: missing root package metadata`);
  if (lockRoot.name !== pkg.name || lockRoot.version !== pkg.version) throw new Error(`${lockPath}: root package metadata is out of sync`);
  for (const field of ['dependencies', 'devDependencies']) {
    if (JSON.stringify(lockRoot[field] ?? {}) !== JSON.stringify(pkg[field] ?? {})) {
      throw new Error(`${lockPath}: ${field} is out of sync with package.json`);
    }
  }
}
NODE

printf 'Repository hygiene checks passed.\n'
