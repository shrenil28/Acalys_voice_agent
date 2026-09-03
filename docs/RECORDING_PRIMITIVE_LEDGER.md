# Call recording primitive — status ledger

Round 4A. What is built, what is proven, and what a production deployment still cannot do.

The distinction this ledger exists to preserve: **the recording lifecycle is implemented, and
recording is not operational.** Both statements are true. Collapsing them into "recording is
implemented" would let a deployment look capable when it can produce nothing.

---

## Status

| Item | Status |
|---|---|
| Durable recording model (`call_artifacts`, `call_recording_segments`) | **PASS** |
| Recording segment state machine (PostgreSQL-enforced) | **PASS** |
| Recording coordinator (desired / observed / durable convergence) | **PASS** |
| Execution-lease fencing | **PASS** |
| Crash reconciliation (start and stop windows) | **PASS** |
| Deterministic provider integration | **PASS** |
| `RecordingStorage` contract | **PASS** |
| LiveKit Egress adapter contract | **PASS** |
| | |
| Production storage implementation | **NOT_IMPLEMENTED** |
| Live LiveKit Egress | **UNVERIFIED** |
| Production recording capability | **NOT_OPERATIONAL** |
| | |
| **Round 4A overall** | **OPEN** |

`4A.1` (durable lifecycle/core) is complete. `4A.2` (production storage sink + live Egress)
has not been started.

---

## Why 4A split

The Round 4A inventory found the durable job engine, execution leases, the outbox and the
LiveKit `EgressClient` all present and reusable — and **no object storage of any kind**: no
S3/GCS/Azure SDK, no storage abstraction, and no bucket, endpoint or credential in `env.ts`.

That is not a detail. LiveKit Egress writes to a destination the caller supplies; it has no
"just hold it" mode. Without a sink, a `RoomComposite` Egress cannot be started at all.

Building an S3 client, credential handling, key management and retention would have turned a
Calls slice into a storage phase. So the lifecycle was built in full against a storage *seam*,
and the missing physical collaborator is recorded here as an explicit capability blocker.

---

## Design decisions worth keeping

**Pause and resume are not modelled.** Recorders — LiveKit Egress included — expose start and
stop, not pause. A paused recording is therefore represented as segment N stopped and segment
N+1 started. Offering a `pause()` the boundary cannot honour would have pushed a lie down to
every adapter.

**Desired, observed and durable are never assumed equal.** The coordinator reconciles what the
admitted policy asked for, what the provider actually has, and what PostgreSQL says happened.
The `starting` and `stopping` states exist precisely so the durable record can say "we asked
and do not yet know the outcome" — the state a crashed worker leaves behind.

**Identity is derived, not minted.** A segment's id, its provider correlation key and its
storage object key all derive from `(organization, call, artifact, sequence)` before the
provider is contacted. A restarted worker recomputes them exactly, which is what lets it
recognise its own in-flight recording instead of starting a second one. No mutable name —
Assistant, Squad or member — appears in any of them, so a rename cannot orphan a recording.

**The storage seam is an output-destination allocator, not a file writer.** Acalys never
uploads recording bytes. What crosses into the domain is a logical profile, a server-generated
object key, a content type and an opaque `targetRef`. Access keys, buckets, endpoints, signed
URLs and SDK structures stay on the infrastructure side, which is what keeps them out of the
durable rows.

**Two authorities, mutually exclusive by construction.** A live worker acts under its execution
lease; the reconciler acts only when no live lease exists. The negation *is* the fence, and it
is evaluated inside the transaction that writes.

**An `absent` answer is not trusted immediately.** A recorder that accepted a start may not
list it yet. Believing an early `absent` would fail a live recording and start a duplicate, so
`absent` only becomes actionable after a settling window, measured against database authority
time rather than the worker's clock.

**Consecutive segment failures are bounded.** A failed segment is normally replaced, because a
transient recorder failure mid-call should not silently end recording. Three consecutive
failures stop the replacement, so a permanently broken recorder cannot mint a segment per pass
for the length of a Call.

**"Finalized with zero recordings" is not a success.** An artifact whose Call asked for a
recording and produced no usable segment is `failed`, with a reason code.

---

## What the tests actually prove

Executed against real PostgreSQL 18 (`tests/integration/call-recording-lifecycle.e2e.spec.ts`),
with the recorder and sink as deterministic doubles behind the production provider boundary.
The double keeps its own external state, independent of any Acalys row, so the three
reconciled states can genuinely disagree — a double that read the database could never
disagree with it, and every reconciliation test written against one would be vacuous.

- recording disabled → zero provider starts, zero allocations, zero segments
- recording enabled → exactly one segment reaches `active`
- Call ends → the segment converges to `finalized`, stopped exactly once
- provider started, response lost → restart **adopts** the external operation; one start total
- provider stopped, acknowledgement lost → restart converges; one stop effect total
- a displaced worker and a foreign worker are both refused; the reconciler is refused while a
  live lease exists; the legitimate lease-taker is allowed
- Assistant edited and republished mid-Call → the admitted policy still governs, and the frozen
  policy cannot be rewritten through direct SQL
- impossible durable states are refused by PostgreSQL: a second open segment, a backwards
  transition, an identity rewrite, a repointed provider identity, and an artifact finalized
  above an open segment (both the transition table and the deferred guard)
- a recorder that never accepts a start → bounded, then the artifact reports `failed`
- a worker that never came back → the durable job reconciler converges the Call
- a reconciliation that cannot succeed → dead-letters with a reason code, and the segment stays
  honestly unresolved rather than being falsely finalized

Contract level: the LiveKit adapter matches an Egress to a segment by the final path component
of its object key — never by "any recording in this room" — so a concurrent, foreign or
sibling recording cannot be adopted; an `ending` egress reads as running, not complete; every
unsuccessful terminal status reads as failed, never complete; and nothing the adapter returns
carries storage credentials.

The TypeScript transition table is parsed out of migration `0040` and compared against the
PostgreSQL trigger, so the two copies of the state machine cannot drift apart.

---

## What is NOT proven

- **No recording has ever been produced.** No production `RecordingStorage` exists.
- **LiveKit Egress has never been called.** The adapter is contract-tested against a fake
  gateway. No live Egress has started, stopped, or written a byte.
- **No stored object has been read back.** `inspectObject` has no production implementation.

`GET /capabilities` reports this at runtime rather than leaving it to a changelog:

```json
{
  "realtime": "available",
  "recordingRuntime": "implemented",
  "recordingStorage": "unavailable",
  "recordingEgress": "unavailable",
  "recordingOperational": false,
  "blockers": ["recording_storage_not_implemented", "recording_egress_unavailable"]
}
```

The deterministic implementations are **never** registered in the container. A unit test asserts
the runtime module references only the unavailable ones, because a deployment that silently fell
back to a test double would report recordings nobody could retrieve.

---

## Deliberately not built in 4A.1

Kept out to stop the slice becoming a storage phase: real S3/GCS/Azure clients, a MinIO
deployment, signed URLs, browser downloads, retention policies, media concatenation, playback
UI, a generic Files domain, public artifact API expansion, and Squad A→B→C artifact
transitions.

---

## Changed after acceptance

Round 4B renamed `call_artifacts.desired_recording` to `desired_capture` (migration `0041`).
The column always meant "what the admitted policy asked this artifact to do", and transcript is
the second kind of artifact to need it. Nothing else about 4A.1 changed, and the full recording
suite was re-run unchanged.

## Next

**4A.2** — a production `RecordingStorage` and the `LiveKitRecordingOutputResolver` that turns a
safe target into an Egress output config, then a real end-to-end recording. Only the allocator
and resolver become real; the artifact rows, state machine, coordinator, reconciliation,
fencing and Call lifecycle are designed not to change.

Until an actual storage target and LiveKit Egress have produced a real artifact, live recording
stays UNVERIFIED and must not be reported otherwise.

---

## `pending` must mean an actor remains — `3912293`, 3 September 2026

Found while investigating an intermittent 4E terminal-state failure. The failure itself was not
this; this was underneath it.

**The defect.** `arm()` enqueues the reconciliation safety net exactly once per Call, and a
dead-lettered durable job is never re-claimed. Both exhaustion paths — `maxAttempts` on
`recording_not_converged`, and the re-arm budget, which dead-letters immediately — reported the
failure to the job row and left the **artifact** untouched. Probed rather than reasoned about:

```
artifact { state: "pending", failureCode: null }      job { state: "dead_letter" }
```

`pending` is a claim about the FUTURE — something is still expected to make progress. After
dead-letter that claim is false, permanently, to every later reader.

**Why it survived.** The existing dead-letter test asserted only that the artifact was **not**
`finalized`. That correctly guarded the 4A concern (never claim a recording that does not exist)
and never asked whether the artifact was terminal at all.

**The fix.** `RecordingCoordinatorService.abandonArtifact()` marks the artifact `failed` with a
cause, and **only** when `reportFailure` returns `dead_letter`. Not `finalized` — nothing is
claimed to exist. No timeout, no force-close, no provider call: the recorder's real state is
precisely what is unknown.

**The database corrected the design.** The first version left segments open, on the assumption
that migration 0040 forbids only `finalized` above an unresolved segment. It refused:

> `A Call artifact cannot reach failed while a recording segment is still open`

The real invariant is stronger — **no terminal artifact above an unresolved segment**, for either
terminal state. Open segments now move to `abandoned` in the same transaction, which is already
this codebase's word for an outcome that is *unknown* rather than failed.

**A boundary, not a gap.** The re-arm budget exhausts precisely BECAUSE a live worker kept holding
the Call — and a live worker IS a durable actor. The fence refuses the abandonment there and the
artifact is right to stay non-terminal. Pinned as its own test; an earlier draft asserted the
opposite and the premise, not the code, was wrong.

| Mutation | Failing tests |
|---|---|
| abandonment removed entirely (pre-fix behaviour) | 1 |
| abandon on any failure rather than only `dead_letter` | 2 |
| abandon marks `finalized` instead of `failed` | 1 |

### Still open

A Call live past the 480 re-arm budget (~4h) dead-letters its safety net while its worker still
owns it; if that worker later dies, nothing remains. Pre-existing, requires a 4-hour Call, and
deliberately not addressed here.

### Unconfirmed

The intermittent 4E failure that led here (`lets terminal state win over a destination restatement`)
failed twice in four full-suite runs, always under load, never in isolation (3/3 pass). The test
discarded `finalizeCall`'s return value, so a deferred convergence surfaced as a confusing
artifact-state mismatch; it now proves its precondition and drives convergence through the same
production entry point the reconciler uses. **No probe was captured on a failing run**, so the
precise deferral source is UNCONFIRMED rather than asserted.
