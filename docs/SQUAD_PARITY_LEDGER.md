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

**Not read.** `/api-reference/squads/*` exceeds the fetch size limit, and several guessed doc
paths returned 404. So the *public REST contract* — exact paths, query parameters, list
semantics, error shapes — is **UNVERIFIED**. Nothing in this ledger describes it as known.

---

## An unresolved naming conflict

Two official pages disagree on the squad-wide override field:

- `/squads` — **`memberOverrides`**
- `/squads/handoff` — **`membersOverrides`**

Classification: **UNVERIFIED**. The API reference would settle it and could not be fetched.

Planned handling: **accept both spellings on input, emit one canonical form.** An alias costs
almost nothing; guessing wrong costs every integration that used the other spelling. This is
recorded rather than silently picked.

---

## Verified capabilities

| Capability | Detail | Acalys status |
|---|---|---|
| Member ordering is semantic | "The first member is the assistant that will start the call." | **Gap** — we require an explicit `entryMemberName` |
| Saved member | `assistantId` | Built |
| Transient member | inline `assistant`, mutually exclusive with `assistantId` | Built |
| Per-member overrides | `assistantOverrides` | Built |
| Squad-wide overrides | `memberOverrides` / `membersOverrides` | Built, naming unresolved |
| Additive tool override | `tools:append` | **Gap** — our override merge is not yet field-aware |
| Destination families | assistant, dynamic, squad | Built (plus transient-squad) |
| Context modes | `all`, `lastNMessages` + `maxMessages`, `userAndAssistantMessages`, `previousAssistantMessages`, `none` | Built |
| Variable extraction | `variableExtractionPlan`, structured output | Built |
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
| Public REST contract | Paths, list filters, error shapes, timestamps. |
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
| Public Vapi-compatible `/squad` REST surface | Contract unverified. We have a dashboard API at `dashboard/v1/squads`. |
| Chat / Session squad participation | Those domains do not exist in Acalys yet. |
| Campaign squad targets | Campaigns do not exist yet. |
| Inbound telephony squads | No telephony plane yet. |
| Artifact plan transitions across members | Runtime has no per-member recording/logging control to pause or resume. Claiming it without the hook would be a false parity claim. |

---

## Closed since first writing

**Handoff topology is frozen at admission.** This ledger first recorded that only member
*versions* were frozen while routing was read from live Squad state, so an edit between
admission and execution could still change where a caller was sent. Routing is part of what a
Call agreed to, so the topology is now frozen alongside the versions and read from the admitted
record. A test rewires a Squad mid-call and asserts the running Call keeps its original wiring
while a new Call gets the new one.

Only the Squad-wide overrides and the handoff policy are still read live — both are operator
settings whose newest value is the one that should apply.

---

## The correction this ledger produced

Before writing it, the plan was to expose Squad **versioning** — drafts, publish, version
history — mirroring Assistants. `/squads` shows a plain mutable CRUD resource with no such
concept.

So: Acalys still freezes an immutable runtime resolution at admission, because historical
replay demands it — but that stays **internal**. It is not exposed as though it were
reference behavior. Inventing a public versioning surface would have been a compatibility
break invented out of tidiness.
