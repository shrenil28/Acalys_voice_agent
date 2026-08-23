# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Accepted branch: `main`
- Last accepted slice: **Phase 1B.1A — Calls/Squad real-browser acceptance completion**
- Current local candidate slice: **Phase 1B.2.1 — dispatcher claim/admission hardening**
- Current candidate branch: `phase/1B.2.1-dispatch-claim`
- Candidate acceptance: **local validation passed; canonical PR/CI acceptance pending**
- Next planned slice: **Phase 1B.2.2 — dispatcher lease lifecycle**

## Immediate next action

Package the Phase 1B.2.1 source on a dedicated branch/PR without including unrelated frontend work. Run the full clean CI matrix on the exact PR head. Only after that checkpoint is accepted should implementation advance to Phase 1B.2.2.

Local Phase 1B.2.1 evidence on 23 August 2026:

- backend TypeScript typecheck passed;
- backend lint and production build passed;
- backend unit suite passed: 227/227;
- backend contract suite passed: 20/20;
- full backend real-PostgreSQL/Redis integration suite passed: 188/188;
- focused real-PostgreSQL dispatcher suites passed: 45/45;
- query-plan guardrails passed against a 3,000-Call, three-tenant fixture after removing a pathological 1.5-million-row nested-loop plan;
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
