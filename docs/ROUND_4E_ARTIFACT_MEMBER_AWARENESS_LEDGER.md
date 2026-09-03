# Round 4E — artifact producers follow the active Squad member

Status ledger. What was built, what was actually executed, what a deliberately broken
implementation proved, and what is still unverified.

The governing invariant:

```
Each artifact producer -- recording, transcript, logging -- follows the ACTIVE member's
own frozen policy, independently of the other two. Structural truth (boundaries and
generations) is separate from producer truth (segments, transcript rows, log rows), and
a producer's silence is never evidence about the transition itself.
```

The PCI pattern depends on exactly that separation: a payment member turns all three off, and
the members either side are unaffected.

---

## Status

Five categories, kept apart on purpose. "Implemented" is not evidence, "executed" is not proof
against a plausible wrong implementation, and neither says anything about what remains unknown.

| Category | Status |
|---|---|
| Round 4E implementation | **CLOSED** |
| Focused verification | **PASS** |
| Ownership / fencing verification | **PASS + mutation-pinned** |
| Full repository integration | **PASS** — 55 files / 642 tests / exit 0, see the addendum |
| 4D.2 | **CLOSED** — see `docs/ROUND_4D2_FULL_MESSAGE_HISTORY_LEDGER.md` |

---

## Evidence by sub-round

### 4E.1 — `03c9bea` (production code change)

| Item | Status |
|---|---|
| Recording becomes active-member aware | **PASS** |
| Pause / resume across a handoff | **PASS** |
| The arriving member's frozen artifact plan is the one used | **PASS** |

The session states *desire* at a handoff; the coordinator continues to own convergence and the
segment model in which a pause is a stopped segment followed by a new one. `RuntimeRecordingSink`
is a seam rather than the coordinator itself, for the same reason `RuntimeMessageSink` is one: a
`RuntimeSession` has to stay constructible without a database.

### 4E.2 — `db4ae92` (test-only)

| Item | Status |
|---|---|
| Producer transition matrix, deliberately mismatched across members | **PASS** |
| Refusal | **PASS** |
| A→B→A round trip | **PASS** |
| Frozen mid-call edit does not reach the Call | **PASS** |
| Idempotent `true→true` and `false→false` | **PASS** |
| Structural traversal independent of the artifact producers | **PASS** |

### 4E.3 — `9ef7dc6` + `2dc08b4` (test-only)

| Item | Status |
|---|---|
| A member deleted after admission still resolves from the admitted snapshot | **PASS** |
| A failed dynamic destination causes no transition anywhere | **PASS** |
| A stale execution cannot reach the recording provider | **PASS + mutation-pinned** |
| Terminalization wins over a restatement arriving after it | **PASS** |

---

## The ownership question, and how it was settled

It was open long enough to block closure, so the resolution is recorded in full.

**The question:** can an execution that no longer owns the Call change recording desired state or
cause a provider recording transition? 4E.1 gave the session a new path to recording state, and
the risk was that the path became a side channel into artifact truth.

**The answer: no.** The fence is at the coordinator boundary
(`recording-coordinator.service.ts:792`), ahead of any durable write or provider call. No
production code needed changing.

**The false alarm, and why it looked real.** The first probe revoked a lease with
`UPDATE runtime_sessions SET execution_lease_token_hash = ...`. That statement is rejected by
`enforce_runtime_session_dispatch_execution` — *runtime session live execution ownership is
immutable*. The revocation never happened, so the execution that went on to stop recording was
still the rightful owner, behaving correctly.

> A rejected setup statement and a genuine security failure are indistinguishable to a test that
> does not verify its own preconditions.

Both tests now prove the ownership transition actually occurred before asserting anything about
its consequences.

**How ownership is now lost.** It cannot be taken from a live attempt at all. The only
representable loss is expired-lease recovery, so both tests lose it the way production does:
claim under a 1 ms lease, let a second worker recover the session, and assert the attempt
advanced. The direct probe additionally re-checks staleness through `assertLiveExecutionOwner`
itself rather than inferring it from the behaviour under test.

**Two layers, because one would not have answered the question.**

```
recording-ownership-fence.e2e.spec.ts   pins the boundary
squad-artifact-transitions.e2e.spec.ts  pins that 4E.1's restatement DELEGATES to
                                        that boundary, rather than reaching recording
                                        by some other route
```

**What is deliberately not asserted:** "the segment eventually stopped." Terminal cleanup produces
that anyway, so it would report success for the wrong reason. The assertions are that the
provider was never called and the running segment was never ended.

**Mutation evidence.** With the ownership assertion removed at
`recording-coordinator.service.ts:792`, both tests fail on `a stale execution reached the
provider` — the one assertion terminal cleanup cannot satisfy. Production code restored; `git
diff` clean.

---

## Invariant recorded from this round

> `artifact.desiredCapture` is **frozen admission policy acting as a ceiling**, not live mutable
> desire. Runtime state may *narrow* capture, but nothing at runtime can elevate a Call admitted
> with recording disabled into recording-enabled behaviour.

```ts
const desired = artifact.desiredCapture && (input.desiredCapture ?? true);
```

Consequences worth knowing before touching this code: `finalizeCall` withdraws through the input,
never by writing that column, so terminalization is visible in artifact **state** and in
**segments** — never in `desiredCapture`.

---

## Probe and test defects found along the way

These are recorded because each one was a test that passed, or failed, for a reason unrelated to
the property it claimed to be about. They materially strengthened the round.

| Defect | What it would have hidden |
|---|---|
| Logging assertions read a table with no producer wired (twice — both runners) | Any logging behaviour at all; the assertion could not fail |
| Traversal inferred from message generations rather than structural rows | Structural truth being conflated with producer truth |
| The rejected-handoff mutation performed a no-op | That a refusal genuinely changes nothing |
| A direct lease-token mutation was blocked by a DB invariant, so the ownership probe never revoked ownership | A real ownership violation, or its absence — indistinguishable |
| `desiredCapture` misread as live mutable desire | Nothing in production; the *test* asserted a model that does not exist |

The recurring lesson: **a test must prove its own setup took effect before it asserts a
consequence.** Non-vacuity checks (`hookRan`, `takeover.attempt`, `handoff.started` present and
`handoff.completed` absent) exist for this reason.

---

## Test orchestration — a local rule

`runTwoMember` now carries two narrow, test-only interleaving seams:

```
duringPrepare                 after the boundary is written, before applyTransfer
beforeRecordingRestatement    immediately before the destination restatement reaches
                              the coordinator -- the exact point 4E.1 introduced
```

Neither is a production lifecycle hook. `beforeRecordingRestatement` works because the recording
sink is already a test-supplied lambda, so nothing was added to `RuntimeSession` for it.

> **No third lifecycle seam may be added to this runner without first refactoring its test
> orchestration boundary.**

Two narrow seams are still understandable. A third turns the runner into an ad-hoc state machine.
If another race later needs deterministic interleaving, refactor toward one explicit
transition-observer object rather than accumulating positional constructor callbacks. **Not now**
— nothing currently requires it, and refactoring for aesthetics alone is how working test
infrastructure acquires bugs.

---

## Executed

Focused artifact/runtime evidence — **PASS**:

```
squad-artifact-transitions.e2e.spec.ts      13 tests
recording-ownership-fence.e2e.spec.ts        1 test
call-recording-lifecycle.e2e.spec.ts    ┐
call-artifact-context-history.e2e.spec.ts┘  78 tests
                                        ---------------
                                            92 integration tests, all passing

npm run test:unit                          786 tests, 74 files, passing
npm run lint                               clean
tsc --noEmit                               clean
```

Full repository integration — **NOT RUN**, due to environmental resource and timing instability on
this machine. Repeated runs return a different random set of timing failures, and an identical set
was reproduced at baseline `a220145`, i.e. before any 4E work existed. It is therefore recorded as
*unverified*, not as *flaky and therefore fine*.

### Verification addendum — ATTACHED, 3 September 2026

Run on a healthy environment. The earlier "instability" was substantially a reporting artefact:
vitest's default reporter buffers essentially all output when stdout is not a TTY, so a run that
was progressing normally looked hung for ten minutes. With `--reporter=dot` it streams.

```
npm run test:integration            (baseline, before any 4D.2 code)
→ 54 files, 614 tests, all passing
→ exit 0, 640s

npx vitest run tests/integration --reporter=dot      (with Round 4D.2 present)
→ 55 files, 642 tests, all passing
→ exit 0, 778s
```

**Round 4E is CLOSED / PASS** on that evidence, with one carried-forward item below.

### Carried forward — one intermittent, with a named mechanism

`lets terminal state win over a destination restatement arriving after it` failed **once**, in a
full-suite run, asserting `artifact.state` was `pending` rather than terminal. It did not
reproduce in a second clean full run, nor in three consecutive runs of this file alone, nor at
baseline.

**Mechanism.** `finalizeCall` calls `converge(...)` and returns early **without closing the
artifact** when convergence reports `settled: false`. Convergence takes an advisory lock and
re-authorizes against the live execution lease, so contention can exhaust its passes and leave the
artifact `pending`.

This is deliberately NOT classified as "flake, therefore fine". One failure in two runs is not
enough to call it either a defect or an environmental artefact. The product question it raises is
real and unanswered:

> Should `finalizeCall` leave an artifact `pending` indefinitely when convergence does not settle
> within `maxPasses`, or should exhausting the budget be a terminal outcome of its own?

It is not attributable to Round 4D.2: `fullMessageHistoryEnabled` is referenced zero times in the
recording, transcript, logging and session paths, and the 4D.2 resolution service has no callers.

---

## Not closed by this round

| Item | Status |
|---|---|
| `4D.2` — `fullMessageHistoryEnabled` effective precedence | **CLOSED** — implemented and mutation-pinned; see `docs/ROUND_4D2_FULL_MESSAGE_HISTORY_LEDGER.md` |
| Secret rotation from the Liquid LFI incident | **OPEN**, none executed — see `docs/SECURITY_INCIDENT_LIQUID_LFI.md` |
| Encryption master-key rotation, Phases B→E | **OPEN**, procedure written and unexecuted — see `docs/RUNBOOK_ENCRYPTION_KEY_ROTATION.md` |

Neither of the last two is artifact work, and neither is blocked by anything in 4E.

---

## 4D.2 unblocked — precedence is structural, not behavioural

Recorded because the round was parked on this, and the reason it was parked turned out to be
wrong.

`fullMessageHistoryEnabled` was treated as blocked on observing Vapi's live runtime. It is not
observable behaviour at all: the field is declared in exactly one schema, `ArtifactPlan`, and
`ArtifactPlan` attaches per-assistant and per-member. Resolution is therefore **member-scoped and
statically determinable before a call starts**. A live-call probe could not have revealed anything
a schema read did not, and would have cost credits to learn less.

Their layering, from the published schema and the `membersOverrides` description:

```
Assistant.artifactPlan                       base
members[n].assistantOverrides.artifactPlan   applied first
membersOverrides.artifactPlan                applied second, as a global override -- wins
Call.artifactPlan                            call level
```

### Acalys' rule, decided

```
fullMessageHistoryEnabled
→ the ACTIVE member's effective value
→ resolved from the admitted snapshot, frozen at admission
→ never re-read from live storage mid-Call
```

This is the same shape as recording, transcript and logging after 4E, which is the point: an
artifact policy that resolved differently from its three siblings would be the surprising
outcome, not the consistent one.

### Deliberately not adopted — SUPERSEDED, 3 September 2026

This section previously recorded that Vapi's squad-level `membersOverrides` had no Acalys
equivalent and would not be adopted. That decision has been revisited and replaced.

Acalys **will** support the full override surface — `membersOverrides`, member
`assistantOverrides`, and destination `squadOverrides` — but with **most-specific-wins**
precedence, which is a deliberate divergence from Vapi's global-wins prose:

```
Assistant base < Squad.membersOverrides < member.assistantOverrides < destination.squadOverrides
```

| Aspect | Classification |
|---|---|
| The override capability | Vapi-compatible concept |
| Most-specific-wins conflict precedence | **ACALYS_POLICY** |

"Global beats specific" inverts the precedence every operator already reasons with, and Vapi's
own published pages disagree even on the field's name (`memberOverrides` vs `membersOverrides`).
The capability is matched; the conflict rule is ours. This is Phase C work and has not started.
See `docs/ROUND_4D2_FULL_MESSAGE_HISTORY_LEDGER.md`.
