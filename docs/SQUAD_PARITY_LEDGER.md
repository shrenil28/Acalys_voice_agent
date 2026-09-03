# Squads — capability parity ledger

Retrieved 27 August 2026 from `docs.vapi.ai`. Companion to `VAPI_SURFACE_GAP_LEDGER.md`,
which enumerates the whole surface; this one goes deep on Squads and multi-assistant handoff.

The governing rule is unchanged: **the competitor's capability surface is the minimum floor,
its schema is not our architecture.** Capabilities are matched; structure and naming stay ours.

Every row is classified:

| Class | Meaning |
|---|---|
| **VERIFIED** | Read in current official documentation. URL and date recorded. |
| **UNVERIFIED** | Believed true but not confirmed. Must not be cited as reference behavior. |
| **ACALYS INTERNAL** | Our own decision, with no external equivalent to match. |
| **DEFERRED** | Understood, deliberately not built yet, with the blocker named. |

---

## Sources actually read

| URL | Retrieved | Used for |
|---|---|---|
| `/squads/handoff` | 27 Aug 2026 | destination families, context modes, extraction, messages, rejection plans |
| `/squads` | 27 Aug 2026 | squad shape, member forms, ordering, override layering |
| `/api-reference/squads/create.md` | 28 Aug 2026 | `POST /squad`, request and 201 response |
| `/api-reference/squads/list.md` | 28 Aug 2026 | `GET /squad`, filters and 200 response |
| `/api-reference/squads/get.md` | 28 Aug 2026 | `GET /squad/:id` and 200 response |
| `/api-reference/squads/update.md` | 28 Aug 2026 | `PATCH /squad/:id`, request and 200 response |
| `/api-reference/squads/delete.md` | 28 Aug 2026 | `DELETE /squad/:id` and deleted-resource 200 response |

The generated Markdown pages were fetched whole (approximately 40 MiB together) after the HTML
view exceeded the fetch limit. They publish success responses but no non-2xx response sections,
so official error bodies remain **UNVERIFIED**.

---

## An unresolved naming conflict

Two official pages disagree on the squad-wide override field:

- `/squads` — **`memberOverrides`**
- `/squads/handoff` — **`membersOverrides`**

Classification: **RESOLVED**. The CRUD reference consistently uses **`membersOverrides`**.

Handling: **accept both spellings on input, emit `membersOverrides`.** An alias costs
almost nothing; guessing wrong costs every integration that used the other spelling. This is
recorded rather than silently picked. Sending both at once is rejected as ambiguous.

---

## Public `/squad` REST contract

Retrieved 28 August 2026 from the five official Markdown API-reference pages above.

### Routes and transport

| Contract item | Classification | Acalys |
|---|---|---|
| Bearer `Authorization` header | VERIFIED, required on all routes | Built with scoped API keys |
| `POST /squad` | VERIFIED; body JSON; returns resource with **201** | Built |
| `GET /squad` | VERIFIED; returns array with **200** | Built |
| `GET /squad/:id` | VERIFIED; required string `id`; returns resource with **200** | Built |
| `PATCH /squad/:id` | VERIFIED; required string `id`; `members` required; returns resource with **200** | Built atomically |
| `DELETE /squad/:id` | VERIFIED; required string `id`; returns deleted resource with **200** | Built |
| Public Squad versions, drafts, publish, restore | ABSENT from the verified contract | Not invented; immutable Call resolution stays internal |
| Non-2xx status codes and error bodies | UNVERIFIED; the official pages contain no error response sections | Acalys standard API errors, not claimed as reference parity |

### List query

Every published query field is implemented; unlisted query fields are rejected.

| Field | Verified type/semantics |
|---|---|
| `idAny` | optional list of strings; include matching ids only |
| `limit` | optional number, 0–1000, default 100 |
| `createdAtGt`, `createdAtLt`, `createdAtGe`, `createdAtLe` | optional date-times with the named strict/inclusive comparison |
| `updatedAtGt`, `updatedAtLt`, `updatedAtGe`, `updatedAtLe` | optional date-times with the named strict/inclusive comparison |

No cursor, ordering, pagination headers or total-count contract is published for this route.

### Resource and write fields

| Location | Field | Reference status | Acalys status |
|---|---|---|---|
| request/response | `members` | VERIFIED, required; first member starts | Built for saved-Assistant members; ordering retained |
| request/response | `name` | VERIFIED, optional | Built; generated when omitted on create, retained when omitted on patch |
| request/response | `membersOverrides` | VERIFIED, optional; applied after member override | Built; canonical response spelling |
| request alias | `memberOverrides` | VERIFIED only on overview page | Accepted on input only |
| response | `id`, `orgId`, `createdAt`, `updatedAt` | VERIFIED, required | Built |
| member | `assistantId` | VERIFIED, optional/nullable alternative to inline `assistant` | Built and required by the lossless write subset |
| member | `assistant` | VERIFIED inline Assistant object | Read projection only; write DEFERRED because the external Assistant union is not losslessly accepted by Acalys |
| member | `assistantOverrides` | VERIFIED, optional | Built |
| member | `assistantVersion` | VERIFIED, optional/nullable saved-Assistant version pin | DEFERRED; storage does not yet persist a per-member public version pin |
| member | `assistantDestinations` | VERIFIED list/single union of legacy transfer and handoff destinations | Member-target identity read projection only; other reads and all writes DEFERRED until every variant maps without semantic loss |

The nested inline-Assistant and override schemas are the same provider-specific Assistant
configuration families published by the Assistant API. Their directly published override fields
are: `transcriber`, `model`, `voice`, `firstMessage`, `firstMessageInterruptionsEnabled`,
`firstMessageMode`, `voicemailDetection`, `clientMessages`, `serverMessages`,
`maxDurationSeconds`, `backgroundSound`, `modelOutputInMessagesEnabled`,
`transportConfigurations`, `observabilityPlan`, `credentials`, `hooks`, `tools:append`,
`variableValues`, `name`, `voicemailMessage`, `endCallMessage`, `endCallPhrases`,
`compliancePlan`, `metadata`, `backgroundSpeechDenoisingPlan`, `analysisPlan`, `artifactPlan`,
`startSpeakingPlan`, `stopSpeakingPlan`, `monitorPlan`, `credentialIds`, `server`, and
`keypadInputPlan`. They are VERIFIED as reference fields; Round 1 deliberately applies only
`tools:append`, and this CRUD adapter stores overrides without claiming runtime behavior for the
others.

`assistantDestinations` publishes two variants. Transfer destinations expose `type`, required
`assistantName`, optional `message`, `transferMode`, `name`, and `description`. Handoff
destinations expose `type`, `contextEngineeringPlan`, `assistantName`, `assistantId`, `assistant`,
`variableExtractionPlan`, `assistantOverrides`, and `description`. The reference's generated
schema is internally inconsistent in places (for example the prose describes more transfer
modes than its emitted enum); those inconsistencies are recorded as **UNVERIFIED semantics** and
are not guessed into the write adapter.

---

## Round 3 adversarial sweep

Implemented 28 August 2026. The sweep covered every requested boundary and fixed the defects it
found. PostgreSQL probes live in the integration suite; pure validation/runtime probes live in
the unit suite.

**EXECUTED 28 August 2026 on real PostgreSQL 18.** The probes were first written in an
environment with no database and were recorded here as typechecked-but-unverified. They have now
been run: **47 files / 479 integration tests / 0 failed**, including migration `0039` and the
five admission-race probes, plus **71 files / 736 unit and contract tests**. Nothing was skipped.

Two of the sweep's security claims were additionally mutation-checked, because a passing
security test that would also pass against the unfixed code proves nothing:

| Claim | Mutation applied | Result |
|---|---|---|
| Every saved Squad member must be allowed, not only the entry | Restored the entry-only check | 1 test fails |
| Runtime uses frozen overrides and policy, not live Squad state | Re-read both from the live Squad | 3 tests fail |

Both are genuinely pinned.

| Area | Probe and result | Finding / action |
|---|---|---|
| Tenancy: members | Foreign and never-existing Assistant ids now produce the same bounded validation error; composite org foreign keys remain the database authority. | **DEFECT FIXED:** raw FK failures could escape as database diagnostics. Added org-scoped preflight under shared row locks. |
| Tenancy: handoff member | A member destination must resolve within its own Squad, and its derived Assistant identity is protected by the org-scoped destination constraint/trigger. | CLEAN. Direct-SQL constraint probe retained. |
| Tenancy: Squad destination | Foreign and never-existing destination Squad ids now produce the same response. | **DEFECT FIXED:** added org-scoped active-Squad preflight; database composite FK remains in place. |
| Tenancy: dynamic response | Assistant ids resolve through the requesting org; foreign and missing ids return the identical `routing_destination_unavailable`. Squad ids re-enter through the same org-scoped resolver. | CLEAN. Equality test retained and hostile response coverage expanded. |
| Tenancy: Call target | Foreign and missing saved Squad targets return the same 404; Call/Squad identity is also protected by an org-scoped admission trigger. | CLEAN. Added response-equivalence probe. |
| API-key authorization | A key whose allowlist contains only the entry Assistant cannot create a Squad Call, access the public Squad, or mint runtime participant credentials when another saved member is outside the allowlist. | **DEFECT FIXED:** admission and public Squad access previously checked only the entry (or did not check the allowlist). All saved members are now authoritative. |
| PostgreSQL races | Call admission is raced against Squad update/delete, Assistant publish/delete and member reorder. Legal results are the complete old graph, the complete new graph, or not-found after deletion. Squad rows are locked against composition/delete; Assistant rows are shared-locked against publish/delete. | **DEFECTS FIXED:** topology and versions were frozen, but Squad/member overrides, transient definitions and policy were re-read live. Migration `0039` freezes them. Explicit non-first entry selection and scheduled/legacy dispatcher Squad freezing were fixed in the same durable boundary. The old Call→Squad-entry FK also pinned future entry order after the first historical Call; an admission trigger now preserves the same org/entry check without coupling later Squad edits to history. |
| Bounds | Members 99/100/101, destinations 49/50/51, handoff tools 49/50/51, condition depth 3/4/5, serialized overrides 65535/65536/65537 bytes, effective tools 99/100/101. | **DEFECTS FIXED:** override bytes and the combined base + reusable + appended + handoff model-visible set had no aggregate cap. Limits are now 64 KiB and 100 respectively. |
| Secrets | Synthetic credential, header and transcript canaries are absent from Squad audit/outbox payloads. Dynamic tool-result diagnostics omit outbound headers and upstream bodies. Runtime code has no metrics or handoff-trace sink; neither subsystem exists. | **DEFECT FIXED:** the worker's terminal-commit fallback logged an arbitrary provider-originated stack. It now emits a fixed message only. Audit/outbox and tool diagnostics were clean. |
| Prototype pollution | Dashboard/public overrides, variable selection, extraction output, dynamic responses, inline Squads, static/encrypted tool configuration and model tool arguments were attacked with `__proto__`, `constructor` and `prototype`. | **DEFECTS FIXED:** public Squad raw bodies, dynamic responses, inline Squads and nested tool arguments needed explicit pre-parse/deep guards. Existing Map/scalar-based variable and extraction paths were clean. |

The real-PostgreSQL race/tenancy specs are `squad-admission-races.e2e.spec.ts`,
`calls-squad-filter.e2e.spec.ts`, `squads.e2e.spec.ts`,
`runtime-squad-resolution.e2e.spec.ts`, and `web-runtime-admission.e2e.spec.ts`.

---

## Verified capabilities

| Capability | Detail | Acalys status |
|---|---|---|
| Member ordering is semantic | "The first member is the assistant that will start the call." | Built |
| Saved member | `assistantId` | Built |
| Transient member | inline `assistant`, mutually exclusive with `assistantId` | Built |
| Per-member overrides | `assistantOverrides` | Built |
| Squad-wide overrides | `memberOverrides` / `membersOverrides` | Built, naming unresolved |
| Additive tool override | `tools:append` | Built — member-local, then Squad-wide, additive only |
| Destination families | assistant, dynamic, squad | Built (plus transient-squad) |
| Context modes | `all`, `lastNMessages` + `maxMessages`, `userAndAssistantMessages`, `previousAssistantMessages`, `none` | Built |
| Variable extraction | `variableExtractionPlan`, structured output | Built — contract **and** runtime |
| Aliases | derived variables from templates | Built |
| Extraction via tool function parameters | function schema properties become variables | **Gap** |
| Variable replacement | a later extraction replaces an existing name | Built |
| Message phases | request-start (+`blocking`), request-complete (+`role: system`, `endCallAfterSpokenEnabled`), request-failed, request-response-delayed (+`timingMilliseconds`) | Built |
| Message variants | `conditions`, multilingual `contents` | Built |
| Rejection plans | regex (+`role`, `position`), liquid, group AND/OR | Built |
| Dynamic routing params | custom function parameters reach the routing server | Built |
| Dynamic error response | custom `error` added to history rather than breaking flow | **Gap** |
| Seamless handoffs | "do not mention or draw attention to these handoffs" | Built — speech is configuration, never hardcoded |

---

## Explicitly unverified

These were **not** stated in either page read. They must not be implemented from assumption.

| Question | Why it matters |
|---|---|
| Destination `firstMessage` / `firstMessageMode` after a handoff | Decides whether a member greets or continues mid-conversation. Getting it wrong is audible on every transfer. |
| Behaviour when a destination cannot be resolved | We fail the tool and let the assistant recover. Reasonable, unconfirmed. |
| Handoff count limits | No limit documented. We bound it deliberately — see below. |
| Duplicate member names | Resolution is ambiguous; we must not silently pick one. |
| Handing off to the currently active member | No-op, failure, or re-entry — all plausible. |
| Public REST error contract | Official CRUD pages publish success responses only; non-2xx bodies are absent. |
| Legacy `assistantDestinations` / `transferMode` | Absent from `/squads`. Whether still accepted is unknown. |

---

## Acalys internal

Ours, with no external equivalent. Kept because correctness requires them.

| Decision | Reason |
|---|---|
| Handoff limits are **operator configuration** | No limit is documented externally. A→B→A on a live call burns provider spend until max duration. The bound can be moved, not removed. |
| Rejection conditions are **structured, not free text** | "Why was this refused" must be answerable from configuration and transcript, without rerunning a model. |
| Runtime executes the version frozen at admission | A tool republished mid-call must not change what the assistant runs. |
| Condition nesting bounded at depth 4 | Attacker-influenced evaluation cost on a live turn. |
| Template language is a bounded subset | Runs on a live turn against caller-influenced data; no loops, filters or code. |
| `summary` context mode | Ours. Not an external capability. |

---

## Deferred, with the blocker named

| Item | Blocker |
|---|---|
| Squad-to-Squad destinations | Reach another Squad's entry. Resolve to a failed handoff today. |
| Transient-Squad destinations | An inline definition with no saved identity. Resolve to a failed handoff today. |
| Dynamic destinations | A call to the customer's routing server. Largest of the three: an SSRF boundary that must reuse the hardened outbound client, not a new one. |
| Public `/squad` inline/member-version/destination writes | Verified shapes do not yet map losslessly to current Acalys persistence; the saved-Assistant CRUD subset is built. |
| Chat / Session squad participation | Those domains do not exist in Acalys yet. |
| Campaign squad targets | Campaigns do not exist yet. |
| Inbound telephony squads | No telephony plane yet. |
| Artifact plan transitions across members | Runtime has no per-member recording/logging control to pause or resume. Claiming it without the hook would be a false parity claim. |

---

## Squad runtime acceptance status

Recorded 27 August 2026. **Overall: OPEN.**

### Control-plane real-browser E2E — PASS

`frontend/tests/e2e/squad-call-admission.spec.ts`. Browser → Next gateway → backend →
PostgreSQL, through the real session and auth path, with Assistants, Squad and Call all created
through the product APIs.

Proves an admitted Call freezes the Squad identity, the entry member, every member's Assistant
version, and the handoff topology — and that rewiring the Squad or republishing a member's
Assistant afterwards does not alter that frozen resolution. PostgreSQL is read directly, so the
assertion is against the row the worker loads rather than an API projection.

### Worker/runtime orchestration — PASS

`backend/tests/integration/squad-execution-spine.e2e.spec.ts`. Real PostgreSQL, real admission,
real frozen resolution, the real `RuntimeGraphDirectory` and the real `RuntimeSession`. Only the
four provider boundaries are deterministic fakes.

Proves the same Call throughout a handoff, exactly one A → B transition, prompt and voice
switching to the destination member, admitted versions staying authoritative after a republish,
one transcriber stream retained when configuration matches, and a replacement requested when it
differs.

This is **runtime orchestration proof**. It is not proof that a transcriber reconnects against a
live provider.

### Full provider-backed realtime E2E — BLOCKED / UNVERIFIED

No LiveKit, model, transcriber or voice credentials are available, and
`RUNTIME_REALTIME_PROVIDER` is `disabled`. Nothing here claims real STT, model, TTS or audio
handoff proof. Fabricating that with fake providers was considered and rejected: it would
produce a green test that implies the real stack ran.

### Browser suite: 43 pass / 1 fail

The failure is a **pre-existing** edge-rate-limit `429` in
`calls-squad.spec.ts`, reproduced with the new Squad spec removed entirely:

| Run | Result |
|---|---|
| With the new Squad spec | 43 pass / 1 fail — `429` |
| Without it (baseline) | 42 pass / 1 fail — same test, same `429` |

The new Squad browser test is **PASS**. The repository-wide Playwright gate remains affected by
a separately reproduced pre-existing limiter issue, so the suite is **not** marked globally
green. The new test does not introduce the behaviour, but it does add request volume and makes
the existing pressure more visible.

**The fix is not to raise the production limiter to make Playwright green.** The harness
deliberately keeps the global 300/minute at its production default and raises only the signup
cap. The real fix belongs in test architecture — request budgeting, test isolation, or an
explicitly controlled test principal that does not weaken runtime policy. Tracked below.

---

## variableExtractionPlan — runtime

| Layer | Status |
|---|---|
| Control-plane contract | COMPLETE |
| Frozen into the Call's resolution | COMPLETE |
| Runtime invocation | COMPLETE |
| Shared variable propagation | COMPLETE |
| Failure isolation | COMPLETE |
| Real live-provider extraction | **UNVERIFIED** — no credentials; only deterministic extractors are exercised |

**Architecturally implemented, not provider-operational.** No concrete extractor is configured in
this environment, so a Squad running here extracts nothing at all — the plan is read, the
provider boundary is called, and there is no adapter behind it. Documentation must not say live
extraction is supported until one exists and has been run.

Three mechanisms put variables in front of a destination and are deliberately kept apart, because
they differ in latency and failure behaviour:

| Mechanism | Cost | Can fail |
|---|---|---|
| Handoff arguments | none — same model call as the handoff | no |
| Extraction | a dedicated model round trip | yes |
| Templates | none — deterministic substitution | no |

**Extraction reads the canonical transcript, not the destination's context.** These are separate
transformations and must stay separate: a member may hand off under a context plan that
withholds its own turns from the next member — the mode that exists for one which handled a card
number — and that must not silently narrow what extraction may read. Asserted directly.

**It runs before the destination is activated**, so the arriving member's first turn can already
use what was extracted. Running it afterwards would mean greeting the caller without the values
the author asked to carry across.

**Failure never blocks a transfer.** Timeout, rate limit, provider error, malformed output, a
whole-result null, array or primitive, a value of the wrong declared type, or an extractor that
throws outright — every one leaves the variables unchanged and the handoff intact. The transfer
is what the caller asked for; the variables enrich it.

**Extracted values reach the destination's prompt.** The system prompt is rendered per turn
against the live variable bag, so a value extracted during a handoff is in front of the arriving
member on its first turn. The frozen snapshot is never written to — rendering produces an
execution view of it. Without this, extraction had no observable effect on what a member said.

**A variable outlives the handoff that produced it.** Proven across three members: the first hop
extracts, the second does not, and the third member's prompt still renders the value. Verified by
mutation — rebuilding the bag during member activation fails the test.

**Merging is all-or-nothing**, into a new bag rather than the live one, so a rejected result
cannot leave a partial write behind. A newly extracted value replaces an existing one of the
same name. An empty plan never reaches a provider.

---

## Handoff tool reachability and `tools:append` — CLOSED

Found 28 August 2026 while starting `tools:append`.

`SquadRuntimeDirectory.handoffToolsFor()` has one caller, `RuntimeSession.handoffToolNamed()`,
which *matches* a tool the model already called. Nothing puts a handoff definition into the
`tools` field of a model request. **A real model is never told a handoff tool exists, so Squad
handoffs are unreachable in production.**

Every handoff test passes because the scripted model double emits the call regardless of what
the request advertised. The mock hid the missing wire — the same shape as the variable-extraction
defect, where config was stored, the runtime invoked, and nothing reached the model.

Underneath it: `assistantOverrides` are stored on the member, carried through frozen resolution,
and read by nothing at execution. There is no override application layer, so `tools:append` has
nowhere to land.

Both sat inside the boundary the `tools:append` slice already owns — the effective tool set
reaching the actual model request — so they were closed together.

**Defect proof recorded before the fix, 28 August 2026.** The new strict-model regression failed
with `expected [] to include 'handoff_to_specialist'`; the target resolver was never called.

The runtime now constructs one effective set per turn: the active frozen Assistant's executable
tools, member `tools:append`, Squad-wide `tools:append`, and the active member's frozen handoff
tools. A member change rebuilds that set, so outgoing tools do not leak across a handoff.

Official `/squads/handoff` documentation was rechecked on 28 August 2026. A single-destination
handoff needs no selector; multiple destinations use a required string `destination` property
whose enum contains the available assistant names or IDs. Official `/squads` and the Get Squad
reference were also rechecked: `tools:append` is additive and is supported at both member
`assistantOverrides` and Squad-wide `membersOverrides` scope. Acalys applies only the tools field;
model, voice, transcriber, server and artifact overrides remain deliberately unwired.

`backend/tests/helpers/strict-model.ts` is now the reachability guard: it refuses to call a tool
that was not advertised in the preceding request.

---

## Squad artifact-plan transitions — SUPERSEDED by Round 4

The table below was written on 28 August 2026, BEFORE Round 4 built the artifact subsystem. It
is kept as the audit that motivated that round; every row marked NOT_IMPLEMENTED there has since
changed except the two that are still genuinely open. Current status:

| Behaviour | Status now |
|---|---|
| Recording lifecycle | **PASS** (4A.1) — storage/live Egress still DEFERRED (4A.2) |
| Transcript persistence | **PASS** (4B) — `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md` |
| Per-member runtime logging | **PASS** (4C.1) — export/`logUrl` DEFERRED (4C.2) |
| Message-history persistence | **PASS** (4D.1) — `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md` |
| `fullMessageHistoryEnabled` | **STILL NOT IN THE CONTRACT** — 4D.1 built the substrate and the selectors; the flag is not wired to the Assistant contract, and which member's value governs a Squad Call is UNKNOWN (4D.2) |
| Post-call analysis stage | NOT_IMPLEMENTED — 4D.1's selector is reusable by one; nothing consumes it |
| Artifact finalization | Partial — per-kind finalization exists; the public contract is 4F |

### `historyMode: "summary"` — a parity question, not just a gap

Found during 4D.1 and deliberately left unresolved. The two halves must not be conflated:

```
Vapi parity status
  NOT VERIFIED. Current official Handoff documentation lists exactly five
  contextEngineeringPlan modes -- all, lastNMessages, userAndAssistantMessages,
  previousAssistantMessages, none. `summary` is not among them (direct fetch,
  2026-08-28).

Acalys runtime fact
  Accepted by the schema, and `summaryPrompt` is required when it is selected.
  It behaves exactly like `none`: projectContext() returns an empty carried set
  and `summaryRequired` has ZERO consumers anywhere in the backend, so no
  summary is ever generated. Pinned by test as observed behaviour.

Action
  A separate parity/deprecation decision. Check current Vapi's actual API/OpenAPI
  schema before anyone builds summary generation: if it does not exist there, this
  is an Acalys-only non-parity mode and the right move is planning its removal,
  NOT building synthetic-summary infrastructure to make it "work".
```

---

### The original pre-Round-4 audit, kept for provenance

| Behaviour | Status (as audited 28 Aug 2026) |
|---|---|
| Recording lifecycle | NOT_IMPLEMENTED — no egress API is used anywhere |
| Transcript persistence | NOT_IMPLEMENTED — no transcript is ever written |
| Per-member runtime logging | NOT_IMPLEMENTED |
| Message-history persistence | NOT_IMPLEMENTED — history lives only in session memory |
| Post-call analysis stage | NOT_IMPLEMENTED |
| `fullMessageHistoryEnabled` | NOT_IMPLEMENTED — not in the contract |
| Artifact finalization | NOT_IMPLEMENTED |

**Configured-only:** `recordingEnabled` and `privacyMode`. They survive Assistant configuration
and are carried into the frozen runtime resolution, and no execution path reads either. The only
consumer of the session's conversation history is the dynamic-routing request; `calls` has no
recording, transcript or artifact column.

**Why no transition manager was built.** Switching booleans nothing reads would pass its own
tests, report green, and change nothing about what a call produces. That is precisely the shape
the extraction slice exposed — stored, invoked, bag updated, and the arriving model still saw
nothing. The acceptance standard for artifacts is *the subsystem stops producing the artifact*,
not *the flag reads false*, and it cannot be met while nothing produces one.

**Prerequisite:** real runtime artifact primitives, starting with a provider-neutral recording
lifecycle over LiveKit egress with durable artifact storage. That is a Calls/runtime phase of its
own — egress, object storage, artifact rows, lifecycle, authorization, finalization, crash
reconciliation, retention — and must not be smuggled into a Squad parity patch.

**Consequence:** Squad artifact-plan parity stays OPEN. Nothing here claims runtime recording,
logging or transcript transitions.

---

## Harness findings, worth fixing separately

**Test-harness environment isolation.** Three mistakes made during this acceptance run, all of
which presented as product failures and were not:

1. A developer `.env` leaked into the harness and broke the production origin and cookie checks.
2. The same `.env` replaced the deterministic 900-second session idle TTL with seven days, so an
   expiry test timed out.
3. Two specs were run against a stack that had already shut down, producing meaningless results.

*Finding:* E2E bootstrap should fail fast on, or sanitize, inherited environment variables that
can alter security and session semantics, and should verify dependent services are alive before
executing specs.

**Suite request volume.** The Playwright suite exceeds 300 requests/minute on this machine.
*Finding:* close this in the test harness, not by weakening the limiter.

---

## Closed since first writing

**Handoff topology is frozen at admission.** This ledger first recorded that only member
*versions* were frozen while routing was read from live Squad state, so an edit between
admission and execution could still change where a caller was sent. Routing is part of what a
Call agreed to, so the topology is now frozen alongside the versions and read from the admitted
record. A test rewires a Squad mid-call and asserts the running Call keeps its original wiring
while a new Call gets the new one.

**Superseded.** Squad-wide overrides and the handoff policy were left read-live here, on the
argument that they are operator settings whose newest value should apply. Round 3 rejected that:
an edit or soft-delete between admission and execution could alter or break a Call already in
flight. Both are now frozen alongside the topology (migration `0039`), and the runtime reads them
only from the admitted record.

---

## The correction this ledger produced

Before writing it, the plan was to expose Squad **versioning** — drafts, publish, version
history — mirroring Assistants. `/squads` shows a plain mutable CRUD resource with no such
concept.

So: Acalys still freezes an immutable runtime resolution at admission, because historical
replay demands it — but that stays **internal**. It is not exposed as though it were
reference behavior. Inventing a public versioning surface would have been a compatibility
break invented out of tidiness.

---

## Phase C audit — what is already built, and one contradiction — 3 September 2026

Audited before writing C.2/C.3, because the ledger claimed these were "Built". They are, more
completely than expected, and the audit changed the plan.

### Already built end-to-end — C.2 and C.3 need no new persistence or API

| Layer | Storage | Public API | OpenAPI | Verified |
|---|---|---|---|---|
| Squad-wide | `squads.overrides` (jsonb, object-checked) | `membersOverrides`, `memberOverrides` alias in, canonical out | yes | 6/6 tests pass |
| Per-member | `squad_members.assistant_overrides` | `members[n].assistantOverrides` | yes | " |
| Destination | `squad_handoff_destinations.squad_overrides` + `assistant_overrides` | destination fields | yes | " |

All three are frozen into `call_runtime_resolutions` at admission. **No migration is required for
C.2 or C.3**, and building one would have duplicated working storage.

### The real gap is the one the Round 1 note already named

The runtime reads exactly **two** keys out of any override document, both in
`runtime-graph-directory.ts`:

```
tools:append      -> readToolAppend()
variableValues    -> readVariableValues()
```

`model`, `voice`, `transcriber`, `analysis`, `advanced` (recording / transcript / logging /
fullMessageHistory) and `name` are validated, stored, frozen into the Call, and **read by
nothing**. The API therefore publishes fields the backend ignores, which is precisely what a
parity contract must not do. Closing that is C.5–C.9, not C.2/C.3.

### CONTRADICTION — variable precedence is currently Vapi's, not Acalys'

`RuntimeGraphDirectory.variableOverridesFor()` returns layers in this order:

```
1. SQUAD_OVERRIDE   declared Squad variables
2. MEMBER_OVERRIDE  member.assistantOverrides.variableValues
3. SQUAD_OVERRIDE   squad.overrides.variableValues      <-- applied LAST, therefore WINS
```

Equal trust means the last write wins, so the squad-wide layer beats the member layer. That is
**Vapi's global-wins rule**, and it is deliberate and pinned:

> `runtime-session-handoff.spec.ts` — *"applies every layer, with the global Squad override
> winning over the member override"*, asserting `tier: "global"`.

It directly contradicts the Acalys precedence decided for Phase C and implemented in the C.1
resolver (`553e20d`), where the member layer beats the squad-wide layer.

A second, smaller one: `withDestinationOverrides()` appends destination `squadOverrides` before
destination `assistantOverrides`, so the destination's assistant layer wins within a destination —
also pinned (`tier: "destination-assistant"`).

**Status: RESOLVED — the resolver was corrected, not the runtime.**

The contradiction was decided in favour of the shipping behaviour and the public contract. Vapi
applies `members[n].assistantOverrides` first and `membersOverrides` globally on top, so the
squad-wide layer wins on overlap; Acalys already implements exactly that for `variableValues`.
The C.1 resolver was the thing that was wrong.

---

## ACALYS SQUAD OVERRIDE POLICY — locked

```
Public behaviour   VAPI-COMPATIBLE

Precedence         Assistant base
                   -> member.assistantOverrides            (member tier)
                   -> effective Squad-global override      (squad-global tier)
                      (membersOverrides / applicable squadOverrides)
                   -> the GLOBAL TIER WINS

Trust              independent provenance model
                   -> precedence never upgrades trust

Runtime            resolve once from frozen admitted state, no live storage reads

Architecture       one canonical resolver -> all consumers
```

Destination overrides are modelled by destination KIND rather than as a universal chain, because
Vapi treats them as different surfaces:

| Arrival | Layer it refines | Tier |
|---|---|---|
| ordinary Squad member | — | — |
| Assistant destination `assistantOverrides` | member layer | **member** |
| Squad destination `squadOverrides` | squad-wide layer | **squadGlobal** |

A Squad destination's `squadOverrides` maps onto the destination Squad's `membersOverrides`, so it
refines the global tier rather than sitting above it. An Assistant destination refines the member
tier and therefore still loses to the global tier — a universal "most local wins" chain would get
that backwards and break parity.

### `553e20d` superseded

| | |
|---|---|
| What it shipped | C.1 initial resolver with **ACALYS_POLICY most-specific-wins** |
| Superseded by | `<this commit>`, during the C.2/C.3 audit |
| 1 | Vapi's public contract explicitly specifies global-wins |
| 2 | the existing Acalys variable runtime already implements global-wins, and tests it |
| 3 | keeping most-specific-wins would have broken parity AND shipping behaviour, requiring a migration |
| 4 | the security argument for it conflated PRECEDENCE with TRUST; provenance carries the security property either way |

Reason 4 is the one worth remembering. Which of two operator-authored layers wins a key says
nothing about what either value is worth. Trust is enforced by provenance in `RuntimeVariableBag`
and is unaffected by the precedence choice, so precedence should be decided by the public
contract — which it now is.
