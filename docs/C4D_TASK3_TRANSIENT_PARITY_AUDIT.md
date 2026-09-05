> **Superseded for status purposes by `docs/ROUND_C4D_ARRIVAL_IDENTITY_LEDGER.md`.**
> Every finding below is resolved there; this file is kept as the audit record, not the status.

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
| 5 | Saved Assistant references inside a transient Squad are refused | **PARITY GAP -> Task 3B.** Reclassified: Vapi's `SquadMemberDTO` exposes `assistantId`, so a blanket refusal is an externally visible divergence, not a neutral policy. The tenancy concern is real but is solved by org-scoping the lookup, not by refusing it -- a foreign-org Assistant must be observationally identical to a nonexistent one, sharing the same failure shape |
| 6 | Liquid inside `destination.assistantOverrides.variableValues` | **UNKNOWN.** Vapi's docs state these are not resolved at handoff time. Not verifiable from the schema, and not currently exercised by Acalys. Recorded, not implemented either way |

Finding 4 is a policy divergence we are choosing. Finding 5 was first classified that way and is
corrected above: a universal refusal is safer than an unsafe lookup, but it is still a parity gap,
and "safer than the wrong alternative" is not the same as "compatible". They are listed so the divergence is a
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


---

## Task 3A — closed

`membersOverrides` is accepted and carried as the Squad-global tier, and a transient Squad's
identity is now derived from the definition itself rather than from its entry member's name.

Identity is the canonical-JSON digest of the parsed definition, so key order in the caller's
payload cannot change it while any semantic difference -- including the global override tier --
does. Two Squads that both call their entry member `specialist` are now distinguishable.

Mutations, all meaningful:

```
identity from entryMemberName   -> 2 tests fail (the original defect)
overrides hard-coded to empty   -> 2 tests fail
membersOverrides dropped        -> 3 tests fail
```

## Task 3B — required before transient parity may be called complete

```
transient member assistantDestinations / onward handoff
nesting and recursion bounds
same-tenant saved Assistant references, org-scoped
  foreign-org and nonexistent -> observationally identical, same failure shape
```

Deliberately excluded from 3A: onward handoff changes runtime traversal, next-hop resolution and
recursion bounds, which need their own adversarial tests rather than riding along in an
identity-and-freeze change.
