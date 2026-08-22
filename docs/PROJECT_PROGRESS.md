# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Accepted branch: `main`
- Current candidate slice: **Phase 1A — authentication/session bootstrap**
- Candidate fallback artifact: `acalys-phase1A-auth-session-checkpoint.zip`
- Candidate artifact SHA256: `9f288533d17f03073e4e04235577bc44c7c349aae28d1815e72c9dca345c25ba`
- Candidate acceptance: **pending actual Git/code/CI inspection**
- Tracking issue: #1

## Immediate next action

The implementation agent should import/push the exact Phase 1A candidate source to a dedicated branch such as:

`phase/1A-auth-session`

and open a PR against `main`.

The PR must contain all source, migrations, tests, docs, and validation changes for the slice. CI results and the PR head SHA then become the canonical checkpoint. Do not advance to Phase 1B until 1A is accepted.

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
