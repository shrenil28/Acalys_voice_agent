# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Phase 1B.2.2 — idempotent failure and retry/dead-letter authority** at `938a879e9e2fc0f6f16f8f5f6db1fb331227612a`
- Canonical acceptance: GitHub Actions run `32652463109` passed every job on that exact `main` SHA
- Current micro-slice: **Phase 1B.2.2 — dispatch ACK-versus-failure boundary authority**

## Immediate next action

Prevent an acknowledged provider execution from being converted into retry/dead-letter work, then continue the final recovery/operational-authority closure before introducing `CallTransportProvider`.

Local current-micro-slice evidence on 23 August 2026:

- canonical failure/retry authority is accepted at `938a879e9e2fc0f6f16f8f5f6db1fb331227612a`;
- closure audit found one immediate P1: `reportFailure` can currently follow dispatch ACK and release runtime capacity;
- service and database guards now reject ACK-to-retry/dead-letter conversion;
- focused ACK/failure and lease lifecycle suites passed: 13/13, including eight concurrent races and coherent SQL forgeries;
- backend lint/typecheck/build, unit 227/227 and contract 20/20 passed;
- final full PostgreSQL/Redis integration passed 207/207; canonical CI remains pending.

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
