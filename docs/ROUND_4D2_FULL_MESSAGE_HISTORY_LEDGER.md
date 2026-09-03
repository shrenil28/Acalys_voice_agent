# Round 4D.2 — `fullMessageHistoryEnabled`, resolved

Phase B of the artifact-history slice. What was built, what was actually executed, what a
deliberately broken implementation proved, and what is still genuinely open.

Continues `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md` (4D.1, the substrate and the two selectors)
and `docs/ROUND_4E_ARTIFACT_MEMBER_AWARENESS_LEDGER.md` (4E, active-member artifact producers).

The governing rule:

```
The FINAL ACTIVE member's FROZEN ADMITTED fullMessageHistoryEnabled -- and nothing else --
decides which of the two 4D.1 selectors a Call's artifact history is read with.

  true  -> selectFullHistory(call)
  false -> selectFinalContext(call)

Not the entry member's value. Not a squad-wide override. Not the last member that happened to
produce a transcript, log or recording row. Not the current saved Assistant. Not an execution
attempt. When the structural record cannot say who was final, the answer is an error.
```

This is the same shape 4E gave recording, transcript and logging: an artifact policy that
resolved differently from its three siblings would be the surprising outcome, not the consistent
one.

---

## Scope boundary — what Phase B deliberately does NOT do

Phase B resolves the member's **own frozen snapshot value**, exactly as `recording-plan.ts`,
`transcript-plan.ts` and `log-plan.ts` do today. It does not read `membersOverrides`, member
`assistantOverrides`, or destination `squadOverrides` — because *none of the four producers do*,
and making history the only override-aware one would break the consistency that is the point.

Squad override composition is **Phase C**, which introduces one canonical effective-member
resolver and migrates all four producers onto it together. Phase B is designed to be a
single-line change at that point: swap the snapshot read for the resolver's output.

Acalys precedence, decided and recorded for Phase C (supersedes the "deliberately not adopted"
note in `282f801`):

```
Assistant base  <  Squad.membersOverrides  <  member.assistantOverrides  <  destination.squadOverrides
                   (squad-wide defaults)     (member customisation)        (destination-specific)
```

| Aspect | Classification |
|---|---|
| The override *capability* (squad-wide, per-member, per-destination) | Vapi-compatible concept |
| **Most-specific-wins conflict precedence** | **ACALYS_POLICY** — a deliberate divergence |

Vapi's published prose describes `membersOverrides` as a global override applied *after* member
overrides, i.e. global-wins. Acalys does not adopt that: "global beats specific" inverts every
override system operators already reason with (CSS, env, k8s, Terraform), and the two published
Vapi pages disagree even on the field's name (`memberOverrides` vs `membersOverrides`). The
capability is matched; the conflict rule is ours. This is recorded as a decision, not an
oversight, and must not be silently reversed.

---

## Status — FROZEN

| Item | Status |
|---|---|
| 4D.2 configuration field | **PASS** |
| 4D.2 final-member resolution | **PASS** |
| 4D.2 selector-choice primitive | **PASS** |
| 4D.2 fail-closed integrity | **PASS** |
| Full integration | **PASS** — 55 files / 642 tests |
| | |
| Production post-call consumer | **NOT_IMPLEMENTED** |
| Mid-call entered-Squad freeze | **OPEN** -> Phase C |
| `summary` parity | **UNKNOWN** |

> The primitive is complete and the boundary is real. **No production path invokes it**, because
> post-call analysis/artifact finalization does not exist yet (unchanged since 4D.1). This is
> stated plainly rather than presented as live behaviour.

---

## What was built

| Area | Change |
|---|---|
| `assistant.schemas.ts` | `advanced.fullMessageHistoryEnabled`, live schema, defaulted `false` |
| `assistant-version.schemas.ts` | Same key on the immutable snapshot as **optional, no default**; `liveAdvancedFromSnapshot` upcasts absence to `false` |
| `schema.ts` / `assistant.defaults.ts` | `AdvancedConfigStored` field + `DEFAULT_ADVANCED` |
| `phase1-openapi.ts` | `AdvancedConfig`, `AdvancedConfigPatch`, `AssistantVersionSnapshotBase` |
| `full-message-history-plan.ts` (new) | `deriveEffectiveFullMessageHistoryPlan` — sibling of the 4E trio |
| `full-message-history-policy.ts` | The 4D.1 throwing seam replaced by a real, pure decision |
| `call-artifact-history-resolution.service.ts` (new) | `CallArtifactHistoryResolutionService` — the canonical boundary |
| `common/validation/zod.ts` | `patchPartial` — **core defect fix**, see below |

**No SQL migration.** Advanced configuration lives in an existing `jsonb` column
(`assistants.advanced`, `assistant_drafts.advanced`) and versioned snapshots are `jsonb` too.
Absence is upcast on read at both boundaries, so no historical row is rewritten and no schema
change is required. This was verified against the actual persistence before concluding it, not
assumed.

---

## Production defect found and fixed at the core boundary

### Zod `.partial()` does not suppress `.default()` — every PATCH section route was affected

**Symptom.** A test asserting that an existing `fullMessageHistoryEnabled: true` survives an
unrelated `PATCH /assistants/:id/advanced` failed: the value came back `false`.

**Root cause.** Zod 4's `.partial()` wraps each field in `ZodOptional` but leaves an inner
`ZodDefault` intact, so a defaulted field is still materialised when the caller omits it:

```js
z.object({ a: z.number(), b: z.boolean().default(false) }).partial().parse({ a: 45 })
// -> { a: 45, b: false }        // `b` was never sent      (zod 4.4.3, verified directly)
```

Every partial-update path then merges `{ ...stored, ...patch }`. With the key injected, an
omitted field **overwrites the stored value with the schema default** — so changing one unrelated
setting silently resets every defaulted field on the resource. The request succeeds and the
response looks well formed, which is what makes it dangerous.

**Blast radius.** `nonEmptyPartial(...)` backs *every* `PATCH /assistants/:id/<section>` route
(model, voice, transcriber, analysis, advanced), and `CreateAssistantSchema` /
`PatchAssistantSchema` use `.partial()` on the same section schemas. The hazard was **latent**:
no section schema carried a defaulted field until this round, so nothing was losing data yet.
`advanced.fullMessageHistoryEnabled` would have been the first field to arm it.

**Fix — at the core boundary, not at the field.** `patchPartial()` in
`common/validation/zod.ts` strips one `ZodDefault` layer before making each field optional, so a
partial genuinely means "only what the caller sent". Applied to `nonEmptyPartial` and to the
`advanced` section of the create/patch schemas. Defaults still apply where they belong: on the
full schema, at creation.

Fixing this in the new field (by not defaulting it) would have left the landmine armed for the
next defaulted field anyone adds to any section.

---

## Findings that changed the tests rather than the code

Six of the first-draft degradation tests were **rejected by production invariants**, which is a
stronger result than the tests were trying to prove. Recorded because each one is a place where a
weaker system would have let the test pass.

| Attempted setup | Rejected by | Rebuilt as |
|---|---|---|
| `UPDATE call_handoff_boundaries SET to_member_name` | `call_handoff_boundaries_immutable_chk` | A **real Squad-to-Squad handoff**, which produces the state genuinely |
| `UPDATE ... SET state = 'prepared'` | `call_handoff_boundaries_terminal_chk` | A `complete()` that throws, exactly as a crash produces it |
| `DELETE FROM call_runtime_resolutions` | `reject_call_dispatch_history_delete` | A Call id that carries no resolution |
| `UPDATE assistant_versions SET snapshot` | *assistant version snapshot fields are immutable* | Historical form reconstructed and checked through `verifyAssistantVersionSnapshot` |
| `DELETE FROM squads` (with admitted Calls) | `call_runtime_resolutions_squad_org_fk` RESTRICT | Asserts the deletion is **refused** — admitted config cannot be destroyed |
| Duplicate member names expected `400` | Validation returns `422` | Expectation corrected; the invariant itself holds |

A seventh finding was a **test defect, not a product one**: the first fixture used
`historyMode: "full"` on the handoff, which makes the final context identical to the full
history — so both selectors returned byte-identical answers and every mode assertion would have
passed regardless of which one ran. Changed to `last-n` with `lastMessageCount: 1`, and every
mode test now additionally asserts the two modes genuinely differ for that Call.

---

## Architectural decisions worth knowing before touching this code

**The resolution boundary is stricter than the selectors it calls.** `selectFullHistory` asks
nothing of the structural record and stays readable while it is damaged — 4D.1 pins that
deliberately. But *choosing* full history requires knowing which member was final, and that
answer comes from the same damaged record. So `CallArtifactHistoryResolutionService` runs
`checkIntegrity` **first** and fails closed on corruption **even when the resolved mode would
have been `full`**. The 4D.1 selector is untouched by this; both behaviours are pinned.

**`FinalActiveMemberUnresolvedError` is distinct from `HistoryDegradedError` on purpose.** When a
Call hands off into a Squad entered mid-conversation, the structural record is intact and
self-consistent — `call_runtime_resolutions` simply freezes only the *originally admitted* graph,
so that member has no frozen artifact policy recorded anywhere. That is a different operational
story from a corrupt boundary, and conflating them would hide a real product gap. Both fail
closed; neither falls back to the entry member.

**Entry-member fallback is correct only when NO completed handoff exists.** Using it after one
did would answer with the wrong member's policy while looking entirely well formed. Mutation 6
exists solely to keep that true.

**Member name is a safe key.** Uniqueness within one admitted graph is enforced at write time for
saved Squads (`squad.schemas.ts`) and at parse time for transient ones (`TransientSquadSchema`),
so a Call cannot be admitted against a graph with two members under one name. Pinned by test
rather than assumed, because `graph.members.find(...)` would otherwise silently return whichever
came first.

---

## Executed

Every number below is from a run on this machine, not an estimate.

```
npx tsc -p tsconfig.json --noEmit          clean
npm run lint                               clean
npm run test:unit                          786 passed,  74 files
npx vitest run tests/integration           642 passed,  55 files, exit 0, 778s
  (clean run; see "the 4E intermittent" below for the run that was not clean)

focused, both artifact-history suites:
  call-artifact-history-resolution.e2e.spec.ts  +  call-artifact-context-history.e2e.spec.ts
                                           94 passed  (29 of them new in this round)
squad-artifact-transitions.e2e.spec.ts     13 passed, x3 consecutive runs
```

### The 4E intermittent — recorded, NOT dismissed

`squad-artifact-transitions > lets terminal state win over a destination restatement arriving
after it` failed **once**, in the first full-suite run, on `artifact.state` being `pending`
instead of terminal.

| Observation | Result |
|---|---|
| Full suite, run 1 (02:55:37-03:06:15, verified entirely before the machine suspended) | **1 failure** |
| Full suite, run 2 (clean, 12:56) | **642 passed, 0 failures** |
| That file alone, x3 | **13 passed** each |
| Baseline full suite, before any 4D.2 code | **614 passed, 0 failures** |

**Mechanism.** `finalizeCall` calls `converge(...)` and returns early *without closing the
artifact* when convergence reports `settled: false`, leaving the artifact `pending`. Convergence
holds an advisory lock and re-authorizes against the live lease, so contention can exhaust its
passes.

**Not attributable to Phase B.** `fullMessageHistoryEnabled` is referenced **zero** times in the
recording, transcript, logging and session paths, and `CallArtifactHistoryResolutionService` has
no callers at all — the only interaction possible is generic system load.

**Not closed.** One failure in two runs is not enough to call it either a defect or a flake. It
is carried forward as an open 4E item **with a named mechanism**, not as "intermittent, therefore
fine". The follow-up question it raises is a product one: *should `finalizeCall` leave an artifact
`pending` forever when convergence does not settle?*

---

## Mutations

Ten planned, plus one added after an escape. Every mutation was verified to have actually been
applied (an unapplied mutation and a passing suite are indistinguishable), and the tree was
restored and re-verified afterwards.

| # | Mutation | Failing tests | Caught by |
|---|---|---|---|
| 1 | resolver always `false` | **16** | mode matrix, producer-independence, frozen config, fail-closed |
| 2 | resolver always `true` | **5** | final-context cases, standalone |
| 3 | entry member instead of final | **12** | mode matrix, both A->B->A round trips |
| 4 | last artifact-**producing** member | **2** | "producers do not decide the member": transcript-disabled, zero-rows |
| 5 | live Assistant storage read | **1** | "ignores an edit made after admission" |
| 6 | unresolved destination falls back to entry | **1** | "refuses rather than falling back to the entry member" |
| 7 | latest-`executionAttempt` filter | **2** *(1 before the fix)* | 4D.1's attempt-boundary test **+ this round's, after strengthening** |
| 8 | degraded final context falls back to full history | **0 — NOT_REACHABLE** | *see below* |
| 8b | **compound**: up-front integrity check removed **and** the fallback added | **4 — CAUGHT** | all four fail-closed tests, incl. the one added for it |
| 9 | snapshot schema defaults the field | **2** | both hash / upcast tests |
| 10 | Zod `partial` + `default` hazard restored | **1** | "keeps an existing true through an unrelated patch" |

### Escape 1 — mutation 7, a weak discriminator in this round's own suite

Caught only by **4D.1's** test, not by the attempt test written for 4D.2. That test planted a row
at `attempt + 5` and asserted the result `toContain` it. Under a latest-attempt filter the planted
row **is** the latest, so it survives while the entire earlier half of the Call is silently
dropped — and the assertion still passes.

Fixed by asserting the exact length and the full expected ordering, not mere membership. Mutation
7 now fails in both suites.

### Escape 2 — mutation 8 was UNREACHABLE, not wrong

`selectHistory` calls `resolveHistorySelection` first, which fails closed on integrity **before
any selector is reached**. The injected `catch` around `selectFinalContext` was therefore dead
code, and zero failures was the honest result rather than a missing test.

The invariant is genuinely protected — but nothing pinned the **compound** regression the real
defect would take: removing the up-front check *and* adding the fallback. Mutation **8b** does
exactly that, and a new test was added as its discriminator: a degraded Call whose resolved mode
is `final`, where falling back would hand the caller the whole cross-member conversation their
final member explicitly asked not to have. It is the only case where the resolved mode is `final`,
the structure is degraded, and full history is a strictly larger, wrong answer.

> Recorded rather than quietly fixed, because "zero failures" was the correct output of a
> correctly-applied mutation here. The gap was in what the mutation could reach, not in the code.

---

## Still open

| Item | Status |
|---|---|
| Post-call analysis / artifact finalization consumer | **NOT_IMPLEMENTED** — this primitive is built for it, nothing calls it |
| Phase C — one canonical effective-member resolver; `membersOverrides`, member and destination overrides; migrate all four producers | **NOT STARTED** |
| Artifact policy for a member reached inside a mid-call Squad | **FAILS CLOSED** today. Promoted to a first-class **Phase C acceptance criterion** — see below |
| `historyMode: "summary"` | Unchanged from 4D.1 — behaves as `none`, parity NOT VERIFIED |
| Secret rotation from the Liquid LFI incident | **OPEN**, none executed |
| Encryption master-key rotation, Phases B→E | **OPEN**, procedure written and unexecuted |

---

## Promoted to a Phase C acceptance criterion

Phase B fails closed when a Call's final active member was reached inside a Squad entered
mid-conversation, because `call_runtime_resolutions` freezes only the ORIGINALLY admitted graph.
That is not an artifact-history quirk. The same missing state blocks every consumer:

```
A in Squad 1  ->  handoff into Squad 2  ->  member B in Squad 2

B's effective configuration must be resolvable ENTIRELY from immutable admitted state:
  recording  transcript  logging  fullMessageHistory
  model  voice  transcriber  tools  variables  server
```

with **no live read of Squad 2 mid-call**. Solving it once in **C.4** (freeze the effective member
configuration at admission, including destination-Squad state) is the correct place; patching it
inside 4D.2 alone would be the wrong boundary.

---

## Follow-on, landed separately: `3912293`

Investigating the intermittent 4E terminal-state failure surfaced a real defect elsewhere: a
dead-lettered reconciliation job left the artifact `pending` forever, with no actor remaining.
`pending` is a claim about the future, and after dead-letter that claim was false.

Fixed by `abandonArtifact()`, applied only on `dead_letter` (a `retry_wait` job still has an
actor). Recorded here because the investigation began in this round. See the commit and
`docs/RECORDING_PRIMITIVE_LEDGER.md`.

The 4E test that started it was also reading its own setup wrong -- it discarded `finalizeCall`'s
return value, so "the hook ran" was read as "finalization succeeded". It now proves its
precondition. Across four full-suite runs it failed twice, always under load and never in
isolation; no probe was captured on a failing run, so the precise deferral source remains
**UNCONFIRMED** rather than asserted.
