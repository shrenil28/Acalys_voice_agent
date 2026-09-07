# Implementation Status

> **Current status, 6 September 2026:** This historical ledger is not a release-readiness
> verdict. The uploaded checkpoint is ahead of GitHub main and already includes Squads/LiveKit
> runtime work. See [the current integration assessment](BACKEND_INTEGRATION_STATUS_2026-09-06.md)
> for the source comparison, new phone registration boundary, actual checks and remaining domains.
> The full application is not yet production-ready.

This file records implemented production behavior, not the number of visible screens.

## Implemented / materially implemented

- Repository foundation and production-oriented Node/TypeScript stack.
- PostgreSQL migrations and migration integrity validation.
- Organization-scoped sessions/authentication foundation.
- API keys with hashed storage, scope/restriction semantics and one-time disclosure.
- Assistant folders.
- Assistants with normalized configuration, optimistic concurrency and soft deletion.
- Per-user Assistant drafts.
- Immutable Assistant versions, publication, review tokens and restore semantics.
- Reusable Tools, Tool drafts, versions and protected secret headers.
- Reusable Tool bindings with Latest/pinned semantics.
- Encrypted credentials and provider catalogue foundation.
- Assistant runtime version resolver that excludes private drafts.
- Durable Call control-plane records, state history, scheduling, batch creation and query/filter foundations.
- Dispatch jobs/attempts, leases, retry/dead-letter logic and tenant-aware concurrency foundations.
- Phase 1B.2.1 dispatcher claim/admission hardening: authoritative schedule eligibility, commit-linearized runtime/attempt/job/capacity admission, serialized capacity-limit races, bounded tenant fairness, provider-neutral idempotency, one-way lease-token persistence, direct-SQL lifecycle guards, rollback injection and realistic query-plan evidence.
- Phase 1B.2.2 dispatcher lifecycle hardening: expired pre-dispatch claims are reclaimable exactly once; dispatched work retains runtime capacity after claim-token expiry; exact acknowledgements are concurrent-replay safe and PostgreSQL-immutable; token-authorized completion is exact-replay safe, conflicts on payload drift, requires committed acknowledgement, linearizes with cancellation, emits one terminal event/audit and releases capacity exactly once; heartbeat evidence is monotonic, attempt/capacity lease authority must agree at commit, and an expired owner cannot renew either lease representation. Worker-failure acknowledgement is token-addressed and exactly replayable from immutable attempt history even after later claims; retry/dead-letter outcomes, retry eligibility and schedule-expiry causality are database-authoritative; acknowledged work cannot cross back into failure retry authority.
- Phase 1B.2.2A dispatcher database-clock/heartbeat/crash-recovery/retry/fencing foundation (complete): worker ownership expiry, heartbeat extension and expired-lease recovery are decided exclusively from PostgreSQL `clock_timestamp()` after the relevant job/attempt/capacity-lease rows are locked, so no caller-supplied or future/past-forged timestamp can retain, extend, revive or prematurely reclaim lease authority (`lease_expires_at <= DB_NOW` is the sole, PostgreSQL-enforced expiry boundary, and an expired lease can never be renewed at the trigger level). A recovered worker (A) is fenced out by ownership-identity checks alone once a successor (B) claims the same job: A's stale token can no longer heartbeat, ACK, fail, retry, finalize, release capacity or mutate B's ownership. A full dispatcher/process restart with zero in-memory state recovers purely from PostgreSQL: `recoverExpired` atomically expires the stale attempt, releases the capacity lease, repairs the organization's active-lease counter, computes bounded exponential-backoff-with-jitter retry eligibility (or dead-letters on attempt-budget/schedule-window exhaustion), transitions the job/Call and records provenance in one transaction — with no partial/half-committed state possible. Concurrent recovery workers cooperate safely via `FOR UPDATE SKIP LOCKED` over an `(expires_at, id)` partial index scoped to unreleased leases, processing bounded, indexed batches (proven via `EXPLAIN` at realistic ~400-row cardinality) rather than a full table scan; two recoverers can never double-expire, double-decrement capacity, or create duplicate retries/dead-letters. Deterministic tests cover both heartbeat-vs-recovery lock/order outcomes (a legitimate heartbeat is untouched by a concurrent recovery sweep that finds nothing expired; once truly expired, the racing heartbeat always fails safely with `DISPATCH_LEASE_EXPIRED` regardless of lock order, and a `SKIP LOCKED`-skipped row is still reclaimed by the next sweep), recovery-vs-recovery (exactly one transition), and recovery-vs-claim (never two active ownership generations, since claim admission structurally excludes non-`pending`/`retry_wait` job states and released backoff eligibility is always future-dated). Deterministic fault injection now covers every recovery-owned mutation point (attempt expiration, job mutation, retry calculation, capacity release/counter decrement — atomic in one trigger-driven statement — and pre-commit), each proven to fully roll back and leave the same job recoverable on the next sweep. Claim-lease, organization-capacity-reservation and future-runtime-Call ownership remain three distinct lifecycles; only abandoned pre-transport-dispatch work releases capacity during recovery. Attempt history is causally immutable and stable provider-neutral execution idempotency is preserved across worker-loss retries while each attempt stays uniquely identifiable. Cancellation, heartbeat and recovery cannot resurrect a terminal Call. Plaintext lease credentials are proven absent from jobs/attempts/capacity leases/audit/outbox/failure metadata and, by dedicated log-capture test, from operational logs/traces as well. New low-cardinality, credential-free structured observability covers claims, heartbeats, stale/expired-heartbeat rejection, expiry recovery (with batch latency), retries, dead letters, and active capacity reservations.
- Phase 1B.2.2B dispatcher transport abstraction: provider-neutral `CallTransportProvider` contract (`dispatch`/`getStatus`/`cancel`) with capability-gated idempotency (`guaranteed`/`best_effort`/`unsupported`) and canonical bounded status outcomes, a durable immutable lease-authority-gated `transport_dispatch_attempted_at` intent marker recorded before any external side effect, a deterministic `StubCallTransportProvider`, and `CallDispatchOrchestratorService` — a non-overlapping self-scheduling loop that claims dispatcher work and drives it through the transport contract, resolving ambiguous dispatch outcomes capability-aware and blocking unsafe redispatch when a provider cannot guarantee idempotency. No automatic `transport.cancel()` from a stale-ownership rejection anywhere in this slice. Fails closed against the stub in production only when orchestrator execution is actually enabled. No real LiveKit/SIP adapter, no BullMQ, no callback ingress, and no already-dispatched crash re-adoption yet — explicitly deferred.
- Phase 2 outbox publisher (org-default webhook delivery slice): crash-recoverable transactional outbox publisher for the existing `outbox_events` table (SKIP LOCKED batch claiming, leased `processing` state reclaimed from dead workers, exponential-backoff retry, dead-letter on non-retryable/exhausted attempts), delivering to an organization's `default_server_url` with an HMAC-SHA256 signature using a lazily-generated, AES-256-GCM-encrypted-at-rest per-org signing secret. SSRF-guarded: store-time `isPublicHttpsUrl` plus a delivery-time DNS re-resolution that rejects private/reserved addresses and pins the TCP connection to the validated address; redirects are never auto-followed. Now also has a real dashboard surface: GET/PATCH `dashboard/v1/organization/webhook-settings` (view/set `default_server_url`, RBAC-gated on `org:read`/`org:write`) and `POST .../rotate-secret`; an append-only `webhook_deliveries` history (one row per attempt, no payload body) exposed via paginated `GET .../webhook-deliveries`. Still deliberately narrow: no per-Assistant/Phone-Number override or subscriptions/event-type filtering yet.
- Phase 2 generic durable job engine: reusable `pending -> leased -> (retry_wait -> leased)* -> succeeded | dead_letter | cancelled` job state machine (SKIP LOCKED batch claiming with optional kind filter, hashed lease tokens, DB-clock-authoritative expiry, exponential-backoff retry, dead-letter, concurrent-safe recovery sweep). No consumer yet — foundational infrastructure for Files/KB, Campaigns, Evals, Simulations, and Structured Outputs in later phases.
- Dashboard Calls/Logs frontend integration foundation.
- Phase 2C.1 Acalys platform event catalog and organization event subscriptions: a typed registry of every emitted platform event, consolidated behind one central outbox emitter so an unregistered event type is a compile-time error; organizations can narrow which events reach their webhook via `GET`/`PATCH dashboard/v1/organization/webhook-settings` (empty selection means all customer-visible events, so existing integrations are unaffected). Filtering is delivery-time, so every event keeps a durable outbox row for audit and future replay. Two catalog layers are deliberately distinct: every emitted event is registered, but only entries explicitly marked `webhookDeliverable` reach the customer API -- `call.dispatch.*` and per-user drafts stay internal. An unregistered event type is deferred rather than skipped, so a rolling deploy cannot silently discard events a newer node emits. NOT to be confused with Vapi `serverMessages`, which are per-Assistant runtime messages implemented separately at the Assistant/runtime boundary.
- Phase 2C.3A Assistant webhook destination override + routing resolver foundation: an Assistant may override the organization's default destination for platform events legitimately scoped to it. Routing is decided by one central `WebhookDestinationResolver` used by both the publisher and replay, so a Phone Number layer can be inserted (2C.3B) without redesign. The catalog now declares an explicit `routingScope` per event, and the typed emitter makes authoritative Assistant routing context a COMPILE-TIME requirement for Assistant-scoped events, so routing can never be derived by parsing a payload. Deliberately stored as `assistants.platform_webhook_url`, NOT `advanced.serverUrl` -- that field is the reserved Vapi runtime Server URL, versioned into immutable snapshots with an encrypted secret. Applied immediately as current configuration (never drafted or versioned) under the Assistant's revision guard. Deleting an Assistant falls back to the organization default while the event keeps its routing identity. Full store-time and delivery-time SSRF protection; delivery history records which layer supplied the destination.
- Dashboard Assistants surface connected to the backend: the Assistants list, creation and deletion now use the real API instead of a browser-local store, so Assistants persist across devices and sessions and the Assistant editor operates on real server resources. Creation persists first and adopts the server identity rather than inventing a local id. This closes the first item of the previous "next depth-first sequence"; remaining Assistant editor sections (model/voice/tools/analysis detail) are still fixture-shaped and are not yet persisted.
- Phase 2C.2 webhook delivery replay: an authorized operator can deliberately re-deliver a historical webhook event after fixing a destination, subscription or downstream problem. A replay is a NEW delivery execution of the SAME immutable event -- the original `outbox_events` row and every historical `webhook_deliveries` record stay untouched, enforced by database triggers. The historical payload, event type and occurrence timestamp are reproduced exactly (copied inside SQL, never round-tripped through JavaScript, which would truncate PostgreSQL microsecond precision), while destination, subscription, event-catalog visibility, signing secret and SSRF/DNS checks are all re-evaluated against CURRENT configuration at execution time. Replay requests are durable and crash-recoverable, executed through the existing outbox publisher rather than a second queue. `POST/GET dashboard/v1/organization/webhook-replays` is `org:write`/`org:read` gated, Idempotency-Key aware, and returns 202 with an asynchronous replay resource. Internal event types can never be replayed into customer visibility, and an event type this build does not recognize fails closed.
- Phase 3A.1 Round 1 provider registry and per-organization provider credentials (local, canonical CI pending): a typed, code-owned provider registry (`provider-registry.ts`) is now authoritative and `provider_catalog_entries` is its projection, proven identical by test. This replaced THREE disagreeing sources of provider truth -- the catalogue advertised 26 rows, `runtime-pipeline-support.ts` privately drove 3, and the Assistant schema accepted a third set, so `acalys` was selectable and executable while absent from the catalogue and `vapi` was catalogued while no adapter had ever driven it. The catalogue grew 26 -> 61 rows against the reference platform's provider index, adding two categories (`cloud`, `observability`) the schema could not previously store. Organizations can now hold their own provider API keys: `family = 'provider'`, `kind = 'api_key'`, AES-256-GCM at rest with organization/credential-bound AAD, capabilities DERIVED from the kinds the provider serves (one Deepgram key carries `provider_transcriber` and `provider_voice`), at most one default per organization per provider enforced by a partial unique index, and a monotonic `secret_version` the database binds to real secret changes in both directions. Keys are VERIFIED against the provider's own documented, read-only API before storage: an authoritative rejection (401/403) returns 422 and stores nothing, while an unreachable provider stores the credential `unverified` with a machine-readable reason rather than blocking onboarding on a third party's outage. `POST /credentials/{id}/verify` re-checks, `POST /credentials/{id}/default` promotes atomically. Ten providers are enabled, each with an endpoint retrieved from its own documentation; every other catalogued provider records WHY it holds no credential (carrier secrets live in the Phone Number domain, platform-managed, not a distinct account, or no confirmed probe). Also closes the `keyVersion !== 1` release risk in `CredentialService`. NOT yet consumed by the runtime -- the worker still uses the platform env key; that is Round 2. See `docs/PHASE_3A1_PROVIDER_CREDENTIAL_LEDGER.md`.
- Current-scope production hardening (canonically CI-accepted 25 August 2026, GitHub Actions run `32775337320`): DB-owned lifecycle/tenant/concurrency invariants for auth sessions, API keys, idempotency reservations, the outbox publisher (`claim_generation`-fenced ownership) and durable jobs; delivery-time SSRF DNS re-resolution pinned to the validated address; API-key `allowedOrigins` fail-closed on missing/malformed `Origin`; structured SQLSTATE+constraint-name PostgreSQL error classification; bounded secret-redacting diagnostic sanitizer; global 5xx responses no longer leak internal `details`/messages; webhook signing-secret rotation discloses the new secret exactly once. See `docs/CHECKPOINT_LEDGER.md` for the full ledger entry, including the follow-up fixes required to reach canonical acceptance.

## Frontend surfaces present but not yet production-backed end-to-end

- Phone Numbers
- Files / Knowledge Base experience
- Squads
- Campaigns
- Evals and Eval Runs
- Simulation Suites and Runs
- Structured Outputs
- Metrics / Analytics
- Reporting Boards
- Monitoring Issues / Monitors / Notifiers
- Voice Library provider synchronization
- Organization/member/billing/integration settings
- Composer orchestration

These screens are product specifications, not evidence that their domains are complete.

## Next depth-first sequence

1. Finish dashboard Assistant/Tool/API-key domain integration.
2. Complete outbox delivery, durable generic job/event infrastructure and webhooks.
3. Provider resources, credentials, model/transcriber/voice catalogues.
4. Files + object storage + Knowledge Bases.
5. Complete Assistant runtime configuration.
6. Complete executable Tool platform.
8. LiveKit realtime voice runtime.
9. Phone/SIP/telephony execution.
10. Continue the remaining constitution roadmap through public developer platform and production hardening.

## Phase 1A checkpoint — dashboard authentication/session bootstrap

Implemented in this checkpoint:

- Real dashboard login/signup/session bootstrap using secure HttpOnly cookies.
- Absolute and idle session lifetime enforcement.
- Session revocation, logout-all, session listing, and organization switching via token rotation.
- Database-enforced session ownership by organization membership.
- Live role/membership resolution so authorization changes take effect on existing sessions.
- Active-session caps with serialized creation.
- Explicit revocation reasons and bounded revoked-session retention.
- Redis-backed per-account credential-stuffing protection with keyed pseudonymous identifiers.
- Retry-After/retryable auth error semantics.
- Trusted gateway-to-backend client-address authentication and anti-spoofing controls.
- Same-origin Next.js gateway forwarding only the Acalys session cookie and preserving upstream Set-Cookie headers.
- Frontend auth provider, real organization membership menu, sign-out, and backend-unavailable state handling without redesigning the Acalys UI.
- Removal of the synthetic development authentication bypass.
- Transactional response construction for login and organization switching to prevent orphan or unreachable sessions.
- Unit/contract/integration coverage authored for session hardening, throttling, expiry, rotation, membership races, and rollback behavior.

Validation executed in the checkpoint environment:

- Frontend structural/auth boundary tests: 11/11 passed.
- Repository hygiene checks: passed.
- TypeScript source syntax traversal previously completed with 0 syntax diagnostics across 372 TS/TSX files.

Environment-blocked validation:

- The repository requires Node.js 24.19.x, while the available execution environment provides Node.js 22.x.
- Clean dependency installation timed out in this environment, so the dependency-backed backend/frontend typecheck, full Vitest suites, PostgreSQL integration suite, and production builds are not claimed as executed here.

The code remains intentionally checkpointed despite those environment limitations; blocked gates must be run in the Node 24 production CI/toolchain before release deployment.
