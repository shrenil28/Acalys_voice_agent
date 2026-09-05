# C.4D Task 3B — transient Squads resolved at admission, read frozen at runtime

Design, before implementation. Option A, after the handoff-time resolution of a transient
member's `assistantId` was found to violate C.4's frozen-runtime rule.

## The refined governing invariant

```
knowable at admission        -> resolve at admission, freeze exact truth,
                                runtime NEVER rereads mutable control-plane state

unknowable until runtime     -> resolve ONCE under execution authority,
(Task 4 dynamic routing)        freeze BEFORE transfer, never reread afterward
```

Task 4's runtime resolution is therefore **not** a live fallback. It is the first and only
resolution of information that did not exist at admission. Written down here because the next
person to read Task 4 will otherwise see a runtime resolution and "fix" it.

## Where a normalized transient graph lives

Admission already freezes the reachable saved-Squad closure into `call_runtime_squad_graphs`, and
the runtime reads it through `resolveFrozenSquad(orgId, callId, squadId)` — a pure frozen lookup.
A transient Squad fits that table exactly:

```
call_runtime_squad_graphs
  squad_id = the 3A content digest of the declared definition
  origin   = 'transient'          <- needs migration 0050; the CHECK is
                                     currently ('admitted', 'reachable')
```

The runtime path then collapses into the one it already has:

```
BEFORE   destination inline definition -> resolveTransientSquad(...)  (parses at runtime)
AFTER    destination inline definition -> canonical digest -> resolveFrozenSquad(digest)
```

The digest is computable from the destination itself, which admission already froze, so the
runtime performs **no** control-plane read. `RuntimeGraphDirectory` stays source-free, and the
runtime `resolveTransientSquad` disappears rather than being made org-aware.

This is also why 3A's identity choice does not need reopening: the content digest becomes the
freeze key, and the arrival identity remains the tool invocation identity regardless.

## Two layers, deliberately separate types

```
ADMISSION                                  RUNTIME
transient definition                       frozen transient graph
  parse / validate                           resolveFrozenSquad(digest)
  member: inline    -> validate snapshot     NO AssistantRuntimeResolver
  member: assistantId -> org-scoped resolve  NO SquadService
    -> exact assistantVersionId + snapshot   NO source-dependent resolution
  normalize assistantDestinations
  recursive normalization, one budget
  freeze
```

Frozen member shape, identical for both origins except provenance:

```
memberName
assistantId          provenance, null when inline
assistantVersionId   exact published version chosen at admission, null when inline
snapshot             frozen, verified
assistantOverrides   raw member tier
handoffTools         frozen topology
```

**No decrypted operational secrets in this JSON.** Immutable configuration identity, snapshot and
safe references only.

## Same-tenant Assistant semantics

At admission, the lookup is constrained by id AND org AND not-deleted, so:

```
same-org, published   -> frozen
foreign-org           -> unavailable
nonexistent           -> unavailable
deleted               -> unavailable
unpublished           -> unavailable, by the same runtime eligibility rules
```

Foreign and nonexistent stay observationally indistinguishable. Tenancy is answered by scoping
the lookup, not by refusing the feature — which is what makes this Vapi-compatible rather than
merely safe.

## Onward handoffs

`assistantDestinations` normalize into the same frozen handoff topology saved members already use.
No transient-only traversal engine. After admission there is no behavioural difference between a
saved member with frozen destinations and a transient one, except provenance.

`SquadMemberSchema` already carries `handoffTools`, so this is largely schema reuse.

## Bounds

One shared budget for the whole admission resolution, never reset during recursion. The existing
`computeSquadClosure` budget is the natural home, since nested inline definitions expand the same
universe a saved closure does.

```
limit - 1  accept        large fan-out within budget    accept
limit      accept        aggregate exceeds budget       reject
limit + 1  reject        prototype-polluted nested      reject
```

JSON cannot carry a true object cycle over the API, but saved <-> transient paths can form graph
cycles, so the existing universe traversal rules still bound expansion.

## Coherence discriminator

```
the same transient definition appears twice in one admission
  -> its assistantId resolves to the SAME frozen version both times
  -> no mixed-version transient graph within one Call universe
```

If the admission transaction cannot guarantee that, it is fixed there — never by changing runtime
behaviour.

## Migration

`0050`, widening the origin CHECK to include `'transient'`. Forward-only; `0049` stays as applied.
