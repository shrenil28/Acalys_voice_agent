# Call log primitive — status ledger

Round 4C.1. The durable structured customer Call log, what it proves, and what it deliberately
does not do.

The distinction the whole slice is built around:

```
PLATFORM OPERATIONAL TELEMETRY        ≠     CUSTOMER CALL LOG ARTIFACT
worker leases, crash codes, security         the detailed Call timeline a
events, dead-letter rows, audit              customer can inspect
ALWAYS produced                              gated by loggingEnabled
```

Turning logging off for a payment Assistant stops the customer artifact. It does not make a
crash, a lost lease or a security violation invisible to an operator.

---

## Status

| Item | Status |
|---|---|
| Structured artifact log boundary | **PASS** |
| Real runtime boundaries feeding it | **PASS** |
| `loggingEnabled` gates customer artifact production | **PASS** |
| A→B→C per-member pause/resume | **PASS** |
| Platform telemetry independent of artifact policy | **PASS** |
| Transcript and logging policies independent | **PASS** |
| Frozen admitted policy governs | **PASS** |
| Exact-once by logical event identity | **PASS** |
| Deterministic ordering | **PASS** |
| Tool/provider redaction and error normalization | **PASS** |
| Event allowlist enforced by PostgreSQL | **PASS** |
| | |
| Rendered log file | **NOT_IMPLEMENTED** |
| Production log storage | **NOT_IMPLEMENTED** |
| `artifact.logUrl` parity | **NOT_IMPLEMENTED** |
| Custom-storage log export | **NOT_IMPLEMENTED** |
| Post-crash recovery of an unwritten event | **NOT_POSSIBLE** |
| | |
| **Round 4C.1** | **PASS** |

---

## The audit before any schema

**There is no application logging infrastructure to intercept.** One `Logger.error` call in the
whole runtime worker; no pino, no winston, no transport. So "persist stdout" was never an
available shortcut — the structured boundary is the only implementation, which is what the
slice wanted anyway.

**Operational telemetry that already exists and is untouched by artifact policy:**
`runtime_sessions.failure_code` / `failure_message` (written by `RuntimeExecutionService.finish`),
`durable_jobs` dead-letter rows with `last_error_code`, internal-visibility `outbox_events`,
and `audit_events`. The separation is provable against real infrastructure rather than asserted.

**The tool boundary does not expose provider status.** `RuntimeToolSet.execute` returns
`{ output, isError, endsCall }` — no status code, no upstream error. So `tool.execution.failed`
records `errorCode: "tool_reported_error"` and nothing finer. Inventing a provider taxonomy the
runtime cannot observe would have been fabrication; it is ledgered instead.

**The Logging toggle was unbacked.** Like the Transcript toggle before it, the editor shipped a
control promising per-member Squad privacy backed by `useState`. It is now persisted,
versioned, in OpenAPI, and honoured.

---

## Design decisions worth keeping

**Only allowlisted, deliberately constructed events reach the artifact.** 22 event types, each
mapping to a boundary the runtime actually has. PostgreSQL holds the same list as a CHECK
constraint, and a contract test parses it and compares — so "no incidental output becomes a
customer artifact" is an invariant, not a convention.

**Per-event-type payload allowlists.** A key not named for its event type is dropped. Objects
and arrays are never persisted at all, which is what stops a raw request, response or header
collection being smuggled through as "structured metadata". Even allowlisted *strings* are
redacted, because a tool name is customer-authored.

**Metadata, never content.** `tool.execution.completed` records the tool name and the result's
*length*. `conversation.user.committed` records the ordinal and character count. What was said
is the transcript's job, under the transcript's own separate policy.

**Policy is evaluated per event, at the boundary.** Never by inspecting the current member once
the Call is over. That is what makes A(on) → B(off) → C(on) produce a timeline with a real hole
rather than an all-or-nothing artifact decided by whoever spoke last.

**`handoff.completed` is emitted after the transfer, under the ARRIVING member's policy.** A
private member decides whether its own arrival is disclosed; a permissive predecessor cannot
announce it. The predecessor's own `handoff.started` remains, because calling the handoff tool
is the predecessor's action under its own policy.

**Logical identity comes from the runtime operation.** A model tool-call id, a message commit
ordinal, a handoff generation — plus a phase. Never the payload: two byte-identical `ping` calls
in one turn are two events, and deduplicating on payload would silently drop the second.

**Append position is the ordering authority, not the clock.** The sequence is assigned
synchronously before any `await`, so concurrent appends cannot interleave into the wrong order.
Two asynchronous operations can finish in the same millisecond; a clock correction can reorder
them outright.

**Errors are normalized to a closed vocabulary.** `ExtractionFailure` was already designed as a
low-cardinality metric label, so the log reuses it rather than inventing a parallel one.

---

## What the tests actually prove

Real PostgreSQL 18, the real `RuntimeSession`, real Call admission, real frozen resolution, real
Squad resolution, and the real producer. Only the four provider adapters are deterministic.

- logging ON records a structured timeline across real boundaries — session start, conversation
  commits, model request start/complete with durations, voice synthesis, session finish — in
  contiguous append order, opening with `call.runtime.started` and closing with
  `call.runtime.finished`
- logging OFF produces zero customer events
- **while the customer log is disabled, a runtime failure still lands in
  `runtime_sessions.failure_code`** — the operational/customer separation, proven against real
  infrastructure rather than asserted
- **A(Concierge, on) → B(Payments, off) → C(Confirmation, on)**: A and C produce events, B
  produces none, the timeline resumes rather than ending, and B's arrival is not disclosed
- transcript ON + logging OFF keeps messages and no events; logging ON + transcript OFF keeps
  events and no messages, and the events contain not a word of what was said
- an Assistant edited and republished mid-Call does not change what the in-flight Call records,
  in either direction
- a tool result carrying both a credential and plain customer content records only the tool name
  and the result's length
- a failing tool records `tool_reported_error`, with no provider URL, key or body
- a replayed append adds no row; two identical tool calls remain two events; a second execution
  attempt is distinct and independently ordered
- PostgreSQL refuses: an update (append-only), an event type outside the allowlist, an error
  code that could carry provider text, an outcome outside the vocabulary, an oversized payload,
  and two events claiming the same append position
- reads are organization-scoped

**Mutation results:**

| Mutation | Result |
|---|---|
| Ignore `loggingEnabled` | 6 tests fail |
| Route transcript policy into the logging gate | 6 tests fail |
| Buffer events and flush at Call end | 1 test fails (A→B→C) |
| Dedupe by payload instead of logical identity | 1 test fails |
| Persist the raw tool result | 1 test fails |
| Ignore per-member policy (entry member governs) | 1 test fails (A→B→C) |

Two findings from the mutation pass, both in the tests rather than the implementation:

**The raw-payload mutation initially passed.** The tool result in the test began with an
`Authorization:` header, and that redaction rule is greedy to the next `,` or `;` — so it
swallowed the entire rest of the string, including the customer content, and hid the leak. The
test now uses plain customer content that no redaction rule would rescue: a name, a date of
birth and a card number with no credential markers around them. Only recording the length keeps
those out.

**`normalizeLogErrorCode` was leaking.** It replaced every unsafe run with an underscore, which
turned `upstream 502 at https://psp.internal/charge?key=abcd1234` into a perfectly well-formed
code that still contained the key. Mangling is not redaction. It now rewrites only separator
punctuation and falls back for anything containing whitespace or URL syntax.

---

## What is NOT proven

- **No rendered log file, no `logUrl`, no export.** Acalys has no production object storage, and
  a synthesized `logUrl` would be a fake. Deferred to 4C.2 with 4A.2.
- **Post-crash recovery of an unwritten event is NOT POSSIBLE**, exactly as for the transcript.
  A runtime event exists only in process memory until its append commits; a worker dying in that
  window loses it. Once persisted, replay cannot duplicate it.
- **The wider prerequisite, recorded once for both primitives:** fully lossless runtime artifact
  capture across arbitrary worker death requires a durable runtime event journal. That journal
  would touch model execution, tool execution, message commits, session recovery, handoffs,
  every artifact producer and worker failover — it deserves its own runtime reliability slice
  and was deliberately not built accidentally inside 4C.
- **Provider-level tool error detail is not available.** The tool boundary returns no upstream
  status, so `tool_reported_error` is as specific as the runtime can honestly be.
- **`fullMessageHistoryEnabled` is untouched by 4C.** (4D.1 has since built the substrate that
  makes both readings possible; the flag itself is still NOT wired to the Assistant contract,
  and which member's value governs a Squad Call remains UNKNOWN. See
  `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md`.) 4C decides nothing about what "full history"
  means.

---

## Round 4 ordering

```
4A.1 recording lifecycle core                  PASS
4A.2 recording storage / live Egress           DEFERRED

4B   durable transcript primitive              PASS
4C.1 durable structured log primitive          PASS
4C.2 log export / storage / logUrl             DEFERRED

4D.1 artifact context history primitive        PASS
4D.2 artifactPlan / fullMessageHistory         OPEN -- Vapi precedence UNKNOWN
4E   combined active-member artifact transitions OPEN
4F   artifact contract / finalization sweep    OPEN

Overall Round 4                                OPEN
Overall Squads                                 OPEN
```

## Note for 4D

`session.history()` still represents only the current context-engineered view — it is replaced
wholesale at every handoff. Acalys therefore has no full canonical conversation journal across
transfers, ephemeral or durable. `fullMessageHistoryEnabled` cannot be implemented by
retrofitting another array onto the session; 4D should audit whether it requires the runtime
event-journal prerequisite first.
