# C.4D Task 3 — transient Squad audit, both gates

Performed before implementation, under the two-gate rule:

```
1. Acalys production-grade invariant gate
2. current Vapi observable-parity gate
```

Evidence for gate 2 is Vapi's **published OpenAPI schema** (`api.vapi.ai/api-json`), not doc
prose, so each claim below is checkable rather than remembered.

## What Vapi's transient Squad surface actually is

```
HandoffDestinationSquad
  type, contextEngineeringPlan, squadId, squad, entryAssistantName,
  variableExtractionPlan, squadOverrides, description

CreateSquadDTO  (the inline `squad`)
  name, members, membersOverrides

SquadMemberDTO
  assistantVersion, assistantDestinations, assistantId, assistant, assistantOverrides
```

Note what is **absent**: `HandoffDestinationSquad` has no `assistantOverrides`. The kind
discriminator C.1 established is Vapi's own shape, not an Acalys invention.

Precedence, confirmed: `Assistant base -> member.assistantOverrides -> membersOverrides`, with the
Squad-global tier applied last (`6fe3f2c` already corrected Acalys to global-wins).

## Findings against `resolveTransientSquad`

| # | Finding | Class |
|---|---|---|
| 1 | `squadId: \`transient:${entryMemberName}\`` — two transient Squads sharing an entry member name collide | **DEFECT.** The exact ambiguity C.4D exists to remove |
| 2 | `TransientSquadSchema` is `.strict()` with no `membersOverrides` key, and `resolveTransientSquad` returns `overrides: {}` | **PARITY GAP.** A saved Squad supports `membersOverrides` (`public-squad.schemas.ts`, `graph.overrides`); an inline one cannot express it at all. Vapi's `CreateSquadDTO` carries it either way, so a Vapi-valid transient Squad is rejected here with `TRANSIENT_SQUAD_INVALID` |
| 3 | Transient members are built with `handoffTools: []` | **PARITY GAP.** Vapi's `SquadMemberDTO` has `assistantDestinations`, so a transient member can hand off. In Acalys it is a dead end |
| 4 | `policy: {}` — the admitted Squad's limits govern the whole Call | **ACALYS_POLICY.** Deliberate and documented: an inline definition must not raise a ceiling the operator set. Vapi's transient Squads have no separate limit surface to contradict this |
| 5 | Saved Assistant references inside a transient Squad are refused | **ACALYS_POLICY.** Resolving one needs an org to scope by, and a destination reaching another tenant's Assistants by id is the hole that must not exist. Vapi's `SquadMemberDTO` does allow `assistantId`; ours deliberately does not |
| 6 | Liquid inside `destination.assistantOverrides.variableValues` | **UNKNOWN.** Vapi's docs state these are not resolved at handoff time. Not verifiable from the schema, and not currently exercised by Acalys. Recorded, not implemented either way |

Findings 4 and 5 are policy divergences we are choosing. They are listed so the divergence is a
decision on the record rather than an accident, per the two-gate rule.

## The invariant Task 3 must establish

```
transient destination selected
  -> the exact inline Squad input becomes Call-owned frozen arrival truth
  -> the entry member is resolved from THAT arrival
  -> the canonical global-wins resolver computes the effective member
  -> no live Assistant or Squad lookup can change it
  -> a boundary can later identify this exact arrival
```

and the parity-sensitive discriminator:

```
T1 { specialist -> effective config A }
T2 { specialist -> effective config B }

arrivalId(T1) != arrivalId(T2)
final active member resolves via boundary -> arrival -> exact inline Squad,
never from memberName alone
```
