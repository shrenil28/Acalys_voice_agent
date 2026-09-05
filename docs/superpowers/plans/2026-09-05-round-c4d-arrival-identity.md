# Round C.4D — complete arrival identity

Plan. Not yet executed.

C.4 froze the *static* universe. C.4D closes the two arrival kinds it could not represent, so that
every legitimate arrival has one immutable, Call-owned identity **before** the first consumer is
migrated onto the canonical resolver in C.5.

The missing abstraction is not "transient Squad support" or "dynamic Squad support":

> **A completed handoff must durably identify the exact frozen arrival configuration that became
> active.**

---

## The defect, stated precisely

`call_handoff_boundaries` records `to_member_name` — a **name**. Verified against the schema, not
assumed. A name is not an identity:

```
destination X: transient Squad { specialist, artifactPlan = X }
destination Y: transient Squad { specialist, artifactPlan = Y }
```

Both legitimately contain `specialist`. After the fact, nothing distinguishes which arrived, so
the artifact resolver cannot answer *which frozen configuration produced generation 3* without
guessing from names.

---

## Where it integrates

Audited before proposing any change (`runtime-session.ts`):

```
 972   const resolved = await this.squad.resolveTarget(outcome.target)
1024   prepareHandoffStructure(...)
1033   applyTransfer(resolved, projected)
1039   completeHandoffStructure(handoffNumber)
1301     └── convergeRecordingDesire  (4E.1)
```

The freeze slots **between 972 and 1024**. Nothing existing is reordered:

```
resolve destination
  → freeze arrival            NEW, execution-fenced, committed
  → prepare boundary          references arrival_id
  → applyTransfer
  → complete boundary
  → restate producers
```

Invariant: **no successful transfer may result in an active destination that lacks immutable
arrival truth.** For dynamic destinations the freeze must commit *before* the transfer, never
after — a post-transfer freeze that fails leaves the Call executing in a universe that cannot be
reconstructed.

---

## Persistence

`0047` is frozen. Next migration is **`0048`**, forward-only.

New table `call_runtime_arrivals`, with the boundary carrying `arrival_id` rather than absorbing a
growing destination payload — 4D boundaries are stable structural history and stay that way.

```
call_runtime_arrivals
  id                          deterministic: (org_id, call_id, handoff_number)
  org_id, call_id
  handoff_number
  origin                      static | transient | dynamic
  destination_kind            assistant | squad
  source_member_name
  target_saved_resource_id    nullable -- null for transient
  frozen_inputs               jsonb: resolution INPUTS, never resolved output
  created_by_execution_attempt
  created_at
```

Database invariants, each enforced rather than documented:

- composite `(org_id, call_id)` ownership; no cross-Call or cross-org reference is representable
- immutable after insert (trigger, in the style of `enforce_runtime_session_dispatch_execution`)
- deterministic uniqueness — one arrival per logical completed transfer
- no FK to any mutable live resource
- `call_handoff_boundaries.arrival_id` → composite FK, so a boundary cannot reference another
  Call's arrival

**Freeze inputs, never resolved output.** This is the C.4 rule (`553e20d`, corrected in `6fe3f2c`)
and it applies unchanged: had C.4 frozen an interpretation, the precedence correction would have
become a historical-compatibility problem for every admitted Call.

**No plaintext secrets.** Arrivals may carry references and provenance only — never decrypted
material. A transient Assistant definition is validated through the existing snapshot schema
before it is frozen.

---

## C.4D.1 — transient inline Squad arrival

Simpler, because the definition is already frozen on the source destination (`70712a8`). No fake
saved-Squad identity is invented and no `(call_id, squad_id)` universe node is created for
something with no durable Squad id. The transient definition is frozen as an **arrival-owned**
immutable graph, addressed by `arrival_id`.

```
last completed boundary → AR1 → transient Squad T → member specialist → frozen ArtifactPlan
```

Repeated transient destinations must stay distinguishable: `arrivalId(T1) != arrivalId(T2)` even
when both members are called `specialist`.

## C.4D.2 — dynamic freeze-at-entry

The security- and concurrency-sensitive half.

**Execution-fenced.** Appending an arrival is a mutation of Call runtime truth, so
`freezeArrival(authority, …)` requires the same canonical `RuntimeExecutionAuthority` used by
structural prepare/complete, recording, and worker ownership — and asserts it **live**
(`assertLiveExecutionOwner`), not shape-only. 4E established both that this fence works and that
`validateExecutionAuthority` alone never reads the database.

Per the Task-7 split, already load-bearing in this codebase:

```
ordinary persistence/provider failure  → may degrade where designed
execution ownership failure            → fatal to that worker, never swallowed
```

**Retry semantics.** A routing server that answers revision 7, then revision 8 after a network
ambiguity, must not silently change the Call:

```
no frozen arrival exists  → resolution may execute
frozen arrival exists     → REPLAY it; do not re-resolve live
```

Deterministic identity gives retry safety, not permission to rewrite history — the same philosophy
as 4D structural state. So:

```
same arrival identity + byte-equivalent inputs      → idempotent success
same arrival identity + conflicting definition      → fail closed, invariant violation
```

Never update the old arrival to the newer live definition. The Call already owns the first frozen
fact. This also stops an external routing endpoint from changing Call behaviour on retry.

**Kind discrimination.** A dynamic response is validated into the discriminated runtime contract
*before* freezing. C.1's rule holds: `kind=assistant` reads the assistant override surface only,
`kind=squad` the squad surface only. Behaviour is never decided by "both columns happened to be
non-null."

---

## RuntimeGraphDirectory identity

`RuntimeGraphDirectory` currently takes Call identity as optional and raises a typed error at
invocation. C.4D makes arrival resolution strictly more Call-specific, so the runtime composition
path makes Call identity **non-optional** — illegal states unconstructable rather than caught late.

Scoped deliberately: not the full `ControlPlaneGraphResolver` / `RuntimeGraphDirectory` split,
which stays a C.6 item. A Nest **composition/boot test** is required, because direct-construction
unit tests have already hidden a DI bug once in this project (`61c9c8c`, where 782 unit tests
passed against a non-booting build).

---

## Tasks

| # | Task | Kind |
|---|---|---|
| 1 | `0048` migration: `call_runtime_arrivals`, `boundaries.arrival_id`, immutability trigger | schema |
| 2 | Direct-SQL invariant tests — immutability, composite ownership, cross-Call impossible | test |
| 3 | Arrival freeze service, execution-fenced, deterministic identity, replay-not-re-resolve | prod |
| 4 | Transient arrival freeze + resolver (C.4D.1) | prod |
| 5 | Dynamic freeze-at-entry, validated and committed before transfer (C.4D.2) | prod |
| 6 | Boundary linkage + ordering wired at `runtime-session.ts:972→1024` | prod |
| 7 | `RuntimeGraphDirectory` required Call identity + Nest composition test | prod |
| 8 | Integration suite, 16 cases below | test |
| 9 | Mutation battery M1–M12 | verification |
| 10 | C.4D ledger | docs |

## Tests

```
TRANSIENT
 1  two transient Squads both containing "specialist" → distinct arrivals, correct final policy
 2  transient definition frozen; later control-plane edits irrelevant
 3  repeated A→T→A→T → distinct visits, stable underlying definition
 4  transient Assistant vs transient Squad → correct discriminated resolution

DYNAMIC
 5  dynamic Squad → frozen before transfer → transfer succeeds
 6  freeze fails → transfer does not occur
 7  stale execution attempts freeze → rejected, NO arrival row
 8  ownership lost after freeze, before transfer → stale worker cannot transfer
 9  ambiguous retry after commit → replays frozen arrival, server not re-consulted
10  same identity + conflicting payload → fail closed
11  dynamic destination from another org → rejected before freezing
12  wrong override surface for kind → discriminator holds

HISTORY / ARTIFACT
13  final transient member controls fullMessageHistoryEnabled
14  final dynamic-Squad member controls it from frozen state
15  all three producers disabled → arrival still resolves the member structurally
16  zero artifact rows → arrival still resolvable
```

Group 3 is what makes C.5+ safe: arrival identity must be resolvable from **structural** truth
alone, with every producer silent.

## Mutations

```
M1  resolve transient member by name only          M7  kind inferred from populated column
M2  arrival identity not persisted on boundary     M8  live Squad read after dynamic freeze
M3  transfer before dynamic freeze commits         M9  live Assistant read after transient freeze
M4  execution fence removed                        M10 same-name transient Squads collapse
M5  dynamic destination re-resolved on retry       M11 arrival from another org accepted
M6  conflicting retry overwrites arrival           M12 missing arrival falls back to live
```

Harness discipline, now project policy (`94ca4fb`): **baseline GREEN → mutate → meaningful failure
→ restore → baseline GREEN.** A mutation with zero failures is a test gap, never a pass. Tests 7
and 8 must additionally prove their own precondition — 4E established that a rejected setup
statement and a real ownership violation are indistinguishable to a test that does not check.

---

## Sequence this unblocks

```
C.4   static frozen universe          ✅ 1aa1611 (frozen checkpoint)
C.4D  arrival completeness            THIS PLAN
C.5   recording → canonical resolver
C.6   variables / tools / directory identity
C.7   transcript      C.8  logging     C.9  full message history
C.16  effective-config fingerprint, including handoffPolicy
```

C.5 is deliberately boring afterwards: ask the canonical resolver for the active member, derive the
policy. Migrating recording first would bake an incomplete identity model into the first consumer
and force a second migration once transient and dynamic arrivals become representable.

---

# Audit of the existing handoff path

Performed before any production change, to place the freeze without disturbing refusal or failure
semantics that are currently correct. Line numbers are `runtime-session.ts` at `1aa1611`.

```
 933  planHandoff(...)                    -> decision
 942  rejected | unsupported | limit-reached  -> handoff.rejected logged
 952    rejected       -> spoken, isError, call continues
 956    unsupported    -> isError, no speech
 959    limit-reached  -> spoken, may end call
 967  outcome.startMessage spoken WHILE THE CURRENT MEMBER STILL HOLDS THE CALL
 971  abort check
 972  resolveTarget(outcome.target)       <- transient/dynamic resolution happens HERE
 973    null -> handoff.failed, "The intended assistant is unavailable.", call continues
 983  abort check
 987  extractVariables + aliases + destination variable overrides
1012  projectContext
1024  prepareHandoffStructure
1033  applyTransfer
1039  completeHandoffStructure
1301    convergeRecordingDesire   (4E.1)
```

## Where the freeze goes

**Immediately after `resolveTarget` (972), before `extractVariables` (987).**

`resolved` is complete at 972 — it already carries `variableOverrides`, the destination kind and,
for transient destinations, the inline definition — so nothing later is required to build the
frozen inputs. Placing the freeze before variable extraction means a freeze failure leaves the
**least residue**: `extractVariables` mutates the variable bag and is deliberately ordered before
activation so the arriving member's first turn can use what was carried across. Freezing after it
would mean a failed freeze had already mutated live session state for a transfer that never
happened.

## Semantics that must not change

| Existing behaviour | Constraint on C.4D |
|---|---|
| Three refusal decisions, each with a distinct return shape | All return before 972. The freeze must never run for a refusal — a refused handoff has no arrival |
| `resolveTarget` -> null is a **failed handoff**, not a refusal: the call continues | A freeze failure must behave the same way, not drop the caller |
| `startMessage` is spoken **before** resolution (967) | The caller may already have heard "transferring you now" when a freeze fails. This is not a regression — today's unresolved-destination path has exactly the same property — but it means the freeze must not introduce a *new* silent dead end |
| Two abort checks (971, 983) | Preserved. An arrival committed before an abort is orphaned, which is the same shape as 4D's `prepared` boundary with no `completed`: evidence of an attempt, not a claim of one |
| `extractVariables` runs before activation | The freeze goes before it, not between it and the transfer |

## Failure classification at the freeze

The Task-7 split applies unchanged, and this is the point where getting it wrong would be worst:

```
execution ownership failure   -> fatal to the worker, rethrown, never degraded
any other freeze failure      -> NO transfer, call continues, isError
                                 (same shape as destination-unresolved at 973)
```

The second line is what enforces the round's invariant: no successful transfer may result in an
active destination lacking immutable arrival truth. A freeze that cannot commit therefore cancels
the transfer rather than proceeding without it.

## Consequence for retry

An arrival keyed deterministically by `(org_id, call_id, handoff_number)` and committed before an
abort is *replayed*, not re-resolved, when the same handoff is retried. That is the intended
behaviour for the dynamic case and it falls out of placing the freeze here rather than later.

---

# Decision — arrival identity is an operation id, not the handoff number

`(org_id, call_id, handoff_number)` is rejected. The orphan collision is real and does not depend
on retries: an arrival may commit at 972 and the Call may abort at 983 before `prepare` ever
assigns a structural number, so the next legitimate handoff resolves a *different* destination
while `handoffsSoFar + 1` is still the same value. Keying on it forces either reusing the orphan's
destination or overwriting immutable history. Neither is acceptable.

```
logical handoff invocation → operation_id → arrival → boundary → handoff_number
```

Never the reverse. `handoff_number` is structural sequence; `operation_id` identifies the
resolution attempt, which may legitimately exist before any boundary does.

## Audit: does a stable logical handoff identity already exist?

Three candidates examined.

| Candidate | Verdict |
|---|---|
| `handoffKey` = `handoff:${handoffsSoFar + 1}` (925) | **No.** The same structural counter, carrying the same defect. The existing log correlation key is already weak in exactly this way |
| `executionAttempt` | **Rejected by design.** Worker recovery must not create a different logical arrival |
| Model tool-call id — `call.callId` (789) | **Yes, and it is the right one.** Unique per invocation within a Call, and genuinely different when the model initiates another handoff |

`call.callId` is available at the call site but **is not currently threaded into
`performHandoff(handoff, call.arguments, controller)`**. Passing it is the one prerequisite change
Task 1 depends on.

```
operation_id = deriveArrivalOperationId(callId, sourceHandoffGeneration, toolCallId)
```

`handoffGeneration` is included so the same tool-call id could never collide across generations.

## Finding: no code path currently retries a logical handoff

This bounds what C.4D can honestly claim, and it was worth checking rather than assuming.

- `resolveDynamic` issues **one** bounded request (`timeoutMs`, default 10s). There is no retry
  loop in `runtime-dynamic-destination.service.ts`
- There is no mid-call worker failover in this platform; a runtime session is 1:1 with a Call, and
  an expired-lease takeover does not replay the conversation turn

So the "routing server answers revision 7, then revision 8 on retry" scenario is **not reachable
through the runtime today**. An ambiguous response leads to a failed handoff, and any subsequent
attempt is a *new* model tool call — a new `operation_id` — which is the correct outcome.

Therefore, stated precisely:

```
replay-not-re-resolve   IMPLEMENTED and provable at the service boundary
                        (freeze twice with one operation_id -> one arrival, no second resolve)

end-to-end ambiguous retry   NOT EXERCISABLE -- nothing retries a logical handoff
                             The semantics are built so that adding a retry path later is safe,
                             but this round must not claim to have proven it end to end
```

That distinction goes in the ledger. Building the semantics is right; claiming verified retry
behaviour that no path can currently reach would be a fake capability claim.

## Schema for `0048`

```
call_runtime_arrivals
  id                            stable internal PK
  org_id, call_id
  operation_id                  deterministic logical-handoff identity
  origin                        static | transient | dynamic
  destination_kind              assistant | squad
  frozen_inputs                 jsonb -- resolution INPUTS, never resolved output
  payload_fingerprint           equality check for conflicting retries
  source_member_name
  created_by_execution_attempt  provenance ONLY, never identity
  created_at

  UNIQUE (org_id, call_id, operation_id)
  UNIQUE (org_id, call_id, id)          -- composite FK target
  immutable: UPDATE and DELETE rejected by trigger

call_handoff_boundaries
  arrival_id                    nullable, for 4D historical compatibility
  FK (org_id, call_id, arrival_id) -> call_runtime_arrivals (org_id, call_id, id)
  UNIQUE (arrival_id)           -- one arrival cannot authorize two transfers
```

Cardinality, deliberately: an arrival may have **zero** boundaries (orphan attempt evidence,
exactly analogous to a `prepared` boundary with no `completed`), and never more than one.

Identity and content equivalence stay separate: `operation_id` answers *is this the same logical
handoff*, `payload_fingerprint` answers *is this retry claiming the same immutable fact*. Same
operation with a conflicting payload fails closed and never updates.

Service invariant for new C.4D handoffs: `arrival_id` MUST be present. 4D boundaries remain
readable without rewriting history.
