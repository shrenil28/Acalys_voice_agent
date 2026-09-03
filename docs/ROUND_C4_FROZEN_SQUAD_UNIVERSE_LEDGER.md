# Round C.4 — the frozen Squad universe

Phase C.4 of the Squad override slice. What was built, what was actually executed, what a
deliberately broken implementation proved, and what is still genuinely open.

The governing rule:

```
control plane / admission     may read mutable configuration
runtime                       frozen resolution ONLY

A Call that enters another Squad mid-call resolves every subsequently visited member
entirely from immutable, Call-owned state. There is no fallback to live storage, and a
missing frozen node is a degraded resolution -- never a helpful fetch of current config.
```

And the rule that shaped the storage:

```
freeze the resolution INPUTS, never the resolved output
```

Precedence lives in exactly one place, the canonical resolver (`553e20d`, corrected in
`6fe3f2c`). Had C.4 frozen an interpretation, that correction would have become a
historical-compatibility problem for every already-admitted Call.

---

## Status

| Item | Status |
|---|---|
| Storage graph, immutable, org-scoped | **PASS** |
| Static reachable-Squad closure | **PASS** |
| `squads.revision` protocol over ALL graph writers | **PASS — executable, not argued** |
| Full-closure revision re-verification | **PASS** |
| Atomic freeze / no partial universe | **PASS** |
| `RuntimeGraphDirectory` frozen-only | **PASS** |
| No live fallback | **MUTATION-PINNED** |
| Admission barrier — writer commits first | **PASS** |
| Admission barrier — composition child blocked | **PASS** |
| Edit after admission invisible | **PASS** |
| Member removal after admission invisible | **PASS** |
| Cross-Call universe isolation | **PASS** |
| Arrival overrides remain EDGE state | **PASS** |
| Destination kind preserved through the freeze | **PASS** |
| Mid-call static Squad entry | **PASS** |
| **Round 4D.2 entered-Squad gap** | **CLOSED** |
| Raw layers, not resolved output | **MUTATION-PINNED** |
| Transient inline Squad resolution | **OPEN → C.4D** |
| Dynamic routing destination | **DEFERRED → C.4D** |

---

## The coherence argument, and why it needed proving

The application runs at **READ COMMITTED** with no explicit isolation anywhere — verified, not
assumed. So "inside one transaction" is *not* "one database snapshot": each statement sees a
newer committed state, and a closure spanning several reads could commit Squad A as it was
before an edit beside Squad B as it was after one.

Resolved without touching global isolation, because Squads are already version-addressed:

```
every Squad in the closure is read FOR SHARE
        ↓
which blocks every writer, since all of them bump squads.revision under that same row lock
        ↓
every captured revision is re-verified AFTER the whole closure is captured
        ↓
a stored universe therefore corresponds to a real point-in-time control-plane state
```

Re-verification happens after the whole closure, not per node as each is read: verifying A at the
moment A is read says nothing about A changing while B and C are still being walked.

Upgrading admission to REPEATABLE READ was the alternative and was rejected — admission also does
fairness, leases and dead-lettering, so serialization failures there would be a far larger blast
radius than the problem.

### The gate that made it real

That argument is only as strong as **every** graph-changing writer participating in the protocol.
`squad-revision-coherence.e2e.spec.ts` exercises every mutation path as a table — squad-wide
overrides, entry member, declared variables, handoff policy, composition members and their
`assistantOverrides`, composition handoff tools and destination overrides, the public PATCH
surface, and delete — each asserting the revision strictly increases. Written as a table so a new
mutation endpoint added later is a *visible omission*, not a silently unprotected write.

> **A proof resting on metadata is only as strong as every writer participating in that
> protocol.** `squads.revision` is now demonstrated to be that, rather than assumed.

---

## Node / edge topology — non-negotiable

```
node   Squad B          members, their assistantOverrides, B's own membersOverrides
edge   A --> B          that destination's squadOverrides / assistantOverrides
edge   C --> B          a DIFFERENT destination's overrides, into the same Squad
```

Two edges can reach one Squad with different arrival overrides, so a `(call_id, squad_id)` row
cannot represent them and must not try. Edges are frozen where they belong — inside the SOURCE
member's `handoffTools[].destinations[]` — and the canonical resolver takes the node and the
arrival as separate arguments precisely so this stays true.

Pinned by test: two Calls, two edges into one Squad, **exactly one frozen node each**, distinct
arrival payloads. A future "optimisation" denormalising arrival state onto the target node would
either lose an edge or duplicate the node, and both fail.

---

## Budget

Named and multi-dimensional rather than a magic Squad count, because Squad count is a poor proxy
for freeze cost — one Squad with twenty thousand members outweighs fifty with five each.

```
maxSquads 50   maxMembers 1000   maxDestinations 5000
```

Exceeding any dimension throws `SquadUniverseTooLargeError`, naming the dimension and the limit
but no Squad id. **Never truncation**: a universe missing Squads the Call can still reach would
send the runtime back to live storage exactly when the caller takes an unusual route.

A Squad that will not load is still NAMED by the walk rather than pruned, so admission fails
deterministically instead of quietly freezing a smaller universe. The difference is between
"we froze everything the Call can reach" and "we froze everything we happened to find".

---

## Production defects found along the way

Both were found by the C.4 gates rather than by looking for them.

### A handoff-policy-only patch was silently discarded — `8b8649b`

`SquadService.patch` computed `next` from five fields and tested `unchanged` against only four,
omitting `handoffPolicy`. A PATCH changing only the policy matched every compared field, took the
no-op early return, and was **discarded**:

```
PATCH { handoffPolicy: { maxHandoffsPerCall: 3 } }  ->  HTTP 200, still 25
```

Silent data loss with a success response, and the policy is frozen into every Call's universe, so
the stale value governed real conversations. Fixed at the boundary: the guard now compares every
key it is about to write, so the next field added cannot go missing the same way.

### Transient-Squad destinations could never be stored — `70712a8`

Migration 0032 created `squad_handoff_destinations_kind_chk` allowing only `member`, `dynamic`,
`squad`. Migration 0036 added the `transient_squad` column, its own check, and a
`WHEN 'transient-squad'` branch in `shape_chk` — and never widened the kind check. Since 0036 the
schema carried a shape rule for a kind the kind check forbids.

Every layer above the database offered it: both API schemas, the Drizzle column type,
`allowTransientSquads`, and a fully implemented `resolveTransientSquad` **with passing tests** —
because those exercise the runtime resolver directly and never persist a destination. Only the
write failed, with an opaque `INTERNAL_ERROR`.

Found by naming the failing constraint rather than inferring it; the kind discriminator and shape
checks were both verified satisfied first, which narrowed it to the one nobody had looked at.

---

## Executed

```
npx tsc --noEmit                    clean
npm run lint                        clean
npm run test:unit                   830 passed

call-squad-universe.e2e.spec.ts      16 passed
squad-revision-coherence.e2e.spec.ts 11 passed
runtime-squad-resolution.e2e.spec.ts 26 passed
call-artifact-history-resolution     29 passed
call-squad-universe-freeze (unit)     5 passed
call-squad-universe (unit)           12 passed
```

```
npx vitest run tests/integration --reporter=dot
→ 57 files, 672 tests, all passing
→ exit 0, 583s
```

Run on 3 September 2026, after the wiring and every adversarial case above. The previous run of
the same suite, taken immediately after the admission wiring and before the fixture work, was
56 files / 656 tests / 6 failed -- all six one root cause, triaged in the round report.

---

## Mutations

| Mutation | Failing tests |
|---|---|
| `frozen ?? resolveSavedSquad(...)` — the forbidden live fallback | **2** |
| unresolved final member falls back to the entry member | **1** |
| restore the hand-listed no-op guard (the `handoffPolicy` defect) | **2** |
| composition write that skips the revision bump | **2** |

The no-fallback fixture is deliberately maximally tempting: the Squad it refuses is live, valid
and readable — it is simply not part of what the Call was admitted against.

---

## Test-fixture findings worth keeping

**A silent `null` hid a design defect of mine.** Frozen resolution initially depended on
`this.context`, an *optional* constructor parameter that exists for dynamic routing. Only
production passes it; every test built the directory with three arguments. A directory that could
be asked to enter a Squad could be constructed unable to do so, and it failed as an ordinary
"handoff declined". It now throws `RUNTIME_DIRECTORY_CALL_IDENTITY_MISSING`.

That loud failure immediately exposed a test passing vacuously: *"treats a Squad that will not
resolve as a failed handoff"* was green because the directory returned `null` for **every** squad
target, resolvable or not.

**Five fixtures were wrong, but only after checking production.** They synthesised a `squad`
destination the source Squad's composition did not contain — a route production cannot produce
for a saved Squad, since such a destination only exists by being stored, which is exactly what the
closure walks. Admission *would* have frozen the target had the destination existed, so this was
not a closure omission.

**The 4D.2 fail-closed fixture was rewritten twice.** It cannot use a saved Squad-to-Squad handoff
(C.4 closed that route) and must **not** use a transient Squad — genuinely unresolvable today, but
that is a real gap, and using it would have institutionalised a missing feature as expected
degradation. It now uses corruption the runtime cannot produce: a completed boundary inserted
directly, naming a member no frozen node contains.

---

## Still open

| Item | Status |
|---|---|
| **Transient inline Squad member resolution** | **OPEN → C.4D.** Persistence is fixed (`70712a8`) and the handoff runs, but the artifact resolver cannot resolve the member. The inline definition IS frozen — on the destination — so this is a resolver gap, not missing data. It needs the structural record to identify WHICH destination was taken, since two transient Squads could each define a `specialist`. |
| **Dynamic routing destinations** | **DEFERRED → C.4D.** Unknowable at admission; needs freeze-at-entry, execution-fenced, committed before the transfer commits. |
| Construction-time Call identity for the runtime directory | **C.6 follow-up.** The typed error is a runtime guard; making the illegal state unconstructable is better. |
| `handoffPolicy` in any future effective-config fingerprint | **C.16.** It is frozen into the universe and now provably part of revision correctness, so two Calls with different admitted handoff limits must not share a config identity. |
| Consumer-side destination-kind discrimination | **C.6.** The freeze carries both override columns faithfully with the `kind` discriminator; choosing by kind is a consumer decision and there is no consumer yet. |
