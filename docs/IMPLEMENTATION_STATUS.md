# Implementation Status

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
- Phase 1B.2.2 in progress: expired pre-dispatch claims are reclaimable exactly once; dispatched work retains runtime capacity after claim-token expiry; exact acknowledgements are concurrent-replay safe and PostgreSQL-immutable; token-authorized completion is exact-replay safe, conflicts on payload drift, requires committed acknowledgement, linearizes with cancellation, emits one terminal event/audit and releases capacity exactly once; heartbeat evidence is monotonic, attempt/capacity lease authority must agree at commit, and an expired owner cannot renew either lease representation. Worker-failure acknowledgement is token-addressed and exactly replayable from immutable attempt history even after later claims; retry/dead-letter outcomes, retry eligibility and schedule-expiry causality are database-authoritative; acknowledged work cannot cross back into failure retry authority. PostgreSQL clock ownership authority is the active checkpoint so caller-supplied timestamps cannot decide worker lease ownership, heartbeat extension or expired-lease recovery.
- Dashboard Calls/Logs frontend integration foundation.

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

1. Complete Phase 1B.2.2 dispatcher heartbeat/expiry/reclaim/retry/completion/cancellation/capacity-release semantics.
2. Introduce the provider-neutral `CallTransportProvider` boundary.
3. Finish dashboard Assistant/Tool/API-key domain integration.
4. Complete outbox delivery, durable generic job/event infrastructure and webhooks.
5. Provider resources, credentials, model/transcriber/voice catalogues.
6. Files + object storage + Knowledge Bases.
7. Complete Assistant runtime configuration.
8. Complete executable Tool platform.
9. LiveKit realtime voice runtime.
10. Phone/SIP/telephony execution.
11. Continue the remaining constitution roadmap through public developer platform and production hardening.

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
