# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Current-scope production hardening** (auth/API-keys/idempotency/outbox-webhooks/durable-jobs DB-owned invariants + SSRF/redaction/info-disclosure fixes) at `41fd76e25b36efc96eb5bc750c00e66a7f3ffc92`
- Canonical acceptance: GitHub Actions run `32775337320` passed every job (`backend`, `frontend`, `playwright-e2e`, `production-boot-gateway-smoke`, `repository-hygiene`, `containers`) on that exact `main` SHA
- This checkpoint also retroactively closes canonical CI acceptance for Phase 1B.2.2A/1B.2.2B and Phase 2 (outbox publisher, durable job engine, webhook settings+delivery-log), which were carried as "locally complete, canonical CI pending" through several prior entries — all of that code rode along unchanged to this green run.
- Current micro-slice: **Phase 2C.4 Assistant Runtime Server configuration foundation** — locally complete, canonical CI pending. Phase 2C.3A remains canonically accepted at `6f60ea0dadb619c8f3767127db31a4c83a4a8701` (run `32795563975`).

## Immediate next action

Phase 2C.3A is canonically accepted (run `32795563975`). Continue:

```text
Phase 2C.1  Platform event catalog + org event subscriptions   <- ACCEPTED
        v
Phase 2C.2  Webhook delivery replay                            <- ACCEPTED
        v
Phase 2C.3A Assistant destination override + routing resolver     <- ACCEPTED
Phase 2C.4  Assistant Runtime Server configuration foundation     <- local, CI pending
Phase 2C.3B Phone Number destination layer                        <- blocked on Phone Numbers backend
        v
Phase 3     Credentials / provider resources / voice library
```

## Two outbound systems, deliberately separate

Acalys now has two outbound systems. They share low-level HTTP/SSRF primitives and nothing
else. Collapsing them would be the single most damaging change anyone could make here.

```text
PLATFORM EVENTS                          RUNTIME MESSAGES
common/events/event-catalog.ts           common/runtime/runtime-message-catalog.ts
control-plane facts about a resource     live-call runtime truth
"assistant.updated", "call.queued"       "runtime.call.status.updated"
routed by CURRENT configuration          routed by the RESOLVED IMMUTABLE version
assistants.platform_webhook_url          assistants.runtime_server
delivered today                          NOT delivered -- no voice runtime yet
```

The catalogues already collided once on `call.status.updated`, and both will keep wanting
`call.*` and `tool.*`, so every runtime message is namespaced under `runtime.` and a test
enforces the namespaces stay disjoint.

**Nothing may fabricate a runtime message from control-plane activity.** A Call becoming
`dispatched` is not a runtime call-status event. Runtime messages must come from real
runtime truth when the voice runtime exists.

## Runtime Server: what is deferred, and why

| Capability | Status | Blocking dependency |
|---|---|---|
| Runtime HTTP delivery | Deferred | No voice runtime exists |
| Phone Number precedence layer | Blocked | No Phone Number backend domain |
| Tool precedence layer | Deferred | No runtime Tool execution boundary |
| Static egress addresses | Modelled, refuses to enable | Acalys operates no fixed egress range |
| Encrypted request-body paths | Modelled, refuses to enable | Acalys has no payload encryption plan |

None of these is faked. The last two are rejected at both the application and database
layers rather than stored inert, so the API never returns a configuration implying an
operational guarantee Acalys is not providing.

See `docs/RUNTIME_SERVER_PARITY_LEDGER.md` for the full capability-by-capability record,
including every intentional divergence from the reference platform and its reason.

Subscriptions came first deliberately: the catalog, delivery-time filtering and machine-readable reason codes are primitives that both replay and later destination-specific configuration consume. Replay proved that out -- it consumed the 2C.1 reason codes and subscription evaluator directly rather than needing its own.

**Replay ownership model** (the load-bearing decision of 2C.2, documented in migration `0028`):

```text
webhook_replay_requests   = domain / audit truth (who replayed what, why, outcome)
outbox_events replay row  = execution scheduling (reuses the existing publisher's
                            lease, fencing, retry, backoff and crash recovery)
webhook_deliveries        = per-attempt network truth (0026 triggers UNCHANGED)
```

The replay executes through a NEW outbox row rather than its own claim/lease queue because migration `0026` binds every delivery row to its parent outbox row's current attempt generation. Hanging replay deliveries off the ORIGINAL event row would have required relaxing that binding -- the strongest invariant the hardening checkpoint added. A separate execution row keeps every one of those triggers untouched and adds no second generic queue system.

**Per-Phone-Number webhook overrides are blocked, not deferred by preference:** Phone Numbers has no backend domain yet (see `docs/IMPLEMENTATION_STATUS.md`), so an override cannot be built against a resource type that does not exist server-side. It re-enters scope when Phone Numbers itself is implemented.

**Acalys platform events are not Vapi `serverMessages`.** Vapi server messages (`end-of-call-report`, `tool-calls`, `status-update`, `hang`, ...) are per-Assistant *runtime* messages with Tool -> Assistant -> Phone Number -> Organization destination precedence, already stubbed in `frontend/src/features/assistants/tabs/AssistantAdvancedTab.tsx`. They are a separate contract to be implemented at the Assistant/runtime boundary using the real Vapi taxonomy. Do not conflate the two or retrofit these control-plane event names onto that surface.

Canonical CI acceptance evidence on 25 August 2026:

- Current-scope production hardening checkpoint (see `docs/CHECKPOINT_LEDGER.md` for the full ledger entry) reviewed, independently reproduced end-to-end on Node 24.19/PostgreSQL 18/Redis rather than taken on its own bundled audit doc's word, merged, and pushed through to canonical GitHub Actions acceptance (run `32775337320`, every job green);
- three real bugs were caught and fixed only because the process didn't stop at local-green: (1) the hardening pass's own exception-filter change had silently dropped error messages/stacks from internal-error server logs instead of reusing the redaction helper it introduced for that purpose; (2) a transitive `js-yaml` high-severity Dependabot DoS advisory surfaced on push, fixed by bumping `@nestjs/swagger` to 11.4.7; (3) canonical CI's `playwright-e2e` job failed on two E2E fixtures that predated migration `0026`'s new session-lifecycle trigger and tried to backdate an existing session's now-immutable `created_at`/`expires_at` via UPDATE — fixed by reconstructing the fixture row pre-aged via DELETE+INSERT instead, verified 16/16 locally against the exact CI setup before pushing;
- a fourth, genuinely pre-existing bug (unrelated to the hardening pass, dating to migration `0019`) then surfaced on the *next* canonical CI run: `cancelCall` unconditionally overwrote a `retry_wait` dispatch attempt's already-committed, trigger-immutable `completedAt`, which `call-dispatch-ack-failure-authority.e2e.spec.ts`'s ack-vs-failure race test happened to hit for the first time on that run; fixed to preserve the attempt's existing `completedAt`, verified with 8 consecutive full local reruns (64 race trials, zero failures) before the final push landed clean;
- this also retroactively carries Phase 1B.2.2A/1B.2.2B and Phase 2 (outbox publisher, durable job engine, webhook settings+delivery-log) to canonical CI acceptance, since none of that code changed in this checkpoint and it rode along to the same green run.

Local current-micro-slice evidence on 24 August 2026:

- Phase 1B.2.2B added the `CallTransportProvider` contract, capability-gated idempotency, canonical bounded status outcomes, the durable `transport_dispatch_attempted_at` intent marker, `StubCallTransportProvider`, and `CallDispatchOrchestratorService` (see prior entry for detail — unchanged);
- Phase 2 outbox publisher: a crash-recoverable publisher for the already-existing `outbox_events` table (SKIP LOCKED batch claiming; a lease so a dead worker's stuck `processing` rows are reclaimed; exponential-backoff retry; dead-letter on non-retryable/exhausted attempts) delivering to an org's `default_server_url`, HMAC-SHA256-signed with a lazily-generated, AES-256-GCM-encrypted-at-rest per-org signing secret (reusing the same encryption primitive as provider credentials);
- SSRF-guarded: the existing store-time `isPublicHttpsUrl` is joined by a new delivery-time `resolvePublicHttpsAddresses` that re-resolves DNS and rejects any private/reserved address, pinning the actual TCP connection to the validated address so a DNS-rebinding race can't bypass it; redirects are never auto-followed;
- deliberately narrow: org-default delivery only, no per-Assistant/Phone-Number override, subscriptions, delivery-log UI, replay, secret rotation, or dashboard API to edit `default_server_url` (that belongs to the later organization-settings phase) — tests configure the URL directly;
- caught and fixed our own regression during the outbox slice: an edit to `tests/unit/outbound-http.spec.ts` overwrote it without reading the existing file first, silently dropping its header-injection (`isSafeHttpFieldName`/`isSafeHttpFieldValue`) coverage; restored and merged before committing;
- also added the generic durable job engine (`pending -> leased -> (retry_wait -> leased)* -> succeeded | dead_letter | cancelled`): SKIP LOCKED batch claiming with an optional kind filter, hashed lease tokens, DB-clock-authoritative expiry, exponential-backoff retry, dead-letter, concurrent-safe recovery. Deliberately narrower than the Call dispatcher (no capacity/schedule-window concepts) and has no consumer yet — foundational for Files/KB, Campaigns, Evals, Simulations, Structured Outputs;
- the durable-job test suite caught and fixed two real bugs before commit: the naive "expired lease cannot be renewed" trigger also blocked the legitimate lease-clearing that happens when a row transitions out of `leased` on release/recovery/completion (fixed by scoping it to only fire when the row still claims `leased` afterward), and the lease-shape check alone didn't stop a forged `worker_id`/token-hash substitution while a row still claimed to be `leased` (fixed with an explicit ownership-immutability check);
- closed the two gaps explicitly flagged as deferred in the outbox publisher slice: added `GET`/`PATCH dashboard/v1/organization/webhook-settings` (view/set `default_server_url`, RBAC-gated on the pre-existing `org:read`/`org:write` grants -- `org:write` added to the admin role, matching its other `:write` grants) and `POST .../rotate-secret`, plus an append-only `webhook_deliveries` history (one row per delivery attempt, deliberately excluding the payload body since it already lives on `outbox_events`) exposed via `GET .../webhook-deliveries` with keyset cursor pagination matching the existing Calls dashboard-list header convention (`x-next-cursor`/`x-has-more`/`x-total-count`);
- full RBAC matrix tested against the pre-existing role grants (viewer 403 on read/write/rotate, billing 200 read / 403 write, admin 200/200), tenant isolation, SSRF-unsafe/non-HTTPS URL rejection, secret rotation actually changing the HMAC signature, cursor tampering rejection, and append-only enforcement via direct SQL;
- full local validation: backend lint/typecheck/build clean; full integration sweep 35/35 files, 267/267 tests passing; `git diff --check` clean; canonical GitHub Actions CI remains pending for this working tree.

## Near-term roadmap boundary

After the foundational frontend/backend connection slices are accepted, the known control-plane boundary remains:

1. Calls querying/filtering complete end-to-end.
2. ~~Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.~~ Complete as of Phase 1B.2.2A; canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
3. ~~Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`).~~ Complete as of Phase 1B.2.2B; canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
4. Transactional outbox publisher / webhook platform: org-default delivery, settings API, secret rotation, delivery log, and current-scope hardening (DB-owned ownership fencing, SSRF DNS-pinning, secret-rotation disclosure) complete and canonically CI-accepted 25 August 2026 (run `32775337320`). Event-type subscriptions plus the platform event catalog complete and canonically CI-accepted as of Phase 2C.1 (run `32783913999`). Delivery replay complete and canonically CI-accepted as of Phase 2C.2 (run `32788298102`). Per-Assistant destination overrides with routing precedence (2C.3) still open; per-Phone-Number overrides remain blocked on the unimplemented Phone Numbers domain.
5. ~~Generic durable job state machine.~~ Complete as of Phase 2 slice 2 (no consumer yet); canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
6. LiveKit runtime sessions and web-call tokens.
7. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.
