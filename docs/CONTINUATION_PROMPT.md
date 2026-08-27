# Acalys — continuation prompt

Written 28 August 2026. Branch `slice/3b1-squads-persistence`, last commit `dff0fc0`.
Read `docs/SQUAD_PARITY_LEDGER.md` before changing anything.

---

## Where things stand

The Squad multi-assistant system runs end to end at two verified layers:

```
Squad in PostgreSQL
  -> frozen at admission (member versions AND handoff topology)
  -> rebuilt by the worker from that freeze
  -> RuntimeGraphDirectory
  -> RuntimeSession
  -> member swap
```

| Area | Status |
|---|---|
| Squad persistence, runtime directory | PASS |
| Frozen topology and versions | PASS |
| All four destination kinds (member, squad, inline squad, dynamic) | PASS |
| Context engineering — all six history modes | PASS |
| `variableExtractionPlan` orchestration + propagation | PASS |
| `members[0]` implicit entry | PASS |
| Control-plane real-browser E2E | PASS |
| Worker/runtime spine (fake providers only) | PASS |
| **`tools:append`** | **OPEN — in progress, see below** |
| Artifact-plan transitions | **BLOCKED** — no runtime artifact subsystem exists |
| Public `/squad` REST contract | OPEN — contract unverified |
| Provider-backed realtime E2E | **BLOCKED** — no credentials |

Backend: 65 files / 695 unit+contract; Squad specs ~85. Lint, typecheck, build green.

---

## The defect that must be fixed first

**Squad handoff tools are never advertised to the model, so handoffs are unreachable in
production.**

`SquadRuntimeDirectory.handoffToolsFor()` has exactly one caller —
`RuntimeSession.handoffToolNamed()` — which *matches* a tool the model already called.
Nothing puts a handoff definition into `this.tools.definitions`, and that array is the entire
`tools` field of the model request. A real model is never told the tool exists.

Every existing handoff test passes because the scripted fake emits `handoff_to_billing`
regardless of what the request offered. **The mock hid the missing wire.**

A second, smaller finding underneath it: `assistantOverrides` are stored on the member, carried
through frozen resolution, and **read by nothing at execution**. There is no override
application layer, so `tools:append` has nowhere to land.

Both are inside the boundary this slice already owns: *effective Squad tool set -> actual model
request*. Neither is a separate blocked subsystem like artifacts.

---

## Work in progress

`backend/tests/helpers/strict-model.ts` is written and uncommitted. It is a model double that
**refuses to call a tool that was not advertised in the preceding request**, with the failure
message naming what was actually offered. It exists to make the class of defect above
impossible to hide again. Nothing consumes it yet.

---

## Do this next, in order

1. **Prove the defect.** Write a test asserting the first model request for a Squad member
   advertises its handoff tool. Using `strictModel()`, it must FAIL against current code.

2. **Advertise handoff tools.** Build the model-facing definition from the same frozen source
   the executor resolves from, so the advertised and executable definitions cannot drift.
   A tool with several destinations needs a real selection schema the model can express a
   choice with — check the reference contract for the single-destination shape rather than
   assuming it matches.

3. **One canonical effective tool set.** Collapse `this.tools.definitions` and
   `handoffToolsFor()` into one construction path. The invariant to establish: every tool the
   runtime can expect the model to invoke is representable in that turn's request, and every
   advertised tool resolves to an executable plan.

4. **Override application, scoped to tools only.** Smallest canonical stage that applies
   member `assistantOverrides` then Squad-wide overrides. Do not wire model, voice,
   transcriber, server or artifact fields through it — they are not in scope and not
   parity-verified.

5. **Then `tools:append`.** Additive, never replacing base tools. Member-local append must not
   reach other members. Verify the reference surface before implementing Squad-wide append.

### The three tests that matter

```
1. A's first model request contains its handoff tool, and calling it transfers A -> B
2. base tool + appended tool BOTH appear in the actual model request
3. after A -> B, the next request has B's tools and NOT A's, with B's prompt
```

### Mutation-check at least

```
remove handoff from advertised definitions  -> tests fail
append -> replace                           -> tests fail
retain A's tools after A -> B               -> tests fail
re-read mutable Squad instead of frozen      -> tests fail
```

---

## Method that has been earning its keep

- **Mutation-test every new guarantee.** Four times today a test passed for the wrong reason
  and only mutation caught it: vacuous prototype-pollution tests, a fixture whose default made
  a defaulting test tautological, and this handoff-reachability defect.
- **Audit execution before schema.** The artifact slice was stopped by asking "what does the
  runtime actually own?" and finding nothing. That is why it is BLOCKED rather than
  configuration-only green.
- **A default-filled fixture cannot prove defaulting behaviour.** Construct the absence.
- **Targeted specs, not the full integration suite,** unless a migration or `schema.ts` changed.
  `grep -rln` for the specs touching what you changed.
- **Never weaken a production limit to make a test pass.** The Playwright suite has a
  pre-existing edge-limiter 429; it is recorded, with a baseline proving it is not new.

## Environment

PostgreSQL 18 and Redis in Docker (`backend-postgres-1`, `backend-redis-1`). `psql` is not
installed — a shim at `/tmp/acalys-bin/psql` forwards to the container. Browser suite:
`scripts/run-auth-e2e.sh`, with `ACALYS_E2E_BACKEND_PORT` / `_NEXT_PORT` / `_TLS_PORT`
overrides so it runs beside dev servers. **Unset `SESSION_*`, `DASHBOARD_ORIGIN` and
`NODE_ENV` before running it** — a developer `.env` leaking in silently tests a different
stack, which cost two false failures.

## Do not

Start artifact transitions, the public `/squad` surface, or the recording primitive. Do not
manufacture provider-backed proof. Squads stay **OPEN**.
