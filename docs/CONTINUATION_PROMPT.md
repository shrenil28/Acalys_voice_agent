# Acalys — continuation prompt

Written 28 August 2026. Branch `slice/3b1-squads-persistence`, last commit `fdc49fb`.
Read `docs/SQUAD_PARITY_LEDGER.md` before changing anything.

**How to use this.** Five rounds are laid out below. Do **one round at a time**, in order.
Finish it, verify it, commit it, report what you found — then stop and wait for acceptance
before starting the next. Do not begin a later round because an earlier one looks nearly done.
Each round has its own numbered steps; follow them in sequence rather than doing the easy parts
of several rounds at once.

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
| Handoff tools reaching the model | **DEFECT — round 1** |
| `tools:append` | OPEN — round 1 |
| Public `/squad` REST contract | OPEN — round 2 |
| Adversarial/parity sweep | OPEN — round 3 |
| Artifact-plan transitions | BLOCKED — round 4 builds the prerequisite |
| Provider-backed realtime E2E | BLOCKED — round 5, needs credentials |

Backend: 65 files / 695 unit+contract; Squad specs ~85. Lint, typecheck, build green.

---

# ROUND 1 — Squad tool reachability and `tools:append`

**The defect this closes.** Squad handoff tools are never advertised to the model.
`handoffToolsFor()` has one caller, `RuntimeSession.handoffToolNamed()`, which *matches* a tool
the model already named. Nothing puts a handoff definition into the `tools` field of a model
request, so a real model is never told the tool exists and **Squad handoffs are unreachable in
production**. Every handoff test passes because the scripted fake emits the call regardless of
what was advertised.

Underneath it: `assistantOverrides` are stored, frozen, and read by nothing at execution, so
`tools:append` has no application layer to land in.

`backend/tests/helpers/strict-model.ts` is already committed — a model double that refuses to
call a tool that was not advertised in the preceding request. Use it.

### Steps

1. **Prove the defect before fixing it.** Write a test asserting a Squad member's first model
   request advertises its handoff tool. With `strictModel()` it must FAIL on current code.
   Record that it failed.
2. **Advertise handoff tools**, built from the same frozen source the executor resolves from,
   so advertised and executable definitions cannot drift.
3. **Give multi-destination tools a real selection schema** the model can express a choice
   with. Check the reference contract for the single-destination shape rather than assuming it
   matches the multi-destination one.
4. **Collapse the two worlds into one effective tool set.** `this.tools.definitions` and
   `handoffToolsFor()` become one construction path. Invariant: every tool the runtime can
   expect the model to invoke is representable in that turn's request, and every advertised
   tool resolves to an executable plan.
5. **Add the override application stage, tools only.** Member `assistantOverrides`, then
   Squad-wide. Do **not** wire model, voice, transcriber, server or artifact fields through it.
6. **Then `tools:append`** — additive, never replacing base tools; member-local append must not
   reach other members. Verify the reference surface before implementing Squad-wide append.

### The three tests that matter

```
1. A's first model request contains its handoff tool, and calling it transfers A -> B
2. base tool + appended tool BOTH appear in the actual model request
3. after A -> B, the next request has B's tools and NOT A's, with B's prompt
```

### Mutations that must fail

```
remove handoff from advertised definitions
append -> replace
retain A's tools after A -> B
re-read mutable Squad instead of the frozen topology
```

---

# ROUND 2 — Public `/squad` REST contract

The dashboard API at `dashboard/v1/squads` exists. The public contract is **unverified** — the
API reference page exceeds the fetch limit and guessed paths 404.

### Steps

1. **Get the contract first.** Fetch the current official Squad API reference. If it cannot be
   fetched whole, fetch it in parts. Record every field, path, query parameter and error shape
   in the ledger, classified VERIFIED / UNVERIFIED.
2. **Resolve the naming conflict already recorded**: one page says `memberOverrides`, another
   `membersOverrides`. Accept both on input, emit one canonical form, and say so in the ledger.
3. **Do not invent public Squad versioning.** The reference surface is a plain mutable CRUD
   resource. Acalys keeps its immutable runtime resolution internally.
4. **Implement only what was verified.** Anything unverified stays out and stays recorded.
5. **Add contract tests** and extend the OpenAPI route-coverage test to cover the new surface.

---

# ROUND 3 — Adversarial and parity sweep

Everything unblocked is now built. This round tries to break it.

### Steps

1. **Tenancy.** For every Squad relationship — member, handoff target, Squad destination,
   dynamic response, Call target — prove a cross-organization reference fails, and that foreign
   and nonexistent are observationally identical.
2. **Authorization.** Prove an API key restricted to one Assistant cannot reach another by
   placing it inside a Squad.
3. **Races on real PostgreSQL.** Call admission against Squad update, Squad delete, Assistant
   publish, Assistant delete, member reorder. Every interleaving must produce one legal serial
   result and never a half-old graph.
4. **Bounds.** Test at limit-1, limit, limit+1 for members, destinations, handoff tools,
   condition nesting, override size and effective tool count.
5. **Secrets.** Prove no credential, header value or transcript reaches logs, metrics, audit,
   outbox, handoff traces or tool-result diagnostics.
6. **Prototype pollution** through every merge point: overrides, variables, extraction results,
   dynamic routing responses, inline squads, tool arguments.
7. **Record every finding** — fix the real ones, and write down what you probed and found clean.

---

# ROUND 4 — Runtime artifact primitive (the blocked prerequisite)

Artifact-plan transitions are blocked because **no artifact subsystem exists**: no recording
lifecycle, no transcript persistence, no logging control, no analysis stage. `recordingEnabled`
and `privacyMode` are stored and read by nothing.

This round builds the smallest real primitive. **It is a Calls/runtime phase, not a Squad
patch** — do not let it become one.

### Steps

1. **Scope to recording only.** Not transcripts, not logging, not analysis.
2. **Provider-neutral interface first** — start/stop/pause/resume — with LiveKit egress behind
   it as one adapter.
3. **Durable artifact identity**: a row tied to the Call, with lifecycle states, before any
   media is produced.
4. **Then the lifecycle**: worker crash recovery, finalization, and what happens when a call
   ends mid-recording.
5. **Access and retention** — authorization to fetch, and deletion semantics.
6. **Only then** return to Squads and wire per-member artifact transitions, with the acceptance
   standard being *the subsystem stops producing the artifact*, not *the flag reads false*.

---

# ROUND 5 — Provider-backed realtime E2E, then acceptance

Blocked on credentials. `RUNTIME_REALTIME_PROVIDER` is `disabled` and no LiveKit, model,
transcriber or voice keys exist.

### Steps

1. **Ask for credentials** in `backend/.env` (never in chat, never committed) with
   `RUNTIME_REALTIME_PROVIDER=livekit`.
2. **One real web call**: browser -> Call -> worker -> LiveKit room -> real STT -> real model ->
   real TTS -> first member answers.
3. **Then the handoff**: caller asks, model calls the handoff tool it was actually offered,
   second member answers in its own voice.
4. **Two transcriber variants**: same config keeps one stream; different config replaces it and
   the old one closes — through the real stack, which is the part fakes cannot prove.
5. **Assert deterministically**, not by listening: the TTS request after handoff uses B's voice,
   the model request uses B's config, the persisted trace says A then B exactly once.
6. **Only then** may overall Squad acceptance move from OPEN.

---

## Method that has been earning its keep

- **Mutation-test every new guarantee.** Four times in one session a test passed for the wrong
  reason and only mutation caught it: vacuous prototype-pollution tests, a fixture whose default
  made a defaulting test tautological, and the handoff-reachability defect.
- **Audit execution before schema.** Asking "what does the runtime actually own?" is what
  stopped the artifact slice honestly instead of producing configuration-only green.
- **A default-filled fixture cannot prove defaulting behaviour.** Construct the absence.
- **Targeted specs, not the full integration suite,** unless a migration or `schema.ts` changed.
  `grep -rln` for the specs touching what you changed; the full run is ~11 minutes.
- **Never weaken a production limit to make a test pass.** The Playwright suite has a
  pre-existing edge-limiter 429, recorded with a baseline proving it is not new.
- **Do not touch the tree while a DB-backed run is in flight** — it silently corrupts the run.
- **Report failures truthfully**, including when the cause was your own harness.

## Environment

PostgreSQL 18 and Redis in Docker (`backend-postgres-1`, `backend-redis-1`). `psql` is not
installed — a shim at `/tmp/acalys-bin/psql` forwards to the container. Browser suite:
`scripts/run-auth-e2e.sh` with `ACALYS_E2E_BACKEND_PORT` / `_NEXT_PORT` / `_TLS_PORT` overrides
so it runs beside dev servers. **Unset `SESSION_*`, `DASHBOARD_ORIGIN` and `NODE_ENV` before
running it** — a developer `.env` leaking in silently tests a different stack, which cost two
false failures. `pkill -f` patterns match their own command line; use a character class
(`vites[t]`) or they kill the shell.

## Do not

Skip ahead between rounds. Manufacture provider-backed proof. Mark the repository-wide
Playwright gate green. Claim Squads complete — they stay **OPEN** until round 5 passes.
