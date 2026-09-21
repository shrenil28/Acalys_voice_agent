# Production readiness audit — 15 September 2026

Audited commit: `main` at `72c78ac`, after Function Tool parity P5.

## Verdict

**Not production-ready.** The code that exists has been built to a high standard:
- tenancy, concurrency and crash recovery are enforced by the database;
- secrets are write-only;
- rate limiting fails closed;
- migrations are gated by schema compatibility;
- every merge was reproduced on all six CI jobs.

What stops a release is not the quality of that code. It is five things outside it:
- no independent CI gate;
- known high-severity dependency advisories;
- no account-recovery or account-protection flows;
- dashboard screens that look finished but have no server behind them;
- a call path that has never run against real providers, and cannot yet dial an outbound phone number.

Every finding below comes with its evidence. Anything this audit did not examine is listed under *Not examined*.

## Owner decisions (15 September 2026)

| Finding | Decision |
| --- | --- |
| R1 | **A self-hosted GitHub Actions runner.** `ci.yml` keeps its jobs and runs on a machine the owner controls. Every merge since #46 gets one canonical run once the runner is live. |
| R3 | **All four for the first release:** email verification, password reset and change, invitations and roles, and MFA (TOTP). |
| R4 | **Refuse now, build next.** Outbound phone Calls and phone Campaigns are refused at admission with a named reason immediately. Outbound SIP dialing is then built as its own round. |
| R5 | **Hide until built.** Screens with no server domain are removed from navigation and routes, and each is restored when its domain exists. |
| Composer | **Keep for now (16 September 2026).** Composer (`/`) has no server behind it either, but it stays visible and is completed once more of the product is implemented. |
| R2, R8, R11 | No decision needed. R2 goes first. |
| R9 | **Short defaults the organization can extend (16 September 2026).** Content artifacts are deleted automatically after a default period unless the organization changes it, with a deletion flow and an audit record that keeps metadata but no content. The exact default periods are confirmed before R9 is built. |
| R10 | **First release includes M4 (speech pipeline), M5 (transcriber and model fallbacks) and Knowledge Base retrieval at runtime (16 September 2026).** Provider breadth (M7) is not first-release scope. |
| R12 | **Crash-only (16 September 2026).** On an unhandled rejection or uncaught exception, a process writes one final redacted log line and exits non-zero; the orchestrator restarts it, and work resumes from the lease heartbeat. Recorded in the deployment contract. |
| R13 | **Off in production by environment (16 September 2026).** Swagger UI and `/openapi.json` are served in development and test, and not in production unless `API_DOCS_ENABLED=true`; disabled paths answer 404. |

Still open: R6 (a staging environment).

## Findings, ranked

- **P0 blocks a release.**
- **P1 must be fixed before real customer traffic.**
- **P2 is hardening or accuracy work.**

| ID | Sev | Area | Finding |
| --- | --- | --- | --- |
| R1 | P0 | Release gate | No canonical CI. Every run since 13 September starts no job, because account payments failed. |
| R2 | P0 | Supply chain | 7 high and 11 moderate advisories in backend production dependencies. |
| R3 | P0 | Account security | No email verification, password reset, MFA, or member invitations and roles. |
| R4 | P0 | Telephony | Outbound phone Calls cannot be placed: nothing in the source creates an outbound SIP participant. |
| R5 | P0 | Product truth | Dashboard screens with no server domain behind them. |
| R6 | P0 | Real environment | The pre-production gate (a real key rotation, calls through real providers) has never been executed. |
| R7 | P1 | Observability | No metrics, tracing or error reporting. |
| R8 | P1 | Operations | The telephony and files workers have no health probe, and neither container image declares one. |
| R9 | P1 | Data lifecycle | No retention or deletion policy for Calls, recordings, transcripts or logs. |
| R10 | P1 | Runtime depth | One model, one transcriber, four voices. No speech pipeline (M4), no model or transcriber fallback (M5), no Knowledge Base retrieval at runtime. |
| R11 | P1 | Test reliability | Three recorded load-sensitive flaky tests. |
| R12 | P1 | Process safety | No declared policy for unhandled rejections or uncaught exceptions. |
| R13 | P2 | Exposure | Swagger UI and `/openapi.json` are served unauthenticated in every environment. |
| R14 | P2 | Documentation | The status documents are stale and contradict themselves. |
| R15 | P2 | Deferred from P5 | Squad handoff patterns are not bounded at publish, and the session is not tested end to end against the real resolved Tool set. |
| R16 | P2 | Supply chain | `@scarf/scarf` 1.4.0, pulled in by `swagger-ui-dist`, runs a postinstall script (`report.js`) that sends install analytics from every CI and container build. |

### R1 — no canonical CI (P0)

**Evidence.**
- `gh run list` shows every run on `main` and on the P3–P5 branches as `failure`.
- Every job's annotation reads: "The job was not started because recent account payments have failed or your spending limit needs to be increased."
- Since 13 September, merges have been accepted only by reproducing all six jobs locally.

**Why it blocks.** A release gate that only the author runs is not independent. The local harness has been rebuilt twice, once after a reboot, and it uses shifted ports and a smoke copy. Drift between it and `ci.yml` would not be visible.

**Decision needed.** Choose one:
- restore GitHub Actions billing;
- move `ci.yml` to a self-hosted runner;
- adopt another CI provider.

Whichever is chosen, every merge since #46 should then run once on the canonical gate.

### R2 — dependency advisories (P0)

**Evidence.**
- `npm audit --omit=dev` against the official registry:
  - backend: 7 high, 11 moderate, 0 critical;
  - frontend: 0.
- All of them come through the LiveKit agents plugins, `@livekit/agents-plugin-{deepgram,elevenlabs,openai}` (≤ 1.6.0):
  - OpenTelemetry: the Jaeger propagator's denial of service on a malformed header, and unbounded Baggage allocation;
  - `sharp` / libvips: CVE-2026-33327, -33328, -35590 and -35591.
- npm reports non-major fixes: the plugins at 1.8.1, plus direct OpenTelemetry upgrades.
- Local note: this machine's global `~/.npmrc` points at `registry.npmmirror.com`, which does not implement the audit endpoint, so a plain `npm audit` here fails silently. The repository's `.npmrc` files are clean.

**Fix.** A dedicated upgrade slice:
- plugins to ≥ 1.8.1, and a regenerated lockfile;
- the runtime worker's adapter tests, and a real media smoke under R6;
- an audit gate added to CI, so a new high advisory fails the build.

### R3 — account security (P0)

**Evidence.**
- The auth controller exposes only `signup`, `login`, `logout`, `logout-all`, `session`, `sessions`, `DELETE sessions/:id`, `create-organization` and `switch-organization`.
- There are no routes for:
  - email verification;
  - password reset or change;
  - MFA;
  - member invitations, roles or removal.
- The Settings screens for members, profile, organization, billing and integrations call only the credentials and webhook APIs; the rest is client state.

**Why it blocks.** A customer who loses their password has no recovery. An account whose email was never verified can be created in someone else's name. An organization cannot add or remove a teammate. There is no second factor for accounts that hold provider keys and call audio.

**Decision needed.** The identity scope for a first release:
- email verification;
- password reset;
- invitations and roles;
- MFA: TOTP, or delegated SSO.

### R4 — outbound phone Calls are not executable (P0)

**Evidence.**
- `LiveKitWebCallTransportProvider.dispatch` provisions a runtime room only.
- `livekit-sip-admin.adapter.ts` implements only `observe`, `create/update/deleteInboundTrunk` and `create/deleteDispatchRule`.
- Nothing in `backend/src` creates an outbound SIP participant or outbound trunk.
- Inbound SIP routing and Twilio number administration exist.

**Why it blocks.** An outbound phone Call, and therefore every phone Campaign, can be admitted and dispatched but never dials the customer. This needs to be confirmed against a real carrier under R6. Until it is fixed, the product must not offer outbound phone Calls as working.

**Decision needed.** Either build outbound SIP dialing (an outbound trunk per phone number, SIP participant creation, and carrier status fed back into the Call lifecycle), or refuse outbound phone Calls at admission with a named reason until it exists.

### R5 — screens with no server behind them (P0)

**Evidence.** In `frontend/src/features`, these areas import no API client and have no controllers in `backend/src`:
- Evals;
- Simulations;
- Metrics;
- Reporting Boards;
- Monitoring (issues, monitors, notifiers);
- Voice Library.

They run on fixtures and `localStorage`. Settings for members, profile, billing and integrations are the same (R3). `docs/IMPLEMENTATION_STATUS.md` already lists these as "product specifications, not evidence that their domains are complete".

**Why it blocks.** A customer cannot tell a working screen from a mock. Data they enter is lost with the browser.

**Decision needed.** Per area, one of:
- **hide:** remove from navigation and routes until built;
- **flag:** visible behind a "preview" label, and never persisted;
- **build.**

A release should ship none of them as if finished.

### R6 — the real-environment gate has never run (P0)

**Evidence.** Every box in `docs/RELEASE_GATE_PREPRODUCTION_CHECKLIST.md` is still unchecked:
- **D:** an executed encryption key rotation, with preflight counts, backfill and retirement;
- **E:** media over a real LiveKit deployment; inbound and outbound phone Calls; Squad handoffs on real media; recording, transcript and log artifacts end to end; deliberately induced provider failures; cleanup.

`GET /capabilities` reports blockers for any deployment without LiveKit, recording storage or egress. Every provider is exercised only through deterministic doubles.

**Decision needed.** A staging environment with real LiveKit, a real carrier number and provider accounts. The parts that need secrets are run by the environment owner, with evidence recorded as counts and states only.

### R7 — observability (P1)

**Evidence.**
- Logging is Fastify's logger plus the NestJS `Logger`.
- The backend has no metrics endpoint, no tracing and no error reporting of its own. OpenTelemetry packages appear only as transitive dependencies of the LiveKit plugins.
- The customer Call log and platform events exist. They are product features, not operator telemetry.

**Why it matters.** Nothing alerts on call failure rates, provider error spikes, a worker falling behind on leases, outbox backlog or database saturation. An incident would be discovered by a customer.

**Fix.**
- Service metrics: HTTP, dispatch, runtime sessions, provider failures by owner, outbox and job backlog, tool executions.
- Traces across API, dispatcher and worker.
- Error reporting with the existing redaction rules.
- Alert definitions.

### R8 — health probes (P1)

**Evidence.**
- `campaign-worker`, `structured-output-worker` and `tool-execution-worker` start the worker health server.
- `telephony-worker` and `files-worker` do not. Their only liveness signal is a database lease heartbeat, which an orchestrator cannot probe.
- `runtime-worker` is covered by LiveKit's agent framework, not by this server. In production mode `@livekit/agents` listens on port 8081, answering `/` with 200 or 503 from its own health check, and `/worker` with worker information. In development the port defaults to 0. *Corrected on 16 September 2026: the first version of this audit listed the runtime worker as having no probe.*
- Neither `backend/Dockerfile` nor `frontend/Dockerfile` declares a `HEALTHCHECK`.
- The API's `readyz` does check Postgres, Redis and schema compatibility.

**Fix.** Liveness and readiness endpoints on every worker (the event loop is responsive, the lease heartbeat is recent), and probes declared in the images or deployment manifests.

### R9 — data lifecycle (P1)

**Evidence.** Retention or purge logic exists only for:
- expired sessions (`session-reaper`);
- deleted files (`file.purge`);
- async Tool request bodies at terminal state.

Nothing expires or deletes:
- Calls and their transcripts;
- recordings;
- Call logs and message journals;
- structured outputs;
- webhook delivery history.

There is no organization or end-user data deletion path.

**Why it matters.** Call audio and transcripts are personal data. Under HIPAA and GDPR expectations, retention periods and deletion on request are obligations, not features.

**Decision needed.** Retention defaults per artifact, a per-organization override, and a deletion flow with audit.

### R10 — runtime depth (P1)

**Evidence.**
- `RUNTIME_ADAPTER_BUILDERS` executes the `openai` model, the `deepgram` transcriber, and the `acalys`, `deepgram`, `elevenlabs` and `openai` voices.
- Admission refuses everything else, which is safe but narrow.
- Not built:
  - the model-layer rounds M4 (endpointing, interruption, denoising) and M5 (model and transcriber fallback);
  - M6–M12.
- Query Tools (Knowledge Bases) are not executable at runtime: `docs/IMPLEMENTATION_STATUS.md` says "runtime retrieval injection … not covered".

**Why it matters.** Turn-taking quality and resilience to a single provider outage decide whether calls feel production-grade, independently of correctness.

**Decision needed.** Which of M4, M5, KB retrieval and provider breadth are release scope.

### R11 — flaky tests (P1)

**Evidence.** Recorded and not root-caused, except the third:
- `squad-artifact-transitions.e2e.spec.ts` "lets terminal state win…" fails under load;
- `call-dispatch-claim-concurrency.e2e.spec.ts` "rolls back every claim-owned mutation…" hit `canceling statement due to user request` under load;
- `files-knowledge-base.spec.ts` (Playwright) times out after a server id replacement remounts a row. Its root cause is known and unfixed.

**Why it matters.** A gate that is sometimes rerun trains everyone to ignore red. The first two touch concurrency invariants, where a real race would look exactly like a flake.

**Fix.** Root-cause each one; fix the code or the test at its source; never add retries.

### R12 — process safety (P1)

**Evidence.** No `unhandledRejection` or `uncaughtException` handler exists anywhere in `backend/src`, so Node's defaults apply: the process exits.

**Decision needed.** Confirm crash-only semantics: exit, restart under supervision, recover from the lease heartbeat. Record that choice in the deployment contract, and add a final redacted log line and a metric on the way out, so a crash loop is visible.

### R13 — API documentation exposure (P2)

**Evidence.** `main.ts` calls `SwaggerModule.setup("docs", …)` with `jsonDocumentUrl: "/openapi.json"` in every environment, without authentication.

**Decision needed.** Either this is the intended public API reference, and stays, or it is gated by environment or authentication in production.

### R14 — stale status documents (P2)

**Evidence.**
- `docs/BACKEND_INTEGRATION_STATUS_2026-09-06.md` marks the key rotation defect CLOSED in one paragraph, and says "not fixed" two paragraphs later.
- Its remaining-work table predates Files/KB, Campaigns, Structured Outputs, the model layer and Tool parity.
- `docs/IMPLEMENTATION_STATUS.md` was last updated on 13 September and does not reflect M2–M3 or P1–P5.

**Fix.** Replace the release verdict with this audit's findings, and mark the older assessments as historical.

### R15 — deferred from P5 (P2)

- **Squad handoff patterns:** Squad handoff rejection plans and message conditions are not checked for bounded patterns at publish. Only Tool plans are. Adding the check refuses existing drafts at their next publish, which needs an owner decision.
- **End-to-end test:** the session's rejection gate is tested with an injected Tool set, and the Tool set's decision separately, never together end to end.

## Verified strengths (keep)

- **Edge protection.**
  - A global Redis-backed rate limit that fails closed.
  - Helmet, and CORS restricted to the dashboard origin with credentials.
  - An explicit trusted-proxy list.
  - A 1 MiB body limit, and request ids.
  - Authorization and cookie headers redacted from logs.
- **Readiness.** `readyz` refuses traffic on a schema one migration behind (R2 part A).
- **Deployment gates.** Schema compatibility, the deployment ordering contract, the compiled-artifact boot gate and operational failure modes are all closed (`docs/RELEASE_GATE_R2_DEPLOYMENT_SAFETY.md`).
- **Containers.** Both images pin Node 24.19.0, run as a non-root user, and install production dependencies only.
- **Secrets.** No committed secret patterns in tracked files. Secrets are write-only and decrypted only in the worker.
- **Key rotation tooling.** It is complete: Phase 3A.1 Round 3D fixed published Tool headers.
- **Dispatcher.** Leases on the database clock, fencing, crash recovery and fault injection.
- **Verification.** Every merge since #46 reproduced all six CI jobs locally, with mutation evidence per slice.
- **Frontend dependencies.** Free of known advisories.

## Not examined

These were not examined, and nothing above should be read as clearing them:
- load and performance behaviour, and capacity limits;
- backup and restore;
- penetration testing and threat modelling of the public API;
- multi-region and data residency;
- the accessibility of the dashboard;
- licence compliance of dependencies;
- the correctness of every dashboard control, which needs the control-by-control acceptance matrix `docs/BACKEND_INTEGRATION_STATUS_2026-09-06.md` calls for.

## Remediation log

### R2 — dependency advisories (branch `phase/production-readiness-r2-dependencies`)

- **Upgrade.** `@livekit/agents` and the Deepgram, ElevenLabs and OpenAI plugins moved from 1.5.0 to 1.8.1. This clears the OpenTelemetry chain: the Jaeger propagator denial of service and unbounded Baggage allocation.
- **`sharp`.** `@livekit/agents` 1.8.1 still pins `sharp` at exactly 0.35.3, which is below the libheif fix in 0.35.4 (GHSA-rgj7-g3m4-5g8c).
  - A backend `overrides` entry pins `sharp` to 0.35.4, a patch release of the same minor.
  - `sharp` is imported only by the agents' LLM image-content utilities. Acalys sends no image content.
- **Registry.** The committed lockfiles resolved 382 backend and 34 frontend packages from `registry.npmmirror.com`, so CI and the container builds downloaded from a third-party mirror.
  - Every `resolved` URL now points at `registry.npmjs.org`. Integrity hashes are unchanged, and `npm ci` verifies them.
  - A developer's own registry setting still applies locally, because npm replaces the registry host at install time.
- **Gate.** The frontend and backend CI jobs run `npm audit --omit=dev --audit-level=high` against the official registry right after install. A new high or critical advisory fails the build.
- **Result.** `npm audit --omit=dev` reports 0 vulnerabilities for the backend and 0 for the frontend.
- **Coverage added.** The OpenAI model adapter and the Deepgram transcriber adapter had no behaviour tests beyond construction, although this upgrade changes the library under both.
  - `openai-model-adapter.spec.ts` and `deepgram-transcriber-adapter.spec.ts` replace only the provider plugin. They keep the library's real `ChatContext`, function-call items, tool definitions, `stt.SpeechEventType` and rtc-node `AudioFrame`.
  - Together they cover history translation, request options, Tools advertised but never executed, stream events, abort handling, utterance assembly, PCM16 framing, stream failures and closing.

| Check | Result |
| --- | --- |
| `npm ci` from both normalized lockfiles, in the CI worktree (integrity hashes verified against registry.npmjs.org) | executed-pass |
| Backend type-check and full unit suite (153 files, 1892 tests) against agents 1.8.1 | executed-pass |
| New adapter specs (18) against agents 1.8.1; lint | executed-pass |
| Mutations R2-M1 to R2-M8, each caught: a blank assistant turn kept; a failed Tool result losing `isError`; a token limit always sent; an abort not closing the provider stream; end of speech ignoring its text; speech start keeping earlier segments; non-PCM16 audio accepted; an early stream error lost. M3 and M6 first survived, which exposed two gaps; the specs were tightened and both are now caught | executed-fail as intended (each) |
| Live media through the upgraded plugins (real LiveKit, Deepgram, OpenAI and ElevenLabs) | unverified; part of R6 |
- **Upstream change carried in.** 1.8.0 emits GenAI span content to configured OpenTelemetry exporters. Acalys configures none, so no call content leaves through telemetry. Confirm under R6 that no LiveKit Cloud observability is enabled in a real deployment.

### R4 — outbound phone Calls refused (branch `phase/production-readiness-r4-refuse-outbound-phone`)

- **Transport capability.** `CallTransportProvider.capabilities` gains `outboundPhone`.
  - The LiveKit web transport declares `unsupported`: it provisions a runtime room and never creates an outbound SIP participant.
  - The stub test double declares `supported` by default. Production already refuses the stub.
- **One refusal point.** `CallService.assertPhoneNumberTx` refuses first, before the number lookup, with 422 `OUTBOUND_PHONE_CALLS_UNAVAILABLE`: "This deployment cannot place outbound phone calls yet. Web calls and inbound phone calls are unaffected."
  - Every outbound door already passes through it: a single Call, a batch, a Campaign's numbers at creation, and a contact at dispatch.
  - Refusing before the lookup means a missing number reveals nothing.
- **Campaigns already running.** Dispatch checks the capability before pre-dial.
  - A claimed contact ends as `contact.skipped` with `campaign.outbound-phone.unavailable` and no Call, and its slot is released with `outbound_phone_unavailable`.
  - Without this, the admission error rolls back and leaves the contact pending, to be retried forever.
- **Operators.** `/capabilities` reports `outboundPhone: "unavailable"` and the blocker `outbound_phone_transport_not_implemented`. It is a constant, because no configuration can make dialing work.
- **Test harness.** `tests/setup-env.ts` selects the LiveKit transport, so every integration app now refused outbound phone Calls, and about 15 Call and Campaign suites broke.
  - The integration helper builds every app with the real transport wrapped as able to dial. Dispatch, status and cancel delegate unchanged, standing in for the outbound transport a later round builds.
  - The refusal suite overrides it with a transport that cannot dial.
- **Local effect.** A local `.env` that selects LiveKit now refuses outbound phone Calls too, which is correct.

| Check | Result |
| --- | --- |
| Refusal integration (6): a Call and a batch refused with no Call written; refused before resolving the number; a web Call still admitted; a phone Campaign refused before anything is stored; `/capabilities` reports the blocker; a Campaign created before the refusal has every contact skipped without a Call, its slots released, and nothing retried on the next tick | executed-pass |
| Existing suites with the harness change: calls (7), Campaign orchestration (64), dispatch orchestrator (11), LiveKit SIP transport (34), Tool resolution (42) | executed-pass |
| Unit: transport declarations (3), stub transport, capability report (13 with the stub and report specs); type-check; lint | executed-pass |
| Mutations R4-M1 to R4-M5, each caught: admission no longer refusing; dispatch retrying a running Campaign's contacts; the LiveKit transport claiming it can dial; the capability blocker dropped; the refusal moved after the number lookup | executed-fail as intended (each) |
| Outbound SIP dialing itself | not built; the next telephony round |

### R5 — screens without a server hidden (branch `phase/production-readiness-r5-hide-unbacked-screens`)

- **One switch.** `frontend/src/lib/unbacked-routes.ts` lists each hidden route prefix with its reason:
  - Evals, Simulations, Metrics, Reporting Boards, Monitoring and Voice Library;
  - the Billing, Integrations, Members and Profile settings.

  Restoring a screen means deleting its entry.
- **Routes.** All 21 pages under those prefixes call `hideIfUnbacked(ownRoute)` first. That renders the dashboard's not-found page through Next's `notFound()`, a Server Component API; all 21 pages are Server Components. The new root `app/not-found.tsx` keeps the dashboard theme.
- **Navigation.** The sidebar, the command palette and the Settings tabs all read the same registry.
  - A flyout whose children are all hidden disappears: Simulations, Monitoring.
  - A group left empty disappears: TEST in the sidebar, ACCOUNT SETTINGS in Settings.
- **Test retarget.** The Playwright deep-link test that returned to `/metrics?tab=latency` now uses `/logs?tab=Calls`, which proves the same safe-redirect behaviour on a backed screen.
- **Not hidden.** Organization settings (server-backed) and every other backed screen. Composer (`/`) also has no server behind it. By owner decision (16 September 2026) it stays visible and is completed once more of the product is implemented.

| Check | Result |
| --- | --- |
| Registry behaviour (5): every audited screen and its sub-routes hidden; backed screens and prefix look-alikes (`/metrics-export`) kept; queries and fragments ignored; not-found for a hidden page and nothing for a backed one; Settings offers only General Settings and drops the empty group | executed-pass |
| Navigation render (3): the sidebar links every backed screen and no hidden one, dropping the empty flyouts and the TEST group; the command palette lists no hidden screen | executed-pass |
| Structure (4): every page under a hidden prefix hides itself with its own route; no backed page is hidden; every navigation surface reads the registry | executed-pass |
| Frontend typecheck and lint | executed-pass |
| Mutations R5-M1 to R5-M6, each caught: unfiltered sidebar; palette filter removed; unfiltered Settings tabs; prefix match without a boundary; a hidden page not hiding itself; `hideIfUnbacked` not rendering not-found | executed-fail as intended (each) |

### R8 — worker health probes (branch `phase/production-readiness-r8-worker-health-probes`)

- **Consumers.** `TelephonyMaintenanceConsumer` and `FileIngestionConsumer` count consecutive failed ticks.
  - A tick that throws adds one. A completed tick, or a fresh start, resets the count.
  - `healthSnapshot()` reports whether the consumer is stopped and the count, the same contract the campaign, structured-output and tool-execution consumers already have.
- **Workers.** `telephony-worker` and `files-worker` start the shared probe server when `TELEPHONY_WORKER_HEALTH_PORT` or `FILES_WORKER_HEALTH_PORT` is above 0. Port 0, the default, opens no socket.
  - `/livez` answers whenever the process answers.
  - `/readyz` requires a running consumer, fewer than 3 consecutive failures and a database that answers. The ping is bounded by the server.
  - Stopping drops readiness first, then closes the probe port, then the context, so nothing closes under work still using it.
  - A worker that cannot boot now logs a sanitised reason and exits with 1, instead of hanging half-initialised, like the other workers.
- **Configuration.** `.env.example` documents the probe port and host of every worker that has one: telephony and files, plus tool-execution and structured-output, which were missing there.
- **Runtime worker.** Already covered by LiveKit's own probe in production (see R8 above); unchanged.
- **Not in R8:**
  - `HEALTHCHECK` in the Dockerfiles. One backend image runs the API and every worker as different processes on different ports, so one image-level check cannot describe them all. Probes belong in each deployment's manifest, pointed at that process's port.
  - What LiveKit's `/worker` endpoint discloses on the pod network. Not examined.

| Check | Result |
| --- | --- |
| Consumer health (unit, 6): each consumer starts stopped; reports running with no failures once started; counts failed ticks and resets on a completed one; reports stopped at once and clears the count on a fresh start | executed-pass |
| Worker probes (integration, 4): each worker boots against the migrated database with its probe port configured; `/livez` 200 and `/readyz` 200; the probe port is closed after stop | executed-pass |
| Backend typecheck and lint | executed-pass |
| Mutations R8-M1 to R8-M5, each caught: telephony never counting a failure; files never resetting after a completed tick; a fresh start keeping the old count; the telephony worker never starting its probe; the files worker leaving its probe port open | executed-fail as intended (each) |
| A worker marked not ready under a real outage (database down, failing ticks) | unverified: readiness logic is unit-tested and shared with the three existing workers, and no outage was induced |

### R11 — flaky tests (PR #76, merged)

- **Squad artifact terminal test: root cause found; it was a test defect.**
  - The failing check read the Call's first `call_artifacts` row, with no kind filter and no order.
  - The Call also owns a transcript and a log artifact. Both start `pending`, and this test never finalizes them.
  - Postgres returned whichever row it scanned first. That order shifts as the recording row is rewritten under load, which explains why the failure was intermittent and load-sensitive.
  - The recording coordinator was examined first. Two product-side candidates were refuted by reading the code: a stale artifact object on the commit path, and a mismatch between the open-segment sets of `closeArtifact` and `buildResult` (both use `isRecordingSegmentOpen`).
  - The check now reads by kind and pins the Call's artifact set.
- **Knowledge-base picker flake:** fixed earlier by stable row keys (PR #52); green since.
- **Dispatch-claim "canceling statement due to user request": still unexplained.**
  - Suspected mechanism: the test times out under load, and teardown's `sql.end({ timeout: 2 })` cancels a statement still in flight.
  - A forced 3 s test timeout produced only "Test timed out", not the PostgresError, so the mechanism is not reproduced.
  - No retries and no raised timeouts are added without a reproduction.

| Check | Result |
| --- | --- |
| Squad artifact spec, fixed, three consecutive solo runs | executed-pass (17/17 each) |
| Mutation R11-M1: the check reads the transcript row instead of the recording row | executed-fail as intended, with the exact historical message `expected [ 'finalized', 'failed' ] to include 'pending'` |
| Dispatch-claim cancel reproduced by a forced test timeout | executed-fail to reproduce: timeout only, no PostgresError |

### R16 — install telemetry (branch `phase/production-readiness-r16-scarf-telemetry`)

- **Finding confirmed by running it.**
  - `@scarf/scarf`'s postinstall reporter (via `swagger-ui-dist`) was pointed at a local listener with `SCARF_LOCAL_PORT`, so nothing reached scarf.sh.
  - It sent `POST /package-event/install` with platform, architecture, Node version, the parent package, and hashes of the installing project's name and version.
  - The production image's `npm ci --omit=dev` runs the same script, because `swagger-ui-dist` is a production dependency.
- **Fix:** `"scarfSettings": { "enabled": false }` in `backend/package.json`.
  - Scarf's reporter reads the installing project's manifest and stops on exactly `false`.
  - The manifest is chosen over an environment variable because it travels with the code into every pipeline and into the image, which copies `package*.json` before `npm ci`.
  - The frontend does not depend on Scarf.

| Check | Result |
| --- | --- |
| Reporter against a local listener, before the fix | 1 install event sent (the finding) |
| Reporter against a local listener, after the fix | executed-pass: 0 requests; the reporter stops with "Scarf has been disabled via a package.json" |
| Manifest opt-out (unit, 1) | executed-pass |
| Mutation R16-M1: setting removed | executed-fail as intended: the unit test fails, and the reporter sends 1 event again |

### R13 — API documentation exposure (branch `phase/production-readiness-r13-api-docs-exposure`)

- **Gate.** `API_DOCS_ENABLED` is optional.
  - Unset: Swagger UI (`/docs`) and `/openapi.json` are served in development and test, and not in production.
  - An explicit `true` or `false` wins in any environment, so staging can mirror production.
- **Off means never registered.** Both paths answer 404, identically to an unknown path, rather than 401 or 403, which would confirm they exist.
- **One seam.** `configureApiDocs` in `src/common/http/api-docs.ts` is now the only place documentation is mounted, and `main.ts` calls it.
- **No caller breaks.** Nothing in the product fetches the backend's `/docs` or `/openapi.json`. The dashboard links to the external documentation site. The contract tests read the OpenAPI definition from source, not over HTTP.
- **Not in R13:** publishing the OpenAPI document as the public API reference. That is a documentation-site concern.

| Check | Result |
| --- | --- |
| Gate (unit, 3): on by default in development and test; off by default in production; an explicit value wins either way | executed-pass |
| Registered routes (unit, 2): with production defaults, `/docs` and `/openapi.json` answer 404 like an unknown path; where enabled, the UI answers 200 HTML and the document 200 JSON | executed-pass |
| API process wiring (unit, 1): `main.ts` mounts documentation only through the gate | executed-pass |
| Backend lint and typecheck | executed-pass |
| Mutations R13-M1 to R13-M3, each caught: gate always on; `configureApiDocs` ignoring the gate; `main.ts` mounting Swagger directly | executed-fail as intended (each) |
| The production image answering 404 on `/docs` when booted | unverified: exercised through the same seam in-process, not against a booted production container |

### R12 — crash-only processes (branch `phase/production-readiness-r12-crash-only`)

- **Before.** No process declared a policy. Node's default already exits on an unhandled rejection, but it prints the raw error and stack, which can carry a credential from an upstream SDK message. An uncaught exception followed the same unstated default.
- **Policy.** `src/common/process/crash-only.ts`. On an unhandled rejection or an uncaught exception, a process:
  - writes ONE final structured line: `event: process_crashed`, component, kind, error name, and a message redacted by `sanitizeDiagnosticMessage` and capped at 300 characters;
  - then exits with 1.
  - Work resumes from the lease heartbeat after the orchestrator restarts the process.
- **Once only.** Later failures while the first is being reported are ignored. The process still exits if writing the final line itself throws. Installing twice is a no-op.
- **Where.** The handlers are installed by:
  - the API, before boot, so a failed boot goes through the same line; this was proven with a rejected top-level await;
  - all six worker entry points, inside their "executed directly" guards, so importing a worker from a test installs nothing.
- **Runtime worker.** Only its supervising process is covered. LiveKit runs each job in a child process that imports the module without passing the guard, so a job process's own failure policy remains LiveKit's.
- **Not in R12:**
  - The metric in the owner decision: there is no metrics library yet, so it lands with R7.
  - Recording the policy in a deployment manifest: there is none in the repository.

| Check | Result |
| --- | --- |
| Final line (unit, 2): names component and kind and never carries the credential; describes a non-Error value | executed-pass |
| Shared handler (unit, 2): logs and exits once however many failures follow; still exits when writing the line throws | executed-pass |
| Real child processes (4): an unhandled rejection, an uncaught exception, several failures in a row, and a rejected top-level await each end with exit 1, exactly one `process_crashed` line and no credential in the output; the process never outlives the failure | executed-pass |
| Entry points (8): the API and every `*-worker.ts` install the policy under their own component name; the list covers every worker binary | executed-pass |
| Backend lint and typecheck | executed-pass |
| Mutations R12-M1 to R12-M5, each caught: the handler never exits; the message not redacted; the re-entry guard removed (caught by the in-process handler test; the child-process test alone could not see it, because the real exit ends the process first); installing twice; the files worker without the policy | executed-fail as intended (each) |
| A crash inside a LiveKit job process | unverified: outside this policy (see above) |

### R3 slice 1 — EmailTransport and the transactional email outbox (branch `phase/production-readiness-r3-email-transport-outbox`)

R3 is a program, not one change. The slices are in `docs/IDENTITY_R3_PROGRAM_PLAN.md`: this one ships the pipe every later slice sends through. No user-facing route changes.

- **Seam.** `EmailTransport` plus an `EMAIL_TRANSPORT` token, modelled on `WEBHOOK_SENDER`. A failure states whether retrying could succeed, so the publisher never has to guess.
- **Transports.** Generic SMTP (nodemailer, the owner's choice), and a log transport for development that opens no socket. In production, the process that **publishes** the outbox refuses to boot on the log transport, or without a host and a from-address, because a queued verification that silently reaches nobody locks customers out.
  - **Scoped deliberately, after the e2e run caught it.** The first version required SMTP of every production process, and the Playwright job failed with `files_worker_boot_failed`: a worker that never sends mail, and an API replica that only enqueues, both refused to start on a deployment with no SMTP configured. A message waiting as a `pending` row is recoverable; a fleet that will not boot is not. The rule now applies where delivery actually happens.
- **Enqueue in the caller's transaction.** A signup that rolls back sends nothing; a signup that commits cannot lose its verification message. Nothing in the request path talks to a mail server.
- **Delivery.** One row claimed at a time under a lease, sent, then the outcome written back fenced on `claim_generation`. Exponential backoff with jitter for retryable failures; immediate dead letter for permanent ones; expired leases recovered rather than lost.
- **No live link outlives delivery.** The body is cleared when a message is sent AND when it is dead-lettered, because a verification or reset link is a credential. The row keeps kind, recipient, state, attempts and timing.
- **Publishing is off by default** and runs where a deployment turns it on, so API replicas do not all send the same queue.
- **Not in slice 1:** message templates and any route that sends one; both land with verification in slice 2.

| Check | Result |
| --- | --- |
| Transport behaviour (unit, 6): permanent rejections, authentication failures, temporary refusals, timeouts and no-reply connections classified; backoff grows and stays within 30 minutes; the log transport records the message and keeps the body out of the log | executed-pass |
| Outbox behaviour (integration, 7): delivery clears the body; a rolled-back change sends nothing; a temporary failure keeps its body and waits; a permanent rejection dead-letters at once; a repeated request with the same key is one message; an expired lease is recovered; an expired publisher cannot undo the outcome of the one that took over | executed-pass |
| Backend typecheck and lint | executed-pass |
| Environment rule (unit, 4): a publishing process refuses the log transport, a missing host and a missing from-address, and boots when it can deliver; a non-publishing process boots with no SMTP configured at all | executed-pass |
| Mutations R3-M1 to R3-M9, each caught: body not cleared on send; a permanent rejection retried; enqueue ignoring the caller's transaction; the idempotency guard removed; expired leases never recovered; a 5xx treated as retryable; outcome writes not fenced on the claim; the environment rule applied to every production process rather than the publisher; the log transport accepted where mail is delivered | executed-fail as intended (each) |
| Delivery against a real SMTP server | unverified: exercised through the transport seam with a fake, never against a mail server |

**On R3-M7.** The first attempt at that mutation silently failed to apply, so its green run proved nothing and was discarded rather than recorded. Re-run correctly, it showed the fence had no coverage at all, which is why the seventh integration test exists: an expired publisher's stale failure would otherwise send a delivered message back to `pending`, and since the body is cleared on delivery, the retry would deliver an empty message.

### R3 slice 2 — email verification (branch `phase/production-readiness-r3-email-verification`)

- **The link.** A random token is emailed; only its SHA-256 digest is stored, so a copy of the database cannot verify anyone's address. Single use, 24 hours, and bound to the address it was issued for: an address changed after the link was sent cannot inherit the old address's proof.
- **One live link per mailbox.** Issuing supersedes any outstanding link in the same transaction. This is enforced in the service, not by an index: "unconsumed and unexpired" would need `now()` in a partial index, which Postgres will not accept.
- **Queued with the account.** Signup enqueues the message inside its own transaction, through slice 1's outbox, so a signup that rolls back mails nobody and a signup that commits cannot lose its link.
- **Every failure answers the same.** Unknown, expired, already spent and address-changed tokens return one code. A distinguishable answer would turn the route into an oracle for whether a token existed, and the customer's next step is the same in every case.
- **The gate (owner decision, 16 September 2026).** An unverified account signs in and reads; every mutating request is refused with `EMAIL_NOT_VERIFIED`. It lives in `SessionAuthGuard`, which already runs on every session-authenticated route, so a route added later is covered by default rather than by memory.
  - **Allowed while unverified:** logout, logout-all, session management, the verification routes, and **switching organizations** -- switching creates nothing and moves into a membership the person already has, so refusing it would strand a multi-organization user.
  - **Refused while unverified:** **creating an organization**, which is new tenant state and exactly what "act on nothing" means. This changed the preconditions of two existing tenancy tests, whose shared helper now confirms the address first; they assert tenancy derivation and token non-exposure, not verification.
- **Visible before it bites.** The session response carries `emailVerified`, so the dashboard can say "confirm your email" rather than leaving a customer to discover the rule through a 403. The field is additive and documented in the OpenAPI `User` schema.
- **Not in slice 2:** the dashboard banner itself, password reset (slice 3), invitations (slice 4) and MFA (slice 5).

| Check | Result |
| --- | --- |
| Gate decision table (unit, 17): every mutating route refused with a code the dashboard can act on; reads allowed; logout, session management, verification and switching allowed; a look-alike path (`verify-email-other`) still refused; method spelling irrelevant; verified accounts and API keys unaffected | executed-pass |
| Verification behaviour (integration, 9): signup queues exactly one message and one token, with the raw token absent from the database; a new account reads but cannot change anything; the link verifies and unblocks changes; a second click is refused and indistinguishable from an unknown token; two simultaneous clicks spend it exactly once; an expired link verifies nothing; a link issued for a previous address verifies nothing; a resend supersedes the previous link; an already verified account is mailed nothing | executed-pass |
| Existing auth suites under the new gate (integration, 32) | executed-pass |
| Backend typecheck and lint | executed-pass |
| Mutations R3-M10 to R3-M16, each caught: the gate never refusing; the gate applied to reads as well; allowlist prefix matched without a boundary; issuing no longer superseding outstanding links; expiry ignored; address binding removed | executed-fail as intended (each) |
| Mutation R3-M13a: the consuming update not fenced on `consumed_at` | **survived** -- see below |
| Delivery of the message to a real mailbox | unverified: the outbox holds it, and no SMTP server was involved |

**On R3-M13 (recorded as it happened, not as it would read better).** Single use is enforced twice: the read refuses a token already marked consumed, and the consuming `UPDATE` requires it to still be unconsumed. Removing **either** mechanism alone leaves the invariant intact, so R3-M13a survives even against the concurrency test -- the two requests serialise far enough apart that the read check decides. Removing **both** (R3-M13b) fails two tests immediately. The suite therefore proves the property, not the individual mechanism. The fence is kept regardless: it is what holds when two requests genuinely interleave, which a test cannot reliably force without an injection point the production path does not have.

### R3 slice 3 — password reset and change (branch `phase/production-readiness-r3-password-reset`)

- **Asking for a link tells nobody anything.** The response is identical whether or not the address is registered, and identical for a disabled account, which is never mailed. The response is the only signal a caller gets, so it cannot be used to discover who has an account.
- **The link is a credential, held to session-token rules.** Digest only, single use, ONE hour (a verification link proves an address; this one opens the account), and bound to the address it was sent to -- a link mailed before an address change no longer works. Asking again expires the previous link, so two messages cannot both open the account.
- **Completing a reset ends every session** and clears the browser cookie. A reset exists because someone may have been in the account; leaving their session alive would defeat it.
- **Completing a reset also confirms the address.** Using an emailed link proves exactly the mailbox control that verification proves, so a reset does not leave an account able to sign in but not act.
- **Changing a password requires the current one.** A session alone is weaker proof than knowing the password, and an unattended browser must not be enough to lock the owner out. Every OTHER session is revoked, so a change is how an owner takes back a shared or stolen account; the caller stays signed in.
  - Allowed before the address is confirmed: account security, not product activity.
- **Migration 0097** adds the token table AND replaces the session revocation CHECK, which would otherwise reject `password_reset` and `password_change` outright.
- **Hashing happens outside the transaction**, and an unusable link is refused before any hashing, so the route cannot be used as a free Argon2 machine.
- **Not in slice 3:** the reset and change screens; invitations (slice 4) and MFA (slice 5).

| Check | Result |
| --- | --- |
| Reset behaviour (integration, 9): an unknown address answers exactly like a registered one and mails nobody; a disabled account is never mailed; asking again stops the previous link; a completed reset replaces the password, ends every session and confirms the address; spent, unknown, expired and address-changed links are refused alike; changing a password requires the current one, keeps the caller signed in, ends every other session, and works before the address is confirmed | executed-pass |
| Backend typecheck and lint | executed-pass |
| Mutations S3-M1 to S3-M9, each caught: disabled accounts mailed; asking again not superseding; expiry ignored; address binding removed; a completed reset leaving sessions alive; a reset not confirming the address; the current password unchecked; a change signing the owner out; an unknown link answering differently from a spent one | executed-fail as intended (each) |
| Delivery of the reset message to a real mailbox | unverified: the outbox holds it, and no SMTP server was involved |

### R3 slice 4 — invitations, roles and members (branch `phase/production-readiness-r3-invitations`)

- **Ownership is owner-only.** An admin manages editors, viewers and billing; only an owner may grant or withdraw ownership, which is the authority over billing and every provider credential.
- **An organization can never lose its last owner.** Demoting or removing the final owner is refused; the route out is to promote a successor first and then step down. Both directions are tested.
- **An invitation is bound to its mailbox.** Accepting requires the signed-in account to hold the address the invitation was sent to, so a forwarded message hands over nothing. Re-inviting supersedes the live invitation (partial unique index), so one inbox never holds two redeemable links.
- **Unknown, expired, withdrawn, declined and already-accepted invitations answer identically**, so a stale link cannot be used to learn whether an organization exists or whether someone was once invited.
- **Answering is not a member action.** Accept and decline require a session and nothing more — the invitee is not a member yet, which is the point. Authorization is the token plus the address.
- **Joining is not switching.** Accepting does not move the caller's current organization; the session stays where it was and lists both.
- **Removal ends access through the database, not through application code.** `auth_sessions` references `organization_memberships` on `(org_id, user_id)` with `ON DELETE CASCADE` (migration 0014), so deleting a membership deletes exactly the sessions held in that organization and leaves other organizations untouched.
  - **A test failure corrected the design here.** The first implementation also revoked those sessions in code and added a `membership_revoked` value to the session revocation CHECK. The revocation found zero rows, because the cascade had already removed them, and the new reason could never be written. All three were removed: the code, the constraint change and the mirrored schema value. What remains counts the active sessions before deletion, so the audit record and the response still report how many were ended.
- **Not in slice 4:** the members and invitations screens, and MFA (slice 5).

| Check | Result |
| --- | --- |
| Invitations and members (integration, 9): one live invitation per address, superseded on re-invite; an existing member cannot be re-invited; only an owner invites an owner; a forwarded link grants nothing; spent, withdrawn and unknown links answer alike; joining does not switch organization; the last owner cannot be demoted or removed; removal ends that organization's sessions and leaves the member's own working; ownership can be handed over and only then stepped down from | executed-pass |
| Backend typecheck and lint | executed-pass |
| Mutations S4-M1 to S4-M7, each caught: anyone granting ownership; the last owner being demotable; re-inviting an existing member; re-inviting leaving the previous link alive; an invitation redeemable by any account; an answered invitation reusable; removal reporting no ended sessions | executed-fail as intended (each) |
| **On S4-M7** | it catches the reported COUNT regressing, not a security failure. Access ending is the foreign key's guarantee, asserted separately by checking the session rows are gone. |
| Delivery of the invitation to a real mailbox | unverified: the outbox holds it, and no SMTP server was involved |

### R3 slice 5 — multi-factor authentication, TOTP (branch `phase/production-readiness-r3-mfa`)

Owner decision: optional per person, and an organization may require it. Both halves are implemented.

- **The algorithm is proven, not trusted.** RFC 6238 is implemented in-repo (about forty lines) and checked against the RFC's own published test vectors. A second-factor verifier is not somewhere to inherit an unaudited dependency, and "this is TOTP" is now a demonstrated fact.
- **A password alone is never a session.** With a factor enrolled, `login` returns a challenge and sets **no cookie**; the session is issued only after a code verifies. Both ways in — password alone, and password then code — issue sessions through one extracted path, so the active-session limit, audit rows and organization resolution cannot diverge between them.
- **Codes cannot be replayed.** Each accepted code records its time step; anything at or before it is refused, so a code read over a shoulder is useless seconds later.
- **Guessing is bounded**, and unknown, expired, exhausted and wrong all answer identically.
- **The secret is encrypted** with the same keyring as provider credentials and bound by additional authenticated data to its user, so the database alone cannot mint codes. It is shown once at enrolment and no route returns it again.
- **Enrolment is not in force until confirmed**, or an account could be "protected" by a secret nobody scanned and its owner locked out at the next login.
- **Removing a factor requires proof it is still held** — a code or a recovery code. A signed-in session alone is not proof, or an unattended browser could strip the protection.
- **An organization may require it without locking anyone out.** An unenrolled member still signs in and reads; changes are refused with `MFA_ENROLLMENT_REQUIRED` until they enrol, and enrolment stays open, or the rule would be unsatisfiable. It is read per request, so turning it on applies to existing sessions. Owner-only to change.

**Three real defects were found by existing and new tests, all of which would have shipped looking correct.**

1. **Empty recovery codes.** The generator fed a base64url string to `Buffer.from(value, "hex")`, which parses almost nothing: ten identical empty codes, all hashing alike. Only the unique index on the digest made it visible. The generator now draws from `randomBytes` and lives in its own module with tests pinning length, alphabet, non-emptiness and distinctness across 500 draws.
2. **Unbounded guessing.** The attempt counter was incremented inside the transaction that then threw, so every increment rolled back and the five-try limit did nothing. It is now written in its own statement after the transaction unwinds.
3. **The new secret was invisible to key rotation.** `user_mfa_factors.secret_key_version` was not registered in `ENCRYPTED_DOMAINS`, which the repository's completeness gate caught on the first full backend run. A rotation would have reported zero rows left on the old key while every second factor still sat on it, and retiring that key would have destroyed them all. The domain is now registered, with its AAD moved to its own module so re-encryption reproduces exactly the string enrolment used.

| Check | Result |
| --- | --- |
| TOTP algorithm (unit, 14): all six RFC 6238 vectors; base32 round-trip including spaced, lower-case input; a 160-bit secret; drift of one step either way and no more; a spent step refused; non-six-digit input refused without consulting the secret; a malformed secret refused rather than thrown; the enrolment URI's contents | executed-pass |
| Recovery codes (unit, 4): length and alphabet over 200 draws; no repeats over 500; never empty; normalised the way a person types them | executed-pass |
| MFA behaviour (integration, 10): the secret is handed over once and is not in force until confirmed; a wrong code leaves enrolment unfinished; a password alone sets no cookie and yields no session; a code cannot be used twice; guessing is bounded and every failure answers alike; a spent challenge refuses even a correct code; a recovery code works exactly once; removing the factor needs proof; an organization requirement gates changes while leaving reading and enrolment open; the requirement is owner-only and applies to existing sessions | executed-pass |
| Backend typecheck and lint | executed-pass |
| Mutations S5-M1 to S5-M8, each caught: the password alone issuing a session; a spent step accepted again; the attempt counter rolled back (the defect as it shipped in the first draft); the attempt ceiling ignored; a recovery code reusable; an unconfirmed enrolment counting; removing the factor without proof; the organization requirement not gating | executed-fail as intended (each) |
| **On S5-M4 and S5-M6** | Both initially failed to count. M4 **survived**: the tests only made wrong guesses, which fail with or without a ceiling, so a test was added for what the ceiling exists for — a **correct** code refused once the budget is spent. M6 **never applied** (anchor mismatch) and reported a green run that proved nothing; it was re-run correctly. A mutation that does not apply is not evidence. |
| Recovery when both the phone and every recovery code are lost | unverified: out of scope here. There is no administrative reset path, which an organization enforcing MFA should know before turning it on. |


### R3 slice 6 — the dashboard for account security (branch `phase/production-readiness-r3-dashboard-account-security`)

Slices 2, 3 and 5 shipped routes with no screens. This adds the screens for a person's own account: confirming an address, recovering a password, the second step of a login that has a second factor, and enrolling or removing one. Members and invitations are slice 7.

- **A real defect on `main` is fixed first.** Since slice 5 the server answers a login that has a second factor with a challenge and **no cookie**, and the dashboard client typed that answer as a session. Signing in with MFA on would have left the dashboard showing itself as signed in with no user and no credential: every read failing, the sign-in screen unreachable, and no route back. The client now recognises the challenge, writes no session state, and asks for the code in the same card. A recovery code is accepted there too, because that is what a recovery code is for.
- **The emailed links have pages, and those pages do not require a session.** `/verify-email`, `/reset-password` and `/forgot-password` are exempt from the sign-in redirect: whoever opens them may have no session in this browser, and after a completed reset certainly does not, since the reset ended every one.
- **Confirmation submits its single-use token once.** The first draft tied the guard to the effect's own lifetime, so StrictMode's remount skipped the call and then never heard the first one's answer — a screen spinning forever over a token the server had accepted. The in-flight request itself is now what is remembered, so the remount attaches to the same answer. A test that renders the page the way development runs it is what found this.
- **Asking for a reset link says the same thing whatever was typed.** The route refuses to say whether an address is registered; a screen that said "no account with that address" would hand back exactly what the route withholds, so the wording is pinned by a test rather than left to whoever edits the copy next.
- **The two refusing states are announced before they refuse.** `EMAIL_NOT_VERIFIED` and `MFA_ENROLLMENT_REQUIRED` are enforced in the session guard; without a banner the first a customer learns of either is a save that fails with their work still in the form. The banners explain, they do not enforce, and the MFA one names the organization it asked about so a late answer cannot appear over the one the customer has since switched to.
- **What is shown once is never stored.** The enrolment secret and the recovery codes live in React state for as long as the panel is open and reach no browser storage; the login challenge is the same. A structure rule now fails the build if any module naming one of them so much as mentions `localStorage`, because this origin has leaked secrets into storage twice before.
- **"Forgot your password?" is no longer fiction.** It used to answer with a message claiming a link had been sent while nothing was sent and no route existed — the class of thing production readiness R5 removed. Settings → Security is a real screen, so the account settings group returns to the navigation.

**Known gap, carried deliberately:** enrolment shows the setup key and an `otpauth:` link for manual entry, not a QR code. There is no vetted QR dependency in the frontend, and a hand-rolled encoder could not be **proved** correct here — no offline decoder exists to check it against, and an unscannable QR that looks fine in review is worse than manual entry that demonstrably works. Adding a dependency for it is an owner decision.

| Check | Result |
| --- | --- |
| Second factor at sign in (behaviour, 7): a challenge asks for a code and navigates nowhere; the password leaves the form once accepted; the challenge the server issued is what completes the login; a refused code keeps the customer on the code step with the field cleared; the challenge reaches neither the URL nor storage; the step can be abandoned; a login without a factor is unchanged | executed-pass |
| Session provider (behaviour, 2 added): a login that stops at the second factor installs no session, asserted after the state has flushed; the second step is what authenticates | executed-pass |
| Password recovery (behaviour, 9): one answer for every address; no claim either way; a refusal reported rather than a false "sent"; a missing token explained; the token submitted with the new password; every session said to have ended; a mistyped confirmation and a too-short password both refused without spending the token; neither password nor token written to storage | executed-pass |
| Confirming an address (behaviour, 6): the token submitted exactly once under StrictMode; the session re-read so the banner and refusals clear without signing in again; a second click on a used link treated as confirmation; an incomplete link explained without a request; a new link offered to a signed-in customer and sign-in offered to a signed-out one | executed-pass |
| Banners (behaviour, 8): the unconfirmed address named, with resend; silent once confirmed; the organization requirement shown to an unenrolled member with a way to comply; silent for an enrolled one, for an organization that does not require it, and when the status cannot be read; never left over an organization it was not asked about | executed-pass |
| Settings → Security (behaviour, 11): the current password sent with the new one and the form cleared; a mismatch refused locally; other sessions reported signed out; the setup key shown only on request and replaced by the recovery codes; neither written to storage; a refused code keeps the key on screen; the session re-read after enrolling; codes remaining reported; removal requires a code; an organization requirement stated | executed-pass |
| Structure rules: a challenge never installed as a session (and recognised before any session write); the emailed-link pages exempt from the redirect and present; every new auth route reachable from the client; no fabricated reset message; Security listed and not hidden; single-use credentials never alongside browser storage | executed-pass |
| End-to-end against the real server (Playwright, 5): confirmation from the queued link and the banner clearing; a resent link superseding the first, which is then refused; a reset from the emailed link ending every session, then signing in with the new password already confirmed; enrolment with a computed TOTP code through to the next sign in stopping at the code step; a recovery code that works once and is refused the second time | executed-pass |
| Mutations R3-M18 to R3-M24, each caught: the challenge installed as a session; the verification token submitted on every mount; the code step navigated away from; an enrolled member nagged; the reset token spent on a mistyped confirmation; the banner shown to a confirmed account; the recovery codes persisted to browser storage (caught by both the behaviour test and three structure rules) | executed-fail as intended (each) |
| **On R3-M18** | It **survived** the first attempt: the test read the provider's state outside `act`, so it asserted a stale render and would have passed either way. Wrapping the call made the mutation fail the test. A mutation that does not fail is a statement about the test, not the code. |
| **On the end-to-end scenarios** | Three defects, all in the test rather than the product, and the third worth keeping. `psql -c` performs no `:'var'` interpolation, so the outbox lookup was sent with its placeholders intact; a stray sign-out click left the browser context unusable; and the second-factor scenario reused the code that had just confirmed enrolment, which the server correctly refused — enrolling and signing in inside one 30-second step is a replay. That refusal is now **asserted** before the scenario waits out the step, so the property that makes a shoulder-surfed code worthless is covered rather than worked around. |
| Full frontend suite: 537 behaviour tests, structure tests, lint, typecheck, build | executed-pass |
| QR code at enrolment | unverified: not implemented, see the known gap above |


### R3 slice 7 — the dashboard for members and invitations (branch `phase/production-readiness-r3-dashboard-members`)

The organization half of the R3 dashboard, and the last of R3. `/settings/members` comes off the hidden list R5 put it on.

- **What it replaces was not merely incomplete, it was wrong.** The screen ran on a `localStorage` roster seeded from the browser's own profile: the list was fiction, an invitation "sent" from it was pushed into an array and reached no inbox, and two browsers signed into one organization disagreed about who belonged to it. The settings store no longer has a shape for members or invitations at all, so it cannot return by accident — the same treatment credentials got when they left that store.
- **The rules shown are the server's, and stay enforced there.** The last owner is neither demoted nor removed; only an owner grants or withdraws ownership, so an admin is never offered a role they could not grant; changing your own role is not offered, because the useful version of that is another owner doing it. A modified page that sends the request anyway is refused by the same code as before.
- **Removal says what it does before it does it** — their sessions in this organization end with the membership, through the foreign key's cascade, and their other organizations are untouched.
- **Invitations keep their history.** Accepted, declined, withdrawn and expired stay listed rather than vanishing, so an administrator can see what became of an address they invited. The end-to-end test initially asserted the opposite, which is worth recording: the assertion was wrong, not the screen.
- **Answering an invitation needs a session and nothing more**, because the invitee is not a member yet — that is the point. Accepting does not move the session: joining and switching are different acts, and the move is offered rather than taken. A refusal is repeated as the server gave it, since it answers an expired link, a withdrawn one and one addressed to somebody else identically.
- **Requiring a second factor is stated where the people it governs are listed**, owner-only, with the unrecoverable case spelled out before the switch is thrown.
- **Every action re-reads from the server** instead of editing the local list, because the server decides what an action did — which live invitation was superseded, how many sessions a removal ended, whether the last owner may step down.
- **A repository rule caught dead hiding code**: the page still called `hideIfUnbacked` for a prefix the registry no longer lists. The registry rule itself asserted a *count* of ten hidden screens, which cannot survive screens being built; it now names them, so removing one is a deliberate edit beside the reason it is safe.

| Check | Result |
| --- | --- |
| Members screen (behaviour, 16): the roster comes from the server and reaches no browser storage; a permission refusal explains itself instead of showing an empty organization; a failed read is reported rather than shown as emptiness; a role change goes through the server and the roster is re-read; the last owner has neither a role picker nor a remove control; an admin is not offered ownership; a refusal is surfaced rather than leaving the row looking changed; removal asks first, states that sessions end, and keeps the dialog open on refusal; an invitation is sent and the address named; a refused invitation is never reported as sent; outstanding invitations can be resent or withdrawn; answered ones stay listed without offering actions that no longer apply; the second-factor requirement is an owner's switch and is reported to an admin without one | executed-pass |
| Answering an invitation (behaviour, 6): the token from the link is sent; the organization joined is named; the session is not moved and the switch is offered; switching happens only when asked; a refusal is repeated without being narrated into something more specific; declining is sent and ends the link; a link with no token explains rather than sending an empty answer | executed-pass |
| Structure rules: the members screen reads the organization from the server and not from `useSettings`; the store declares no member or invitation shape; every organization route is reachable from the client; `/settings/members` is not hidden; answering an invitation is not a public route; the hidden registry names exactly the screens still waiting | executed-pass |
| End-to-end across two real browser sessions (Playwright, 4): an invitation is sent, opened from the link the server queued, accepted, and the member appears in the roster as an editor without being moved out of their own organization; the same link opened by another account is refused; a role change and then a removal reach a session that was already open, the first by taking the members screen away from them and the second by ending the session; requiring a second factor puts the banner in front of a member who lacks one | executed-pass |
| Mutations R3-M25 to R3-M31, each caught: the last owner and yourself become editable; an admin is offered ownership; a permission refusal is shown as a failure; a mutation never re-reads the server; an invitation is claimed sent whatever the server said; an admin is offered the owner-only switch; joining silently moves the session | executed-fail as intended (each) |
| Full frontend suite: 559 behaviour tests, structure tests, lint, typecheck, build | executed-pass |
| Self-removal ("leave this organization") | unverified: not offered. The server would allow it, but the screen does not, so a member who wants out asks an owner. Worth revisiting with the profile screen. |


## Proposed order

1. **R1** restores an independent gate; nothing else is provable without it.
2. **R2** is a small, contained upgrade.
3. **R5 and R4:** decide hide, flag or refuse, so the product claims nothing it cannot do.
4. **R3** identity scope.
5. **R8, R12 and R7:** operability.
6. **R9** data lifecycle.
7. **R11** flakes.
8. **R6** real-environment gate, then **R10** runtime depth by the decided scope.
9. **R13–R15.**
