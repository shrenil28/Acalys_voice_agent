# Current Implemented-Scope Production Hardening Audit — 2026-08-24

## Verdict

**Engineering verdict: GO — VERIFIED ON THE REQUIRED CI RUNTIME.**

The audit/hardening pass is complete for the product surface already marked implemented in `docs/IMPLEMENTATION_STATUS.md`. No roadmap domain was intentionally advanced. The code now has materially stronger database-owned lifecycle, tenant, concurrency, retry, secret-safety, SSRF, and error-boundary invariants.

The hardened checkpoint was verified on Node 24.19 with PostgreSQL 18 and Redis. During verification, computed PostgreSQL authority timestamps were found to arrive as driver strings in session authentication; the boundary now decodes and validates them explicitly, with a regression test covering a newly issued authenticated session.

Baseline: `main` at `b999f429ddd8113a6c1fc739abb640b8c6ddad0f`.
Audit branch/worktree: `audit/current-scope-hardening-2026-08-24`.

## Scope boundary

In scope: repository/security foundation; organization-scoped auth and sessions; API keys; Assistant folders, Assistants, drafts and versions; Tools, drafts, versions, bindings, encrypted headers/secrets; credentials/provider-catalog foundation; Calls control-plane/dispatcher/orchestrator abstractions already present; organization-default webhook settings, signed delivery and delivery log; generic durable jobs; existing Calls/Logs dashboard wiring.

Out of scope by design: unimplemented Phone Numbers, Files/Knowledge Base, Squads product backing, Campaigns, Evals, simulations, analytics/reporting, voice transport expansion, LiveKit/SIP/callback implementation, per-Assistant webhook override product work, and other roadmap domains not already implemented.

## Audit ledger

| # | Problem / production impact | Root cause | Core fix / method | 360° effects covered |
|---|---|---|---|---|
| 1 | Stale webhook worker could overwrite a successor after lease loss, corrupting state/history and enabling duplicate/inconsistent completion. | Completion matched mostly by event identity, not an ownership generation. | Added durable `claim_generation`, claim-bound attempt generations, exact generation/worker/live-lease fencing, and DB lifecycle enforcement. | Crash recovery, concurrency, retries, append-only history, stale writers. |
| 2 | Webhook batch rows could expire before their sequential send even started. | Entire batch was leased up front while network sends were serialized. | Claim one row immediately before processing; renew immediately before side effect. | Throughput, worker contention, lease expiry, duplicate delivery risk. |
| 3 | Webhook `maxAttempts` could be bypassed indefinitely by crashes before failure bookkeeping. | Attempts advanced only after a known sender failure. | A claim itself consumes exactly one durable attempt/generation. Recovery records ambiguous expired claims and applies budget. | Process crashes, unknown external outcome, retry bounding, observability. |
| 4 | A worker finishing after lease expiry could still commit before recovery reclaimed the row. | Generation alone does not prove lease is still live. | Completion requires generation + worker + `lease_expires_at > clock_timestamp()`. | Slow network calls, scheduler pauses, stale completion. |
| 5 | Webhook outbox state and delivery history could diverge. | State/history were separate authority facts. | State transition and append-only history are transactional; deferred DB constraints require exact-attempt history whenever a processing generation completes and for terminal states. | Auditability, retries, direct SQL, crash consistency. |
| 6 | Legacy publisher partial commits could create duplicate history or wrong recovery after upgrade. | Historical implementation could persist history before state. | Migration normalizes consumed attempts from old counter + existing history; recovery reuses immutable legacy evidence instead of fabricating a duplicate. | Forward migration safety, immutable audit records, crash recovery. |
| 7 | An expired no-destination webhook claim could recover as retry/failed instead of skipped/published. | Recovery shared the failure branch even when the organization had no destination. | No-destination expired claim now records `skipped` and terminalizes as published. | Org settings, recovery, delivery logs. |
| 8 | More exhausted pending webhook rows than the pre-pass batch could still be claimed over budget. | `claimOne()` lacked the attempt-budget predicate. | Claims now require `attempts < maxAttempts`; exhausted pending rows are terminalized separately with history. | Config changes, backlog, worker safety. |
| 9 | Changing/lowering webhook retry budget could leave exhausted pending work inconsistent with history invariants. | Budget enforcement assumed attempt terminalization occurred only during send. | Added transactional exhausted-pending finalization that reuses or creates exact attempt evidence before terminal state. | Runtime config changes, upgrade, history constraints. |
| 10 | Webhook delivery log denormalized `org_id`/event identity was not DB-bound to its outbox parent. | Independent foreign keys did not establish same-tenant identity. | Insert trigger locks parent and enforces org, event type and exact current attempt; rejects duplicate attempt history. | Tenant isolation, audit log integrity, concurrency. |
| 11 | Webhook HTTPS URLs with explicit ports were validated but sent to 443. | Transport hardcoded default TLS port. | Sender honors parsed HTTPS port while retaining DNS validation/pinning. | Correctness, SSRF boundary, custom endpoints. |
| 12 | DNS rebinding/special-address edge cases could escape store-time URL checks. | Validation and connection resolution were not one pinned contract; IPv6 special-purpose coverage was incomplete. | Delivery-time DNS resolution rechecks every address, connection lookup is pinned to validated records, and literal-host policy fails closed for private/reserved/special IPv4/IPv6 including IANA `2001::/23`. | SSRF, metadata endpoints, IPv4/IPv6, DNS changes. |
| 13 | Full webhook URLs/query material could become a second secret store in delivery diagnostics. | Observability copied destination URLs verbatim. | Persist only origin + pathname descriptor; userinfo is rejected and query/fragment are omitted from durable log descriptors. | Secrets, logs, debugging, audit retention. |
| 14 | Raw network/provider/background exceptions could leak bearer tokens, credentials, query secrets or control characters to logs/history. | Multiple ad-hoc error string paths bypassed a common redaction policy. | Added bounded diagnostic sanitizer for authorization tokens, common secret key/value forms, URL userinfo/query and CR/LF/NUL; background paths log metadata only. | HTTP workers, durable jobs, dispatcher, webhook history, session reaper. |
| 15 | Internal 5xx `ApiError.details` and exception messages could be disclosed to clients. | Global exception filter trusted internal diagnostic payloads. | Global 5xx boundary now preserves stable public code/status but returns generic message and no internal details; logs bounded metadata only. | Crypto/schema/provider failures, API consistency, information disclosure. |
| 16 | Webhook secret rotation existed, but receiver could not learn the new secret to verify signatures. | Lifecycle rotated encrypted secret without one-time disclosure. | Rotation returns the newly generated secret once, never persists plaintext, audits without plaintext, and marks response `Cache-Control: no-store`. | Signature usability, secret storage, caching, RBAC. |
| 17 | Concurrent webhook signing-secret initialization could race. | Lazy creation was not serialized at the org authority row. | Organization row is locked during read/create; encrypted secret remains the only durable form. | Multi-worker delivery, rotation compatibility. |
| 18 | API-key `allowedOrigins` could be bypassed by omitting `Origin`. | Restriction was checked only when header happened to exist. | Non-empty non-wildcard allowlist is fail-closed: missing/malformed/nonmatching Origin => 403. | API auth, browser/non-browser clients, restriction semantics. |
| 19 | Equivalent/malformed configured API-key origins could create unusable or ambiguous policies. | Raw strings were stored as policy. | Canonical browser-origin parser accepts only `*` or HTTP(S) scheme/host/optional port; rejects credentials/path/query/fragment; normalized values stored. | Policy comparison, configuration API, tests. |
| 20 | API-key policy JSON could be malformed by direct/future SQL and be interpreted permissively. | Storage had no JSON shape constraint. | PostgreSQL requires array shapes for scopes/origins/assistant restrictions. | Direct SQL, future callers, fail-closed auth. |
| 21 | API-key identity/secret could be rewritten or revoked keys resurrected by future/direct updates. | Lifecycle authority lived primarily in service code. | DB trigger makes identity/secret/creation immutable, revocation terminal and `last_used_at` monotonic. | Key theft/reuse, maintenance jobs, future code. |
| 22 | Session expiry/touch/switch decisions could disagree across hosts due to clock skew. | Security-sensitive time used application `Date`. | Shared PostgreSQL `clock_timestamp()` authority helper; auth/API-key/idempotency/worker/call decisions moved to DB time. | Multi-host deployments, failover, scheduling, expiry. |
| 23 | Session activity updates could move backward or race across absolute expiry. | Last-seen write was host-based and not lifecycle constrained. | Monotonic DB lifecycle; touch uses DB time bounded by absolute expiry and expiry predicates. | Concurrent requests, expiry boundary. |
| 24 | A stale expiry observation could revoke a session that was refreshed before the revocation write. | Read-then-revoke used stale authority state. | Revocation UPDATE includes current PostgreSQL expiry predicate, so stale reads cannot revoke a no-longer-expired session. | Concurrent requests, idle timeout. |
| 25 | Session organization switch/create could authorize using a timestamp/read from before lock wait and could refresh absolute authentication lifetime. | Guard principal was treated as current authority. | Lock/re-read exact user/session/membership in transaction, sample DB clock after lock, and rotate successor with original absolute expiry. | Tenant switch, membership removal, disable/revoke races, session limits. |
| 26 | Session identity/lifetime/revocation terminality could be bypassed by direct SQL/future callers. | Application-only invariants. | PostgreSQL session lifecycle trigger: immutable identity/absolute lifetime, monotonic activity, write-once/terminal revocation. | Maintenance/future callers, race safety. |
| 27 | Tool idempotency key could remain permanently unusable after its 24h reservation expired. | Tool create did not remove expired row before unique re-reservation. | Expired reservation is deleted under DB-authority time before reserve, matching other idempotent create flows. | Retries, long-lived clients, unique constraints. |
| 28 | Unrelated unique constraint failures in Tool create could be mislabeled as idempotency races. | Catch block treated any structured `23505` as idempotency conflict. | Only explicit `IDEMPOTENCY_RACE` from the reservation path is handled as such. | Error contract accuracy, future unique indexes. |
| 29 | Idempotency reservation identity/result could be rewritten after completion. | Write-once semantics were application convention. | DB lifecycle trigger makes reservation identity immutable and completion fields write-once. | Assistants, Tools, Calls, retries, direct SQL. |
| 30 | PostgreSQL business-conflict classification depended on exception string/message structure. | Services parsed error text / shallow wrappers. | Shared structured classifier walks bounded cause chain and trusts SQLSTATE + exact structured constraint name only. | DB driver wrappers, spoofed messages, stable API errors. |
| 31 | Durable-job `SKIP LOCKED` recovery did not actually retain locks through repair. | Selection occurred outside the repairing transaction. | Select and repair now happen inside the same transaction. | Multiple workers, duplicate recovery work. |
| 32 | Durable-job execution intent, attempt jumps, terminal rewrites and invalid leases were insufficiently DB-enforced. | State machine relied on service behavior. | Strengthened DB transition function: immutable intent/max attempts, exact attempt increment only on claim, live initial lease, terminal immutability, ownership stability, bounded diagnostic/result shape. | Direct SQL, worker bugs, retries, cancellation. |
| 33 | Attempt-exhausted durable jobs could be selected for a new claim and fail late at trigger time. | Claim query did not prefilter exhausted rows. | Claim candidate requires `attempts < max_attempts`; DB remains second-line enforcement. | Queue availability, pathological rows. |
| 34 | Call schedule/idempotency timestamps could disagree with PostgreSQL. | Some admission decisions used host clock. | Scheduling/idempotency/created-event authority moved into transaction using DB time. | Multi-host consistency, request replay, audit/outbox timestamps. |
| 35 | Soft-delete parent checks had TOCTOU races across Assistant/Tool relationships. | Triggers checked `deleted_at IS NULL` but did not lock the parent, so child assignment and deletion could both appear valid. | Forward migration replaces effective relationship functions with `FOR SHARE` locking for Assistant folders/children/versions/drafts/tool bindings and Tool credentials/headers/versions/drafts; current service paths also use compatible shared locks. | Tenant/resource integrity, deletion races, future/direct callers, lock ordering. |
| 36 | Provider Catalogue dashboard route used session/RBAC but omitted the dashboard-origin guard used by sibling dashboard APIs. | Controller guard inconsistency. | Added `DashboardOriginGuard` to the implemented read surface. | Session trust model, cross-origin consistency. |

## Validation performed in this audit environment

Executed successfully:

- `git diff --check` — clean.
- All **203** backend TypeScript source/test files transpile-parse with TypeScript 5.8.3 — **0 syntax diagnostics**.
- Relative local import target scan — **0 missing targets**.
- Pure hardening helper smoke: API-origin canonicalization/fail-closed parsing, diagnostic redaction, structured PostgreSQL error classification, webhook URL descriptor — **PASS**.
- Outbound literal/URL policy smoke including IPv4/IPv6 special ranges and custom HTTPS port acceptance — **PASS**.
- Forward migration static checks: only `0026_current_scope_hardening.sql` is new; no historical migration modified; PL/pgSQL dollar bodies balanced; no top-level transaction ownership; no duplicate new function/trigger names — **PASS**.
- Adversarial integration/unit coverage was added for stale webhook generations, crash ambiguity, exhausted backlog, no-destination recovery, cross-tenant/duplicate delivery history, durable-job claim invariants, session lifecycle/races, API-key Origin policy, redaction, structured PostgreSQL classification, migration contracts and outbound URL policy.

Final verification executed successfully on Node 24.19:

- Backend typecheck, ESLint and production build.
- **272** backend unit tests and **20** contract tests.
- **278** PostgreSQL/Redis integration tests, including migration `0026`, session lifecycle, dispatcher recovery, durable jobs and outbox/webhook ownership invariants.
- Frontend lint, typecheck, **38** behavior tests, **2** structure tests and production build.

## Required pre-merge gate

Keep the repository's normal clean Node 24.19/PostgreSQL CI as a mandatory merge/deployment gate. Do not waive an invariant or test to make CI green.

## Final assessment

Within the implemented scope, no known release-blocking design defect from this audit remains intentionally unfixed. The hardening favors database-owned invariants, exact ownership fencing, fail-closed policy semantics, same-tenant relationship authority, sanitized diagnostics and PostgreSQL clock authority rather than endpoint-only patches.

**Current verdict: GO.** The Node 24.19 + PostgreSQL 18 + Redis verification suite passes, so this corrected checkpoint is the recommended hardened baseline for the currently implemented product surface.
