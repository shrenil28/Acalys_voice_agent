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

1. Complete reproducible repository/CI/test baseline.
2. Finish dashboard auth/session integration and connect existing Assistant/Tool/API-key domains to the frontend.
3. Complete outbox delivery, durable generic job/event infrastructure and webhooks.
4. Provider resources, credentials, model/transcriber/voice catalogues.
5. Files + object storage + Knowledge Bases.
6. Complete Assistant runtime configuration.
7. Complete executable Tool platform.
8. LiveKit realtime voice runtime.
9. Phone/SIP/telephony execution.
10. Calls/Chats/Sessions artifacts and logs.
11. Squads/handoffs.
12. Structured Outputs/scorecards.
13. Campaigns.
14. Evals.
15. Simulations.
16. Analytics/Boards/Insights.
17. Monitoring/Issues/Notifiers.
18. Organizations/RBAC/enterprise auth/compliance.
19. Usage ledger/billing/entitlements.
20. Composer and public developer platform.
21. Full performance, security and chaos hardening.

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
