# Squad handoff builder — configuration-path audit

Companion to `SQUAD_PARITY_LEDGER.md`. That ledger records what the capability surface must
be; this one records whether each handoff field is actually reachable end to end:

```
editor -> request DTO -> API validation -> persistence -> runtime resolution
      -> generated handoff tool -> execution -> variable bag -> downstream prompt -> artifact
```

**No live Vapi dashboard was inspected for this audit.** Every competitor behavior cited here
comes from `SQUAD_PARITY_LEDGER.md` or the documentation it records. Interaction details that
the ledger classifies UNVERIFIED remain UNVERIFIED; nothing below upgrades a claim on the
strength of a dashboard nobody opened.

## Classification

| Class | Meaning |
|---|---|
| **WIRED** | Editable in the UI, persisted, and executed by the runtime. |
| **CARRIED** | No editor surface, but round-tripped verbatim so a save cannot erase it. |
| **GAP** | A defect found by this audit. Fixed rows name their regression test. |

## Findings

| # | Field / behavior | Before | Now | Evidence |
|---|---|---|---|---|
| 1 | `transient-squad` destination | **GAP** — the wire type knew three kinds; the fourth fell through to `member`, so a load-then-save rewrote it into a member with no name, which the API then rejects. One inline-Squad destination made the whole Squad unsavable. | WIRED (round-trip) / no builder | `SquadApiMapping.test.ts` |
| 2 | `entryMemberName` on Squad destinations | **GAP** — sent as `""` when unset. The field is optional but non-empty when present, so every Squad destination that simply lands on the target's own entry member was rejected on save. | WIRED | `SquadApiMapping.test.ts` |
| 3 | Member deletion vs. inbound destinations | **GAP** — the node's delete button called `removeMember` directly, bypassing `planDeletion`. Members are addressed by NAME, so other members kept destinations naming the deleted member. The control plane stores that write; the failure appears only when a live call tries to transfer. | WIRED | `SquadGraphDeletion.test.ts` |
| 4 | Alias / extracted-name validation | **GAP** — no validation surface at all. The `pattern` attribute on the alias input is inert outside a form submit. First feedback was a rejected save of the entire graph against an invisible JSON path. | WIRED | `HandoffValidation.test.ts`, `HandoffValidationSurface.test.tsx` |
| 5 | Alias name input focus | **GAP** — the row was keyed by index *and* name, remounting on every keystroke, so the field lost focus after one character. | WIRED | `HandoffValidationSurface.test.tsx` |
| 6 | Replayed variable write (`bag.set`) | **GAP** — `set` accepted an `operationId` and ignored it. Both call sites (handoff aliases, tool response extraction) passed one precisely so a replay would be a no-op, and read as guarded while being unguarded. A duplicate tool callback re-applied its extracted values; a self-referential alias compounded. | WIRED | `runtime-variable-bag.spec.ts` |
| 7 | Session maintenance in runtime workers | **GAP** — `SessionReaperService` is the only provider with a bootstrap hook, and lived in `AuthModule`. `RuntimeWorkerModule -> RuntimeModule -> SquadModule -> AuthModule` meant every LiveKit worker swept the sessions table on a timer, doing DB writes on a table it does not own, multiplied by replica count. | WIRED | `runtime-worker-module-ownership.spec.ts` |
| 8 | Member/global override collision | Fixed in the previous phase; retained here as requirement A. Provenance is not identity: two layers share `SQUAD_OVERRIDE`, so a source-keyed operation id discarded the later, higher-precedence layer as a replay. | WIRED | `runtime-session-handoff.spec.ts` (entry + destination paths) |
| 9 | Downstream variable discovery | Already correct. Suggestions derive from the actual handoff configuration, so renaming a producer updates the catalog and does **not** rewrite existing `{{...}}` references. | WIRED | `SquadVariableDiscovery.test.tsx` |
| 10 | Destination `assistantOverrides.variableValues` | Editable; Liquid stays literal at handoff, per the frozen runtime contract. | WIRED | `runtime-session-handoff.spec.ts` |
| 11 | Custom handoff arguments (`parameters`) | Editable through the schema builder; `destination` is stripped after validation so routing control never becomes a variable. | WIRED | `runtime-session-handoff.spec.ts` |
| 12 | Destination `contextEngineeringPlan` / `variableExtractionPlan` | Editable per destination, with `null` (inherit) distinguished from empty (carry nothing). | WIRED | `SquadApiMapping.test.ts` |
| 13 | Extraction failure isolation | Timeout, provider error, malformed, null, array and type mismatch all leave the bag intact and let the transfer proceed. | WIRED | `runtime-variable-extraction.spec.ts`, `runtime-session-handoff.spec.ts` |

## Known gaps, deliberately not closed here

Named rather than silently skipped. None is a correctness defect; each is a missing editor
surface over a field that already round-trips verbatim, so no configuration is lost.

| Field | Why it is still a gap |
|---|---|
| Tool-level `rejectionPlan` | CARRIED. Needs a condition-tree editor, which is its own surface. |
| Tool-level `contextEngineeringPlan` / `variableExtractionPlan` | CARRIED. The destination-level equivalents are editable and are the ones that vary per handoff. |
| Destination kind switching / retargeting | A destination is created by dragging on the canvas and is always `member`. Squad, dynamic and transient-squad destinations round-trip but can only be authored through the API. |
| `dynamic` destination `server` / `parameters` | CARRIED, no editor. |

## Deliberate non-validations

Reporting these would forbid behavior the platform supports on purpose:

- An alias or extracted name that **shadows** a variable from another producer. Overwrite is
  intended runtime semantics, not a configuration error.
- Array `items` names. They are alternative shapes, not named properties, and the control
  plane does not name-check them — so neither may the editor, or it would reject a plan the
  API accepts.
- Unknown `{{variables}}` in prompt text. A reference is not a declared symbol; it stays and
  becomes diagnosable rather than being rewritten.
