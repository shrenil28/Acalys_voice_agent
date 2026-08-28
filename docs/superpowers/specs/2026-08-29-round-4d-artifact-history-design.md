# Round 4D — artifact message-history design (`fullMessageHistoryEnabled`)

Status: **4D.1 architecture FROZEN** — ready for implementation planning, no further architecture iteration unless implementation surfaces a concrete contradiction. 4D.2 has one item explicitly OPEN (see "Open decision" below).
Scope: 4D.1 (canonical substrate audit + durable context-selection primitives) and 4D.2 (final-context/full-history read semantics). Continues from `063298f`.

Implementation split:

```
4D.1  schema + migration
      RuntimeContextMessage identity envelope
      handoffGeneration capture
      prepared/completed structural persistence
      execution fencing
      exact snapshot membership
      integrity checker
      final-context/full-history selectors
      PostgreSQL adversarial + mutation coverage

4D.2  research/resolve current Vapi fullMessageHistoryEnabled effective-policy precedence
      wire the resolver
      parity tests
      only then claim Vapi parity complete
```

## Why

Vapi's Squad docs establish that by default only the *final context* (post-handoff-engineered) is used for a Call's artifact/analysis, and `artifactPlan.fullMessageHistoryEnabled=true` instead preserves the complete cross-Assistant message history. Acalys has no implementation of either mode yet. A round-4D.0 audit (this session, prior to this doc) determined:

- No new durable message-content table is needed. `callArtifactMessages` (built in 9eef3e4) is already an append-only substrate ordered across a whole Call, independent of every `contextEngineeringPlan` transform, fail-closed gated per member at commit time. It already satisfies "full history."
- `executionAttempt` must never be used to define artifact/conversational membership. `runtime_sessions_call_uidx` is a hard unique constraint (`calls.id` ↔ `runtimeSessions`, 1:1); a Call that reached `state:"failed"` with `executionAttempt > 0`, or `state:"ended"`, can never be reprovisioned (`runtime-provisioning.service.ts:162,194`). `calls.id` is therefore already the logical-Call/artifact boundary by construction — a redial is unconditionally a new `calls.id`, so cross-Call bleed is structurally impossible for anything keyed by `callId`. There is also no working code path today that transparently replaces a dead worker on a still-active Call (`claim()`'s stale-lease re-claim branch exists but nothing triggers it, and `RuntimeSession` is always constructed with empty in-memory context on any new attempt — so even if triggered, model context wouldn't actually carry over). Building artifact-layer support for transparent mid-call failover would be speculative work on top of a runtime capability that doesn't exist; not attempted here.
- What's actually missing is durable capture of what the **final context** looked like — nothing today persists the context-engineered view past the life of the in-memory `RuntimeSession`, and reconstructing it after the fact by naively replaying `contextEngineeringPlan` transforms over the (privacy-filtered) durable rows produces a **different** message set than the live model actually used whenever a mode like `last-n` would otherwise need to "reach further back" to make up for a suppressed message. That is not what "final context" means and must not happen (see "No backfill" below).

## Non-goals

- No new table for message *content*. `callArtifactMessages` remains the only place conversational content is durably stored.
- No public `artifact.messages`/`messagesOpenAIFormatted`/`artifact.transcript` DTO. Round 4F.
- No post-call analysis execution. The read-side selector this design introduces is reusable by a future analysis stage, but that stage stays `NOT_IMPLEMENTED`.
- No storage/Egress/log-export work (4A.2, 4C.2 stay deferred).
- No generic runtime event journal (model requests, provider ops, Tool lifecycle, crash recovery). That remains a separate, larger, not-yet-justified slice — see `docs/LOGGING_PRIMITIVE_LEDGER.md`'s note for 4D and `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md:170-175`.
- No transparent mid-call worker-failover feature. See finding above; a prerequisite for that (runtime context-resumption on reclaim) is out of scope here.
- No resolution of the Squad-member precedence question for `fullMessageHistoryEnabled` — see "Open decision."

## Evidence table

| Decision | Status |
|---|---|
| `fullMessageHistoryEnabled=false` → artifact/analysis uses final context | VERIFIED (Vapi docs) |
| `fullMessageHistoryEnabled=true` → complete history across handoffs | VERIFIED (Vapi docs) |
| recording/logging/transcript independently pause/resume per active Squad member | VERIFIED (Vapi docs) |
| `session.history()` is not full Call history in Acalys | ACALYS FACT (code) |
| `calls.id` is the logical-Call/artifact boundary; redial is always a new `calls.id` | ACALYS FACT (code, `runtime_sessions_call_uidx` + reprovision guards) |
| No working transparent mid-call worker failover exists today | ACALYS FACT (code, see Why) |
| Artifact selection by latest/final `executionAttempt` | REJECTED — wrong abstraction, superseded mid-session |
| Replaying `lastN` (or any mode) over privacy-filtered durable rows to recompute final context | REJECTED — silently changes membership (backfill), see "No backfill" |
| `callArtifactMessages` is sufficient as the canonical capture-allowed substrate; no new content table | ACALYS DECISION (this audit) |
| Exact runtime context membership captured at handoff time, availability-filtered, no backfill | ACALYS DESIGN implementing verified final-context semantics |
| Fail-closed durable capture (suppressed content never stored, even hidden) | ACALYS_POLICY (user decision, prior round) |
| Exact collision: suppressed member's content vs. a later member's `fullMessageHistoryEnabled=true` | ACALYS_POLICY until a Vapi probe — Acalys never resurrects it, by construction (no row exists to resurrect) |
| `fullMessageHistoryEnabled` effective-policy location/precedence across Squad members | **UNKNOWN / VERIFY BEFORE 4D.2** — 4D.1's structural substrate does not depend on it, see below |
| `historyMode: "summary"` is a real Vapi `contextEngineeringPlan` mode | **REJECTED / NOT VERIFIED** — current Vapi Handoff docs list exactly five modes (`all`, `lastNMessages`, `userAndAssistantMessages`, `previousAssistantMessages`, `none`); `summary` is not among them, confirmed by direct fetch this session. Acalys's own `historyMode: "summary"` may be a stale/non-parity surface, not a documented capability with an implementation gap |
| `historyMode: "summary"` behaves as `"none"` in Acalys today (whatever its parity status) | ACALYS FACT (code) — `summaryRequired` has zero consumers anywhere in the backend |
| Tool/system-message inclusion in public artifact renderings | UNKNOWN — deferred to 4F |
| Spoken-vs-generated Assistant message timing (commit-after-generation vs. commit-after-audio-delivered) | UNKNOWN — ledgered, not solved here (see "Deferred correctness gap") |

## Open decision — `fullMessageHistoryEnabled` precedence (VERIFY BEFORE IMPLEMENTATION)

Checked this session: Vapi's Squad docs confirm `membersOverrides` and `members[n].assistantOverrides` exist as a general Squad config-override mechanism (`assistantOverrides` applied first, `membersOverrides` applied as a global override on top), but nothing in currently-fetched material states whether `artifactPlan.fullMessageHistoryEnabled` is meaningfully set per-member with a defined precedence, or is effectively a single Call-wide artifact setting. Not resolved by this session's research; do not guess it into the implementation.

**Do not block 4D.1 on this; 4D.2's behavioral activation is a different story.** The structural substrate below (`callArtifactMessages` + per-handoff snapshots, the `handoffGeneration` stamp, the transactional boundary/snapshot write) is correct and buildable regardless of *which* member's setting wins — 4D.1 can proceed with this genuinely `UNKNOWN`. But 4D.2 — actually wiring `fullMessageHistoryEnabled` to pick the full-history vs. final-context formula for a real Call — must **not** be declared parity-complete while the precedence is unresolved. Implement the resolver as a single named seam (`resolveFullMessageHistoryEffective(admittedSquadPolicy, ...): boolean`) so the precedence rule is swappable in one place once verified, and ledger it `UNKNOWN` rather than shipping an assumed "final member wins" or "any member wins" rule as if verified. If 4D.2 must ship before this resolves, ship it with the resolver explicitly marked `ACALYS_POLICY` (state which rule it defaults to and why) rather than silently presenting a guess as matched Vapi behavior.

## Architecture

```
callArtifactMessages                      -- unchanged content substrate, PASS from 4B
    + new column: handoffGeneration        -- see "Boundary definition"

RuntimeContextMessage                       -- new internal envelope
    { logicalMessageId, message: RuntimeConversationMessage }
    RuntimeSession / projectContext() operate on this
    model adapter unwraps to RuntimeConversationMessage only

call_handoff_boundaries                     -- new, structural provenance (no content)
call_artifact_context_snapshots             -- new, one per handoff boundary (prepared or completed —
                                             --   written atomically WITH the boundary; only authoritative
                                             --   when its boundary's state is 'completed')
call_artifact_context_snapshot_messages     -- new, ordered refs into callArtifactMessages only

fullMessageHistoryEnabled = true
    → SELECT * FROM callArtifactMessages WHERE callId = X
      ORDER BY executionAttempt, sequence

fullMessageHistoryEnabled = false
    → last snapshot's referenced rows (availability-filtered at write time, no backfill)
      UNION
      callArtifactMessages WHERE callId = X
        AND handoffGeneration = LAST SNAPSHOT'S handoffGeneration   -- NOT the last durable row's
    → if no handoff ever completed: all of callArtifactMessages for callId (no boundary row at all)
    → if the integrity check fails (a `prepared` boundary, a numbering gap, or generation overrun): FAIL CLOSED, never silently fall back
```

## `RuntimeContextMessage` envelope

`RuntimeConversationMessage` (in `runtime-adapters.ts`) stays exactly as-is — it is the provider-facing wire type (flows into `RuntimeModelRequest.messages`) and must never carry an Acalys-internal identity toward an LLM provider.

New internal type, used only inside the session/context-projection boundary:

```ts
export type RuntimeContextMessage = {
  logicalMessageId: string; // stable identity, assigned at commitMessage()
  message: RuntimeConversationMessage;
};
```

`RuntimeSession` holds `RuntimeContextMessage[]` internally; `projectContext()` in `runtime-context-plan.ts` is retyped to filter/slice `RuntimeContextMessage[]` (its existing `switch` on `historyMode` needs no logic change — `spokenOnly`, the `last-n` slice, and the `previous-assistant` prefix slice all operate identically on the envelope array). Only the call site that builds a `RuntimeModelRequest` unwraps to `.message` before handing it to a model adapter. One array, one ordering — no parallel `messages[]`/`ids[]` to drift.

`logicalMessageId` is derived the same way `deriveArtifactMessageId` already is (`transcript-identity.ts`) — deterministic from `(orgId, callId, executionAttempt, ordinal)` — so it is stable, collision-free, and directly joinable against `callArtifactMessages.id` without a lookup.

## Boundary definition — precise, not "roughly when handoff happened"

Traced the exact commit order around a handoff (`runtime-session.ts:598-825`):

1. The assistant's tool-call-bearing message commits (generation *G*).
2. `planHandoff()` runs `projectContext()` synchronously against `this.messages` **at this exact point** — this is the true source-history input, generation *G*.
3. If the outgoing member has a spoken hand-off line (`outcome.startMessage`), it is **spoken but never committed** — `performHandoff` calls `respond(text, false, controller)`, and that second argument is `record`. The caller hears it; no durable row and no history entry exist for it.

   **Correction, 2026-08-28 (Task 5 execution).** An earlier draft of this table asserted that this farewell *was* committed under generation *G*, and used that to argue a sequence cutoff could not classify a handoff. That premise was wrong — verified empirically during Task 5: a configured `request-start` line was spoken and produced no row. The design conclusion is unchanged, but for the honest reasons below rather than the farewell, and anyone re-deriving this must not rely on the retracted claim.
4. `applyTransfer()` swaps `this.activeMemberName`/policy fields, replaces the live context array with the step-2 projection, and increments `this.handoffState.handoffsSoFar` to *G+1* — synchronously, no `await` in between, so no commit can land with a stale generation.
5. The handoff tool's *result* message and the destination's greeting/`completeMessage` commit **after** this — generation *G+1*, correctly attributed to the arriving member (matches the existing intentional design where `handoff.completed` is logged under the arriving member's policy for the same privacy reason).

A single scalar "boundary sequence" is not the right mechanism, for two reasons that survive the correction above:

1. **The carried prefix is not a contiguous run.** `user-assistant` filters by *role*, and `previous-assistant` slices at the handover index — neither produces "everything with sequence ≤ cutoff". So a cutoff cannot express snapshot membership at all; that is why membership is stored as explicit ordered references (see "Schema"), not as a boundary number.
2. **The stamp is explicit where a cutoff is derived.** With the farewell not committed, a cutoff would in fact classify today's *suffix* correctly — so this is a robustness argument, not a correctness one, and is stated as such. One model turn already commits its assistant tool-call message under the outgoing member and its tool *result* under the arriving one (`runtime-session.ts:598` then `:608`, on opposite sides of `applyTransfer`), i.e. adjacent ordinals in different generations. A stamp read at commit time attributes those by construction. A cutoff re-derives the same answer, and would need re-deriving again the moment anything else begins committing inside the transfer window — for instance if the farewell were ever made recordable, which is a live possibility precisely because it is spoken today.

**Resolution: add `handoffGeneration integer not null default 0` to `callArtifactMessages`**, stamped at commit time from `this.handoffState.handoffsSoFar` (same pattern as the existing `memberName`/`assistantVersionId` capture-time provenance). This makes every one of the cases you listed fall out correctly with no special-casing:

| Message | Committed | Generation stamped |
|---|---|---|
| handoff Tool call | before `planHandoff()` | *G* (outgoing) |
| outgoing member's spoken hand-off line | spoken only, `record: false` | **never committed — no row, no history entry** |
| handoff Tool result | after `applyTransfer()` | *G+1* (arriving) |
| destination `completeMessage`/greeting | after `applyTransfer()` | *G+1* (arriving) |
| rejected/unsupported/limit-reached handoff (no transfer) | — | unchanged, no generation bump |
| repeated member (A→B→A) | — | A's second visit gets a strictly later generation than its first — never merged, per the "original temporal order governs" requirement |

`call_handoff_boundaries.outgoing_generation_last_commit_ordinal` (renamed twice — first from `boundary_message_sequence`, then from `outgoing_generation_last_sequence`; both earlier names invited exactly the misuse this design exists to prevent, and the second was also factually wrong) remains **human-readable provenance only**: the session's *commit ordinal* at the moment the handoff was prepared. (An earlier draft added "includes the farewell line"; that was retracted with the step-3 correction — the farewell is never committed, so it is in no ordinal.) Deliberately not a durable row's `sequence`: the commit ordinal advances for every committed message while only capture-permitted ones become rows, so the two diverge exactly when a member's capture is suppressed. It is never read by the selector.

**Bug caught in review, fixed here:** the final-context suffix must be selected by `handoffGeneration = the LAST SNAPSHOT's handoffGeneration`, never by "whatever generation the last durable row happens to carry." Those differ whenever the arriving (final) member's own conversation is entirely capture-suppressed — its generation then has **zero** durable rows, so "last durable row" would resolve to the *previous* generation and incorrectly pull that whole earlier segment into what's supposed to be the new member's final context. Concretely:

```
Generation 0: M1, M2, handoff-tool-call, farewell F   (F is generation 0's last durable row)
  → handoff succeeds → snapshot for generation 1, membership = [M2]
Generation 1: Payments member, everything capture-suppressed → zero durable rows

WRONG:   suffix = generation of last durable row = 0  → pulls in M1, handoff-call, F
CORRECT: suffix = generation of the last SNAPSHOT = 1 → empty (nothing captured in gen 1)
final context = [M2] + [] = [M2]
```

The snapshot's own `handoffGeneration` column is authoritative for "which generation was entered"; durable-row presence must never be used to infer that. `executionAttempt` is deliberately absent from this filter — per the Why section's finding, a callId can never have a second execution attempt that itself contains any handoff-bearing conversation (an attempt that reached "active" and later failed is permanently terminal; only a pre-media, conversation-free attempt can ever be a "second" one), so `handoffGeneration` alone is already unambiguous per `callId` today. `executionAttempt` stays on the row for deterministic chronological ordering and identity, never for selecting membership.

## Schema

```
-- new column on the existing table
ALTER TABLE call_artifact_messages ADD COLUMN handoff_generation integer NOT NULL DEFAULT 0;
CREATE INDEX call_artifact_messages_generation_idx
  ON call_artifact_messages (call_id, execution_attempt, handoff_generation, sequence);
```

```
call_handoff_boundaries          -- durable structural handoff INTENTS/RESULTS, no conversation content,
                                  -- not gated by loggingEnabled/transcriptPlan. NOT "one per completed
                                  -- handoff" -- a row can persist in `prepared` state. Only `completed` is
                                  -- authoritative evidence that the runtime transition actually linearized.
  id                              -- deterministic: derived from (orgId, callId, handoffNumber)
  org_id
  call_id
  state                           -- 'prepared' | 'completed' -- see "Transactional semantics" below
  handoff_number                  -- this.handoffState.handoffsSoFar AFTER increment; matches the generation entered
  from_member_name
  to_member_name
  context_plan_type               -- historyMode: full|none|last-n|user-assistant|previous-assistant|summary
  context_plan_safe_parameters     jsonb  -- lastMessageCount, variableMode, includePreviousSystemPrompt only; never content
  outgoing_generation_last_commit_ordinal integer  -- provenance only; the session's COMMIT ORDINAL at prepare time,
                                              -- NOT a durable row's sequence (they diverge under suppressed capture)
                                              -- (includes the outgoing farewell line — see "Boundary definition").
                                              -- Renamed from an earlier draft's boundary_message_sequence, which
                                              -- read as if it were the context-projection cutoff. It never was and
                                              -- is never read by the selector; handoffGeneration is the selector.
  boundary_execution_attempt       integer
  created_at

  UNIQUE (call_id, handoff_number)

call_artifact_context_snapshots
  id                               -- deterministic: derived from (orgId, callId, handoffNumber)
  org_id
  call_id
  handoff_boundary_id              references call_handoff_boundaries(id)
  handoff_generation                integer  -- the generation this snapshot's membership feeds INTO (G+1)
  created_at

  UNIQUE (call_id, handoff_generation)

call_artifact_context_snapshot_messages
  snapshot_id                       references call_artifact_context_snapshots(id)
  artifact_message_id               references call_artifact_messages(id)   -- real FK; unrepresentable privacy refs by construction
  ordinal                           integer   -- position within the projected context, not the same as the message's own sequence

  UNIQUE (snapshot_id, ordinal)
  UNIQUE (snapshot_id, artifact_message_id)
  -- org/call consistency between snapshot and referenced message enforced at write time
  -- (same pattern as callArtifactMessages' own org/call scoping; add a CHECK/trigger pair
  -- mirroring existing invariant-enforcement conventions in this schema if a cross-table
  -- CHECK is impractical in plain PostgreSQL — a covering index + application-level
  -- transaction is the existing repo pattern elsewhere, follow it here too).
```

**Write-time rule (this is the actual privacy mechanism, not a read-time filter):** when a handoff completes, take `projectContext()`'s literal output (list of `RuntimeContextMessage`s, in order), map each to its `logicalMessageId`, and insert a `call_artifact_context_snapshot_messages` row **only** for the ones that have a corresponding row in `callArtifactMessages` (i.e., were actually capture-allowed at their own commit time). A message dropped because its originating member had capture disabled produces **no row of any kind** — not an opaque placeholder, not a tombstone. This is what makes "no backfill" true by construction: the snapshot literally cannot contain more or different messages than what the model's context actually held, minus whatever privacy legitimately removed.

**Transactional semantics — `prepared` / `completed`, and why a single transaction before `applyTransfer()` is not enough on its own.** An earlier draft of this section reasoned that writing the boundary/snapshot transaction *before* the in-memory `applyTransfer()` mutation was sufficient to prevent a crash from ever producing durable evidence of a handoff the live model didn't experience. That reasoning was wrong: a process can be killed (OOM, SIGKILL, host failure) in the gap *after* the DB transaction's `await` returns but *before* the next synchronous line runs — there is no such thing as "no `await` in between" being crash-safe. A crash there leaves the database saying "A→B happened" while runtime truth says it never did. Caught in review; fixed here with an explicit two-state boundary:

```
1. planHandoff() computes the projection; outgoing farewell already committed under generation G (as before)

2. DB transaction (non-blocking on failure -- same "a live conversation outranks
   its transcript" principle as transcript/log capture; a caller must never be
   stranded with the wrong Assistant because of an artifact-side database hiccup):
     insert call_handoff_boundaries   (state = 'prepared', handoff_number = G+1)
     insert call_artifact_context_snapshots + call_artifact_context_snapshot_messages
   -- these are fully correct and final the moment they're written; nothing about
      their CONTENT changes later, only the boundary's `state` column does.

3. applyTransfer() runs regardless of step 2's outcome (generation bumps to G+1,
   live context swaps) -- unchanged from today, and never blocked by step 2.

4. best-effort UPDATE call_handoff_boundaries SET state = 'completed' WHERE id = ...
   -- fenced to the CURRENT live execution authority (reuse RuntimeExecutionAuthority /
      validateExecutionAuthority from runtime-execution-fence.ts, the same primitive
      already used to keep a stale worker from acting on a Call it no longer owns).
      Retriable inline, within this same execution's lifetime, if the update fails
      transiently; not blocking, not required for the call to continue.

5. subsequent commitMessage() calls (tool result, greeting, ...) stamp generation
   G+1 as normal, independent of whether step 4 ever succeeds.
```

Only `state = 'completed'` is authoritative evidence that the runtime transition actually linearized. This distinguishes three real failure cases instead of conflating them:

- **Case A — dies between step 2's commit and step 3.** Boundary is stuck `prepared`; `applyTransfer()` never ran; runtime truth is "handoff never happened." Detectable: the boundary row exists but is `prepared`.
- **Case B — step 2 itself fails, step 3/4/5 proceed anyway.** No boundary row at all for that `handoff_number`, but `callArtifactMessages` rows exist under that generation (unless privacy-suppressed — see Case C). Detectable via the integrity check below.
- **Case C — step 2 fails, and every message in that generation is independently privacy-suppressed.** No boundary, no snapshot, no content rows anywhere. Genuinely no durable trace either way exists. **This is the honest, accepted blind spot** — the same class of limitation already ledgered in `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md:170-175` ("post-crash recovery of an uncaptured message is NOT_POSSIBLE"), not new here, and not closeable without the durable runtime event journal this spec's Non-goals explicitly declines to build.

**No promotion authority beyond the owning execution — caught in review, closed here.** Durable state alone cannot distinguish Case A (`applyTransfer()` never ran) from "`applyTransfer()` ran, only step 4's marker write failed" — both leave the row `prepared`, and a `prepared` row's deterministic ID being retry-safe (idempotent) is not the same thing as any process being *authorized* to complete it. A later reconciler that promotes a `prepared` row on ID alone — including one that tries to be clever by checking whether generation `G+1` content exists first — would risk turning a handoff that never happened into one the artifact claims did, and per Case C, content presence isn't even a reliable signal (privacy suppression can make a real transfer look content-empty). So, for 4D, the rule is deliberately conservative and simple: **`prepared → completed` may only ever be attempted by the same live execution that created the `prepared` row, immediately after `applyTransfer()` returns, fenced by that execution's own `RuntimeExecutionAuthority`.** If that execution ends — crash or otherwise — without completing the marker, the row stays `prepared` **permanently**; nothing in 4D's scope ever promotes it later, regardless of what content does or doesn't exist under that generation. The artifact selector treats a surviving `prepared` row as degraded, full stop. A real reconciliation mechanism (one with an actual authoritative source for "did the transition really happen") is future scope for a durable runtime-transition subsystem, not something to improvise here by trusting a deterministic ID.

**Read-side integrity check (must catch both Case A and Case B, not just the simple endpoint comparison):**

```
completed := SORT(handoff_number FROM call_handoff_boundaries
                   WHERE call_id = X AND state = 'completed')

contiguous  := completed == [1, 2, ..., length(completed)]   -- no gaps, no duplicates, starts at 1
                                                                (or completed == [] when no handoff ever occurred)
noPrepared  := no row exists with state = 'prepared' for this callId
paired      := every completed boundary has exactly one snapshot, whose handoff_generation
               equals that boundary's handoff_number
noOverrun   := MAX(handoff_generation FROM callArtifactMessages WHERE call_id = X)
                 <= MAX(completed) OR (completed == [] AND that MAX is 0)

valid := contiguous AND noPrepared AND paired AND noOverrun
```

`paired` cannot drift on its own — boundary and snapshot are written in one transaction — but it is checked rather than assumed, because without it a deleted or corrupted snapshot makes the selector find nothing and take the *no-handoff* branch, silently returning full history for a Call that demonstrably had handoffs. That is precisely the failure direction this design exists to prevent (mutation #16), so it is verified explicitly.

A plain `MAX(handoff_generation) <= MAX(handoff_number)` comparison alone is **not sufficient** — it passes even when an *earlier* handoff's boundary write failed entirely (no row, not even `prepared`) as long as a *later* one's succeeded, since both MAXes still line up. The `contiguous` check is what actually catches that gap. `noPrepared` catches Case A even when the numbers would otherwise look fine (a `prepared` row consumes its `handoff_number`, so it wouldn't create a numeric gap by itself). If `valid` is false: **fail closed** — surface an error or an explicitly degraded status, never silently reinterpret it as "no handoff happened" and fall back to full history (the wrong failure direction — it would silently turn a requested `fullMessageHistoryEnabled=false` into full history).

## No backfill — the property this whole design exists to preserve

```
Live history:              M1 M2 M3 M4 M5
contextEngineeringPlan:    lastNMessages(3)
Actual projected context:  M3 M4 M5
M4 not capture-allowed at commit time.

Correct final-context artifact:    M3 M5
WRONG (replay over durable rows):  M2 M3 M5   -- M2 was never in the model's context; must not appear
```

Mutation-pinned (see below): recomputing `historyMode` transforms against `callArtifactMessages` instead of reading the snapshot must fail a test.

## `historyMode: "summary"` — not a documented Vapi mode; Acalys behavior is a no-op, verified not assumed

Checked before freezing the FK-only snapshot model, since a *generated* summary message (rather than a selection/filter over existing committed messages) would have no `callArtifactMessages` row to reference and would break the "references only, never copies" rule. Two separate things were verified, and they point in the same direction from different angles:

**Current Vapi parity check (direct fetch, this session):** `docs.vapi.ai/squads/handoff` documents exactly five `contextEngineeringPlan` modes — `all`, `lastNMessages`, `userAndAssistantMessages`, `previousAssistantMessages`, `none`. No `summary` mode exists in current official Vapi documentation. Acalys's `HistoryMode` type (`runtime-context-plan.ts:11`) includes a sixth value, `"summary"`, that Vapi does not currently document at all. This is not confirmed as a stale/removed Vapi feature versus an Acalys-only addition that never had a Vapi counterpart — either way, it is **not a verified parity surface**, and per the standing rule (match current Vapi, redesign Acalys where needed, never freeze a guess), 4D must not treat it as one.

**Current Acalys runtime check (code trace):** independent of the parity question, `projectContext()` (`runtime-context-plan.ts:71-73`) returns `carried = []` for `historyMode: "summary"` and sets `summaryRequired: true` in the returned `ContextProjection`, but `summaryRequired` has **zero consumers anywhere in the backend** (`grep -rn "summaryRequired" backend/src` matches only its own declaration and assignment). `summaryPrompt` is validated at the config layer (`squad.schemas.ts:454`, required when `historyMode === "summary"`) but never read by the runtime. So regardless of the parity question, selecting it today produces a destination with an empty carried context — behaviorally identical to `"none"`, silently, with no summary ever generated.

**Consequence for this design:** the FK-only snapshot model is **not** threatened either way — `carried = []` is exactly as representable as `"none"`'s empty membership (zero snapshot-message rows, legal per the transactional semantics above), regardless of whether `"summary"` turns out to be a real future capability or gets removed. **Consequence beyond this design, out of scope for 4D but must not be silently left unstated:** before anyone builds real summary-generation behavior for this mode, first verify against current Vapi's actual API/OpenAPI schema (not just the narrative Handoff doc) whether `summary` exists there under a different surface; if it genuinely doesn't exist in Vapi, this is an Acalys-only, non-parity `historyMode` value and the right move is planning its deprecation/removal, not building synthetic-summary infrastructure to make it "work." If it does exist elsewhere in Vapi's schema, that's its own parity research + implementation slice (including the unresolved question of whether a generated summary is itself an artifact-capturable message and under whose privacy policy — not improvised here). Ledger this exact finding (not just "gap exists") in `docs/SQUAD_PARITY_LEDGER.md` or equivalent as part of DoD; do not attempt to resolve it in 4D.

## Single-Assistant (no Squad) Call

No handoff ever completes → `handoffsSoFar` stays 0 for every message → no row in `call_handoff_boundaries` at all (not even `prepared`) → the integrity check trivially passes (`completed == []`, no `prepared` row, `MAX(handoff_generation) = 0`) → the selector takes branch 2b directly (not 2a): all of `callArtifactMessages` for the `callId`. Final context and full history are therefore identical for this case, correctly, without a special code path — exercised explicitly by a test, not just asserted. (Note this is *not* "branch 2a with an empty-membership snapshot resolving to generation 0" — no boundary or snapshot row exists in this case at all, which is exactly what distinguishes "genuinely no handoff" from the fail-closed degraded states in the transactional-semantics section above.)

## Full history (`fullMessageHistoryEnabled = true`)

```sql
SELECT * FROM call_artifact_messages
WHERE org_id = :orgId AND call_id = :callId
ORDER BY execution_attempt ASC, sequence ASC
```

No membership filtering, no generation filtering, no attempt filtering beyond the natural chronological ordering `readMessages()` already implements. This query already exists (`TranscriptCaptureService.readMessages`); 4D.1 only needs to confirm it is the artifact-history selector's `true` branch, formally, not build anything new for it.

## Final context (`fullMessageHistoryEnabled = false`)

```sql
-- 0. integrity check FIRST (see "Transactional semantics" above) -- run before anything else:
--    completed handoff_numbers must be contiguous from 1 with no gaps, no `prepared` row may
--    exist for this callId, and MAX(handoff_generation) in callArtifactMessages must not exceed
--    MAX(completed handoff_number). If this fails: FAIL CLOSED, stop here, never fall back to
--    full history.

-- 1. last COMPLETED handoff for this Call, if any (state = 'completed' only -- a 'prepared'
--    row would already have failed the integrity check above and never reach this point)
boundary := SELECT * FROM call_handoff_boundaries
            WHERE call_id = :callId AND state = 'completed'
            ORDER BY handoff_number DESC LIMIT 1;

-- 1a. if no completed boundary row: genuinely no handoff ever completed -- fall through to 2b below.

-- 1b. if a completed boundary row exists, its snapshot MUST also exist (same-transaction invariant
--     from step 2 of the write flow -- the snapshot is written atomically WITH the boundary, before
--     the boundary's state ever becomes 'completed', so a completed boundary without its snapshot
--     would itself be a schema-level impossibility, not just an application-level check).
last_snapshot := SELECT * FROM call_artifact_context_snapshots
                  WHERE call_id = :callId AND handoff_boundary_id = :boundary.id;

-- 2a. if last_snapshot exists (the normal completed-handoff case):
SELECT cam.* FROM call_artifact_context_snapshot_messages sm
  JOIN call_artifact_messages cam ON cam.id = sm.artifact_message_id
  WHERE sm.snapshot_id = :last_snapshot.id
  ORDER BY sm.ordinal ASC
UNION ALL
SELECT * FROM call_artifact_messages
  WHERE call_id = :callId
    AND handoff_generation = :last_snapshot.handoff_generation   -- the SNAPSHOT's generation, never
                                                                   -- inferred from the last durable row:
                                                                   -- a fully-suppressed final member has
                                                                   -- ZERO durable rows in its own generation,
                                                                   -- and "last durable row" would then wrongly
                                                                   -- resolve to the PREVIOUS generation.
  ORDER BY sequence ASC

-- 2b. if no boundary/snapshot exists at all (no handoff ever completed):
SELECT * FROM call_artifact_messages WHERE call_id = :callId ORDER BY execution_attempt, sequence
```

## Mutation-test suite (all MUST FAIL against the correct implementation)

```
1.  projectContext() recomputed over durable rows instead of read from the snapshot
2.  older messages backfilled to compensate for a suppressed selected message
3.  session.history() queried at Call finalization as the full/final-context source
4.  a "latest execution attempt" or "final execution attempt" filter reintroduced anywhere in selection
5.  snapshot overwritten/reset incorrectly by a later handoff (each handoff's snapshot must survive)
6.  fullMessageHistoryEnabled=true uses final-context snapshot membership instead of all callArtifactMessages
7.  loggingEnabled=false suppresses a call_handoff_boundaries row
8.  snapshot stores copied message content instead of a real FK reference to callArtifactMessages
9.  an internal identity (logicalMessageId / commitOrdinal) reaches the model adapter's RuntimeConversationMessage / provider payload
10. final-context suffix computed from the wrong side of the boundary (off-by-one across the farewell-line case above)
11. a message committed after the last handoff is omitted from final context
12. a message committed before the last handoff, but not selected by that handoff's projectContext(), is included merely because its sequence is less than the boundary
13. deduplication by message text instead of logical identity
14. two messages under the same member name (A→B→A) merged into one generation
15. the final member's generation has zero captured rows (fully suppressed); selector falls back to the last durable row's (i.e., the previous) generation instead of the snapshot's generation
16. a durable `call_handoff_boundaries` row exists but its `call_artifact_context_snapshots` row is missing; selector treats this as "no handoff" and returns full history instead of failing closed
17. `MAX(handoff_generation)` in `callArtifactMessages` exceeds `MAX(handoff_number)` among *completed* boundaries for a `callId`, and the selector does not detect it / falls back to full history instead of failing closed
18. the DB boundary/snapshot transaction commits, the process dies before `applyTransfer()` runs, and the selector treats the surviving `prepared` boundary as if it were `completed`
19. handoff #1's structural write fails entirely (no row, not even `prepared`), handoff #2's structural write succeeds (`completed`, `handoff_number = 2`) with captured content in both generations, `MAX(handoff_generation) == MAX(completed handoff_number)` so the simple endpoint check alone would pass, and the contiguity check fails to notice handoff #1 is missing
20. `applyTransfer()` succeeds (generation genuinely advances, destination messages get committed) but the `prepared → completed` marker write never lands, and the selector returns a normal final-context result instead of failing closed
21. a process dies after the `prepared` write, and a later/new execution (or any reconciler) promotes that `prepared` boundary to `completed` on the strength of its deterministic ID and/or the presence of generation `G+1` content — rather than leaving it `prepared` permanently
22. `prepareHandoffArtifactStructure` / `completeHandoffArtifactStructure` accept a stale or absent `RuntimeExecutionAuthority` instead of being fenced to the owning live execution
23. a repeated `prepare` for an already-recorded handoff, carrying a different projection, merges into the existing snapshot (appending extra membership at higher ordinals) instead of being refused — deterministic ids make a retry idempotent, which is not the same as making the record immutable
24. `call_artifact_context_snapshot_messages` enforces its two parents with independent single-column foreign keys, so a snapshot from one Call can reference a message from another (each key individually valid) rather than the pair being unrepresentable
```

## Mutation coverage for existing invariants (regression, not new)

The 4B mutation suite (`docs/TRANSCRIPT_PRIMITIVE_LEDGER.md`) — ignore `transcriptPlan.enabled`, dedupe by text, derive from `session.history()` at Call end, decide capture from live Assistant instead of admitted snapshot — must remain green; this design touches `commitMessage()` (adding one stamped column) and must not regress any of them.

## Definition of done — 4D.1/4D.2

1. `handoffGeneration` column added, stamped correctly per the boundary-definition table above, migration + backward-compat default (`0`) for historical rows.
2. `RuntimeContextMessage` envelope introduced; `RuntimeConversationMessage` unchanged and never carries internal identity to a provider.
3. `call_handoff_boundaries` (with `state: prepared|completed`), `call_artifact_context_snapshots`, `call_artifact_context_snapshot_messages` created; the `prepared` transaction (boundary + snapshot + snapshot-messages, one PostgreSQL transaction, deterministic IDs) is attempted *before* `applyTransfer()`'s in-memory mutation and non-blocking on failure (handoff proceeds regardless — matches the existing transcript/log capture principle); the `prepared → completed` marker update happens after `applyTransfer()` succeeds, best-effort, never blocking; gated by capture-availability at write time (no opaque/tombstone rows), zero snapshot-message rows legal.
3a. Both structural transitions (`prepareHandoffArtifactStructure` / `completeHandoffArtifactStructure`, or equivalent naming) are fenced by the current `RuntimeExecutionAuthority` (`runtime-execution-fence.ts`), so a stale worker can neither create nor complete structural handoff truth. A `prepared` row may only be promoted by the same live execution that wrote it, immediately after its own `applyTransfer()` returned; nothing in 4D's scope ever promotes a surviving `prepared` row afterwards — not a reconciler, not a new execution, not on the basis of generation `G+1` content existing. It stays `prepared` permanently and reads as degraded.
4. Final-context selector runs the full integrity check (no `prepared` row, completed `handoff_number`s contiguous from 1, `MAX(handoff_generation) <= MAX(completed handoff_number)`) before anything else and fails closed on any violation; only ever reads `handoffGeneration` from a **completed** snapshot row, never inferred from the last durable message row.
5. Full-history and final-context selectors implemented per the SQL above, real PostgreSQL integration tests for: single Assistant, A→B, A→B→C, each `historyMode` (including `"summary"`, asserted to behave as `"none"` today — see below), a privacy-suppressed middle member, a fully-suppressed *final* member (zero rows in the last generation), A→B→A repeated member, no-handoff Call, empty Call, one-message Call, a `prepared`-only boundary, a non-contiguous completed-boundary sequence, and a completed boundary whose marker update never landed.
6. All 24 mutations above pin the design; all pass (i.e., correctly FAIL when the bad implementation is substituted) — including #15 (fallback-to-previous-generation), #16 (missing-snapshot silently treated as no-handoff), #17 (endpoint-only generation check), #18 (`prepared` treated as `completed`), #19 (contiguity gap undetected by the endpoint check), #20 (stuck-`prepared` marker not failing closed), #21 (unauthorized later promotion of a `prepared` row), and #22 (unfenced structural transitions).
7. `resolveFullMessageHistoryEffective(...)` seam exists and is the single place the (currently unresolved) precedence decision will land. 4D.1 (this structural substrate) does not depend on it and may ship with it `UNKNOWN`; 4D.2 (wiring `fullMessageHistoryEnabled` to actually select a formula for a real Call) must not be declared parity-complete while it stays `UNKNOWN` — ship 4D.2 either after it resolves, or with the resolver's default explicitly labeled `ACALYS_POLICY`, never presented as matched Vapi behavior.
8. `historyMode: "summary"` is ledgered in `docs/SQUAD_PARITY_LEDGER.md` or equivalent with the exact finding from this session — not documented as a Vapi mode in current official docs (verified by direct fetch), and behaves identically to `"none"` in Acalys today regardless — not silently left unstated, not resolved (fixed, deprecated, or removed) in 4D.
9. Analysis input-selection stays `NOT_IMPLEMENTED`, honestly — this design's selector is reusable by it later, not built for it now.
10. `docs/LOGGING_PRIMITIVE_LEDGER.md` / `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md`'s "4D OPEN" rows get a superseded/closed note pointing at this spec.

## Deferred correctness gap (ledgered, not solved here)

`commitMessage()` for an assistant turn currently commits after model generation, not confirmed-after-audio-delivery — an interrupted utterance already produces no message at all (pre-existing, per `TRANSCRIPT_PRIMITIVE_LEDGER.md:183-185`), but whether a *fully generated, only partially or never actually spoken* utterance (TTS/delivery failure after generation) is stored as if spoken is unverified. Out of scope for 4D; ledger honestly rather than claim parity.
