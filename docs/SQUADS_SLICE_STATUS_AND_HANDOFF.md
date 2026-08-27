# Acalys — status and handoff

Branch `slice/3b1-squads-persistence`. Updated 27 August 2026.

## Where the product stands

**Control plane:** identity, orgs, RBAC, API keys, credentials, Assistants and Tools with drafts
and immutable versions, Calls with durable dispatch, Phone Numbers, Squads, webhooks with
outbox delivery and replay, audit.

**Runtime plane:** a web call now actually runs. LiveKit room and realtime adapters, a Deepgram
transcriber, an OpenAI model adapter, voice synthesis, barge-in, and a media worker that claims
a PostgreSQL-fenced execution lease. Squads are durable truth but are **not yet executed** by
the runtime.

## Executed test evidence

| Suite | Result |
|---|---|
| Backend unit + contract | **53 files / 523 tests / 0 failed** |
| Backend integration | see note below |
| Lint · typecheck · build | clean |

Squads (Phase 3B.1) shipped earlier on this branch and is committed as `8ed6741`; its browser
suite ran 39 passed / 0 failed at the time. The Playwright suite has **not** been re-run since
the runtime work landed.

## Audit of the runtime plane

The runtime implementation is genuinely production-grade in its concurrency and persistence
discipline: fencing leases with hashed tokens and constant-time comparison, database-authoritative
time, `FOR UPDATE` plus advisory locks on every state transition, abort races handled so a stale
adapter result cannot reach TTS or history, cleanup converging through a single promise, attempt
budgets, sanitized diagnostics, and strict validation of job metadata.

Four defects were found and fixed.

**1. `silenceTimeoutSeconds` was inert.** The deadline was reset by every raw audio frame, and a
live WebRTC microphone publishes frames continuously — silence included — so it reset every few
milliseconds and could never fire. A caller who stopped talking but left the tab open held the
room and provider spend until max duration. There was a test locking the behaviour in. The
deadline is now driven by VAD and transcripts, which is what silence actually means.

**2. Tools were not gated at admission — a fail-open.** The model adapter refused tool calls
outright, but nothing checked for tools before provisioning, so an Assistant carrying one
provisioned happily and failed mid-conversation with a caller listening. Admission now refuses
what it cannot execute, reporting every unsupported capability at once and leaking no prompt
text or tool names into the failure detail. `RUNTIME_PIPELINE_UNSUPPORTED` previously had zero
test coverage.

**3. A hard scaling ceiling in the media worker.** It built a new Nest application context per
job, and each opens a PostgreSQL pool of up to 20 connections — so N concurrent calls held 20N
connections and a handful of simultaneous conversations could exhaust `max_connections` and take
the control plane down with them. LiveKit runs many jobs per process; the context is now built
once and shared, and a failed bootstrap no longer poisons later jobs.

**4. Barge-in stopped working mid-turn** (introduced by the tool loop below, caught before it
shipped). `respond` cleared the session's active-response handle even for a controller it did not
own, so after the assistant spoke a holding line, an interrupting caller was talked over by the
rest of the turn. The turn now owns its controller end to end.

## Delivered this session: runtime tool execution

The runtime could previously only run an Assistant with **no tools**, which is almost none of
them — and Squad handoffs *are* tool calls, so Squad execution was blocked behind this.

- The adapter contract carries tool definitions, tool calls and tool results. Conversation
  history gained a `tool` role so results survive into the next model turn.
- `RuntimeSession` runs a bounded, abort-aware loop: model → tools → model → speech. A model
  that answers every result with another call is stopped rather than holding the turn open.
- `endCall` executes: the assistant speaks its farewell first, then the session ends with
  `assistant_ended`. Ending first would cut the caller off mid-word.
- A hallucinated tool name is reported back as a recoverable tool error, never a dropped call.
- Disabled tools are never advertised, and tools with no runtime path are refused at admission
  rather than promised to the caller and silently skipped.

Not done: HTTP `function` tools, `transferCall`, `dtmf`, and integrations. Those are refused at
admission, so nothing fails on a live call.

## Known debt, deliberately untouched

- **Provider keys are platform-level env vars**, not per-organization encrypted credentials. A
  customer cannot bring their own key and org-level spend is not attributable. The
  `organization_credentials` machinery already exists. This should be a deliberate decision.
- A competitor's name appears as a literal in the `VoiceProvider` union in
  `acalys-assistant.ts`, against the standing rule.
- Twelve frontend modules still use `localStorage` as a system of record.
- The three Squad handoff plans have no editor UI — validated, stored and carried through, but
  reachable only via the API.

## Handoff prompt

```text
Continue ACALYS. Read docs/SQUADS_SLICE_STATUS_AND_HANDOFF.md first — it has the full state.

WHERE THINGS STAND
Squads (Phase 3B.1) is COMPLETE and committed as 8ed6741. The runtime plane runs a web call
end to end: LiveKit realtime, Deepgram transcription, OpenAI turns, TTS, barge-in, and a
media worker holding a PostgreSQL-fenced execution lease. Runtime tool execution landed this
session for `endCall`. Backend unit + contract: 53 files / 523 tests. Do not redo this work.

THE NEXT BIG CHUNK, in priority order

1. HTTP FUNCTION TOOLS in the runtime. The tool loop, the adapter contract and the admission
   gate are all in place; `function` is simply refused at admission today. This is the
   largest remaining capability gap and it is a SECURITY slice, not a plumbing one: SSRF
   with DNS rebinding protection and connection pinning (the webhook publisher already has a
   working pattern to follow), per-tool timeouts, bounded response sizes, encrypted secret
   headers that never reach logs or history, and idempotency for retried calls. Reusable
   Tool bindings resolve through the version the Call was admitted with, never latest.

2. SQUAD RUNTIME EXECUTION. Now unblocked: a handoff IS a tool call. One call session, one
   active member at a time, control passing silently without dead air. The control-plane
   contracts already exist and are what the runtime must implement against —
   contextEngineeringPlan (how much history replays), variableExtractionPlan (what is
   carried), rejectionPlan (when a handoff is refused), and the four handoff message phases
   with their variants.

3. TELEPHONY: transferCall and dtmf, then SIP/PSTN inbound and outbound. Do not start this
   before (1) and (2) — a web call is the cheapest place to get turn-taking right.

4. PER-ORGANIZATION PROVIDER CREDENTIALS. The runtime uses platform env keys today, so a
   customer cannot bring their own and spend is not attributable per org. Resolve the
   Assistant's credential at admission, decrypt only in the worker, and never let it reach
   logs, history, audit or outbox.

5. THE REMAINING CONTROL-PLANE DOMAINS: Files/Knowledge Base (the durable job engine exists
   and still has no consumer), Campaigns, Evals, monitoring, analytics, usage and billing.

6. THE LOCALSTORAGE BACKLOG — twelve frontend modules. Squads is the worked example.

METHOD — NOT NEGOTIABLE
- Depth-first. One slice to full production depth — persistence, invariants, services, APIs,
  security, concurrency, tests — then accept, then the next. Subdivide rather than leave a
  boundary half-done. Never auto-start another major feature.
- Org context comes from the authenticated principal, never the request body.
- Never weaken a database invariant to make a test pass. When a pre-existing test fails
  against a new invariant, the fixture is what is wrong.
- Refuse at ADMISSION what the runtime cannot do. A rejection before the call starts is a
  Call that never happens; the same rejection later is a Call with a person on it, failing
  part-way through a sentence.
- Forward migrations only.
- Report test results truthfully: implemented / statically reviewed / executed-pass /
  executed-fail / unverified. Never claim PASS for something you did not run. Prove triggers
  and locking on real PostgreSQL, never SQLite.
- Competitors are capability references only. Never named inside Acalys code.

ENVIRONMENT
PostgreSQL 18 and Redis run in Docker (backend-postgres-1, backend-redis-1). A dev backend
may hold port 4100 — the e2e harness takes ACALYS_E2E_BACKEND_PORT / _NEXT_PORT / _TLS_PORT
so it can run beside it. Backend integration takes ~11 minutes; background it. psql is not
installed here; a shim forwarding to `docker exec backend-postgres-1 psql` makes the browser
suite runnable. frontend/.env.local exists locally, is gitignored, and makes one structure
test fail here but not in CI — leave it alone.
```
