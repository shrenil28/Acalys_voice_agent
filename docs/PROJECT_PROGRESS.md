# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Phase 1B.2.2 — heartbeat and lost-lease authority** at `9b6f6e47322558a339c4a93fbdbcf380d2f336d6`
- Canonical acceptance: GitHub Actions run `32651360009` passed every job on that exact `main` SHA
- Current micro-slice: **Phase 1B.2.2 — idempotent failure and retry/dead-letter authority**

## Immediate next action

Make worker failure acknowledgement exactly replayable from immutable attempt history, enforce database-owned retry/dead-letter outcomes, and canonicalize schedule-expiry causality.

Local current-micro-slice evidence on 23 August 2026:

- parallel adversarial audit, migration implementation and focused test design completed;
- backend lint, typecheck and production build passed;
- backend unit 227/227 and contract 20/20 passed;
- focused failure-authority suite passed: 6/6;
- dispatcher retry/eligibility/lease regression suites passed: 31/31;
- full real-PostgreSQL/Redis integration suite passed on the final migration: 203/203;
- retry jitter respects the final configured maximum;
- worker failure replay is owned by immutable token-addressed attempt history and survives later claims;
- original worker payload is separated from the effective retry/dead-letter cause, including canonical schedule-window expiry;
- canonical CI acceptance remains pending for this working tree.

## Near-term roadmap boundary

After the foundational frontend/backend connection slices are accepted, the known control-plane boundary remains:

1. Calls querying/filtering complete end-to-end.
2. Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.
3. Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`).
4. LiveKit runtime sessions and web-call tokens.
5. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.
