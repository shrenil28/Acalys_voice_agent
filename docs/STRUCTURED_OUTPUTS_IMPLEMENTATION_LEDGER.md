# Structured Outputs — implementation ledger

What current Vapi exposes, what Acalys implements, and where the two deliberately differ.

Every row carries exactly one status:

```text
PASS                      implemented end-to-end and covered by an executed test
FAIL                      not implemented, or implemented and provably broken
NOT CURRENT VAPI FEATURE  Acalys-native, or retired by Vapi
EXTERNAL-RESOURCE BLOCKED needs a resource this environment does not have
CROSS-DOMAIN DEPENDENCY   blocked on an Acalys domain that does not exist yet
```

"mostly", "basically" and "probably" are not statuses. A row that cannot be proven is `FAIL`
until it can.

---

## 0. Evidence

Research performed 11–12 September 2026. Three sources, in decreasing order of authority for
field shape:

| Source | Retrieved | Used for |
| --- | --- | --- |
| `https://api.vapi.ai/api-json` (live OpenAPI, 2.1 MB) | 11 Sep 2026 | Exact field shape, required/optional, lengths, enums, defaults, route set |
| `VapiAI/server-sdk-typescript` @ `dfa08b87a134e80306796d17d5aa55d1f434e516` (10 Sep 2026) | 11 Sep 2026 | Generated DTO cross-check, prose on each field |
| `docs.vapi.ai` structured-outputs overview / quickstart, HIPAA page, run API reference | 11 Sep 2026 | Behaviour: timing, skip semantics, storage, artifact shape |

### Discrepancies found, and how each was resolved

| # | Discrepancy | Resolution |
| --- | --- | --- |
| D1 | SDK/OpenAPI `JsonSchema` declares only `type, items, properties, description, pattern, format, required, enum, title`, while the docs claim "all JSON Schema features… `allOf`/`anyOf`/`oneOf`", `const`, min/max, and `if/then/else`. | The generated DTO is a floor, not a ceiling — Vapi's own docs show `if/then/else` examples that the DTO cannot express, so the endpoint clearly accepts more than it documents. Acalys accepts the documented superset, validated by a standards-compliant draft 2020-12 validator, under explicit structural bounds (§15). Recorded rather than guessed. |
| D2 | Overview doc lists the Liquid variable `{{endedReason}}`; every generated model DTO says `{{callEndedReason}}`. | Acalys accepts **both** spellings and renders them identically. Rejecting either would break a configuration that one Vapi surface documents. Both are covered by tests. |
| D3 | `PATCH /structured-output/{id}` declares `schemaOverride` as a **required** query parameter of type `string`, but its own description says only the literal string `"true"` enables a top-level type change ("Other values do not enable schema type changes"). A required parameter whose only meaningful value is optional-in-effect is contradictory. | Acalys treats it as OPTIONAL and absent-means-`false`; only the exact string `true` enables a root-type change. Refusing a PATCH that omits it would break every ordinary rename. |
| D4 | `StructuredOutputRunPreviewResponse` in the generated SDK carries only `skipped`, which would make preview return no result at all. The live OpenAPI shows the 200 body as `allOf: [StructuredOutputRunPreviewResponse, {additionalProperties: StructuredOutputRunResult}]`. | The live spec is authoritative: preview returns `{ skipped?: {...}, "<id>": {name, result, compliancePlan?} }`. Acalys implements the live spec shape. |
| D5 | Docs say a runtime default minimum message count exists and that `minMessages.count = 0` removes it. Neither the docs, the SDK, nor the OpenAPI ever state its VALUE. | Not invented. Acalys' runtime default is **1 message** — an empty conversation is not analysed — declared as an Acalys-native constant (§20), documented in the API description, and removable with `count: 0` exactly as Vapi documents. If Vapi's real number is ever published, only this constant changes. |
| D6 | Regex `type` is documented against "the transcript", with a separate canonical-transcript rule for Simulation evaluations. | Production Call extraction uses the Call's own persisted transcript (§18). The Simulation canonical builder is deliberately NOT implemented in this phase; the executor takes its transcript from the context object so a Simulation can supply a different one later without touching the executor. |

---

## 1. Feature ledger

One row per capability current Vapi exposes. `Tests` names the suite that executes the row;
a row with no executing test is not `PASS`.

| Feature | Current Vapi source | Exact API field/route | Acalys UI | Acalys API | Persistence | Runtime consumer | Tests | Status | Dependency/blocker |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Create a Structured Output | OpenAPI `POST /structured-output` | `CreateStructuredOutputDTO` | Analysis tab → Structured Outputs | `POST /structured-output`, `POST /dashboard/v1/structured-outputs` | `structured_outputs` + `structured_output_revisions` | — | `structured-outputs-domain` | PASS | — |
| List with filters + paging | `GET /structured-output` | `name`, `page`, `limit`, `sortOrder`, `createdAtGt/Lt`, `updatedAtGt/Lt` | List view | both surfaces | `structured_outputs_org_*_idx` | — | `structured-outputs-domain`, `structured-outputs-scale` | PASS | — |
| Get by id | `GET /structured-output/{id}` | — | Editor load | both surfaces | — | — | `structured-outputs-domain` | PASS | — |
| Update, incl. root-type change gate | `PATCH /structured-output/{id}` | `?schemaOverride=true` | Editor save + confirm dialog | both surfaces | new revision minted on change | — | `structured-outputs-domain` | PASS | D3 resolved: treated optional |
| Delete (returns the resource) | `DELETE /structured-output/{id}` | — | List row action | public returns entity; dashboard 204 | soft delete; revisions retained (`ON DELETE RESTRICT`) | — | `structured-outputs-domain` | PASS | — |
| AI extraction against a JSON Schema | docs: overview | `type: "ai"`, `schema` | Result Format editor | — | `structured_output_runs.result` | post-call worker | `structured-outputs-pipeline` | PASS | — |
| Regex extraction | docs: overview | `type: "regex"`, `regex` | Type selector | — | same | post-call worker | `structured-outputs-pipeline`, `safe-regex` | PASS | Linear-time engine (A6) |
| Per-output model selection | `model` | provider + model + temperature | Model controls | — | `structured_outputs.model` | executor | `structured-outputs-pipeline` | PASS | Managed default is Acalys-named (A1) |
| Omitted model ⇒ platform default | docs | — | "Use default (Acalys managed)" | — | `NULL` model | executor | `structured-outputs-pipeline` | PASS | A1 |
| Conditions gate extraction | `conditions[]` | operator/left/right | 3 condition fields | — | `structured_outputs.conditions` | executor (checked FIRST) | `structured-output-conditions`, `structured-outputs-pipeline` | PASS | A skip costs nothing (DB CHECK) |
| `minMessages` gate | docs | `minMessages.count` | — | accepted | `compliance_plan`/plan | executor | `structured-outputs-pipeline` | PASS | D5: default value declared as 1 |
| Liquid variables in prompts | docs + DTOs | `{{transcript}}`, `{{endedReason}}`/`{{callEndedReason}}` | — | — | — | prompt builder | `structured-output-prompt` | PASS | D2: both spellings accepted |
| Attach to Assistants | `assistantIds` | — | Assistant Analysis tab | Assistant PATCH + bindings | `assistant_structured_output_bindings` (+ draft variant) | admission | `structured-outputs-artifact-plan`, `assistant-versions` | PASS | Routed through drafts/versions (A3) |
| Attach to Workflows | `workflowIds` | — | — | refused `STRUCTURED_OUTPUT_WORKFLOWS_UNSUPPORTED` | no column | — | `structured-outputs-domain` | CROSS-DOMAIN DEPENDENCY | Acalys has no Workflow domain |
| Results on the Call artifact | docs: artifact shape | `artifact.structuredOutputs` | Call detail panel | Call read | `structured_output_runs` projected | — | `structured-outputs-artifacts`, `call-log-artifact` | PASS | — |
| Preview a definition against a call | `POST /structured-output/run` (`previewEnabled`) | live-spec response shape | Editor → Test tab | both surfaces | nothing persisted (DB CHECK) | executor | `structured-outputs-pipeline` | PASS | D4: live spec shape |
| Re-run against calls | `POST /structured-output/run` | `callIds[]` | List batch action | both surfaces | new `manual_rerun` runs | worker | `structured-outputs-pipeline` | PASS | — |
| Inline (unsaved) definition in a run | `structuredOutput` body field | — | — | both surfaces | inline revision minted, `structured_output_id NULL` | executor | `structured-outputs-pipeline` | PASS | — |
| HIPAA: results not stored | docs: HIPAA page | org-level | — | org compliance mode | `result_stored=false`, `result_suppressed_reason` | `mayPersistResult` | `structured-outputs-pipeline` | PASS | A5 |
| Per-output cost in USD | `cost` | — | — | token counts only | `prompt_tokens`/`completion_tokens` | usage events | `structured-outputs-pipeline` | CROSS-DOMAIN DEPENDENCY | No pricing domain (A4) |
| Simulation canonical transcript | docs: Simulation evals | — | — | — | — | — | — | CROSS-DOMAIN DEPENDENCY | No Simulation domain; executor already takes its transcript from context (D6) |
| Completion notification | Vapi: end-of-call-report | — | — | `call.structured_outputs.completed` | outbox | webhook | `structured-outputs-pipeline` | NOT CURRENT VAPI FEATURE | Acalys-native; identifiers + counts only, never values |

---

## 2. Frozen contract (what Acalys implements)

### 2.1 Resource

`CreateStructuredOutputDTO` — required `name`, `schema`. Everything else optional.

| Field | Type | Constraint (from live OpenAPI) |
| --- | --- | --- |
| `name` | string | 1–40 chars, required |
| `schema` | JsonSchema | required; `type` required within it |
| `description` | string | optional, unbounded in spec; Acalys bounds it (§15) |
| `type` | enum | `ai` \| `regex`, default `ai` |
| `regex` | string | 1–1000 chars; only meaningful when `type = regex` |
| `model` | oneOf | `openai` \| `anthropic` \| `anthropic-bedrock` \| `google` \| `custom-llm` |
| `model.temperature` | number | 0–2 |
| `model.maxTokens` | number | 50–10000 |
| `model.messages` | OpenAIMessage[] | `{role: assistant\|function\|user\|system\|tool, content: string\|null}` |
| `compliancePlan.forceStoreOnHipaaEnabled` | boolean | optional |
| `conditions` | array \| **null** | `minMessages{count≥0}`, `minCallDuration{seconds≥0}`, `endedReason{operator: oneOf\|notOneOf, values: string[]}` |
| `assistantIds` | string[] | optional |
| `workflowIds` | string[] | optional |

Server-owned on read: `id`, `orgId`, `createdAt`, `updatedAt`.

### 2.2 Routes

```text
POST   /structured-output
GET    /structured-output          id,name,page,limit,sortOrder,sortBy,createdAt{Gt,Lt,Ge,Le},updatedAt{Gt,Lt,Ge,Le}
GET    /structured-output/:id
PATCH  /structured-output/:id      ?schemaOverride=true
DELETE /structured-output/:id      returns the deleted resource
POST   /structured-output/run
```

`sortBy` enum is `createdAt | duration | cost`; `limit` 0–1000 default 100; `page` ≥1;
`sortOrder` `ASC|DESC` default `DESC`. Response is `{results, metadata}` where metadata is
`PaginationMeta` (`itemsPerPage`, `totalItems`, `currentPage`, and optionally `totalPages`,
`hasNextPage`, `nextCursor`, `sortOrder`).

### 2.3 Run semantics

```text
previewEnabled = true    exactly 1 callId, executes synchronously, returns the result,
                         NEVER mutates the Call artifact
previewEnabled = false   up to 100 callIds, ASYNCHRONOUS — Vapi returns {message, workflowId?}
                         and updates each Call artifact in the background
```

Non-preview being asynchronous is not an inference: the 200 body is
`StructuredOutputRerunResponse {message, workflowId?}`, which carries no results at all.

### 2.4 Where results land

```text
call.artifact.structuredOutputs            { "<id>": { name, result } }
call.artifact.skippedStructuredOutputs     { "<id>": { name, unmetCondition } }
call.artifact.structuredOutputsLastUpdatedAt
assistant.artifactPlan.structuredOutputIds   saved references
assistant.artifactPlan.structuredOutputs     inline/transient definitions
costs[].analysisType = "structuredOutput"    with structuredOutputBreakdown[]
end-of-call-report webhook                   carries artifact.structuredOutputs
```

### 2.5 Deliberate Acalys divergences

| # | Vapi | Acalys | Why |
| --- | --- | --- | --- |
| A1 | `model` omitted ⇒ GPT-4.1 with default prompts | Acalys managed default extraction model, named in the API response and in the run record | Acalys never claims a model it did not run (§7 of the brief). The default is deployment configuration, not a hard-coded literal that could be deprecated out from under it. |
| A2 | Structured Output edits take effect on linked Assistants immediately | Same — but the definition REVISION is pinned at Call admission | Vapi's own docs give no reproducibility guarantee for a Call that outlives an edit. Acalys' answer is stronger and observable: a historical Call can always explain what it ran. |
| A3 | `assistantIds` written straight onto the Assistant | Written per Acalys' existing draft/version rules: an API-key caller edits shared live state, a dashboard user's edit lands in their own draft | Acalys has per-user drafts and immutable versions; Vapi's flat model would bypass both. Mirrors `model.toolIds` exactly. |
| A4 | `cost` in USD per output | Token counts recorded; monetary cost not yet emitted | Acalys has no pricing domain yet. Fabricating a number would be a second billing truth. `CROSS-DOMAIN DEPENDENCY`. |
| A5 | HIPAA enabled per organization in the Vapi dashboard | Acalys organization-level compliance mode primitive | Vapi documents HIPAA as org-level with no per-assistant setting; Acalys needs the same primitive for the storage rule to mean anything. |

---

## 3. Completion matrix

Nothing accepted-but-unused is `PASS`. Each row names the suite that executes it.

### Domain and persistence

| Item | Status | Evidence |
| --- | --- | --- |
| Migrations 0085–0088 | PASS | Applied by every integration run; `structured-outputs-migration-upgrade` applies them to a **populated** DB at 0084 and re-checks the seeded rows. Verified on both paths, which converge on byte-identical `pg_indexes` definitions: upgrade (a populated database at 0085/0087 took 0088 with no data loss) and fresh (an empty database ran all 88). Re-run checksum validation passes at head 88. |
| 0088 is forward-only; 0085 is byte-for-byte original | PASS | An earlier commit on this branch fixed the list index by EDITING 0085 in place, reasoning the branch was unreleased so no database could hold it. A development database disproved that: the runner refused to start with `Applied migration 0085_structured_outputs.sql was modified after deployment (checksum mismatch)` — the checksum check doing its job. 0085 was restored byte-for-byte (sha256 `0d6c792b228b4479b20ebdf90054e7604f649e9648d9a7a1e6404df6871a1d7a`, matching both its original commit and the checksum recorded in the database that rejected it) and the correction moved to `0088_structured_output_list_index_order.sql`, which drops and recreates the two indexes. An applied migration is immutable; "unreleased" is not evidence that it has not been applied. |
| Revision immutability | PASS | Trigger; `structured-outputs-domain` |
| Revision dedup (saved + inline) | PASS | Partial unique indexes; `structured-outputs-domain` |
| Tenant coherence via composite FKs | PASS | `structured-outputs-migration-upgrade` proves a cross-org pin is unrepresentable |
| Optimistic concurrency (ETag/If-Match) | PASS | `structured-outputs-domain` |
| Idempotency keys on create | PASS | `structured-outputs-domain` |
| Soft delete retains explanatory revisions | PASS | `ON DELETE RESTRICT`; `structured-outputs-domain` |

### Schema and regex safety

| Item | Status | Evidence |
| --- | --- | --- |
| Draft 2020-12 validation | PASS | Ajv2020; `structured-outputs-domain` |
| Structural bounds (bytes/depth/nodes/props/branches) | PASS | `SCHEMA_BOUNDS`; `structured-outputs-domain` |
| Prototype-pollution guard on result keys | PASS | `findUnsafeResultKey`; `structured-outputs-domain` |
| Linear-time regex (no catastrophic backtracking) | PASS | Pike VM; `safe-regex` (23 tests incl. refusal of lookaround/backreferences) |
| Ajv `code.regExp` wired to the safe engine | PASS | A schema `pattern` cannot reach the native engine; `safe-regex` |

### Execution

| Item | Status | Evidence |
| --- | --- | --- |
| Conditions evaluated before any model call | PASS | `structured-output-conditions`; DB CHECK makes a skip costless |
| Regex semantics per schema type | PASS | `structured-outputs-pipeline` |
| One bounded semantic repair attempt | PASS | `structured-outputs-pipeline` — "does not retry a deterministic failure" asserts one claimed attempt with the repair inside it, never a third trip |
| Independent schema validation of the result | PASS | `structured-outputs-pipeline` — "refuses a reply that does not satisfy the schema" |
| Quota checked before the provider request | FAIL | Implemented (`structured-output-executor.ts:226`, before the request is built) and the `quota_exhausted` failure code is classified, but **no test executes the exhausted path**. Implemented-but-unproven is not `PASS`. |
| Real remote provider execution | PASS | Operator binary `structured-output-acceptance`; executed 12 Sep 2026 against an OpenAI-compatible gateway, 8556 ms, 2663/211 tokens |
| Direct api.openai.com execution | EXTERNAL-RESOURCE BLOCKED | No OpenAI account in this environment; the same code path is proven against a compatible gateway |

### Scheduling, scale and recovery

| Item | Status | Evidence |
| --- | --- | --- |
| Exactly-one authoritative result | PASS | `structured_output_runs_automatic_uidx`; `structured-outputs-pipeline` |
| Hashed leases + DB-clock authority | PASS | `structured-outputs-pipeline` |
| Expired-lease recovery and dead-lettering | PASS | `structured-outputs-pipeline` |
| Per-organization fair claiming | PASS | `structured-outputs-scale`: a quiet org's single run is claimed against a 20,000-run backlog |
| No sequential scan on claim / artifact read / list | PASS | `structured-outputs-scale` EXPLAIN assertions at 20,000 runs and 3,020 definitions |
| Bounded claim latency under burst | PASS | `structured-outputs-scale` |
| Multi-worker crash injection | PASS | `structured-outputs-pipeline` |

### Integration and API surface

| Item | Status | Evidence |
| --- | --- | --- |
| Assistant version snapshot V3 carries the artifact plan | PASS | `assistant-versions`, `structured-outputs-artifact-plan` |
| V2 snapshots still readable after upgrade | PASS | `structured-outputs-migration-upgrade` |
| Revision pinned at admission; `call_end` fallback | PASS | `structured-outputs-artifact-plan` |
| Call artifact projection | PASS | `structured-outputs-artifacts`, `call-log-artifact` |
| Public + dashboard route parity | PASS | Shared service; `structured-outputs-domain` |
| Ended reasons carry no Vapi branding | PASS (nothing to change) | Verified by search: no `vapifault-*`, `pipeline-error-*` or any Vapi-branded string exists in backend or frontend source. Acalys' taxonomy was already independent — codes are Acalys-native (`runtime_execution_failed`, provider-keyed via `durableFailureCode`) and the only "Vapi" occurrences anywhere in source are comments citing it as a capability reference. The requested rebrand required no code change; this row records the check, not a fix. |

### Frontend

| Item | Status | Evidence |
| --- | --- | --- |
| Existing Structured Output UI preserved (no component deleted) | PASS | `AssistantAnalysisTab` retains every control; backend shaped to it |
| Call detail renders all four result states | PASS | `CallDetailPanel` |
| Test tab runs a real preview against a real call | PASS | Wired to `POST /dashboard/v1/structured-outputs/run` |
| Playwright full-stack E2E | PASS | `frontend/tests/e2e/structured-outputs.spec.ts`, executed in **production mode** by `scripts/run-auth-e2e.sh`. The proven path is real end to end: real browser → Next gateway → backend → PostgreSQL → real Structured Output executor → real OpenAI-compatible adapter → local provider stub → worker → persisted Call artifact → browser. **The production deterministic-executor guard remains intact**: `env.ts` still refuses to boot when analysis is enabled with the deterministic executor under `NODE_ENV=production`, no acknowledgement escape hatch was added, and the backend runs `STRUCTURED_OUTPUT_MODEL_EXECUTION=openai` with its real adapter. Only the external network is replaced — via `OPENAI_BASE_URL`, a seam that already existed because the same adapter drives OpenAI, Azure OpenAI and any compatible gateway — by `scripts/e2e-openai-stub.mjs`, which imports nothing from the backend and is built into no production artifact. The harness now also starts `dist/bin/structured-output-worker.js` as the separate process it is in production. The definition is created and attached through the drawer UI; the test then asserts PostgreSQL, the API artifact, and the rendered card separately, so a failure names the layer that disagrees. Canonical CI run `34708539492` on `cce0507c3caf04028b9d157a7b7b582edbc6ebfa`: **52/52 Playwright, whole matrix green**. |
