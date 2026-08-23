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
- Current micro-slice: **Phase 1B.2.2A — dispatcher database-clock/heartbeat/crash-recovery/retry/fencing foundation (locally complete, canonical CI pending)**

## Immediate next action

Phase 1B.2.2A's production lifecycle guarantees (heartbeat ownership, exact expiry boundary, stale-worker fencing, crash recovery, atomic recovery, distinct claim/capacity/runtime lifecycles, concurrent-recovery cooperation, heartbeat/recovery/claim race safety, bounded retry/backoff, schedule-window interaction, immutable attempt history, stable idempotency, cancellation-vs-recovery safety, recovery fault injection, direct-SQL invariants, lease-token secrecy, bounded recovery performance and observability) are locally implemented and verified. Next: open a PR, obtain canonical GitHub Actions acceptance, then begin Phase 1B.2.2B by introducing the provider-neutral `CallTransportProvider` boundary.

Local current-micro-slice evidence on 24 August 2026:

- Genuine remaining gaps were closed, not re-implemented: the recovery-side fault-injection points already declared in `ClaimFaultPoint` (`after_attempt_expiration`, `after_job_mutation`, `after_retry_calculation`, `after_capacity_release`, `before_recovery_commit`) had no test coverage and are now exercised with full-rollback-and-re-recoverability assertions; a dead/unreachable `after_counter_decrement` fault-point variant was removed (capacity release and its organization-counter decrement commit atomically in one trigger-driven statement, so no separate injection point exists);
- new deterministic tests cover heartbeat-vs-recovery races (legitimate heartbeat unaffected by a concurrent empty sweep; once truly expired, heartbeat always fails safely and `SKIP LOCKED` misses are still caught by the next sweep) and recovery-vs-claim races (never two active ownership generations);
- new low-cardinality, credential-free structured observability was added for claims, heartbeats, stale/expired-heartbeat rejection, expiry recovery (with batch latency), retries, dead letters and active capacity reservations, plus a log-capture test proving lease tokens never reach logs/traces;
- a new `EXPLAIN`-backed query-plan test proves expiry recovery stays a bounded, indexed batch (not a full scan) at ~400-row realistic cardinality using the existing `call_concurrency_leases_recovery_idx`;
- three pre-existing dispatcher integration tests (in `call-dispatch-claim-concurrency`, `call-dispatch-failure-authority` x3, `call-dispatch-lease-lifecycle`) were still simulating retry/schedule eligibility via a caller-supplied future `now`, which the already-completed database-clock-authority change correctly ignores; they were fixed to real-wait on PostgreSQL time (the same pattern already established elsewhere in this codebase), with one test's attempt budget capped from 8 to 3 to keep exponential-backoff wall-clock cost bounded — no test assertions were weakened and DB-clock authority was not touched;
- full local validation on this working tree: backend lint/typecheck/build clean; unit 231/231; contract 20/20; dispatcher-focused integration 94/94 (stable across repeated runs, including the new fault-injection/race/observability/query-plan tests); **full integration sweep 227/227 across all 30 files** (PostgreSQL/Redis were reachable in this sandbox, so the sweep executed for real rather than being unverified); `git diff --check` clean; canonical GitHub Actions CI remains pending for this working tree.

## Near-term roadmap boundary

After the foundational frontend/backend connection slices are accepted, the known control-plane boundary remains:

1. Calls querying/filtering complete end-to-end.
2. ~~Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.~~ Locally complete as of Phase 1B.2.2A; canonical CI acceptance pending.
3. Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`) — Phase 1B.2.2B, not started.
4. LiveKit runtime sessions and web-call tokens.
5. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.
