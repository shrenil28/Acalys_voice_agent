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
- Current micro-slice: **Phase 2 — org webhook settings API + delivery log (locally complete, canonical CI pending)**

## Immediate next action

Phase 1B.2.2A, Phase 1B.2.2B, and the Phase 2 outbox publisher / durable job engine / webhook settings+delivery-log are all locally implemented and verified. Next: open a PR, obtain canonical GitHub Actions acceptance, then continue Phase 2 (per-Assistant/Phone-Number webhook overrides, event-type subscriptions, delivery replay) or move toward Phase 3 (credentials/provider resources), ahead of any real LiveKit/SIP provider work.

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
2. ~~Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.~~ Locally complete as of Phase 1B.2.2A; canonical CI acceptance pending.
3. ~~Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`).~~ Locally complete as of Phase 1B.2.2B; canonical CI acceptance pending.
4. Transactional outbox publisher / webhook platform: org-default delivery, settings API, secret rotation, and delivery log locally complete (Phase 2 slices 1+3); per-Assistant/Phone-Number overrides, event-type subscriptions, and delivery replay still open.
5. ~~Generic durable job state machine.~~ Locally complete as of Phase 2 slice 2 (no consumer yet); canonical CI acceptance pending.
6. LiveKit runtime sessions and web-call tokens.
7. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.
