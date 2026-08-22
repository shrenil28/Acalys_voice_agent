# Checkpoint ledger

This ledger records orchestrator-visible Acalys checkpoints. Git commits/PR heads are canonical whenever available; ZIPs are fallback/release artifacts.

| Status | Parent phase | Slice | Canonical Git ref | Candidate artifact | Artifact SHA256 | Validation | Notes |
|---|---|---|---|---|---|---|---|
| Accepted baseline | Phase 0 | 0.1 repository normalization/checkpoint hygiene | `main` bootstrap pending full source import | `acalys-phase0-cleanup-final.zip` | `cd23a824b521061f4bf8ec9bac1fa7e3990145453f250d323f030022d6aff718` | repository hygiene + 7/7 frontend structural tests observed; full clean runtime gate not independently proven in prior sandbox | Historical accepted normalization slice; GitHub became canonical after this artifact was produced. |
| Candidate | Phase 1 | 1A authentication/session bootstrap | pending candidate branch/PR | `acalys-phase1A-auth-session-checkpoint.zip` | `9f288533d17f03073e4e04235577bc44c7c349aae28d1815e72c9dca345c25ba` | **not yet orchestrator-accepted** | Candidate tracked in issue #1. Must inspect actual code/commit and CI before advancing. |

## Rules

1. `main` must represent the last accepted state.
2. New slices should arrive as a PR targeting `main`.
3. PR head SHA is the candidate checkpoint identity.
4. The orchestrator inspects code, diff, CI, runtime evidence, and acceptance gates.
5. Failed/unverified gates keep the same slice open.
6. ZIPs may accompany releases but do not override Git state.
