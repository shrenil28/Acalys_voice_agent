# Checkpoint ledger

This ledger records orchestrator-visible Acalys checkpoints. Git commits/PR heads are canonical whenever available; ZIPs are fallback/release artifacts.

| Status | Parent phase | Slice | Canonical Git ref | Candidate artifact | Artifact SHA256 | Validation | Notes |
|---|---|---|---|---|---|---|---|
| Accepted baseline | Phase 0 | 0.1 repository normalization/checkpoint hygiene | historical baseline before Phase 1A | `acalys-phase0-cleanup-final.zip` | `cd23a824b521061f4bf8ec9bac1fa7e3990145453f250d323f030022d6aff718` | repository hygiene + 7/7 frontend structural tests observed; full clean runtime gate not independently proven in prior sandbox | Historical accepted normalization slice; GitHub became canonical after this artifact was produced. |
| Accepted | Phase 1 | 1A authentication/session bootstrap | candidate `b100c8c3a5f9a9e30554e096550393e51fd2688f`; merged by PR #2 into `main` as `e8e66c22e8e964682225cff8caf075b6d97849bd` | `acalys-phase1A-auth-session-checkpoint.zip` | `9f288533d17f03073e4e04235577bc44c7c349aae28d1815e72c9dca345c25ba` | GitHub Actions CI #75 / run `32591660758`: repository hygiene, frontend structure/Vitest/lint/typecheck/build, backend lint/typecheck/unit/contract/security-race/PostgreSQL integration/build, real Playwright auth/session E2E, credential-artifact hygiene, production boot/TLS gateway smoke, and backend/frontend container builds all passed on the exact candidate SHA | Phase 1A accepted and merged. Final E2E repair kept the global production edge limiter at its default and raised only the synthetic signup-route cap in the browser harness. |
| Planned | Phase 1B | 1B.1 Calls query/filter completion and dashboard URL/server-state parity | work from accepted `main` | — | — | not started | Finish the Calls querying/filtering surface end-to-end before dispatcher/runtime expansion; preserve Vapi-compatible public `/call` semantics separately from richer dashboard-only filters. |

## Rules

1. `main` must represent the last accepted state.
2. New slices should arrive as a PR targeting `main`.
3. PR head SHA is the candidate checkpoint identity.
4. The orchestrator inspects code, diff, CI, runtime evidence, and acceptance gates.
5. Failed/unverified gates keep the same slice open.
6. ZIPs may accompany releases but do not override Git state.
