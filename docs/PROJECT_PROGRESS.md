# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Phase 1B.2.2 — completion/cancellation terminal race semantics** at `891091c3e8b4887d2331feee8fccc8622b9b0dcf`
- Canonical acceptance: GitHub Actions run `32650176487` passed every job on that exact `main` SHA
- Current micro-slice: **Phase 1B.2.2 — heartbeat and lost-lease authority**

## Immediate next action

Canonically accept monotonic heartbeat evidence, inseparable attempt/capacity lease authority and permanent rejection of expired-owner renewal; then continue Phase 1B.2.2 through the remaining retry/dead-letter boundaries.

Local current-micro-slice evidence on 23 August 2026:

- backend lint and TypeScript typecheck passed;
- backend production build passed;
- backend unit suite passed: 227/227;
- backend contract suite passed: 20/20;
- full backend real-PostgreSQL/Redis integration suite passed: 197/197;
- focused Phase 1B.2.2 lifecycle suite passed: 9/9;
- frontend structure 2/2, behavior 38/38, lint, typecheck and production build passed;
- delayed heartbeats cannot regress durable heartbeat evidence;
- runtime ownership checks require the attempt and capacity lease to agree on worker, token hash and exact expiry;
- direct SQL cannot renew either half of an expired lease or commit a one-sided ownership mutation;
- stale tokens remain revoked after recovery and reassignment;
- browser, container and clean-install canonical CI acceptance remains pending for this working tree.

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
