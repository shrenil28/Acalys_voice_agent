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
- Current micro-slice: **Phase 1B.2.2B — dispatcher transport abstraction (`CallTransportProvider` boundary + dispatch orchestrator) (locally complete, canonical CI pending)**

## Immediate next action

Phase 1B.2.2A (database-clock/heartbeat/crash-recovery/retry/fencing) and Phase 1B.2.2B (provider-neutral `CallTransportProvider` boundary + orchestrator) are both locally implemented and verified. Next: open a PR, obtain canonical GitHub Actions acceptance, then move to Phase 2 of the master roadmap (durable jobs/events/webhook platform) ahead of any real LiveKit/SIP provider work.

Local current-micro-slice evidence on 24 August 2026:

- Added the `CallTransportProvider` contract (`dispatch`/`getStatus`/`cancel`), capability-gated idempotency (`guaranteed`/`best_effort`/`unsupported`), and canonical bounded status outcomes (only `not_found_definitive`, past a threshold, ever drives failure — `unknown` never does);
- added a durable, immutable, lease-authority-gated `transport_dispatch_attempted_at` marker recorded before any external side effect, so a crash mid-dispatch is durably distinguishable from "never attempted" independent of in-memory state;
- added `StubCallTransportProvider` (deterministic, scriptable) and `CallDispatchOrchestratorService` — a non-overlapping self-scheduling loop (`runOnce()`/`start()`/`stop()`) that claims work, drives it through the transport contract, resolves ambiguous dispatch outcomes capability-aware, and blocks unsafe redispatch (`transport_reconciliation_required`) when a provider can't guarantee idempotency;
- deliberately does **not** call `transport.cancel()` from a stale-ownership rejection anywhere — a lost lease alone never proves cancellation, since a different legitimate owner may now hold the same execution; verified by a dedicated test;
- production fail-closed check on the stub applies only when orchestrator execution is actually enabled, not to unrelated control-plane-only boots;
- explicitly deferred, same as before: real LiveKit/SIP adapter, BullMQ, callback ingress, already-dispatched crash re-adoption;
- a review pass on the transport-intent migration surfaced two real gaps (an untested trigger branch, and a raw Postgres error escaping instead of translating to a clean `ApiError`) — both fixed;
- full local validation: backend lint/typecheck/build clean; dispatcher-focused integration 108/108 passing; `git diff --check` clean; canonical GitHub Actions CI remains pending for this working tree.

## Near-term roadmap boundary

After the foundational frontend/backend connection slices are accepted, the known control-plane boundary remains:

1. Calls querying/filtering complete end-to-end.
2. ~~Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.~~ Locally complete as of Phase 1B.2.2A; canonical CI acceptance pending.
3. ~~Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`).~~ Locally complete as of Phase 1B.2.2B; canonical CI acceptance pending.
4. LiveKit runtime sessions and web-call tokens.
5. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.
