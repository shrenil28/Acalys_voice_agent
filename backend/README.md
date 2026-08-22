# Acalys Backend — Phase 1 Control Plane

Standalone production-oriented backend for the Acalys voice-AI platform. This repository intentionally starts **depth-first** with the platform foundation, authentication, multi-tenancy, API keys, Assistant folders, and the complete Assistant CRUD/configuration vertical slice. Remaining Acalys/Vapi domains are tracked in `../docs/IMPLEMENTATION_STATUS.md` and are not represented by fake 200/501 controllers.

## What is implemented now

- NestJS/Fastify HTTP service on Node 24 LTS.
- PostgreSQL-backed users, organizations, memberships, sessions, API keys, Assistant folders, Assistants, normalized inline tools/file bindings/secrets, audit events, outbox events, and idempotency records.
- Cookie-based dashboard authentication with CSRF Origin protection in production.
- Organization scoping on every Assistant/folder/API-key operation.
- Hashed API-key secrets with scopes, Assistant allowlists, origin restrictions, expiry, revocation, and one-time token disclosure.
- Server-owned Assistant IDs/defaults matching `src/types/acalys-assistant.ts` and the existing `createAssistant()` behavior.
- Partial nested Assistant PATCH semantics, optimistic concurrency via `ETag` / `If-Match`, duplication, soft delete, real folders, move/reorder, and authoritative folder/Assistant counts.
- Encrypted `serverUrlSecret` storage with an empty string returned to the frontend after persistence.
- Transactional audit/outbox writes and database-backed idempotency for create/duplicate.
- PostgreSQL advisory locks for folder/Assistant ordering races across API replicas.
- OpenAPI 3.1 document at `/openapi.json` and Swagger UI at `/docs`.
- Health endpoints: `/livez`, `/readyz`.
- Real Postgres integration tests plus unit/contract tests (see `../docs/TESTING.md`).

## Stack

- Node.js 24 LTS
- TypeScript 5.9
- NestJS 11 + Fastify 5
- PostgreSQL 18.6
- Drizzle ORM
- Redis 8.10 + BullMQ 6 (queue infrastructure is installed; asynchronous run workers arrive with the eval/simulation/campaign slices)
- Zod validation
- Argon2id password hashing
- AES-256-GCM envelope boundary for persisted Assistant secrets
- Vitest

## Repository layout

```text
src/
  bin/                 production commands (migration runner)
  common/              crypto, DB, errors, HTTP, Redis, security, validation
  modules/
    auth/
    api-keys/
    assistant-folders/
    assistants/
    health/
    idempotency/
  openapi/
migrations/
tests/
  unit/
  integration/
  contract/
scripts/
```

## Local start

Requirements: Node 24.x, Docker/Compose (or external PostgreSQL/Redis), and OpenSSL.

```bash
cp .env.example .env
# Put a real 32-byte base64 key in .env:
openssl rand -base64 32

docker compose up -d postgres redis
npm ci
npm run db:migrate
npm run dev
```

The API defaults to `http://localhost:4100` and the expected dashboard origin defaults to `http://localhost:3000`.

> `npm ci` intentionally requires a committed lockfile. If this checkout was produced in an environment where the npm registry was unavailable and `package-lock.json` is absent, run `npm install --package-lock-only` once from a networked Node-24 environment, review/commit the lockfile, then use `npm ci` thereafter. Do not replace production CI with floating `npm install` as a permanent workaround.

## Production environment rules

In production:

- `DASHBOARD_ORIGIN` must be HTTPS.
- `SESSION_COOKIE_NAME` must start with `__Host-`.
- `CREDENTIAL_MASTER_KEY_BASE64` must decode to exactly 32 bytes.
- PostgreSQL and Redis startup failures are fail-closed.
- API logs redact authorization/cookie/secret-bearing fields.
- The browser never receives a stored API-key secret or Assistant `serverUrlSecret`.

See `.env.example` and `../docs/INTEGRATION_NOTES.md`.

## Database migrations

Development:

```bash
npm run db:migrate
```

Compiled/container production:

```bash
npm run db:migrate:prod
```

The runner:

1. acquires a PostgreSQL advisory lock so only one replica migrates;
2. validates canonical migration filenames;
3. rejects SQL files containing their own transaction-control statements;
4. records SHA-256 checksums;
5. fails if an already-applied migration is changed or removed;
6. runs every new migration in its own transaction with lock/statement timeouts.

Applied migrations are immutable. Schema changes are new numbered files.

## Assistant API surface

Dashboard/session-authenticated:

```text
GET    /dashboard/v1/assistants
POST   /dashboard/v1/assistants
GET    /dashboard/v1/assistants/:id
PATCH  /dashboard/v1/assistants/:id
DELETE /dashboard/v1/assistants/:id

PATCH  /dashboard/v1/assistants/:id/model
PATCH  /dashboard/v1/assistants/:id/voice
PATCH  /dashboard/v1/assistants/:id/transcriber
PATCH  /dashboard/v1/assistants/:id/analysis
PATCH  /dashboard/v1/assistants/:id/advanced
DELETE /dashboard/v1/assistants/:id/advanced/server-url-secret

POST   /dashboard/v1/assistants/:id/duplicate
POST   /dashboard/v1/assistants/:id/move
POST   /dashboard/v1/assistants/:id/publish

GET    /dashboard/v1/assistants/:id/versions
POST   /dashboard/v1/assistants/:id/versions
GET    /dashboard/v1/assistants/:id/versions/:versionId
PATCH  /dashboard/v1/assistants/:id/versions/:versionId
POST   /dashboard/v1/assistants/:id/versions/:versionId/publish
POST   /dashboard/v1/assistants/:id/versions/:versionId/restore

GET    /dashboard/v1/assistant-folders
POST   /dashboard/v1/assistant-folders
PUT    /dashboard/v1/assistant-folders/order
PATCH  /dashboard/v1/assistant-folders/:id
DELETE /dashboard/v1/assistant-folders/:id
```

Vapi-style public/API-key surface:

```text
GET    /assistant
POST   /assistant
GET    /assistant/:id
PATCH  /assistant/:id
DELETE /assistant/:id
```

List endpoints use cursor pagination and return `X-Next-Cursor`; the dashboard list additionally returns `X-Has-More`. Both surfaces return `X-Total-Count` for the total matching set before cursor pagination.

## Authentication API

```text
POST /dashboard/v1/auth/signup
POST /dashboard/v1/auth/login
POST /dashboard/v1/auth/logout
GET  /dashboard/v1/auth/session
```

API-key management:

```text
GET    /dashboard/v1/api-keys
POST   /dashboard/v1/api-keys
PATCH  /dashboard/v1/api-keys/:id
DELETE /dashboard/v1/api-keys/:id
```

The session/auth domain will be expanded with invitation, organization switching, password reset, MFA/SSO, and session-management endpoints in its dedicated hardening phase rather than shipping mocked behavior.

## Error contract

```json
{
  "error": {
    "code": "REVISION_MISMATCH",
    "message": "The resource changed since it was loaded.",
    "requestId": "req_...",
    "details": {}
  }
}
```

No stack trace is returned by the API.


## Call creation core

The first Call control-plane slice is implemented without pretending the media plane exists yet:

```text
GET  /call
POST /call
GET  /call/:id

GET  /dashboard/v1/calls
POST /dashboard/v1/calls
GET  /dashboard/v1/calls/:id
```

Creation supports saved published Assistants, exact `assistantVersion` pinning, web intent, saved-org phone-number outbound intent, scheduling, batches, route-scoped idempotency, API-key Assistant allowlists, cursor pagination, and an append-only database-enforced lifecycle. `POST` currently persists/queues the intent and transactional outbox event; provider/WebRTC dispatch is the next depth-first phase. See `../docs/INTEGRATION_NOTES.md` for the exact contract and deliberate capability boundaries.

## Testing

```bash
npm run test:unit
npm run test:contract
npm run test:integration
npm run typecheck
npm run build
npm run check
```

Integration tests deliberately require a **real PostgreSQL database**. They do not silently fall back to SQLite/in-memory behavior. See `../docs/TESTING.md` for the invariant matrix and current execution-environment limitation.

## Assistant version semantics

- Captures are immutable, schema-versioned, SHA-256 integrity-checked snapshots.
- Historical snapshots intentionally exclude `serverUrlSecret` and inline tool IDs.
- Publication metadata is write-once at the database trigger layer.
- Dashboard Assistant drafts are isolated per user. GET/list overlay only the caller's draft; another editor sees their own draft or the shared published/materialized state.
- Folder placement/order remains shared workspace metadata rather than per-user draft state.
- `serverUrlSecret` uses a tri-state draft intent: `inherit`, encrypted `replace`, or `clear`. Unrelated edits never copy/decrypt the shared production secret into draft JSON.
- `POST .../:id/publish` atomically snapshots and materializes only the caller's draft, creates the next immutable current version, applies only that caller's pending secret intent, and consumes only that caller's draft. Other users' drafts survive.
- Publishing with no caller draft and byte-identical current materialized state is a retry-safe no-op that preserves the existing current version ID.
- Restoring a historical Assistant version immediately creates the next immutable current version. It discards only the caller's draft, preserves other users' drafts, shared folder placement, and the already-materialized encrypted secret.
- Restoring the already-current byte-identical version is a no-op when no caller draft exists; when a caller draft exists it acts as an explicit discard of only that draft.
- Historical restore regenerates inline-tool editor identities; immutable snapshots never resurrect live child-row IDs.

## Next slice

After the Assistant slice is green through the real dashboard, the build proceeds in dependency order:

1. reusable Tool bindings + version pinning/follow-Latest in the Assistant Tools tab;
2. real Files + object storage + Knowledge Base ingestion;
3. provider-backed model/STT/TTS catalogue synchronization;
4. call runtime/WebRTC/SIP/STT/LLM/TTS;
5. call/chat/session logs and artifacts;
6. phone numbers and telephony providers;
7. squads/handoffs;
8. structured outputs/scorecards;
9. campaigns;
10. evals and durable runs;
11. simulation resources/runs;
12. analytics/boards/insights;
13. monitoring/issues/notifiers;
14. immutable usage ledger and billing/entitlements.

`../docs/IMPLEMENTATION_STATUS.md` is the authoritative repository-level progress ledger.
