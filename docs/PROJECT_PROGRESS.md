# Acalys project progress

## Final objective

Build a complete production-grade Vapi-compatible voice-AI platform, not merely a dashboard or backend prototype. Observable Vapi-compatible behavior includes APIs, routes/URLs where applicable, dashboard workflows, realtime voice runtime, telephony/provider integration, security, reliability, operational quality, and edge-case handling.

The existing Acalys frontend is a product/UI specification and its visual identity must be preserved. Existing components/layouts should be retained; missing Vapi-compatible UI may be added using the same design language.

## Current orchestration state

- Canonical repository: `shrenil28/Acalys_voice_agent`
- Canonical branch: `main` (the repository intentionally maintains one branch)
- Fresh root checkpoint: `704f7d5596196ae56a48af77dbd6fa302d7078d6`
- Last accepted checkpoint: **Current-scope production hardening** (auth/API-keys/idempotency/outbox-webhooks/durable-jobs DB-owned invariants + SSRF/redaction/info-disclosure fixes) at `41fd76e25b36efc96eb5bc750c00e66a7f3ffc92`
- Canonical acceptance: GitHub Actions run `32775337320` passed every job (`backend`, `frontend`, `playwright-e2e`, `production-boot-gateway-smoke`, `repository-hygiene`, `containers`) on that exact `main` SHA
- This checkpoint also retroactively closes canonical CI acceptance for Phase 1B.2.2A/1B.2.2B and Phase 2 (outbox publisher, durable job engine, webhook settings+delivery-log), which were carried as "locally complete, canonical CI pending" through several prior entries — all of that code rode along unchanged to this green run.
- Current micro-slice: **none in progress** — Phase 2C.4 is canonically accepted at `0a89700` (run `32848054398`), with its OpenAPI contract closure accepted at `7f24866` (run `32853476617`). Both runs were green on every job, first attempt.

## Immediate next action

Phase 2C.3A is canonically accepted (run `32795563975`). Continue:

```text
Phase 2C.1  Platform event catalog + org event subscriptions   <- ACCEPTED
        v
Phase 2C.2  Webhook delivery replay                            <- ACCEPTED
        v
Phase 2C.3A Assistant destination override + routing resolver     <- ACCEPTED
Phase 2C.4  Assistant Runtime Server configuration foundation     <- ACCEPTED
Phase 2C.3B Phone Number destination layer                        <- blocked on Phone Numbers backend
        v
Phase 3     Credentials / provider resources / voice library
```

## Two outbound systems, deliberately separate

Acalys now has two outbound systems. They share low-level HTTP/SSRF primitives and nothing
else. Collapsing them would be the single most damaging change anyone could make here.

```text
PLATFORM EVENTS                          RUNTIME MESSAGES
common/events/event-catalog.ts           common/runtime/runtime-message-catalog.ts
control-plane facts about a resource     live-call runtime truth
"assistant.updated", "call.queued"       "runtime.call.status.updated"
routed by CURRENT configuration          routed by the RESOLVED IMMUTABLE version
assistants.platform_webhook_url          assistants.runtime_server
delivered today                          NOT delivered -- no voice runtime yet
```

The catalogues already collided once on `call.status.updated`, and both will keep wanting
`call.*` and `tool.*`, so every runtime message is namespaced under `runtime.` and a test
enforces the namespaces stay disjoint.

**Nothing may fabricate a runtime message from control-plane activity.** A Call becoming
`dispatched` is not a runtime call-status event. Runtime messages must come from real
runtime truth when the voice runtime exists.

## Runtime Server: what is deferred, and why

| Capability | Status | Blocking dependency |
|---|---|---|
| Runtime HTTP delivery | Deferred | No voice runtime exists |
| Phone Number precedence layer | Blocked | No Phone Number backend domain |
| Tool precedence layer | Deferred | No runtime Tool execution boundary |
| Static egress addresses | Modelled, refuses to enable | Acalys operates no fixed egress range |
| Encrypted request-body paths | Modelled, refuses to enable | Acalys has no payload encryption plan |

None of these is faked. The last two are rejected at both the application and database
layers rather than stored inert, so the API never returns a configuration implying an
operational guarantee Acalys is not providing.

See `docs/RUNTIME_SERVER_PARITY_LEDGER.md` for the full capability-by-capability record,
including every intentional divergence from the reference platform and its reason.

Subscriptions came first deliberately: the catalog, delivery-time filtering and machine-readable reason codes are primitives that both replay and later destination-specific configuration consume. Replay proved that out -- it consumed the 2C.1 reason codes and subscription evaluator directly rather than needing its own.

**Replay ownership model** (the load-bearing decision of 2C.2, documented in migration `0028`):

```text
webhook_replay_requests   = domain / audit truth (who replayed what, why, outcome)
outbox_events replay row  = execution scheduling (reuses the existing publisher's
                            lease, fencing, retry, backoff and crash recovery)
webhook_deliveries        = per-attempt network truth (0026 triggers UNCHANGED)
```

The replay executes through a NEW outbox row rather than its own claim/lease queue because migration `0026` binds every delivery row to its parent outbox row's current attempt generation. Hanging replay deliveries off the ORIGINAL event row would have required relaxing that binding -- the strongest invariant the hardening checkpoint added. A separate execution row keeps every one of those triggers untouched and adds no second generic queue system.

**Per-Phone-Number webhook overrides are blocked, not deferred by preference:** Phone Numbers has no backend domain yet (see `docs/IMPLEMENTATION_STATUS.md`), so an override cannot be built against a resource type that does not exist server-side. It re-enters scope when Phone Numbers itself is implemented.

**Acalys platform events are not Vapi `serverMessages`.** Vapi server messages (`end-of-call-report`, `tool-calls`, `status-update`, `hang`, ...) are per-Assistant *runtime* messages with Tool -> Assistant -> Phone Number -> Organization destination precedence, already stubbed in `frontend/src/features/assistants/tabs/AssistantAdvancedTab.tsx`. They are a separate contract to be implemented at the Assistant/runtime boundary using the real Vapi taxonomy. Do not conflate the two or retrofit these control-plane event names onto that surface.

Canonical CI acceptance evidence on 25 August 2026:

- Current-scope production hardening checkpoint (see `docs/CHECKPOINT_LEDGER.md` for the full ledger entry) reviewed, independently reproduced end-to-end on Node 24.19/PostgreSQL 18/Redis rather than taken on its own bundled audit doc's word, merged, and pushed through to canonical GitHub Actions acceptance (run `32775337320`, every job green);
- three real bugs were caught and fixed only because the process didn't stop at local-green: (1) the hardening pass's own exception-filter change had silently dropped error messages/stacks from internal-error server logs instead of reusing the redaction helper it introduced for that purpose; (2) a transitive `js-yaml` high-severity Dependabot DoS advisory surfaced on push, fixed by bumping `@nestjs/swagger` to 11.4.7; (3) canonical CI's `playwright-e2e` job failed on two E2E fixtures that predated migration `0026`'s new session-lifecycle trigger and tried to backdate an existing session's now-immutable `created_at`/`expires_at` via UPDATE — fixed by reconstructing the fixture row pre-aged via DELETE+INSERT instead, verified 16/16 locally against the exact CI setup before pushing;
- a fourth, genuinely pre-existing bug (unrelated to the hardening pass, dating to migration `0019`) then surfaced on the *next* canonical CI run: `cancelCall` unconditionally overwrote a `retry_wait` dispatch attempt's already-committed, trigger-immutable `completedAt`, which `call-dispatch-ack-failure-authority.e2e.spec.ts`'s ack-vs-failure race test happened to hit for the first time on that run; fixed to preserve the attempt's existing `completedAt`, verified with 8 consecutive full local reruns (64 race trials, zero failures) before the final push landed clean;
- this also retroactively carries Phase 1B.2.2A/1B.2.2B and Phase 2 (outbox publisher, durable job engine, webhook settings+delivery-log) to canonical CI acceptance, since none of that code changed in this checkpoint and it rode along to the same green run.

Local current-micro-slice evidence on 24 August 2026:

- Phase 1B.2.2B added the `CallTransportProvider` contract, capability-gated idempotency, canonical bounded status outcomes, the durable `transport_dispatch_attempted_at` intent marker, `StubCallTransportProvider`, and `CallDispatchOrchestratorService` (see prior entry for detail — unchanged);
- Phase 2 outbox publisher: a crash-recoverable publisher for the already-existing `outbox_events` table (SKIP LOCKED batch claiming; a lease so a dead worker's stuck `processing` rows are reclaimed; exponential-backoff retry; dead-letter on non-retryable/exhausted attempts) delivering to an org's `default_server_url`, HMAC-SHA256-signed with a lazily-generated, AES-256-GCM-encrypted-at-rest per-org signing secret (reusing the same encryption primitive as provider credentials);
- SSRF-guarded: the existing store-time `isPublicHttpsUrl` is joined by a new delivery-time `resolvePublicHttpsAddresses` that re-resolves DNS and rejects any private/reserved address, pinning the actual TCP connection to the validated address so a DNS-rebinding race can't bypass it; redirects are never auto-followed;
- deliberately narrow: org-default delivery only, no per-Assistant/Phone-Number override, subscriptions, delivery-log UI, replay, secret rotation, or dashboard API to edit `default_server_url` (that belongs to the later organization-settings phase) — tests configure the URL directly;
- caught and fixed our own regression during the outbox slice: an edit to `tests/unit/outbound-http.spec.ts` overwrote it without reading the existing file first, silently dropping its header-injection (`isSafeHttpFieldName`/`isSafeHttpFieldValue`) coverage; restored and merged before committing;
- also added the generic durable job engine (`pending -> leased -> (retry_wait -> leased)* -> succeeded | dead_letter | cancelled`): SKIP LOCKED batch claiming with an optional kind filter, hashed lease tokens, DB-clock-authoritative expiry, exponential-backoff retry, dead-letter, concurrent-safe recovery. Deliberately narrower than the Call dispatcher (no capacity/schedule-window concepts) and has no consumer yet — foundational for Files/KB, Campaigns, Evals, Simulations, Structured Outputs;
- the durable-job test suite caught and fixed two real bugs before commit: the naive "expired lease cannot be renewed" trigger also blocked the legitimate lease-clearing that happens when a row transitions out of `leased` on release/recovery/completion (fixed by scoping it to only fire when the row still claims `leased` afterward), and the lease-shape check alone didn't stop a forged `worker_id`/token-hash substitution while a row still claimed to be `leased` (fixed with an explicit ownership-immutability check);
- closed the two gaps explicitly flagged as deferred in the outbox publisher slice: added `GET`/`PATCH dashboard/v1/organization/webhook-settings` (view/set `default_server_url`, RBAC-gated on the pre-existing `org:read`/`org:write` grants -- `org:write` added to the admin role, matching its other `:write` grants) and `POST .../rotate-secret`, plus an append-only `webhook_deliveries` history (one row per delivery attempt, deliberately excluding the payload body since it already lives on `outbox_events`) exposed via `GET .../webhook-deliveries` with keyset cursor pagination matching the existing Calls dashboard-list header convention (`x-next-cursor`/`x-has-more`/`x-total-count`);
- full RBAC matrix tested against the pre-existing role grants (viewer 403 on read/write/rotate, billing 200 read / 403 write, admin 200/200), tenant isolation, SSRF-unsafe/non-HTTPS URL rejection, secret rotation actually changing the HMAC signature, cursor tampering rejection, and append-only enforcement via direct SQL;
- full local validation: backend lint/typecheck/build clean; full integration sweep 35/35 files, 267/267 tests passing; `git diff --check` clean; canonical GitHub Actions CI remains pending for this working tree.

## Near-term roadmap boundary

After the foundational frontend/backend connection slices are accepted, the known control-plane boundary remains:

1. Calls querying/filtering complete end-to-end.
2. ~~Durable dispatcher eligibility/capacity/fairness/heartbeats/retries/reclaim/cancellation/dead-letter/security/direct-SQL gates.~~ Complete as of Phase 1B.2.2A; canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
3. ~~Provider-neutral `CallTransportProvider` (`dispatch` / `cancel` / `getStatus`).~~ Complete as of Phase 1B.2.2B; canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
4. Transactional outbox publisher / webhook platform: org-default delivery, settings API, secret rotation, delivery log, and current-scope hardening (DB-owned ownership fencing, SSRF DNS-pinning, secret-rotation disclosure) complete and canonically CI-accepted 25 August 2026 (run `32775337320`). Event-type subscriptions plus the platform event catalog complete and canonically CI-accepted as of Phase 2C.1 (run `32783913999`). Delivery replay complete and canonically CI-accepted as of Phase 2C.2 (run `32788298102`). Per-Assistant destination overrides with routing precedence (2C.3) still open; per-Phone-Number overrides remain blocked on the unimplemented Phone Numbers domain.
5. ~~Generic durable job state machine.~~ Complete as of Phase 2 slice 2 (no consumer yet); canonical CI acceptance confirmed 25 August 2026 (run `32775337320`).
6. LiveKit runtime sessions and web-call tokens.
7. SIP/PSTN/telephony adapters.

Do not skip foundational slices to start LiveKit early.

## Completion standard

A slice is complete only when every applicable boundary is implemented and validated: persistence, DB constraints, domain behavior, API contracts, auth/RBAC, tenant isolation, validation, idempotency, concurrency/races, failure recovery, durable jobs/events, secrets, OpenAPI, frontend wiring, filters/search/sort/pagination/URL behavior/states, observability, security, clean build, and adversarial tests.

## Dashboard persistence slice -- surfaces that looked saved but were not

The API Keys page had already been caught minting credentials into `localStorage` that
authenticated nothing. This slice audited the rest of the dashboard for the same defect class
and found it in four more places, all of which discarded a customer's work.

| Surface | What it did | What it does now |
|---|---|---|
| Assistant editor | every edit to `window.localStorage` | PATCHes each section's own endpoint |
| `duplicateAssistant` | deep-cloned locally, id from `crypto.randomUUID()` | server duplicate endpoint, idempotency key |
| `createAssistantFromTemplate` | built the Assistant in the browser | POSTs the template's whole configuration |
| Tools tab | hardcoded catalogue, attachments in component state | real catalogue, `PUT` tool-bindings |
| `reorderAssistants` | local only, no endpoint existed | `PUT /assistants/order`, one transaction |

**Only changed keys are sent** on a section PATCH: a whole-section write would overwrite a
concurrent edit to a field the form never touched. The returned ETag is held per Assistant and
sent as `If-Match`, so a stale editor conflicts rather than silently overwriting, and it lives
at module level because the editor unmounts as tabs change -- a revision forgotten on unmount
would make every save after it a blind overwrite.

**A field the API does not accept now throws** rather than being quietly dropped. Silently
dropping is how a form ends up looking saved while the value never left the browser, and that
failure should not return one field at a time.

The new `PUT /dashboard/v1/assistants/order` is folder-scoped, because `position` is only
meaningful within a folder -- the index and the advisory lock are both keyed that way. It takes
the same lock the move path takes, and that is tested under real concurrency rather than
asserted in a comment: a reorder racing a move into the same folder must leave every Assistant
holding a distinct position. `assistant.reordered` is registered as internal and not webhook
deliverable, following `assistant_folder.reordered`, since display order is presentation-only.

View state was the second half. Tabs and filters were component state, so a reload returned
defaults rather than what was being read -- `LogsView` already READ `?tab=` and never wrote it.
Converting the shared `useLogFilters` fixed time range, owners, filter chips and columns across
all five Logs panels at once. Two details that had to be right: a default is stored as the
ABSENCE of its parameter, which leaves a list whose default is non-empty no way to say "I
deselected everything" -- those write `none` explicitly; and a custom date range must land in
one navigation, since separate writes each read params from before the previous one committed.

### What green CI did not catch

All six jobs passed, and automated review then found **five defects behind that green run**:

1. `setAttachedTools([])`, a local panel reset in three places, had become a complete binding
   replacement -- silently detaching every Tool. In `openAssistant` it ran before the selection
   re-rendered, so navigating between Assistants detached every Tool from the one being left.
2. A dangling `$ref`: the reorder route referenced a schema that was never defined, because an
   edit's anchor existed only on another branch and the insert silently did nothing.
3. `maxHeight` went negative near the window's bottom edge -- a panel that opened and showed
   nothing.
4. The clamp fixing (3) then forced its minimum in windows shorter than the minimum, pushing
   the panel past the bottom edge.
5. A pinned Tool version read as "Latest" until its versions loaded, showing a binding the
   customer did not have and inviting them to save it.

Two guards were added so these classes cannot recur silently: a contract test walks the whole
OpenAPI document and asserts every `$ref` resolves, and the panel geometry is covered at a
normal window, at the bottom edge, and in a window shorter than the minimum. **Both were
verified to FAIL against the broken code** rather than assumed to be discriminating.

Green CI established that nothing regressed where a test already existed. The defects sat
exactly where none did.

**Canonical CI acceptance:** GitHub Actions run `32908769005` on PR #9 `622ed5b` -- all six jobs
green, automated review clean on the same commit.

### Deliberately not done

- Squad canvas: `onSave` clears the dirty flag without persisting the graph, and squads have no
  backend API -- only `squad.schema.ts`. Parked at the maintainer's direction.
- `customerPhone` now appears in the URL, and therefore browser history. Filters surviving
  reload was the requirement; this is a real change in where a customer's number can appear.
- Remaining filtered pages (Boards, Metrics, Voice Library, Members) and a unified time-range
  picker: a separate slice, not started.
## Phase 3A.1A -- credential families, kinds and rotation: verification and contract closure

Local evidence on 25 August 2026. The implementation half of 3A.1A (migration `0031`, the
capability policy, rotation under a row lock, Runtime Server eligibility enforcement, and the
removal of plaintext secrets from browser storage) was already committed. This entry records
closing the half that decides whether a slice is actually finished.

**Two real defects surfaced, both found by the new tests rather than by reading the code:**

1. `POST /dashboard/v1/credentials/{id}/rotate` returned **201**. Rotation creates nothing --
   the entire point is that the credential id is unchanged, so there is no Location to offer
   and a 201 tells a client a new credential exists. Now 200, fixed at the controller rather
   than by relaxing the test to accept whatever the framework happened to return.

2. **The OpenAPI document was describing an API that no longer existed.** It documented
   credentials as OAuth2-only: `tokenUrl`/`clientId`/`scope` required and non-null, no `hmac`
   or `bearer` variant, no `family`/`kind`/`capabilities`/`encryptionEnabled`, no capability
   query parameter, and no rotate path at all -- while the runtime accepted three kinds and
   returned nulls for two of the three OAuth2 fields. Under "OpenAPI is executable truth" that
   is a defect, not a documentation chore.

**What the database is now actually tested to enforce** (`credential-families-rotation.e2e.spec.ts`,
17 tests, a large part of it writing directly to PostgreSQL past every service, Zod schema and
guard, because a constraint only matters if something attempts to violate it):

```text
family = 'provider'    AND provider_key = 'custom-http'   -> 23514
family = 'server_auth' AND provider_key = 'openai'        -> 23514
kind   = 'basic'                                          -> 23514
kind   = 'oauth2'      AND token_url IS NULL / '   '      -> 23514
kind   = 'hmac'        AND scope = ''                     -> 23514
kind   = 'bearer'      AND token_url IS NOT NULL          -> 23514
family = 'provider'    AND provider_key not in catalogue  -> 23514 (trigger)
UPDATE ... SET family = 'provider'                        -> 23514 (trigger fires on UPDATE too)
```

Plus: a provider-family credential inserted by direct SQL is listed but carries no
capabilities, is absent from the `runtime_server_auth` picker, and is **rejected at the
Assistant attachment boundary** -- the picker is advisory, the attachment is what decides.

Rotation is covered for identity preservation (id, name, kind, createdAt unchanged, so nothing
referencing the credential needs re-pointing), ciphertext actually replaced rather than only a
timestamp moved, cross-tenant rotation returning 404 with a response indistinguishable from a
non-existent id so the pair cannot be used as an existence oracle, `credential:write` required
rather than `credential:read`, and no secret reaching the audit row.

Two concurrency tests, since the row lock exists for a reason: eight simultaneous rotations
must not leave ciphertext from one encryption beside another's IV or tag (undecryptable, not
merely stale), and rotate-versus-delete must be deterministic -- deletion wins the row, and a
rotation either committed first or observed the committed deletion and reported 404 without
writing a secret onto a deleted row.

**Query-plan evidence** for the eligibility path the migration added an index for, at
400,010 credentials across 2,000 organizations on PostgreSQL 18:

```text
Bitmap Index Scan on organization_credentials_org_family_kind_idx
  Index Cond: (org_id = ... AND family = 'server_auth')
  Buffers: shared hit=3        Execution Time: 0.310 ms
```

No sequential scan. Nothing is decrypted to answer eligibility, which is the whole reason
family and kind are plain indexed columns rather than something derived from secret contents.

**Executed locally:** backend lint clean, typecheck clean, build OK, 404/404 unit (7 new
migration-contract assertions for `0031`), 42/42 contract (6 new credential assertions),
345/345 integration across 39 files. Canonical GitHub Actions CI has not been run for this
working tree.

**Known open contract defect, deliberately left to its own slice:** `phase1-openapi.ts`
declares `openapi: "3.1.0"` but uses OpenAPI 3.0's `nullable: true` in 18 places for other
resources. 3.1 validators ignore that keyword, so those fields' nullability is currently
undocumented. The credential fields added here use the correct 3.1 `type: ["string", "null"]`
form. Repairing the other 18 touches unrelated resource contracts and their tests.

**Every CI job reproduced locally before push.** The workflow's six jobs were run against
this working tree rather than trusting the backend suites alone:

- `repository-hygiene`: passes against a clean `git archive` export of the commits. It fails in
  the live workspace only because untracked, gitignored `backend/.env` and `frontend/.env.local`
  exist locally (created 23 August 2026, before this slice began). Both are local-workspace
  conditions that a fresh CI checkout cannot reproduce -- proven by running the same script over
  the exported tree, where it passes, and where `frontend` structure tests go 16/17 -> 17/17.
- `frontend`: structure 17/17 (clean export), behaviour 80/80, lint, typecheck and build clean.
- `backend`: lint, typecheck, unit 404/404, contract 42/42, integration 345/345, build clean.
- `playwright-e2e`: **31/31 passed**, plus the credential-artifact hygiene check
  (`ARTIFACT_HYGIENE_OK`) -- no trace, video or screenshot emitted. This includes
  `assistant-runtime-server.spec.ts` "offers real organization credentials and persists the
  chosen one", which drives this slice's eligibility picker through a real browser.
- Migration `0031` applied **forward onto an existing database** that already carried 0001-0029,
  not merely onto a fresh schema, which is the upgrade path migration discipline actually
  requires.
- `production-boot-gateway-smoke` and the container-build jobs were NOT run locally.

Two environmental obstacles were worked around without touching the developer's machine: the
first E2E attempt silently proxied to a dev server that had been running for 17 hours on port
3000 (`run-auth-e2e.sh` makes its ports overridable for exactly this reason, so the harness was
moved to 3080/3543/4180), and this host has no `psql`, which CI installs on the runner -- calls
were forwarded into the postgres container by a scratch-directory shim rather than installing a
system package. Six E2E failures were attributable to those two causes and none to the code.

Canonical GitHub Actions CI acceptance is still pending; local reproduction is not a substitute
for the run on the real runner.
