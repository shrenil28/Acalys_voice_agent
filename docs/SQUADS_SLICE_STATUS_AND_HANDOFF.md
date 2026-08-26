# Acalys — status and handoff

Branch `slice/3b1-squads-persistence`. Updated 27 August 2026.

## Verdict

**Phase 3B.1 (Squads) is complete end to end** — database invariants, service, API, OpenAPI,
RBAC, events, and a frontend that reads and writes the control plane instead of `localStorage`.
Proved in a real browser: a Squad built in the editor survives a reload in a context with no
stored state at all.

The next work is **not** more Squads. It is the runtime plane, which does not exist yet.

## Executed test evidence

Run on this machine against PostgreSQL 18 and Redis in Docker.

| Suite | Result |
|---|---|
| Backend integration | **41 files / 381 tests / 0 failed** |
| — of which `squads.e2e.spec.ts` | **29 / 29** |
| Backend unit + contract | 48 files / 463 tests |
| Frontend behavior | 17 files / 220 tests |
| Playwright browser suite | **39 passed / 0 failed** |
| Lint · typecheck · build (both) | clean |

Frontend structure is 20/21: `runtime environment files are excluded from the source tree`
fails only because `frontend/.env.local` exists on this workstation. It is gitignored, so a
fresh clone and CI pass. Left in place because the local dev stack reads it.

`psql` is not installed on this machine, and five e2e specs shell out to it for fixtures. A
one-line shim forwarding to `docker exec backend-postgres-1 psql` makes the suite runnable
locally; CI has a real client and is unaffected.

## What Phase 3B.1 delivered

**Database (`0032_squad_composition.sql`, `0033_squad_handoff_default_result.sql`)**

- `squad_members`, `squad_handoff_tools`, `squad_handoff_destinations`; `squads` gains
  `overrides`, `variables`, `revision`.
- Composite org-scoped foreign keys throughout: a Squad assembled across organizations cannot
  be stored even through direct SQL.
- A member is a saved Assistant **or** an inline transient one — never both, never neither.
- Destination shape must match its kind (`member` / `dynamic` / `squad`).
- A handoff must resolve to a member of the same Squad (trigger).
- A Squad's entry Assistant must be one of its members — a **deferred** constraint trigger, so
  the Squad and its entry member must be written in the same transaction.

**API** — six endpoints under `dashboard/v1/squads`, fully documented in OpenAPI. Optimistic
concurrency by `ETag`/`If-Match`. Composition replacement is a `PUT` of the whole graph,
serialized per Squad by advisory lock, because a canvas save is one edit to one object.

**Handoff plans are typed contracts, not free-form JSON.** `contextEngineeringPlan`,
`variableExtractionPlan` and `rejectionPlan` were open objects the control plane waved through.
They now have real schemas: how much history travels (`full` / `none` / `last-n` / `summary`),
which variables cross, what is extracted and with what type, and when a handoff is refused.
Contradictory combinations are rejected with a field-level error rather than stored.

**Frontend** — `use-squads.ts` is a server-backed working copy with an explicit save. Every
field round-trips, including the three plans and the two destination kinds the canvas cannot
draw: dropping those would have erased configuration on the next unrelated edit.

## Defects found and fixed along the way

1. **The integration harness could wedge itself permanently.** The schema reset ran
   `DROP SCHEMA public` and `CREATE SCHEMA public` as two round trips; a killed run left the
   database with no `public` schema and every later run failed. Now one transactional statement
   with `IF EXISTS`.
2. **A regression from this slice.** Four pre-existing Call specs began failing because their
   Phase 1B.1 fixtures insert a memberless Squad, which the new entry-is-member trigger
   correctly rejects. The invariant was kept; the obsolete fixtures now go through a shared
   `tests/helpers/squad-fixtures.ts`.
3. **Six routes were undocumented and nothing noticed.** The OpenAPI coverage test compared
   against a hand-maintained list. It now derives routes from the Nest module graph, and
   immediately found three more undocumented routes beyond Squads.
4. **`.strict()` does not reject `__proto__`.** Zod decides whether a key is known by looking it
   up on the shape object, and that lookup finds inherited members — so the key was silently
   dropped rather than reported. Fastify's parser already rejects `__proto__` (400), but
   `prototype` reached the schema. Request bodies are now screened before parsing.
5. **The Save button's accessible name was "Save Unsaved changes"**, because the indicator dot
   carried its own `aria-label` inside the button.

## Known debt, deliberately untouched

- A competitor's name appears as a literal in the `VoiceProvider` union in
  `acalys-assistant.ts`, against the standing rule. Pre-existing and load-bearing across the
  Assistant editor, so it is its own slice.
- Twelve other frontend modules still use `localStorage` as a system of record.
- The three handoff plans have no editor UI yet — they are validated, stored, and carried
  through, but only reachable via the API.

## Handoff prompt

Paste this into a fresh session to continue.

```text
Continue ACALYS. Read docs/SQUADS_SLICE_STATUS_AND_HANDOFF.md first — it has the full state.

WHERE THINGS STAND
Phase 3B.1 (Squads) is COMPLETE and accepted: migrations 0032 and 0033, the squads module,
six documented endpoints, typed handoff plans, and a frontend wired to the control plane.
Backend integration 41 files / 381 tests / 0 failed. Playwright 39 passed / 0 failed.
Lint, typecheck and build clean on both sides. Do not redo this work.

The control plane now covers: identity, orgs, RBAC, API keys, credentials, Assistants and
Tools with drafts and immutable versions, Calls with durable dispatch, Phone Numbers,
Squads, webhooks with outbox delivery and replay, and audit.

THE NEXT BIG CHUNK, in priority order

1. THE RUNTIME PLANE. This is the product's core capability and it does not exist. Nothing
   executes an Assistant or a Squad today; the control plane stores truth about calls that
   never happen. Start with the narrowest end-to-end slice that makes ONE web call real:
   LiveKit room lifecycle behind a Realtime adapter, a Transcriber adapter, a Model adapter
   driving turns, a Voice adapter, and barge-in. Provider behaviour lives behind adapters —
   the domain speaks Acalys concepts so providers stay replaceable. Runtime executes the
   PUBLISHED version resolved at admission, never editor state. Do not start SIP/PSTN until
   a web call works end to end.

2. SQUAD RUNTIME EXECUTION, once (1) exists. A Squad is one call session with one active
   member at a time; handoffs pass control silently without dead air. The control-plane
   contracts are already in place and are what the runtime must implement against:
   contextEngineeringPlan (how much history replays), variableExtractionPlan (what is
   extracted and carried), rejectionPlan (when a handoff is refused), and the four handoff
   message phases with their variants.

3. THE REMAINING CONTROL-PLANE DOMAINS, roughly in dependency order: Files/Knowledge Base
   (the durable job engine exists and has no consumer yet), Campaigns, Evals and Eval Runs,
   monitoring, analytics, usage and billing.

4. THE LOCALSTORAGE BACKLOG. Twelve frontend modules still use localStorage as a system of
   record. Squads is the worked example of how to convert one: server-backed working copy,
   explicit save, revision as If-Match, and a mapping layer with round-trip tests proving
   nothing is dropped.

METHOD — NOT NEGOTIABLE
- Depth-first. One slice to full production depth — persistence, invariants, services, APIs,
  security, concurrency, tests — then accept, then the next. Subdivide labels rather than
  leave a boundary half-done. Never auto-start another major feature.
- Org context comes from the authenticated principal, never the request body.
- Never weaken a database invariant to make a test pass. When a pre-existing test fails
  against a new invariant, the fixture is what is wrong — that happened twice this slice.
- Forward migrations only.
- Report test results truthfully: implemented / statically reviewed / executed-pass /
  executed-fail / unverified. Never claim PASS for something you did not run. Prove triggers
  and locking on real PostgreSQL, never SQLite.
- Competitors are capability references only. Never named inside Acalys code.

ENVIRONMENT
PostgreSQL 18 and Redis run in Docker (backend-postgres-1, backend-redis-1). A dev backend
may already hold port 4100 — the e2e harness takes ACALYS_E2E_BACKEND_PORT / _NEXT_PORT /
_TLS_PORT so it can run beside it. Backend integration takes ~11 minutes; background it.
psql is not installed here; a shim forwarding to `docker exec backend-postgres-1 psql` makes
the browser suite runnable. frontend/.env.local exists locally, is gitignored, and makes one
structure test fail here but not in CI — leave it alone.
```
