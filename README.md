# Acalys

Acalys is a production-oriented voice-AI platform. The web dashboard is one client of a broader platform that includes a control-plane API, realtime voice runtime, telephony, provider integrations, durable jobs, analytics, monitoring, billing, and developer APIs.

This repository is intentionally built depth-first. A feature is not considered complete because a screen or endpoint exists; completion requires persistence, authorization, tenancy, validation, concurrency semantics, failure recovery, observability, security, tests, and a reproducible build.

## Repository layout

```text
backend/                 NestJS/Fastify control-plane API and workers
frontend/                Next.js dashboard
scripts/                 repository verification/release utilities
docs/
  ENGINEERING_CONSTITUTION.md
  ARCHITECTURE.md
  IMPLEMENTATION_STATUS.md
  TESTING.md
  SECURITY.md
```

## Local prerequisites

- Node.js 24.19.x
- npm 10+
- PostgreSQL
- Redis
- Docker/Compose is recommended for local infrastructure

Each application owns its lockfile. Install with `npm ci`, never a floating `npm install` in CI.

## Start the control plane

```bash
cd backend
cp .env.example .env
# Replace CREDENTIAL_MASTER_KEY_BASE64 with: openssl rand -base64 32
docker compose up -d postgres redis
npm ci
npm run db:migrate
npm run dev
```

## Start the dashboard

```bash
cd frontend
cp .env.example .env.local
npm ci
npm run dev
```

The dashboard defaults to `http://localhost:3000` and proxies authenticated dashboard requests through `/api/acalys` to the backend on `http://127.0.0.1:4100`.

## Quality gates

```bash
bash scripts/verify-repository.sh

(cd backend && npm run typecheck && npm run test:unit && npm run test:contract && npm run build)
(cd frontend && npm run check)
```

Backend integration tests require a real PostgreSQL instance; see `docs/TESTING.md`.

## Engineering rules

The authoritative architecture and lessons learned are in `docs/ENGINEERING_CONSTITUTION.md`. The most important invariants are:

- PostgreSQL is authoritative business state.
- Every customer-owned resource is organization-scoped.
- Runtime never reads private editor drafts.
- Immutable versions remain immutable.
- Secrets never round-trip through ordinary reads, snapshots, logs, audit payloads, or events.
- Retryable side effects are idempotent and asynchronous work is durable.
- Database constraints protect critical invariants in addition to application validation.
- Public compatibility and dashboard UX can use different transport surfaces but share domain semantics.
- The existing Acalys visual identity is preserved as backend mocks are replaced with real behavior.
