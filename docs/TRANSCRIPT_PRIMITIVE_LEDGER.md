# Call transcript primitive — status ledger

Round 4B. What is built, what is proven, and what the underlying architecture genuinely cannot
do yet.

The governing distinction, which everything below is shaped to preserve:

```
EPHEMERAL CANONICAL RUNTIME HISTORY     ≠     DURABLE TRANSCRIPT ARTIFACT
everything the model, handoff logic           only content whose effective artifact
and variable extraction need                  policy permits capture
```

---

## Status

| Item | Status |
|---|---|
| Durable append-only message substrate | **PASS** |
| Single runtime commit boundary | **PASS** |
| Exact-once logical capture | **PASS** |
| Per-member transcript policy enforcement | **PASS** |
| Frozen admitted policy governs capture | **PASS** |
| Canonical runtime history independence | **PASS** |
| Variable extraction independence | **PASS** |
| Capture-time speaker labels | **PASS** |
| Monotonic Call timeline | **PASS** |
| Interim STT hypotheses excluded | **PASS** |
| Historical version-snapshot compatibility | **PASS** |
| | |
| Post-crash recovery of an uncaptured message | **NOT_POSSIBLE** (see below) |
| Live provider STT transcript E2E | **UNVERIFIED** (no credentials) |
| Public Call artifact contract parity | **NOT_STARTED** (deliberately) |
| | |
| **Round 4B** | **PASS** |

---

## The audit finding that shaped this slice

Before writing any schema, the message boundary was traced. Three findings mattered.

**There is no full-call canonical history anywhere.** `RuntimeSession.applyTransfer` does
`this.messages.length = 0` and repopulates from the destination's context plan. So
`session.history()` at the end of a Squad Call is the *current member's context view*, not the
conversation. The tempting implementation — dump history when the Call ends — is therefore not
merely a privacy violation; it is already factually incomplete for every Squad Call.

**Six independent commit sites, no boundary.** `this.messages.push` appeared in six places.
They now all route through one `commitMessage()`, which is the only thing that appends to
history and the only thing that emits to the artifact producer. A producer wired separately
into the model or transcriber adapter would drift from what the model was actually shown.

**Nothing persisted the Transcript toggle.** The Assistant editor has shipped a Transcript
control whose own description promises per-member Squad privacy, backed by nothing but
`useState`. `AdvancedConfigSchema` had no such field. It does now, and the toggle is wired to it.

---

## Design decisions worth keeping

**Capture is decided per committed message, at commit time.** Not once per Call, and not at the
end. That is what makes a Squad able to run "Concierge" with capture on and hand off to
"Payments" with capture off, and it is why Round 4E's A→B→C transitions are a matter of
configuration rather than new code.

**Capture is synchronous at the commit boundary.** The invariant worth having is the strong
one: once Acalys treats a message as captured, that survives worker failure. A queue would
create a window where a message is "captured" and permanently unrecoverable, because messages
live only in session memory — durability nobody could honour.

**Identity is derived from (organization, call, execution attempt, commit ordinal).** Never from
content. "Okay." is an ordinary thing to say twice, and a content-derived identity would
collapse the second into the first — losing a real turn while looking like successful
deduplication. A UNIQUE constraint enforces it in the database rather than in the producer's
memory.

**The commit ordinal advances for messages that are not captured.** So a permitted message's
identity does not depend on what was said, and not retained, before it. The gaps this leaves in
`sequence` are the only trace of a private segment: they disclose that something was said,
never what.

**Omitted messages produce no row at all.** No placeholder, no length, no timestamp. A row
recording "something happened here" would itself disclose conversational structure the member
was configured to keep private.

**Speaker labels are resolved at capture and stored.** `role` keeps the semantic identity. A
Squad may run "Concierge" then "Payments" in one Call, and renaming either afterwards must not
retroactively relabel what was already said. A test renames and republishes, then asserts the
stored labels are unchanged.

**One monotonic timeline per Call**, anchored with `process.hrtime.bigint()` at session start.
An NTP correction mid-call cannot give a later message a smaller offset than an earlier one.

**One source of truth.** `transcript`, `messages` and OpenAI-formatted views will be renderings
over these rows, never three independently stored copies that can drift.

**A handoff completion hint is captured as `system`.** It enters runtime history as a user turn
because that is what makes the destination member act on it — unchanged, deliberately — but
nobody said it, and putting it in the caller's mouth in every rendering would be a lie.

**Historical version snapshots are upcast, never rewritten.** A snapshot's content hash covers
exactly the JSON that was published, so a Zod `.default()` on the new field would have injected
the key while parsing, changed the canonical form, and failed the integrity check on every
version published before transcript plans existed — taking every Call pinned to one of them
down with it. The field is optional on snapshots with no default, and the gap is closed at the
single boundary where snapshot content becomes live configuration.

**`call_artifacts.desired_recording` was renamed to `desired_capture`.** It always meant "what
the admitted policy asked this artifact to do". Transcript is the second kind and logging will
be the third; a per-kind boolean for each would have turned one table into three overlapping
ones. This touched accepted 4A.1 work; the full recording suite was re-run and is unchanged.

---

## What the tests actually prove

Real PostgreSQL 18, real schema and triggers, real Call admission, the real frozen resolution,
the **real `RuntimeSession` and its real commit boundary**, and the real capture producer. Only
the four provider adapters are deterministic.

- transcript ON captures the committed user and assistant turns, in order, with contiguous
  ordinals — including the Assistant's opening greeting, which the caller genuinely heard
- transcript OFF retains nothing: no rows, and no fragment anywhere in the artifact row
- **the same Call's canonical history still contains the private content** — the mandatory
  regression, asserted directly
- a Squad hands off from a capture-permitted member to a private one: the first member's turns
  are retained under its own capture-time labels, the second member's are absent entirely, and
  the runtime saw all of it
- variable extraction still reads canonical history: with capture disabled for both members,
  nothing is retained and extraction still receives the caller's reference number
- interim STT hypotheses never reach the transcript — four growing partial hypotheses of a card
  number produce exactly one message
- a replayed write of the same logical message adds no row; a second execution attempt is kept
  distinct from the first
- two identical utterances remain two messages
- an Assistant edited and republished mid-Call does not change what the in-flight Call captures,
  in either direction
- renaming speaker labels does not relabel already-captured history
- PostgreSQL refuses: an update to a captured message (append-only), a duplicate logical
  identity, an unknown role, a tool identity on a user turn, and a negative time offset
- an oversized message is refused rather than truncated, and the artifact reports itself
  degraded without quoting what it failed to keep
- reads are organization-scoped
- no conversation content appears in the artifact row itself

**Mutation results** — every privacy-critical claim is non-vacuous:

| Mutation | Result |
|---|---|
| Ignore `transcriptPlan.enabled` | 3 tests fail |
| Dedupe by message text instead of identity | 2 tests fail |
| Derive the transcript from `session.history()` at Call end | 1 test fails |
| Ignore per-member policy (entry member governs) | 1 test fails |
| Decide capture from the live Assistant instead of the admitted snapshot | 3 tests fail |

The third mutation is the one this design exists to prevent, and it initially **passed** — the
suite could not tell an end-of-call history dump apart from per-commit capture, because no test
exercised a mid-call policy change. The Squad privacy test was written specifically to
discriminate, and the mutation now fails against it. Worth recording: the mutation found a gap
in the tests, not in the implementation.

---

## What is NOT proven

- **No live speech-to-text provider has been exercised.** Every transcript in these tests came
  from a deterministic transcriber. Live STT stays UNVERIFIED pending credentials.
- **Post-crash recovery of an uncaptured message is NOT POSSIBLE**, and is not claimed. The
  brief asked for it "if the current architecture has a durable source from which that second
  case can genuinely recover." It does not: committed messages exist only in session memory. A
  worker that dies between committing a message and writing it loses that message permanently.
  Synchronous capture narrows the window to a single insert; it does not close it. Closing it
  would require a durable runtime event log, which is its own slice.
- **No public Call artifact contract.** `artifact.messages`, `messagesOpenAIFormatted` and
  `artifact.transcript` are not exposed. The substrate is shaped so they can be renderings over
  it, but the exact response shapes have not been verified against the current reference API,
  and a "close enough" DTO would be worse than none.
- **Tool and system message families are stored but their artifact-surface behaviour is
  unverified.** (4D.1 settled which of them belong to a Call's FINAL CONTEXT -- see
  `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md` -- but not which belong in a rendered transcript,
  which stays a 4F question.) They are captured into the substrate so `messagesOpenAIFormatted` remains
  derivable later. Which of them belong in a rendered transcript is a 4D/4F question.
- **An interrupted assistant utterance produces no message at all**, in history or the
  transcript. `respond()` records only after audio has been fully spoken. That is pre-existing
  runtime behaviour, unchanged here, and partial-utterance capture was not invented.

---

## Round 4 ordering

```
4A.1 recording lifecycle core                 PASS
4A.2 production recording storage             BLOCKED / DEFERRED

4B   transcript artifact primitive            PASS
     live provider STT transcript E2E         UNVERIFIED

4C.1 logging runtime                          PASS
4C.2 log export / storage / logUrl            DEFERRED

4D.1 artifact context history primitive       PASS
4D.2 fullMessageHistoryEnabled contract       OPEN -- Vapi precedence UNKNOWN
4E   Squad artifact transitions               OPEN

Overall Round 4                               OPEN
Overall Squads                                OPEN
```
