# Round C.4D — complete arrival identity

Status ledger. What was built, what was executed, what a deliberately broken implementation
proved, and what remains genuinely open.

The abstraction the round existed to add:

```
A completed handoff must durably identify the exact frozen arrival configuration
that became active.
```

And the direction that makes it work, which is the whole design in one line:

```
tool invocation -> arrival operation identity -> immutable arrival
  -> optional structural boundary -> handoff number
```

never the reverse.

---

## Status

| Category | Status |
|---|---|
| Implementation (Tasks 1–5) | **CLOSED** |
| Focused verification | **PASS** |
| Ownership / fencing verification | **PASS + mutation-pinned** |
| Vapi parity for the verified transient surface | **CLOSED** |
| Full repository integration | **PASS** — 61 files / 721 tests / exit 0 |
| Populated-database upgrade rehearsal | **PASS** — 16 checks |
| C.5 (recording → canonical resolver) | **UNBLOCKED** |

---

## Evidence by task

| Task | Commit | What it established |
|---|---|---|
| 0 — identity audit | `c373d33` | Arrival identity is the tool invocation, not the handoff number |
| 1 — arrival storage | `dbb5d28`, `0c726d9` | `0049`; immutability, scoping, orphan legality, one arrival per boundary |
| 2 — fenced freeze | `a0aa42b` | `ArrivalFreezeService`; identity vs equivalence; replay; concurrency |
| 3A — transient identity | `ea11a12` | Content digest, `membersOverrides` accepted |
| 3B.1 — admission freeze | `a4bc77c` | `0050`; inline Squads resolved at admission; live runtime path removed |
| 3B.2 — traversal parity | `ef2d89a` | Inline members can hand off, through the one handoff engine |
| 4 + 5 — dynamic + wiring | `81e803c` | `0051`; routed Squads admitted under fence; boundaries name their exact arrival |

---

## The distinction the round turns on

```
knowable at admission        resolve at admission, freeze exactly,
(static, transient)          runtime NEVER rereads mutable control-plane state

unknowable until runtime     resolve ONCE under live execution authority,
(dynamic routing)            freeze BEFORE transfer, never reread
```

Task 4 performs a live resolution, and that is correct. It is the first and only resolution of
information that did not exist at admission — not a fallback to mutable state. This is recorded
in `0051` itself, because the next person to read that code will otherwise "fix" it.

---

## Invariants now enforced

| Invariant | Enforced by |
|---|---|
| One arrival per logical handoff invocation | `UNIQUE (org_id, call_id, operation_id)` |
| An arrival is immutable | Trigger rejecting UPDATE and DELETE |
| No cross-Call or cross-org arrival reference | Composite FK to `(org_id, call_id, id)` |
| One arrival authorizes at most one transfer | Partial unique index on `arrival_id` |
| An arrival may have zero boundaries | By design — an aborted attempt |
| Execution ownership never defines logical identity | `executionAttempt` absent from both derivations; arity asserted |
| No transfer without arrival truth | Freeze cancels the transfer on failure |
| Ownership failure is fatal | Rethrown, never degraded to artifact best-effort |
| Runtime performs no control-plane read for transient resolution | Type: `Pick<…, "resolveFrozenSquad">` |

That last one is stronger than a test. `RuntimeGraphDirectory` holds no assistant or squad
service, so reintroducing a runtime lookup **fails to compile**.

---

## Mutation evidence

Every mutation below was executed against a green baseline, produced the named failure, and was
reverted to green.

| Mutation | Result |
|---|---|
| Identity derived from `entryMemberName` | Orphan collision — duplicate key on the discriminator |
| Identity ignoring the tool-call id | Same collision, at the arrival table |
| Arrival fence removed | Stale execution commits an arrival |
| Conflict check disabled | 4 tests, including concurrent disagreement |
| Fingerprint narrowed to `frozenInputs` | Changed kind/origin pass as idempotent |
| Assistant resolved without org scope | Foreign-org and unpublished refs admitted |
| Only `assistantId` frozen | Exact version/snapshot proof fails |
| Override tiers collapsed | Member and global tiers indistinguishable |
| `assistantDestinations` discarded | 4 tests |
| Recursive discovery dropped | Nested and diamond freezing fail |
| Tool ids minted, not derived | Reproducibility proof fails |
| Dynamic persistence unfenced | Stale execution writes a universe node |
| Coherence token unchecked | Incoherent Squad admitted |
| Replay overwrites the frozen answer | Replay proof fails |
| Boundary without its arrival | Exact-linkage proof fails |
| Transfer proceeds after a failed freeze | No-transfer-without-arrival proof fails |

Runtime Assistant resolution and a live transient-parser fallback are not in this table because
they are prevented by the type rather than by a test.

---

## Defects found by executing rather than reasoning

| Defect | Consequence had it shipped |
|---|---|
| `0049` claimed a cascade fires no row trigger | The instinctive fix — a `pg_trigger_depth()` escape — would have given arrivals a weakness the Call's own append-only transition log does not have, to serve a retention lifecycle that does not exist |
| `call_runtime_squad_graphs` FK to `squads` | A transient node cannot satisfy it; solved by splitting the key column rather than weakening the key for saved nodes |
| `squad_revision >= 1` | A transient node has no revision; `0` would have read as a real one |
| Frozen members use `transientAssistant` | Storing `snapshot` would have needed a transient special case in every downstream reader |
| A runtime test asserting `null` for invalid inline definitions | **False green.** After 3B.1 every inline target returns null, valid or not. Moved to admission with a positive control |
| Vacuous 4E-style setups | Recorded in the 4E ledger; the same discipline caught this one |

The recurring lesson, now twice recorded in this codebase: **a test must prove its own setup took
effect before it asserts a consequence.**

---

## Vapi parity

`f4a7163` audited the transient surface against Vapi's published OpenAPI document. Its findings
are now resolved:

| Finding | Status |
|---|---|
| Transient identity collision | **CLOSED** — `ea11a12` |
| `membersOverrides` rejected on inline Squads | **CLOSED** — `ea11a12` |
| Inline members cannot hand off | **CLOSED** — `ef2d89a` |
| Saved Assistant references refused | **CLOSED** — `a4bc77c`. Reclassified during the round: a blanket refusal is safer than an unscoped lookup, but "safer than the wrong alternative" is not "compatible". Solved by org-scoping so a foreign Assistant is indistinguishable from a nonexistent one |
| Transient Squads carry no limits of their own | **ACALYS_POLICY** — the admitted Squad's policy governs the Call; Vapi exposes no contradicting surface |
| Liquid in `destination.assistantOverrides.variableValues` | **UNKNOWN** — Vapi's docs say it is not resolved at handoff time; not verifiable from the schema and not exercised here. Deliberately not invented either way |

---

## Limits of what is claimed

**Replay is provable; automatic retry is not exercisable.** Nothing in the runtime retries a
logical handoff: `resolveDynamic` issues one bounded request with no retry loop, and there is no
mid-call worker failover. So `replay-not-re-resolve` is implemented and proven at the service
boundary, while an end-to-end ambiguous retry has no path to reach. The semantics are built so
that adding a retry path later is safe. Claiming verified retry behaviour would be a fake
capability claim.

**Full repository integration is green at 61 files / 721 tests / exit 0**, replacing the pre-C.4D
baseline of 57 / 672 at `1aa1611`.

---

## Executed

```
call-runtime-arrivals            16
arrival-freeze                   13
transient-squad-admission        12
dynamic-universe-freeze           5
squad-artifact-transitions       16
runtime-squad-resolution         26
plus context-history, universe, coherence, races, squads suites

npm run test:unit             848 tests / 79 files
npm run lint                  clean
tsc --noEmit                  clean
```

---

## Open

| Item | Status |
|---|---|
| Full repository integration for C.4D | **PASS** — 61 files / 721 tests / exit 0 |
| Migrations `0049`–`0051` against a non-empty database | **PASS** — see the release baseline below |
| C.5 recording → canonical resolver | **UNBLOCKED** |
| Notifier plaintext headers (`SECURITY.md:48`) | **OPEN — release blocker**, unrelated to this round |


---

## Release baseline

```
npm run test:integration        61 files / 721 tests / exit 0
npm run test:unit              848 tests / 79 files
npm run lint                   clean
tsc --noEmit                   clean
upgrade rehearsal              16 / 16
read compatibility             green
```

### Upgrade rehearsal

`scripts/rehearsal/` builds the schema as it stood immediately before `0049`, populates it with
historical Calls and their append-only transition logs, admitted and reachable frozen Squad
graphs, one completed boundary and one that only ever prepared, and a second organization for
isolation. It then applies `0049` → `0051` exactly as the real runner does.

Preserved, and checked rather than assumed:

```
historical boundaries survive, states and member names unrewritten
old boundaries carry a null arrival and stay valid
frozen graphs keep their squad id, gain a null digest, keep their revision
old origins still satisfy the widened CHECK
new transient and dynamic nodes insert on POPULATED data
cross-org arrival references remain impossible
historical frozen graphs stay immutable through the upgrade
an existing boundary can adopt an arrival; one arrival cannot authorize two
```

Afterwards the real migrator reports **51 known, complete** against that database -- a clean
no-op, which also proves the rehearsal's checksums match production's. The current code then reads
it through the application's own Drizzle schema: all four origin kinds side by side, and
historical boundaries both with and without an arrival.

Two corrections were made to the rehearsal itself rather than to the migrations. A probe asserted
that frozen Squad graphs are writable; they are not, and widening their columns did not weaken
that. And an edit silently dropped two checks while still reporting green -- caught by comparing
the printed count, which is the same discipline the round's test failures kept teaching.

**Not claimed:** a full Nest container boot against the upgraded database. The context exits
during `AppModule` load for an unrelated reason, so compatibility is proven at the data-access
layer through the application's own schema rather than through a booted container.
