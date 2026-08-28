# Artifact context history primitive — status ledger

Round 4D.1. What is built, what was actually executed, what a deliberately broken implementation
proved, and what remains genuinely unresolved.

Design: `docs/superpowers/specs/2026-08-29-round-4d-artifact-history-design.md` (frozen).
Plan: `docs/superpowers/plans/2026-08-29-round-4d1-artifact-history.md`.

The governing distinction, which everything below is shaped to preserve:

```
FULL HISTORY                          FINAL CONTEXT
everything the capture policy         the exact selection the runtime's own
permitted, across every handoff       context engineering made, minus whatever
                                      policy forbade retaining -- never a
                                      recomputation, never a backfill
```

---

## Status

Four categories, kept apart on purpose. "Implemented" is not evidence, "executed" is not proof
against a plausible wrong implementation, and neither says anything about what is still unknown.

### Implemented and executed PASS

| Item | Status |
|---|---|
| `handoff_generation` stamp on every committed message | **PASS** |
| Structural handoff boundary + context snapshot tables | **PASS** |
| Deterministic boundary/snapshot identities | **PASS** |
| `RuntimeContextMessage` identity envelope through `projectContext()` | **PASS** |
| Real logical identity at the commit boundary | **PASS** |
| Fenced `prepare` / `complete` structural persistence | **PASS** |
| Live-lease fencing (not shape-only) on both transitions | **PASS** |
| Persistence-failure vs ownership-failure split at the transfer | **PASS** |
| Integrity checker, five distinct failure reasons | **PASS** |
| `selectFullHistory` / `selectFinalContext` | **PASS** |
| Cross-org / cross-Call membership impossible in PostgreSQL | **PASS** |
| Immutable retry (idempotent, never extending) | **PASS** |
| Safe-parameter allowlist with value shape checks | **PASS** |
| Every context mode driven through a real handoff | **PASS** |
| **Round 4D.1** | **PASS** |

### Mutation-pinned

A bad implementation was substituted and produced at least one meaningful failure. See the
mutation section for the four that did NOT, at first.

| Invariant | Failing tests |
|---|---|
| Membership read, never recomputed (no backfill) | 1 |
| Suffix generation from the snapshot, not the last durable row | 1 |
| Contiguity of completed boundaries, not endpoints | 1 |
| Missing snapshot fails closed rather than falling back | 1 |
| `prepared` never treated as `completed` | 1 |
| Successor execution cannot promote a predecessor's boundary | 1 |
| Stale authority cannot prepare or complete | 2 |
| Blanket-catching `prepare()` (ownership swallowed) | 1 |
| Membership order from `ordinal`, not query order | 2 |
| Full history never uses final-context membership | 4 |
| Execution attempt is never a conversation boundary | 1 |
| Each handoff keeps its own snapshot | 15 |
| `loggingEnabled` cannot erase structural truth | 1 |
| Retry with different payload rejected | 1 |
| Identity/generation never reaches a provider payload | compiler-enforced + standing test |

### Deliberately NOT implemented

| Item | Status |
|---|---|
| `fullMessageHistoryEnabled` wired to the Assistant contract | **NOT_IMPLEMENTED** — 4D.2 |
| Which member's value governs a Squad Call | **UNKNOWN** — see below |
| Public `artifact.messages` / `messagesOpenAIFormatted` DTO | **NOT_STARTED** — 4F |
| Post-call analysis execution | **NOT_IMPLEMENTED** — the selector is reusable; nothing consumes it |
| `historyMode: "summary"` generating a summary | **NOT_IMPLEMENTED** and not verified as a Vapi mode |

### NOT_POSSIBLE / UNVERIFIED

| Item | Status |
|---|---|
| Structural write fails AND that generation is fully suppressed | **NOT_POSSIBLE to detect** (Case C, below) |
| Live provider-backed realtime E2E | **UNVERIFIED** — no credentials |
| Assistant message committed after generation vs after audio delivery | **UNKNOWN** — pre-existing, unresolved |

---

## The open question that keeps 4D.2 closed

Current Vapi documentation establishes the two modes — `false` uses the final context, `true`
preserves history across handoffs — and establishes that a Squad carries member
`assistantOverrides` followed by a Squad-wide `membersOverrides`. It does **not** establish the
question a runtime must answer: **when members of one Call disagree, whose value decides the
artifact?**

`resolveFullMessageHistoryEffective()` therefore **throws**. A stub returning the documented
`false` was rejected deliberately: `false` is a real, plausible answer, so nothing downstream
could distinguish a researched decision from a placeholder, and a Call whose members each set
the flag would have none of them honoured while appearing to work.

**Nothing in this round selects a mode for a real Call.** The structural selectors are complete
and tested; only the choice between them is blocked.

---

## Mutation escapes — kept as evidence, not tidied away

Four mutations initially produced **zero** failures. Every one was a test that looked like it
covered its invariant and did not. Recorded because "24/24 pinned" without this history would
misrepresent how the coverage was actually reached.

| Mutation | Why it escaped | Fix |
|---|---|---|
| Recompute `last-n` over durable rows (backfill) | The assertion sliced the result by the very length it compared, so with the projection retaining nothing it matched the empty list regardless of what the selector returned — and retaining nothing is exactly the suppressed-member case the test exists for | Compare the whole result: prefix + final segment |
| Latest-execution-attempt filter | Every fixture Call had exactly one execution attempt, making the filter a no-op | Plant a second-attempt row directly and assert both attempts return |
| `loggingEnabled` gating the structural boundary | The "logging off" fixture only disabled **transcript**; logging was never actually off | Set `loggingEnabled: false` for real |
| Contiguity check dropped | The gap test deleted the snapshot first, so it returned `missing_snapshot` and never reached contiguity — passing for the wrong reason | Rebuild as A→B→A with the FIRST boundary deleted, leaving `[2]` with its snapshot intact |

The rule that produced these: **a mutation with zero failures is a test gap, never a pass.**

---

## Harness facts that affect reproducibility

Discovered during execution, and non-obvious enough that the next slice will waste time without
them.

```
Integration RED gate
  recreateTestDatabase() drops the schema and applies EVERY migration file on
  every run. So "pre-migration RED" means WITHHOLDING THE MIGRATION FILE, not
  leaving the dev database unmigrated -- running before `npm run db:migrate`
  produces a false green.

Focused integration command
  npx vitest run tests/integration/<file>.e2e.spec.ts --no-file-parallelism

  NOT `npm run test:integration -- <name>`: that expands to two positional
  patterns which vitest ORs, running all 51 integration files.

Mutation discipline
  Zero failures = test gap, never a pass. Add a discriminating test, re-run the
  mutation, and only then continue.
```

---

## Known deviations, recorded rather than silently fixed

- **`ON UPDATE` clause.** `0041`/`0042` write `ON UPDATE RESTRICT ON DELETE CASCADE` on their
  `calls` foreign keys; `0044` omits `ON UPDATE`, so those default to `NO ACTION`. The
  constraints are not `DEFERRABLE`, making the two behaviourally identical, and the referenced
  ids are immutable derived text keys guarded by triggers — the clause can never fire. Not
  corrected, because a forward-only migration dropping and recreating five constraints for zero
  behavioural change is churn, not consistency.
- **No central id-prefix registry.** Prefixes (`cart`, `crseg`, `cmsg`, `clog`, and now `chb`,
  `ccs`) are string literals at each `deriveArtifactId` call site. `chb`/`ccs` were checked for
  collision by hand. A latent hazard for a future slice, not introduced by this one.
- **A spec claim was retracted mid-slice.** The design asserted that the outgoing member's
  hand-off line is committed under generation *G*, and used it to argue a sequence cutoff could
  not classify a handoff. It is spoken with `record: false` and never committed. Corrected in
  `19fa757`; `handoffGeneration` still stands, on the two reasons that survive (membership is
  not a contiguous run; a commit-time stamp is explicit where a cutoff is derived).

---

## What is NOT proven

- **Case C is undetectable and is not claimed otherwise.** If the structural write fails *and*
  every message in that generation is independently privacy-suppressed, there is no boundary, no
  snapshot, and no content row — no durable trace either way. The integrity checker compares
  against captured content, so it cannot see this. Same class as the pre-existing limitation in
  `TRANSCRIPT_PRIMITIVE_LEDGER.md:170-175`; closing it needs the durable runtime event journal
  this round's non-goals decline to build.
- **No live speech-to-text or realtime provider has been exercised.** Every conversation came
  from deterministic adapters.
- **No public artifact contract.** Nothing here is exposed through the Call API.
- **Transparent mid-call worker failover does not exist**, so artifact behaviour across it is
  neither implemented nor tested. `runtimeSessions` is 1:1 with `calls` by unique constraint and
  a failed-with-attempts execution can never be reprovisioned, so `calls.id` already is the
  logical-Call boundary.

---

## Final verification — what actually ran

`npm run check` (lint && typecheck && test && build), executed 2026-08-28 against real
PostgreSQL 18 and Redis. Each component's own result, so this is auditable rather than a single
green word.

One caveat recorded rather than glossed: by the time this ran, unrelated in-flight work on the
Squad control plane and its frontend was present in the working tree. It passed WITH that work,
which is reassuring but is not pristine-4D evidence. The integration run below finished before
that work landed and IS clean-tree.

```
lint       eslint src tests scripts --max-warnings=0     exit 0, no output
typecheck  tsc -p tsconfig.json --noEmit                 exit 0, no output
test       vitest run    131 files, 1407 tests passed    exit 0
build      tsc -p tsconfig.build.json                    exit 0
                                                         overall exit 0
```

Run separately, because `npm run check`'s `vitest run` does not use the integration suite's
`--no-file-parallelism`:

```
npm run test:integration    51 files, 587 tests passed   exit 0
npm run test:unit           71 files, 730 tests passed   exit 0
focused 4D suite            65 tests passed
```

Baselines for comparison: integration was 533 before this slice and 559 after Task 7; unit was
730 throughout, which is the point — this slice added no unit tests and broke none.

---

## Round 4 ordering

```
4A.1 recording lifecycle core                  PASS
4A.2 production recording storage              BLOCKED / DEFERRED

4B   transcript artifact primitive             PASS
     live provider STT transcript E2E          UNVERIFIED

4C.1 durable structured log primitive          PASS
4C.2 log export / storage / logUrl             DEFERRED

4D.1 artifact context history primitive        PASS
4D.2 fullMessageHistoryEnabled contract        OPEN -- Vapi precedence UNKNOWN

4E   Squad artifact transitions                OPEN
4F   public artifact contract parity           OPEN

Overall Round 4                                OPEN
Overall Squads                                 OPEN
```

**4D.1 is closed. The slice is not Vapi-parity complete**, and must not be described as such,
until 4D.2 resolves the effective-member precedence against observable Vapi behaviour.
