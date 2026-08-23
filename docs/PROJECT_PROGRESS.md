# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Phase 1B.2.2 — idempotent dispatch acknowledgement authority** at `4a6b18e6b09eb127bf4d78834e4f42d9ca5a008b`
- Canonical acceptance: GitHub Actions run `32649516344` passed every job on that exact `main` SHA
- Current micro-slice: **Phase 1B.2.2 — completion/cancellation terminal race semantics**

## Immediate next action

Canonically accept token-authorized completion, exact terminal replay, cancellation linearization and terminal capacity release; then continue Phase 1B.2.2 through the remaining retry/dead-letter boundaries.

Local current-micro-slice evidence on 23 August 2026:

- backend TypeScript typecheck passed;
- backend lint and production build passed;
- backend unit suite passed: 227/227;
- backend contract suite passed: 20/20;
- full backend real-PostgreSQL/Redis integration suite passed: 195/195;
- focused Phase 1B.2.2 lifecycle suite passed: 7/7;
- concurrent exact completion replay, wrong-token/payload conflict rejection, pre-ACK rejection, single terminal event/audit and eight cancellation/completion races are covered;
- frontend browser, container and clean-install CI remains unverified for this local working tree.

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
