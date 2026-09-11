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

| Feature | Current Vapi source | Exact API field/route | Acalys UI | Acalys API | Persistence | Runtime consumer | Tests | Status | Dependency/blocker |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| *(populated per checkpoint; see §3 for the completion matrix)* | | | | | | | | | |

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

Populated at each checkpoint. Nothing accepted-but-unused is `PASS`.

| Item | Status | Evidence |
| --- | --- | --- |
| *(see checkpoint reports)* | | |
