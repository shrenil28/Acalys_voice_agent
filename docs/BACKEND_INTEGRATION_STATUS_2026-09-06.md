# Backend integration status — 6 September 2026

## Release verdict

**IN PROGRESS — NOT A COMPLETE VAPI CLONE OR A PRODUCTION RELEASE.**

This checkpoint preserves the supplied frontend and newer runtime implementation, and adds
phone-number registration management. It does not implement every remaining product domain.
The existence of a page, configuration field, API route, or successful build is not proof of
provider execution or production readiness.

## Source reconciliation

The GitHub branch list was inspected through the connected repository integration.

| Source | Head | Observation |
| --- | --- | --- |
| main | d11ade0e9ac084b7216e7e8274dd1191b6fc3078 | August 26; behind runtime implementation |
| slice/3b1-squads-persistence | dbb5d282bc6354025d3ddf464f7966e8a3fdfa32 | September 5; newest implementation branch inspected |
| Uploaded Acalys_voice_agent-main(1).zip | ZIP, no Git commit asserted | Contains all 870 branch files: 848 exact Git blob matches, 22 changed files, plus additional work |

The ZIP includes migrations 0050–0052 and arrival/runtime work beyond that branch. It is the
working baseline; replacing it with the branch would discard that work. No GitHub branch was
mutated, pushed, or merged. A raw Git checkout was unavailable because the private repository
requires Git credentials in this shell; the connected GitHub API supplied branch and tree data.

Historical ledgers remain as evidence of their original checkpoints. Their descriptions of
missing Squads and missing LiveKit runtime are stale for this ZIP.

## Existing implementation, verified by source inspection

- NestJS/Fastify control plane; PostgreSQL authoritative state; Redis coordination.
- Organization-scoped authentication, sessions, role permissions and scoped API keys.
- Assistants, folders, private drafts, immutable published versions and tool bindings.
- Tools, drafts, versions, protected headers and a constrained executable HTTP tool runtime.
- Encrypted credentials, provider catalog foundation, keyring and rotation tooling.
- Calls, filters, schedules, admission, dispatch claims, capacity, fencing and recovery.
- Durable jobs, transactional outbox, webhook subscriptions, delivery history and replay.
- Persisted Squads, public Squad endpoints, frozen graph admission and multi-assistant handoffs.
- LiveKit web runtime with Deepgram transcription and OpenAI model support. Voice support is
  limited to the adapters listed in runtime-pipeline-support.ts; the UI catalog is broader.
- Recording, transcript, context history and arrival primitives, including the ZIP's C4D work.

These are implementation observations, not a new acceptance claim for every path.

## This checkpoint's changes

### Phone-number registration management

The old form generated a random US number, dropped submitted carrier credentials, and wrote
browser-local entities. Registration now uses PostgreSQL-backed dashboard endpoints:

| Method | Route | Behavior |
| --- | --- | --- |
| GET | /dashboard/v1/phone-numbers | Tenant-scoped keyset pagination and literal search |
| POST | /dashboard/v1/phone-numbers | Register Twilio, Vonage or Telnyx connection metadata and encrypted credentials |
| GET | /dashboard/v1/phone-numbers/{id} | Safe projection plus revision ETag |
| PATCH | /dashboard/v1/phone-numbers/{id} | Label/SMS configuration with mandatory matching revision |
| DELETE | /dashboard/v1/phone-numbers/{id} | Soft-delete unactivated registration and erase provider credentials |

- Migration 0053 adds registration metadata, encrypted secret columns, bounded revisions,
  uniqueness and direct-SQL guards while retaining existing records as `legacy`.
- Credentials use AES-256-GCM with organization/number-bound AAD. The encryption-domain registry
  includes these columns so key inventory and rotation cannot silently omit them.
- Registration requires an Idempotency-Key. Concurrent replays return one original safe response;
  a changed request conflicts. The plaintext request is not retained in idempotency/audit/outbox.
- Owners/admins may register and edit; editors/viewers may read. Tenant identifiers come solely
  from the session. Foreign IDs and missing IDs return the same not-found class.
- The original frontend panels remain. API state replaces the local entity store. Import waits
  for success and retains errors and retry identity. Failed deletion retains the visible row;
  stale reloads cannot replace a committed edit. Organization changes remount the view.
- **Registration is not activation.** New rows explicitly remain `requires_setup`; Call admission
  rejects them. No provider ownership verification, provider routing change, PSTN/SIP activation,
  SMS execution, or number purchase is implemented by this registration path.
- The free-number and SIP forms remain visible but cannot fabricate a successful provisioning
  result. Existing legacy endpoints require provider reconciliation before edits.
- Provider-account credential rotation through the dashboard remains to be implemented; deleting
  an unactivated registration removes its stored credential, but does not release a carrier number.

### Verified reference behavior

Official Vapi pages consulted on September 6:

- https://docs.vapi.ai/phone-numbers/import-twilio
- https://docs.vapi.ai/api-reference/phone-numbers/create
- https://docs.vapi.ai/api-reference/phone-numbers/update
- https://docs.vapi.ai/api-reference/phone-numbers/list
- https://docs.vapi.ai/server-url

Vapi imports establish a provider-backed telephone resource usable for routing. The narrower
Acalys registration API is deliberately not presented as public `/phone-number` parity.
Full carrier integration must precede that compatibility claim.

## Remaining product work

Source inventory: 38 frontend pages; 19 feature directories. API-import counts are an inspection
aid only: an API import does not prove complete behavior, and localStorage may hold harmless UI
preferences. Each page still needs a control-by-control behavioral acceptance matrix.

| Area | Current gap |
| --- | --- |
| Phone Numbers and telephony | Ownership verification, provider adapters, durable provisioning/reconciliation, SIP/PSTN ingress and outbound transport, routing assignments, lifecycle callbacks, release and SMS |
| Files and Knowledge Base | Upload/object-storage domain, metadata, scanning/limits, ingestion jobs, retrieval and UI integration |
| Campaigns | Persistence, recipients/imports, scheduling, dispatch orchestration, cancellation, progress and reporting |
| Evals | Evaluation definitions, execution jobs, provider evaluation, results and comparisons |
| Simulations | Suite/run persistence, execution and truthful artifacts |
| Structured Outputs | Schema management, extraction execution, validation, retries and stored results |
| Boards and Metrics | Real query/aggregation APIs, dimensions, chart contracts, dashboard persistence |
| Monitoring | Issues, monitors, notifiers, rule evaluation and reliable delivery |
| Voice Library | Provider synchronization, selection, preview and provider-specific configuration |
| Settings | Remaining profile/org/member/integration behaviors and server persistence |
| Billing | Usage accounting, money ledger, metering reconciliation and billing integration |
| Provider breadth | Runtime adapters for the additional selectable model/transcriber/voice providers |
| Runtime server parity | Complete verified event lifecycle and Tool/Assistant/Phone/Account routing precedence |
| Developer parity | Remaining public resource endpoints, executable OpenAPI compatibility and final SDK/code export |
| Operational release | Real database upgrade/concurrency tests, browser E2E, carrier/provider calls, container verification, load/failure exercises and deployment configuration |

### Additional confirmed release risk discovered

> **CLOSED on 8 September 2026 by Phase 3A.1 Rounds 1 and 3D.** All four `keyVersion !== 1`
> guards are removed and key rotation now works against published Tool headers. The
> "end-to-end integrity review" this entry called for is what found the defect was deeper than
> described: besides the envelope-hash comparison, migration `0005` made
> `tool_version_http_headers` refuse EVERY update, so a rotation never completed at all despite
> the table being enumerated as a rotation domain -- the worker failed on its first row.
> Migration `0059` narrows that rule to permit exactly a re-encryption (ciphertext, IV, tag and
> a genuinely CHANGED key version move together; identity, name, position and the published
> envelope hash stay immutable), and the removed runtime comparison was first shown, scenario by
> scenario, to defend nothing the AAD does not. See
> `docs/PHASE_3A1_PROVIDER_CREDENTIAL_LEDGER.md` Round 3D.

Several credential/tool readers still reject every `keyVersion !== 1`, even though the encryption
service and rotation tooling support additional loaded keys. Locations include CredentialService,
ToolService, ToolVersionService and RuntimeToolResolutionService. This can reject legitimate
rotated credentials. Published tool headers also compare encrypted-envelope hashes, so rotation
compatibility needs an end-to-end integrity review rather than deleting checks mechanically.
This pre-existing defect is recorded and **not fixed** in this checkpoint.

## Verification

Baseline before edits:
- Backend typecheck passed.
- Backend unit: 848/848 passed.
- Backend contract: 101/101 passed.

After production changes:
- Backend unit: 856/856 passed, including 8 new registration/security tests.
- Backend contract: 101/101 passed; module-graph route coverage includes every new route.
- Backend lint and production build passed.
- Frontend existing behavior: 291/291 passed.
- New frontend phone behavior: 5/5 passed.
- Frontend production build passed, including static generation and TypeScript.
- Final typecheck/lint and archive hygiene results are recorded in VERIFICATION_RESULTS.md.

Authored but not executed: 8 PostgreSQL integration tests for persisted encrypted registrations,
concurrent idempotency, duplicate imports, cross-tenant isolation, revision races, credential
removal, direct-SQL tampering and live role enforcement. The full PostgreSQL suite, migration
upgrade rehearsal and real-provider/browser E2E were not run. This environment lacks PostgreSQL,
Redis and Docker executables; system package installation failed due process permission limits.
Do not substitute an in-memory fake for those release gates.

## Next implementation boundary

Complete real phone-provider ownership verification and durable routing/provisioning against the
existing LiveKit/Call admission architecture, then run PostgreSQL 18/Redis integration and a real
carrier call. Preserve the frozen runtime and arrival invariants. Resolve the key-rotation reader
and published-header integrity problem before treating rotation as operationally safe. Continue
through Files/KB and the remaining domain matrix without calling a CRUD-only surface complete.
