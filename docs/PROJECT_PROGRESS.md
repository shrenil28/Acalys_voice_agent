# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Phase 1B.2.2 — dispatch ACK-versus-failure boundary authority** at `8a5453ea6b0a06b6af7166d087cc96bf3302f79b`
- Canonical acceptance: GitHub Actions run `32653775519` passed every job on that exact `main` SHA
- Current micro-slice: **Phase 1B.2.2 — dispatcher PostgreSQL clock ownership authority**

## Immediate next action

Make PostgreSQL wall-clock time authoritative for worker ownership expiry and heartbeat extension, including requests that cross expiry while waiting on row locks, then continue the final recovery/operational-authority closure before introducing `CallTransportProvider`.

Local current-micro-slice evidence on 23 August 2026:

- ACK-versus-failure boundary authority is canonically accepted at `8a5453ea6b0a06b6af7166d087cc96bf3302f79b` via GitHub Actions run `32653775519`;
- ownership and recovery paths read PostgreSQL `clock_timestamp()` only after the relevant job/attempt/capacity-lease ownership rows are locked;
- heartbeat extension is anchored to database time and cannot resurrect a lease that expires before commit;
- ACK, failure and completion ignore stale/future caller timestamps for ownership decisions while preserving existing validation contracts;
- focused dispatcher database-clock/failure/lifecycle integration passed 34/34;
- backend lint/typecheck/build, unit 231/231 and contract 20/20 passed; canonical CI remains pending for this working tree.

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
