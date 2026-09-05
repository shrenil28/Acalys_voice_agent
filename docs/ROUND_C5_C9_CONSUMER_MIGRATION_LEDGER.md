# Phase C.5–C.9 — every consumer on one active-member truth

Status ledger. What was migrated, what that migration exposed, and the architectural nuance that
must not be "cleaned up" later.

The chain, established in C.4D and consumed here:

```
Call structural history -> completed boundary -> exact arrival
  -> exact frozen node -> exact member -> every consumer
```

---

## The nuance, stated first because it is the one most likely to be undone

```
Canonical active-member truth
  is NOT
a mandatory database resolver call in every consumer.

Durable / historical consumers   resolve from structural truth
Synchronous runtime consumers    use `this.active`, PROVEN to have been established
                                 from that same exact frozen truth
```

Forcing the live path through a resolver call would add a database round trip to every tool and
variable operation, and — worse — a future cleanup reaching for uniformity could reintroduce live
control-plane resolution to make the shapes match. The invariant is one *source of truth*, not one
*I/O pattern*.

---

## Status

| Item | Status |
|---|---|
| C.5 — canonical resolver + recording | **CLOSED** — `d30b16c`, `86c2b5e` |
| C.6 — runtime consumers (`this.active` equivalence) | **CLOSED by audit** — see below |
| C.7 — transcript | **CLOSED** — `0043541` |
| C.8 — logging | **CLOSED** — `0043541` |
| C.9 — full message history | **CLOSED** — `0043541` |
| Cross-arrival consumer parity | **PASS** |
| Nest boot against an upgraded database | **OPEN — release blocker** |

---

## Defects this migration exposed

Three, and none of them was visible until consumers were forced onto one path.

### 1. History resolution applied the wrong member's policy

`call-artifact-history-resolution` keyed on the completed boundary's `to_member_name` against the
**admitted** graph. Its own comment justified this: member names are unique within one graph.

C.4D made that false. A Call can complete a handoff into a transient or dynamically routed node,
and a `specialist` there is a different member from the `specialist` it was admitted with. The
resolver would have silently applied the wrong member's history policy. It now resolves through
the arrival the boundary names, so the node is exact and a name is only ever read inside it.

### 2. Producers restated before the boundary completed

The restatement ran at the end of `applyTransfer`. Harmless while each producer derived policy
from the in-memory target it was handed; not harmless once policy comes from structural truth, because
at that moment the boundary is still `prepared` and a canonical lookup answers with the member the
Call just **left**. Producers now restate after completion.

### 3. A regression introduced by fixing (2), caught by auditing the failure paths

`completeHandoffStructure` swallows a persistence fault by design, so a boundary can stay
`prepared` while the live session has already switched members. Adopting canonical policy
unconditionally then captured the new member's conversation under the **previous** member's
policy — worse than either answer alone.

Resolved by adopting only when the record describes *this* transfer: the session compares the
resolved arrival against the one it just froze. The record wins where it actually recorded
something; otherwise the plans derived for the member now speaking stand.

---

## C.6 — the `this.active` equivalence audit

`this.active` is assigned in exactly two places, and neither is a lookup:

```
runtime-session.ts:377    admission.snapshot     the admitted entry member
runtime-session.ts:1405   resolved.snapshot      the exact resolved target
```

| Property | How it holds |
|---|---|
| Never assigned by member-name lookup | Only the two sites above; no name search exists |
| The resolved target carries exact node identity | `squadNodeKey`, added in C.5 and frozen into the arrival |
| A failed arrival freeze cannot switch it | The freeze precedes `applyTransfer` and returns early on failure |
| A stale execution cannot switch it | Ownership failure at the freeze is rethrown, aborting the transfer |
| A prepared-only handoff is not canonical history | The resolver reads `completed` boundaries only |
| After a transfer, `this.active` and the boundary's arrival agree | Both derive from the same resolution in the same turn; pinned by the same-name discriminator |
| No later live read can mutate its configuration | The runtime directory is typed `Pick<…, "resolveFrozenSquad">` and holds no assistant or squad service |
| `executionAttempt` never determines configuration | Absent from both identity derivations; arity asserted by test |

The single remaining live control-plane read in the runtime is `runtime-dynamic-destination`,
resolving a routing server's answer — which is C.4D's sanctioned first-and-only resolution of
something that did not exist at admission, not a fallback.

---

## The discriminator that proves it

```
admitted graph    specialist -> recording ON
transient node    specialist -> recording OFF
```

Same name, different node, different policy. The Call is driven through both, and every consumer
must follow the node rather than the name. A name-only resolver, or any fallback to the admitted
graph, fails immediately — mutating the resolver to ignore the node key fails 3 tests.

---

## Mutation evidence

| Mutation | Result |
|---|---|
| Prepared boundary treated as completed | 2 tests |
| Newest arrival instead of the completed boundary's | 1 test |
| Unattributable completed transfer silently skipped | 1 test |
| Member resolved by name, node ignored | 3 tests, including the same-name discriminator |
| Recording derives from the entry member | 3 tests |
| Recording's execution fence bypassed | 3 tests |
| Transcript/logging policies from the entry member | 3 tests |

---

## Also corrected

`deriveEffectiveRecordingPlan` and `deriveEffectiveFullMessageHistoryPlan` accept a **null**
`assistantVersionId`. A transient member has no published version; history was passing the literal
string `"transient"`, which named a version that does not exist. Absence is now recorded as
absence.

`docs/SECURITY.md` claimed notifier plaintext storage was an open release blocker. Verified
against the code: `use-notifiers.ts` reads through `sanitizeStoredEntry` and writes through
`stripSecretBearing`, so the finding is **CLOSED** and the entry was stale rather than the code
being vulnerable.

---

## Open

| Item | Status |
|---|---|
| Nest container boot against an upgraded database | **OPEN — release blocker.** The context exits during `AppModule` load; compatibility is currently proven at the data-access layer instead. Must be root-caused before any production-readiness claim |
