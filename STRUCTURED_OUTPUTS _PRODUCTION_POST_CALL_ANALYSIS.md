You are continuing development of **Acalys**, a production-grade Vapi-compatible voice-AI platform.

Repository:

`shrenil28/Acalys_voice_agent`

Your next major phase is:

# STRUCTURED OUTPUTS + PRODUCTION POST-CALL ANALYSIS

The objective is NOT merely to replace the existing frontend `localStorage` store.

The objective is to implement the **complete current Structured Outputs feature surface end-to-end**, with production-grade persistence, execution, scaling, security, crash recovery, Assistant integration, Call artifact integration, API parity, frontend behavior, provider execution and canonical tests.

The end state should be:

```text
Structured Output definition
        ↓
Assistant / supported target binding
        ↓
published executable configuration
        ↓
ordinary Call executes
        ↓
Call reaches authoritative terminal state
        ↓
durable post-call processing
        ↓
conditions evaluated
        ↓
AI or regex extraction
        ↓
schema validation
        ↓
durable result
        ↓
Call artifact
        ↓
Call API / Dashboard / webhook / rerun / preview
```

Do not create a parallel fake analysis system.

Do not implement surface-level CRUD and call the feature finished.

---

# 0. START FROM THE REAL CURRENT REPOSITORY

Before touching anything:

```text
git fetch

inspect current main
inspect PR #37 / Campaigns
inspect current Campaign accepted SHA
inspect whether Campaigns have merged
inspect all active branches
inspect current migration head
inspect canonical CI
```

Do NOT blindly assume any SHA in this prompt is still current.

The most recent Campaign fix at handoff time was:

```text
09005183c283fb9ca006c4dd9362614fd31d8f00
```

but treat that only as historical context.

If Campaign canonical backend CI is still unfinished/red:

* fix only an actual Campaign regression first;
* do not mix Structured Outputs into the Campaign branch.

If Campaigns are accepted and merged:

* start a dedicated Structured Outputs branch from current `main`.

No force pushes.

Do not lose unrelated work.

---

# 1. EXISTING ACALYS STRUCTURED OUTPUT FRONTEND

Acalys already has Structured Outputs UI.

Do NOT delete or generically replace it.

Preserve the Acalys visual identity and existing page structure.

The existing frontend currently has concepts such as:

```text
name
description

method:
- AI
- regex

result format:
- boolean
- string
- number
- integer
- array
- object

format/schema description
regex pattern

Assistant selection

minimum messages
minimum duration
ended condition
ended reasons

model/provider
temperature
max tokens

HIPAA/storage toggle
```

The current domain store has historically been browser-local:

```text
acalys.structured-outputs.v1
window.localStorage
```

That must no longer be authoritative after this phase.

Audit every existing control.

For EACH field determine:

```text
current Vapi field
Acalys-native extension
obsolete UI
missing runtime consumer
missing backend
missing current Vapi field
```

Do not leave dead controls.

---

# 2. FRESH CURRENT VAPI RESEARCH IS MANDATORY

The current date is September 2026.

Do not implement Structured Outputs from memory.

Before freezing DTOs/schemas, inspect CURRENT:

```text
Vapi Structured Outputs overview
Vapi Structured Outputs quickstart
Vapi Structured Outputs examples
Vapi Structured Outputs API reference
Vapi Call Analysis docs
Vapi Assistant artifactPlan docs
Vapi Call artifact docs
Vapi webhook/server-message docs
Vapi HIPAA docs
official Vapi server-sdk-typescript main branch
generated DTOs and request types
Vapi changelog / what's-new
```

Use the generated SDK as exact field/type evidence.

Use current documentation as behavioral evidence.

If docs and generated SDK disagree:

1. record the discrepancy;
2. investigate current changelog/current API;
3. do not silently guess.

Create:

```text
docs/STRUCTURED_OUTPUTS_IMPLEMENTATION_LEDGER.md
```

with columns:

```text
Feature
Current Vapi source
Exact API field/route
Acalys UI
Acalys API
Persistence
Runtime consumer
Tests
Status
Dependency/blocker
```

Use only:

```text
PASS
FAIL
NOT CURRENT VAPI FEATURE
EXTERNAL-RESOURCE BLOCKED
CROSS-DOMAIN DEPENDENCY
```

Never:

```text
mostly supported
basically works
probably
```

Do not stop after producing the ledger.

Start implementation immediately.

---

# 3. CURRENT VAPI FEATURES ALREADY CONFIRMED — REVERIFY THEM

At handoff time, current Vapi documentation exposes at least:

```text
Structured Output types:
- ai
- regex

Reusable saved Structured Outputs

JSON Schema

description

model configuration

custom model messages/prompts

Liquid variables

conditions

assistantIds

workflowIds

compliancePlan.forceStoreOnHipaaEnabled

POST   /structured-output
GET    /structured-output
GET    /structured-output/:id
PATCH  /structured-output/:id
DELETE /structured-output/:id

POST /structured-output/run

Assistant artifactPlan.structuredOutputIds

Assistant artifactPlan.structuredOutputs
  (appears in current API shapes; investigate exact transient semantics)

Call artifact.structuredOutputs

Call-ended/webhook projection

schemaOverride=true behavior
```

Do not trust even this list without checking current docs again.

---

# 4. EXACT STRUCTURED OUTPUT DOMAIN

Build a real PostgreSQL domain.

Do not use localStorage as system of record.

At minimum reason about entities similar to:

```text
structured_outputs

structured_output_bindings
or existing Assistant artifact-plan relationship

structured_output_frozen_definitions
or exact revision/version binding

structured_output_runs

structured_output_run_attempts

structured_output_results
```

Use the smallest correct model.

Do NOT create tables merely because names sound useful.

The database must enforce:

```text
organization ownership
cross-tenant coherence
result uniqueness
valid lifecycle
definition shape constraints where appropriate
historical result survival
```

Every server-issued resource must use Acalys ID conventions.

---

# 5. STRUCTURED OUTPUT DEFINITION

Research exact current DTO.

Expected major properties include:

```text
id
orgId
createdAt
updatedAt

name
description

type:
  ai
  regex

schema

regex

model

compliancePlan

conditions

assistantIds
workflowIds
```

Match exact:

```text
required vs optional
defaults
nullable vs omitted
maximum lengths
enum values
HTTP errors
```

Current Vapi docs show name limited to 40 characters.

Confirm before implementing.

---

# 6. TYPE = AI

AI outputs run post-call using an LLM.

Do not use a one-off OpenAI client inside the module.

Use Acalys's existing provider abstraction and credential infrastructure.

Desired architecture:

```text
StructuredOutputExecutor
       ↓
PostCallModelExecutionBoundary
       ↓
existing provider credential resolution
       ↓
supported model provider
```

Reuse current providers instead of duplicating:

```text
OpenAI
Anthropic
Google/Gemini
Azure / other current supported providers
Groq
Mistral
OpenRouter
etc.
```

Only advertise providers/models the execution boundary genuinely supports.

If current Vapi supports a provider Acalys does not:

* either implement the provider properly;
* or fail the configuration explicitly;
* do not silently map it to another provider.

---

# 7. DEFAULT AI MODEL SEMANTICS

Current Vapi docs currently say that when model is omitted, extraction defaults to GPT-4.1 with default prompts.

Re-check current behavior.

Acalys must have a deterministic equivalent.

Do not hard-code a deprecated or unavailable model.

Define:

```text
Acalys managed default structured-output model
```

using existing provider configuration.

Public compatibility should behave sensibly when `model` is omitted.

If Acalys cannot provide the current Vapi default literally because direct credentials do not exist, preserve observable behavior through an approved managed/provider-compatible model and document the difference.

Never lie in API responses about which provider/model actually executed.

---

# 8. CUSTOM MODEL CONFIGURATION

Audit exact current model shape.

Current docs expose concepts including:

```text
provider
model
temperature
maxTokens
messages
```

Implement every current supported field.

Do not accept fields the worker ignores.

Persist model configuration safely.

Validate provider/model compatibility at create/update time where possible.

Revalidate at execution time because credentials/models can change.

---

# 9. CUSTOM EXTRACTION PROMPTS

Current Vapi supports custom system/user model messages and Liquid variables.

Implement this end-to-end.

Current documented variables include:

```text
{{transcript}}
{{messages}}
{{endedReason}}
{{duration}}
{{startedAt}}
{{endedAt}}
{{systemPrompt}}

{{structuredOutput}}
{{structuredOutput.name}}
{{structuredOutput.description}}
{{structuredOutput.schema}}
```

Re-check exact current list.

When custom messages are supplied, enforce current Vapi requirements.

Current docs require messages to reference:

```text
either {{transcript}} or {{messages}}
```

and a structured-output reference such as:

```text
{{structuredOutput}}
{{structuredOutput.name}}
{{structuredOutput.description}}
{{structuredOutput.schema}}
```

Do not wait for provider failure.

Validate prompt structure when saving.

Use/extract the existing Acalys templating primitive rather than creating another unsafe interpolation engine.

Prevent:

```text
prototype-path access
unbounded recursion
secret namespace access
template explosions
```

---

# 10. CANONICAL POST-CALL ANALYSIS CONTEXT

Create a reusable immutable boundary:

```text
PostCallAnalysisContext
```

This should contain authoritative call facts needed by Structured Outputs and later by Evals/Scorecards.

Include as applicable:

```text
call identity
org identity

transcript

full persisted messages

user messages
assistant messages

tool calls
tool arguments
tool results

system prompt / executable Assistant context

endedReason

startedAt
endedAt
duration

Call metadata

Assistant ID/version

Squad/member context where relevant

runtime variables where current semantics permit

other documented analysis context
```

Do NOT reconstruct context differently for:

```text
Structured Outputs
Evals
Simulations
Scorecards
```

Build one canonical post-call input primitive.

The context must use frozen Call/runtime artifacts, not current mutable Assistant configuration.

---

# 11. CALL / ASSISTANT VERSION REPRODUCIBILITY

Acalys already has Assistant drafts/versions/publishing.

Use that architecture correctly.

Critical invariant:

```text
Call begins under Assistant version A
Structured Output linked/configured as X

operator edits Structured Output or Assistant to Y

Call ends later

post-call analysis must know what X meant
```

Do NOT query only current Structured Output state at Call end.

Determine current Vapi version semantics, then implement a reproducible Acalys model.

Likely acceptable strategies:

```text
freeze exact Structured Output definition at Call admission
```

or:

```text
freeze immutable Structured Output revision identity
```

Do not duplicate giant objects unnecessarily if immutable revisioning solves it.

A historical Call result must remain explainable.

---

# 12. ASSISTANT ARTIFACT PLAN

Current Vapi uses:

```text
assistant.artifactPlan.structuredOutputIds
```

Implement it in the existing Assistant draft/version system.

Do not create an external side relationship that bypasses Assistant publishing.

When Assistant draft changes:

```text
structuredOutputIds change only draft
```

When published:

```text
published version freezes applicable structured outputs
```

Call admission freezes the correct executable artifact plan.

Public Assistant API, Dashboard Assistant UI and runtime snapshot must agree.

---

# 13. INLINE / TRANSIENT STRUCTURED OUTPUTS

Current Vapi Assistant API shapes also expose:

```text
artifactPlan.structuredOutputs
```

beside:

```text
artifactPlan.structuredOutputIds
```

Research exact current semantics.

If this represents inline/transient Structured Outputs:

implement it properly.

Expected design:

```text
saved output:
structuredOutputIds

inline/transient:
structuredOutputs
```

Inline definitions must be frozen into the Assistant/Call snapshot.

Do not persist them as account-level saved resources unless current behavior does.

Do not assign fake saved IDs unless required.

If current docs/API show a different meaning, follow that evidence.

---

# 14. WORKFLOW IDS

Current Structured Output API reference currently includes:

```text
workflowIds
```

Do NOT silently drop them.

First determine current Acalys Workflow state.

If Acalys now has a real Workflow execution domain:

* implement linking and execution.

If no Workflow runtime exists:

* do NOT create fake Workflow resources;
* do NOT accept workflowIds and ignore them;
* return a stable explicit unsupported/dependency error;
* record `CROSS-DOMAIN DEPENDENCY`.

However, because the platform goal is exhaustive Vapi parity, investigate whether Workflow should be implemented now or in the immediately following cross-domain phase.

Do not incorrectly label `workflowIds` as not a current feature while current docs expose them.

---

# 15. JSON SCHEMA — FULL CURRENT VAPI SUPPORT

Current Vapi documentation states Structured Outputs support broad/full JSON Schema features.

Do not create a tiny hand-written schema validator.

Use a standards-compliant JSON Schema implementation.

Research the exact supported draft/version.

Support current documented constructs including where applicable:

```text
string
number
integer
boolean
null
object
array

properties
items
required

enum
const

minimum
maximum
exclusiveMinimum
exclusiveMaximum

minLength
maxLength
pattern

minItems
maxItems
uniqueItems

format:
  email
  date
  time
  date-time
  uri
  uuid

allOf
anyOf
oneOf

if
then
else

additionalProperties

nested schemas
nested arrays
```

Do not assume unsupported keywords.

Test the actual current Vapi subset.

Bound malicious/pathological schemas:

```text
maximum schema bytes
maximum depth
maximum property count
maximum enum values
maximum regex bytes
maximum composition branches
```

Protect workers from CPU/memory exhaustion.

---

# 16. `schemaOverride=true`

Current Vapi PATCH behavior requires:

```text
?schemaOverride=true
```

to change the schema's top-level type.

Implement this exact observable behavior if still current.

Examples:

```text
boolean → object
string → array
```

without override:

```text
refuse
```

with exact current accepted query value:

```text
allow
```

Do not treat arbitrary values as true.

Audit whether nested schema changes require override or only root type changes.

Match current behavior.

Add contract tests.

---

# 17. REGEX STRUCTURED OUTPUTS

Current Vapi has real `type: "regex"`.

This is NOT an Acalys-only extension anymore.

Implement parity.

Current docs say regex:

```text
uses RE2 syntax
accepts raw pattern
or regex-literal form such as /.../gi
```

Use RE2-compatible execution.

Do NOT execute arbitrary JavaScript regular expressions if they permit catastrophic backtracking.

Current documented result semantics include:

```text
schema boolean
→ true/false depending on match

schema string
→ first match or first capture group

schema number/integer
→ first match parsed as number

schema array
→ all matches
```

Re-check details.

If object schemas are unsupported for regex:

reject them at configuration time.

Do not pretend they work.

Handle:

```text
capture groups
global
case-insensitive
multiline if supported
no match
invalid numeric conversion
integer enforcement
```

Regex execution requires NO LLM call.

No AI provider usage/cost should be recorded for regex execution.

---

# 18. REGEX TRANSCRIPT SEMANTICS

Current Vapi docs mention different transcript semantics for simulations versus production call extraction.

For production Call Structured Outputs:

use the actual persisted production-call transcript/context according to current docs.

Do not prematurely implement Simulation-specific canonical transcript behavior in the Call executor.

But design the regex executor so Simulations can reuse it later with a different canonical transcript builder.

---

# 19. CONDITIONS

Conditional Structured Outputs are a current Vapi feature.

Implement all current conditions.

Current documented condition types include:

```text
minMessages
  count >= 0

minCallDuration
  seconds >= 0

endedReason
  operator:
    oneOf
    notOneOf
  values: [...]
```

Re-check current docs/SDK for more types.

All conditions use:

```text
AND semantics
```

Every condition must pass.

Important semantics:

```text
conditions omitted
or []
→ no user-defined condition gate

PATCH conditions: null
→ clear previously configured gate
```

Match null vs omitted vs empty exactly.

---

# 20. CONDITION DEFAULTS

Current docs indicate runtime defaults can still exist when no user-defined conditions are set, and:

```text
minMessages.count = 0
```

can remove the runtime default minimum.

Research the exact current runtime-default behavior.

Do NOT invent a number.

Implement it if it is part of observable Vapi behavior.

Record it in the ledger.

---

# 21. SKIPPED OUTPUTS

A condition failure is:

```text
SKIPPED
```

not:

```text
FAILED
```

Persist this distinction.

Internal result/run states should include concepts like:

```text
queued
running
succeeded
skipped
failed
```

Skipped should carry safe reason metadata:

```text
condition type/index
```

without leaking customer content.

Current Vapi surfaces skipped outputs in:

```text
assistant preview
call logs
sessions
```

Implement equivalent Acalys visibility where those surfaces exist.

Do not show skipped as extraction failure.

---

# 22. COMPLIANCE PLAN / HIPAA STORAGE

Current Vapi exposes:

```text
compliancePlan.forceStoreOnHipaaEnabled
```

Current documented semantics:

When HIPAA mode is enabled:

```text
Structured Output is generated
but NOT persisted by default
```

unless:

```text
forceStoreOnHipaaEnabled = true
```

Current docs state the override is for outputs that do NOT contain PHI/sensitive data.

Implement real semantics.

Do NOT merely store a checkbox.

First inspect whether Acalys has:

```text
organization HIPAA mode
Assistant HIPAA mode
Call storage policy
ZDR/retention policy
```

If missing, implement the minimum proper compliance-policy primitive required.

Do not market or claim legal HIPAA compliance merely because a flag exists.

The feature means storage behavior, not certification.

Required behavior under compliance mode:

```text
output executes

forceStoreOnHipaaEnabled false:
- do not persist extracted result
- preserve only safe operational evidence
- allow current documented transient/webhook behavior

forceStoreOnHipaaEnabled true:
- persist output according to policy
```

Never persist a non-storable result accidentally in:

```text
result table
job payload
logs
audit
events
retry state
dead-letter payload
```

---

# 23. PII AND SENSITIVE OUTPUTS

Extracted outputs can contain:

```text
names
emails
phone numbers
medical data
financial data
account IDs
secrets
```

Never emit result values into:

```text
logs
metrics labels
audit metadata
worker names
exception messages
trace tags
queue names
```

Operational logging should include only:

```text
orgId
callId
structuredOutputId
runId
provider/model
state
duration
classified failure code
usage counts
```

---

# 24. DURABLE POST-CALL EXECUTION

Do not run extraction synchronously in the Call-ending transaction.

Call terminal state must commit promptly.

Correct model:

```text
Call terminal transaction
      ↓
durably schedule structured-output processing
      ↓
separate worker claims job
      ↓
execute
```

Reuse Acalys durable-jobs infrastructure where it matches.

Do NOT create another generic queue framework.

Worker must support:

```text
multi-replica safety
PostgreSQL truth
leases
SKIP LOCKED / existing job claim primitive
DB-authoritative clock
retries
attempt budget
dead letter / terminal failure
crash recovery
graceful shutdown
```

---

# 25. EXACTLY-ONCE LOGICAL RESULT

External model execution cannot be exactly once.

Database result convergence should be.

There must be at most one authoritative result for:

```text
Call
+
frozen Structured Output identity/revision
```

Use a structural unique key.

Crash cases must not create duplicate logical results.

If a provider call succeeded and worker dies before commit:

* retry may invoke provider again;
* final DB state still converges to one logical result.

Document:

```text
external execution = at least once under retry
authoritative result mutation = idempotent/exactly one logical result
```

Do not claim exactly-once provider execution.

---

# 26. AI RESULT PARSING

Never trust model output.

Pipeline:

```text
provider response
      ↓
structured/JSON extraction
      ↓
JSON parsing
      ↓
schema validation
      ↓
result
```

If using provider-native structured response/schema enforcement:

still validate independently before persistence.

Define classified failures:

```text
provider_timeout
provider_rate_limited
provider_5xx
credential_unavailable
unsupported_model
invalid_model_response
invalid_json
schema_validation_failed
template_error
context_unavailable
compliance_refusal
```

Do not store raw provider error body.

---

# 27. REPAIR / RETRY POLICY

Research whether current Vapi retries/repairs invalid model output.

Do not invent opaque repeated LLM calls.

If current semantics are not public:

Acalys may implement a conservative bounded reliability layer, but document it as Acalys internal behavior.

Separate:

```text
transport/provider retry
```

from:

```text
semantic repair / schema retry
```

Both must be bounded.

No infinite model loop.

---

# 28. PROVIDER RETRY CLASSIFICATION

Potential retryable failures:

```text
network timeout
429
transient 5xx
provider unavailable
```

Potential non-retryable failures:

```text
invalid schema
unsupported provider/model
revoked credential
template invalid
deterministically malformed configuration
```

Use bounded exponential retry with DB clock.

Reuse platform conventions.

---

# 29. USAGE AND COST

Current Vapi Call cost structures expose Structured Output cost/token categories.

Acalys must track real usage.

For AI extraction record:

```text
provider
model

prompt/input tokens
cached prompt tokens if available
completion/output tokens

cost
attempt
callId
structuredOutputId
orgId
```

Integrate with existing quota/usage infrastructure.

Do not build separate billing truth.

Regex execution:

```text
no LLM token cost
```

Do not fabricate model usage.

---

# 30. CALL ARTIFACT

Current Vapi stores results at:

```text
call.artifact.structuredOutputs
```

with output ID keyed entries similar to:

```text
{
  "<structuredOutputId>": {
    "name": "...",
    "result": ...
  }
}
```

Re-check exact output shape including skipped/failure details.

Implement equivalent Acalys Call projection.

Do not physically duplicate the entire Call artifact into every output result row.

The public Call presenter can assemble:

```text
artifact.structuredOutputs
```

from authoritative result data.

---

# 31. CALL ARTIFACT PLAN

Current API also surfaces Call `artifactPlan` with Structured Output identity/config.

Ensure a Call can explain:

```text
which Structured Outputs were planned
```

separately from:

```text
which outputs succeeded/skipped/failed
```

Do not confuse plan with result.

---

# 32. `POST /structured-output/run`

This is an important current Vapi feature.

Implement it.

Current documented request concepts:

```text
callIds

previewEnabled
default false

structuredOutputId
OR
transient structuredOutput
```

Current rules:

```text
previewEnabled = true
→ exactly 1 callId
→ execute
→ return result immediately
→ DO NOT mutate Call artifact

previewEnabled = false
→ up to 100 callIds
→ rerun
→ mutate/add corresponding Call artifact output
```

Re-check exact limits and response shapes.

---

# 33. SAVED OUTPUT RERUN

For:

```text
structuredOutputId
```

load the saved definition.

Check org ownership.

Run against requested historical Calls.

When non-preview:

replace/add only that Structured Output entry.

Do NOT wipe unrelated outputs on the Call.

Persist rerun history/evidence separately if needed for audit.

---

# 34. TRANSIENT OUTPUT RUN

For:

```text
structuredOutput: { ...definition... }
```

execute without requiring a saved resource.

Validate exactly like a saved Structured Output.

Preview:

```text
no persistence
```

Non-preview:

current docs say transient output value is added to existing artifact.

Research how current Vapi keys/identifies transient results.

Do not invent a saved account-level Structured Output row unless behavior requires it.

---

# 35. RUN API CONCURRENCY / SCALE

Non-preview may target up to current documented 100 Calls.

Do not execute 100 LLM calls synchronously in one Node event loop without bounded concurrency.

Use a batch orchestration boundary.

Clarify whether Vapi endpoint returns after completion or after scheduling.

Match observable behavior.

If synchronous current behavior:

bound concurrency and timeout carefully.

If asynchronous:

match current response semantics.

Research rather than guess.

---

# 36. PREVIEW UI

Current Vapi surfaces Structured Output preview behavior.

Use `/structured-output/run` preview path or equivalent internal service.

Acalys UI should allow testing an output against a historical/test Call where existing design supports it.

Preview must show:

```text
result
skipped reason
validation error
provider error
```

without mutating Call artifacts.

Do not simulate preview entirely in browser.

---

# 37. CRUD API

Implement exact current routes:

```text
POST   /structured-output
GET    /structured-output
GET    /structured-output/:id
PATCH  /structured-output/:id
DELETE /structured-output/:id

POST   /structured-output/run
```

and any other current routes found during research.

Dashboard routes may be:

```text
/dashboard/v1/structured-outputs
```

but they must use the SAME domain.

No duplicated business logic between public and Dashboard APIs.

---

# 38. LIST API

Research exact current list query.

Current generated APIs historically include concepts such as:

```text
id
name

page
limit

sortOrder

createdAtGt
createdAtLt
createdAtGe
createdAtLe

updatedAtGt
updatedAtLt
updatedAtGe
updatedAtLe
```

Do not trust this list without checking current SDK.

Implement exact pagination metadata.

No N+1 Assistant-link queries.

Use indexed PostgreSQL queries.

---

# 39. DELETE SEMANTICS

Research exact Vapi delete behavior.

Important invariant:

Deleting a definition must NOT make historical Calls lose their existing result.

Historical result/artifact data must remain understandable.

Do not cascade:

```text
Structured Output delete
→ historical Structured Output result deletion
```

unless current contract explicitly requires it.

If current Assistant versions reference a deleted definition, define deterministic behavior.

Prefer soft deletion or immutable historical revisions where necessary.

---

# 40. UPDATE SEMANTICS

Audit exactly what current Vapi allows updating:

```text
name
description
type
regex
model
compliancePlan
conditions
assistantIds
workflowIds
schema
```

and any others.

Respect:

```text
schemaOverride
```

Handle:

```text
conditions omitted
conditions []
conditions null
```

correctly.

Use optimistic concurrency/ETag if consistent with Acalys's existing control-plane architecture.

Do not silently overwrite simultaneous edits.

---

# 41. ASSISTANT IDS BIDIRECTIONAL LINKING

Current Structured Output resource has:

```text
assistantIds
```

and Assistant has:

```text
artifactPlan.structuredOutputIds
```

These are two API views of the same relationship.

Do NOT let them drift.

Required:

```text
Create Structured Output with assistantIds
→ relevant Assistant configuration updates according to proper draft/version rules

Attach from Assistant
→ Structured Output reads reflect appropriate linking
```

Work out current Vapi exact semantics around Assistant versioning.

Acalys's answer must remain internally coherent.

Do not maintain two unrelated relationship tables.

---

# 42. ASSISTANT VERSIONING

Vapi now supports Assistant versioning.

Acalys already has its own production versioning.

Use Acalys's stronger architecture.

Editing a Structured Output relationship must not mutate a published Assistant version behind its back.

You may need:

```text
current saved-resource link
vs
published-version frozen artifact plan
```

distinction.

Do not compromise reproducibility merely to make `assistantIds` easy.

---

# 43. SQUAD CALLS

Structured Outputs must behave correctly for Calls executed through Squads.

Do not create a separate Squad analysis worker.

Determine current semantics:

```text
entry Assistant outputs?
active Assistant/member outputs?
Squad artifact plan?
frozen union?
```

Research Vapi behavior.

Use the Call's existing frozen Squad/runtime universe.

A Call must not pick up new Structured Outputs merely because a Squad member was edited after admission.

---

# 44. WEBHOOK DELIVERY

Current Vapi examples show structured output results in `call.ended` webhook data under:

```text
call.artifact.structuredOutputs
```

Research exact timing.

This matters because extraction is asynchronous after Call completion.

Determine whether:

```text
call.ended is delayed until analysis finishes
```

or:

```text
an artifact/update event later includes results
```

Current Vapi also has newer artifact-upload events; do not conflate media upload completion with Structured Output completion.

Implement compatibility at the public/server-message edge.

Do NOT delay the actual authoritative Call state transition merely because post-call analysis takes time.

If Vapi delays only the user-facing end-of-call webhook, Acalys can:

```text
Call state commits ended
→ analysis finishes
→ emit compatibility call.ended report containing finalized artifact
```

if that matches current behavior.

Research and test.

---

# 45. INTERNAL EVENTS

Use Acalys event/outbox infrastructure.

Possible internal events:

```text
structured_output.run.queued
structured_output.run.started
structured_output.run.skipped
structured_output.run.completed
structured_output.run.failed
call.structured_outputs.completed
```

Only register what is useful.

Do not expose internal events publicly merely because they exist.

State change + event creation must be transactional.

---

# 46. CALL TERMINAL TRIGGER

Post-call analysis must schedule exactly once.

Test races:

```text
runtime ends Call
carrier callback ends Call
dispatcher reconciliation
duplicate callback
terminal transaction retry
worker restart
```

There should be only one logical set of automatic Structured Output runs per Call/frozen plan.

Use structural uniqueness.

---

# 47. AUTOMATIC VS MANUAL RERUN

Separate:

```text
automatic post-call run
```

from:

```text
manual POST /structured-output/run
```

Manual reruns are intentional new processing.

They may replace an artifact value.

Automatic scheduling must not rerun repeatedly due to duplicate terminal events.

Audit logs should distinguish origin:

```text
automatic
manual_rerun
preview
simulation
```

---

# 48. STORAGE OF DEFINITIONS VS RESULTS

Definition data and extracted result data have different privacy characteristics.

Definition:

```text
schema/prompts/config
```

Result:

```text
customer-derived potentially sensitive content
```

Keep retention/compliance policies separate.

Do not log results because definitions are safe to log metadata about.

---

# 49. RESULT SIZE LIMITS

Set production bounds.

Research current Vapi limits if documented.

At minimum protect:

```text
maximum persisted result bytes
maximum provider response bytes
maximum rendered prompt bytes
maximum transcript/context bytes
```

For oversized transcripts:

define safe truncation/chunking behavior only if current semantics allow it.

Do not silently cut the most recent or earliest conversation arbitrarily.

If the target model context cannot fit:

return a classified failure unless a documented summarization/chunking strategy exists.

---

# 50. PROVIDER CONTEXT LIMITS

Before provider execution:

calculate/bound request size.

Respect model context window.

No request should explode because a long Call had:

```text
large transcript
many Tool results
full message history
```

If truncation is introduced, it must be deterministic and documented.

Prefer provider-native token counting where practical.

---

# 51. MODEL SECURITY

Treat transcript/messages/tool outputs as untrusted data.

The extraction model should not be able to turn transcript text into new platform instructions beyond the analysis task.

Prompt structure should clearly separate:

```text
system instructions
definition/schema
conversation data
```

Do not execute Tool calls requested by the Structured Output model.

This is offline extraction.

No arbitrary Tools.

No network actions.

---

# 52. JSON SCHEMA OUTPUT VALIDATION

Validation must run after provider response.

Do not let the provider's "JSON mode" be the only validator.

Persist:

```text
successful result
```

only when it validates.

For nullable/current schema semantics, follow current JSON Schema behavior precisely.

---

# 53. REGEX SECURITY

RE2 or equivalent safe implementation only.

Limit:

```text
pattern length
capture count
input bytes
execution time where applicable
```

Do not route regex extraction through JavaScript backtracking Regex simply because it is easy.

---

# 54. FRONTEND — REMOVE LOCALSTORAGE DOMAIN TRUTH

Replace the current Structured Outputs browser store with real API hooks.

Do not keep:

```text
localStorage → initial truth
server sync later
```

The backend is authoritative.

After reload:

```text
PostgreSQL state must reappear
```

Implement clean loading/error states.

No empty-state flash if current design avoids it.

---

# 55. EXISTING FRONTEND MUST BE PRESERVED

Do NOT remove:

```text
Structured Outputs sidebar/page
create drawer/editor
Assistant Analysis integration
existing format selectors
advanced controls
```

Refactor them to server-backed behavior.

If an old UI option no longer matches current Vapi:

* map it safely;
* or update the control while preserving the Acalys visual language.

Do not replace with a generic administration table.

---

# 56. VISUAL JSON SCHEMA BUILDER

Current Vapi Dashboard supports visual schema authoring.

If Acalys already has a schema/format UI, deepen it.

Support current schema breadth reasonably.

A user should not need raw JSON for basic:

```text
primitive
object
nested object
array
enum
required
description
validation
```

Advanced users may also have raw JSON mode if consistent with current UI.

Visual and raw forms must round-trip without losing fields.

---

# 57. REGEX UI

When type = regex:

show:

```text
regex pattern
schema/result type
preview
```

Hide AI-only model controls.

Do not show model/provider controls that have no runtime effect.

Validate RE2 syntax before save.

---

# 58. AI UI

When type = ai:

show:

```text
schema
description

provider/model
temperature
max tokens

custom messages/prompt section

conditions
compliance
Assistant attachment
```

Hide regex-only fields.

Every visible control must reach the backend/runtime.

---

# 59. CONDITIONS UI

Support current condition types.

The UI should make clear that all conditions are:

```text
AND
```

Support adding/removing.

Map existing Acalys controls:

```text
minMessages
minDuration
endedReason
```

onto the real backend condition DTO.

Do not keep a separate frontend-only condition format.

---

# 60. SKIPPED STATE UI

Call detail and preview must distinguish:

```text
Succeeded
Skipped
Failed
Pending/Processing
```

Skipped should explain the condition safely.

Example:

```text
Skipped — minimum 4 messages not met
```

Do not display a blank result as if extraction succeeded.

---

# 61. COMPLIANCE UI

Existing `hipaaStorage` style toggle should become the real current field:

```text
compliancePlan.forceStoreOnHipaaEnabled
```

if that matches current API.

Use warning copy.

Do NOT imply:

```text
turn this on = HIPAA compliant
```

The setting controls storage behavior.

---

# 62. CALL LOG UI

Call detail/logs should expose Structured Outputs.

For each output show:

```text
name
type
state

result
or
skip reason
or
failure classification
```

Render result cleanly for:

```text
boolean
string
number
array
object
null
```

Do not stringify everything into one unreadable line.

---

# 63. CALL ARTIFACT API

Existing Call reads must return structured output results.

Audit:

```text
public Call GET
Dashboard Call GET
Call list if artifacts embedded
webhook presenters
```

Do not create a Structured Outputs-only Call endpoint unless needed.

Use the existing Call artifact contract.

---

# 64. HISTORICAL DEFINITIONS

A result should carry enough frozen metadata to display its original name even if the current definition changes/deletes.

Do not look up current name every time.

At minimum persist/freeze relevant presentation identity with the result:

```text
original output ID
original name
definition revision/fingerprint
```

Avoid duplicating secrets/prompts unnecessarily.

---

# 65. UPDATE AFTER HISTORICAL CALL

Example:

```text
Output X asks "Was appointment booked?"

Call A executes.

X later changes to "Was payment collected?"

Call A must still display its original extracted result correctly.
```

Manual rerun after update should use the requested CURRENT saved definition unless the API specifies otherwise.

That rerun may replace Call A's artifact entry.

Persist run history so support can understand what happened.

---

# 66. DELETE AFTER HISTORICAL CALL

After definition deletion:

```text
Call A artifact still works.
```

Do not lose data.

Do not make the Call endpoint return dangling broken references.

---

# 67. SCALE — DEFINITIONS

Test:

```text
thousands of Structured Output definitions per org
```

List/filter queries should remain indexed.

Assistant-linking lookup should be bounded.

Do not N+1 query all linked Assistants for every list row.

---

# 68. SCALE — POST-CALL JOBS

Simulate:

```text
1,000 Calls finish
20 outputs each
= 20,000 output runs
```

Do not dispatch 20,000 simultaneous model calls.

Use configurable bounded concurrency.

Consider:

```text
global worker concurrency
org concurrency
provider concurrency
```

Reuse quotas/limits.

Backpressure must be durable.

---

# 69. FAIRNESS

One org with 20,000 analysis jobs must not starve every other org.

Use fair queueing/claims where necessary.

Do not use a single always-oldest org batch if it creates starvation.

At minimum test multiple orgs.

---

# 70. WORKER PROCESS

Structured Output worker should be a production process.

Implement/reuse:

```text
/livez
/readyz

graceful shutdown
stop new claims
bounded drain
DB dependency readiness
provider dependency classification

structured logging
```

Follow the production conventions established by Campaign worker rather than inventing new ones.

---

# 71. CRASH WINDOWS

Inject crashes around:

```text
Call terminal event recorded
automatic analysis job enqueue

run claimed
provider request started
provider response returned
usage recorded
result validated
result persisted
artifact projection updated
event outbox written
job completed

manual rerun
preview
```

Verify convergence.

No duplicate logical result.

No lost required automatic run.

No permanently stuck job.

---

# 72. DATABASE INVARIANTS

Add direct hostile-SQL tests for important constraints.

Examples:

```text
cross-org Structured Output/Assistant binding

cross-org result/Call relation

duplicate authoritative automatic result

result without Call

invalid run state shape

completed run without completion timestamp

skipped run with extracted result if disallowed

AI run without valid model config if required

regex run with invalid type shape
```

Use DB constraints where the invariant is important enough.

---

# 73. TENANT SECURITY

A user/API key from org A must never:

```text
read org B definition
modify org B definition
attach org B output to Assistant
run output against org B Call
preview org B Call
read org B result
```

Use structural org FKs where practical.

Do not rely only on controller guards.

---

# 74. API KEY PERMISSIONS

Add/extend permissions according to repository convention, likely around:

```text
structured_output:read
structured_output:write
```

or whatever naming matches Acalys.

Restricted keys must not attach outputs to Assistants they cannot manage.

Preview/rerun requires appropriate Call + Structured Output authorization.

---

# 75. IDEMPOTENCY

Mutating APIs should follow Acalys API conventions.

Create should support idempotency if public create resources use it.

Manual rerun must not accidentally duplicate the authoritative artifact mutation if the same idempotent request is replayed.

Preview is side-effect-free.

---

# 76. OPENAPI / SDK CONTRACT

Update Acalys OpenAPI.

No undocumented fields.

No API field that runtime ignores.

Contract-test:

```text
CreateStructuredOutput
StructuredOutput
UpdateStructuredOutput
list request/response
run request
preview response
rerun response
conditions
model
compliancePlan
regex
JSON Schema
```

Do not let frontend TypeScript types become the public API authority.

---

# 77. LEGACY `analysisPlan`

Current Vapi still retains legacy `analysisPlan`, while recommending Structured Outputs for new development.

Do NOT delete any existing Acalys call-analysis support merely because Structured Outputs are better.

Audit whether Acalys already implements:

```text
summaryPlan
structuredDataPlan
successEvaluationPlan
```

If supported, keep backward compatibility.

Do not duplicate execution unnecessarily.

Where feasible, share:

```text
PostCallAnalysisContext
provider execution
job infrastructure
usage accounting
```

But do not rewrite legacy observable contract as Structured Outputs if that changes responses.

---

# 78. SCORECARD / EVAL FUTURE DEPENDENCY

Structured Outputs are a dependency for later:

```text
Scorecards
Evals
Simulations
```

Do not implement all of those now.

But expose a stable internal result boundary:

```text
StructuredOutputResultReader
```

that later scoring systems can consume.

Avoid coupling scorecards directly to internal DB table shapes.

---

# 79. SIMULATION FUTURE DEPENDENCY

Current Vapi Simulations can use Structured Outputs as evaluation criteria.

Design Structured Output executor so future Simulation calls can provide a different:

```text
AnalysisContext
```

and still reuse:

```text
conditions
regex execution
AI execution
schema validation
```

Do not hardwire the worker only to PSTN Calls.

But production Call support is the acceptance target of this phase.

---

# 80. MIGRATIONS

Inspect migration head after Campaign hardening.

Do not assume the next number.

Campaign work has already advanced through multiple 008x migrations.

Check:

```text
main
open PRs
other branches
```

Choose a non-colliding migration range.

Migration acceptance must include upgrading a populated production-like DB containing:

```text
organizations
users
API keys

Assistants
drafts
versions

Tools
Tool versions

Squads

Calls
Call artifacts
runtime sessions

Phone Numbers

Files/KB

Campaigns
```

Do not test only a fresh DB.

---

# 81. BACKWARD COMPATIBILITY

Do not break:

```text
Call creation
Call dispatch
runtime
Squads
Campaigns
Assistant versions
Tool versions
Phone Numbers
webhooks
Files/KB
```

Structured Outputs should plug into Call terminal processing without changing Call execution semantics.

A Call should reach `ended` whether post-call AI succeeds or fails.

---

# 82. DETERMINISTIC INTEGRATION TEST PROVIDER

CI should not depend on paid provider APIs.

Create/use a deterministic provider seam.

Test:

```text
valid object
invalid JSON
schema mismatch
timeout
429
5xx
slow response
token accounting
```

Do NOT mock the Structured Output service itself.

Mock only the external model-provider edge where appropriate.

---

# 83. REAL REMOTE PROVIDER ACCEPTANCE

After deterministic suites are green, execute at least one real remote Structured Output AI run if resources are available.

Acalys already has experience with an OpenAI-compatible third-party gateway supporting free models.

If used, report accurately:

```text
REAL REMOTE MODEL EXECUTION PASS

PROVIDER:
OpenAI-compatible third-party gateway

MODEL:
<actual model>

DIRECT OPENAI:
NOT TESTED
```

Do not misrepresent it.

---

# 84. REGEX REAL ACCEPTANCE

Regex requires no external resource.

Full regex acceptance MUST be green.

Test against real stored Call transcripts.

---

# 85. PLAYWRIGHT — FULL STACK

Add real full-stack E2E:

```text
Browser
→ Next gateway
→ backend
→ PostgreSQL
→ Assistant draft/version
→ Structured Output
→ Call
→ post-call worker
→ result
→ Call logs
```

Do not mock Acalys APIs.

External LLM seam may be deterministic.

Required browser journey:

```text
create Structured Output

configure schema

attach to Assistant

publish Assistant

produce/test Call with known conversation context

end Call

worker processes

Call detail displays result

reload

result persists
```

Also test:

```text
condition skip
regex output
preview
edit definition
historical result survives
```

---

# 86. `/structured-output/run` PLAYWRIGHT/API ACCEPTANCE

Test preview:

```text
select historical Call
run preview
see result
DB Call artifact unchanged
```

Test rerun:

```text
run saved output against historical Call
artifact entry changes
other output entries remain
```

Test transient:

```text
preview transient output
no saved definition created
```

---

# 87. HIPAA / COMPLIANCE TESTS

Test:

```text
compliance mode OFF
normal persistence

compliance mode ON
forceStore false
result not persisted

compliance mode ON
forceStore true
result persisted

result still never logged

manual rerun respects policy

preview does not persist regardless
```

If webhook/transient delivery is required under no-storage mode, verify it.

---

# 88. PERFORMANCE TESTS

Add targeted performance checks for:

```text
list 100 definitions
Assistant with many output IDs
Call with 20 outputs
large transcript
100-call rerun
thousands of historical results
worker claim query
Call artifact projection
```

Use EXPLAIN where useful.

No sequential scan of global historical result tables in worker hot path.

---

# 89. OBSERVABILITY

Expose low-cardinality operational telemetry:

```text
runs queued
runs started
runs completed
runs skipped
runs failed

provider latency
validation latency

queue depth
oldest pending age

retry count
dead-letter count

tokens
cost

worker tick/claim latency
```

Never output result content in labels.

If platform metrics subsystem still does not exist, use established structured logs/events and record metrics export as platform-level follow-up rather than inventing an isolated metrics framework.

---

# 90. COMPLETION MATRIX

Before declaring complete, report EVERY item:

```text
STRUCTURED OUTPUT CRUD
PUBLIC API
DASHBOARD API

LIST / FILTER / PAGINATION
PATCH
schemaOverride

AI TYPE
REGEX TYPE

JSON SCHEMA
OBJECT
ARRAY
PRIMITIVES
ENUM / CONST
FORMATS
PATTERN
COMPOSITION
CONDITIONAL SCHEMA

CUSTOM MODEL
CUSTOM PROMPTS
LIQUID VARIABLES

CONDITIONS
minMessages
minCallDuration
endedReason
AND semantics
conditions:null
SKIPPED STATE

ASSISTANT IDS
ASSISTANT artifactPlan.structuredOutputIds
INLINE artifactPlan.structuredOutputs
ASSISTANT VERSION FREEZE

WORKFLOW IDS

COMPLIANCE PLAN
HIPAA STORAGE BEHAVIOR

AUTOMATIC POST-CALL EXECUTION
DURABLE WORKER
MULTI-WORKER
CRASH RECOVERY

RESULT VALIDATION
EXACTLY-ONE LOGICAL RESULT

CALL ARTIFACT
CALL API
CALL LOG UI
WEBHOOK

POST /structured-output/run
SAVED RERUN
TRANSIENT RERUN
PREVIEW
100-CALL BATCH LIMIT

USAGE / TOKENS / COST

TENANT ISOLATION
API PERMISSIONS
PII SAFETY

MIGRATION UPGRADE
SCALE
PLAYWRIGHT
CANONICAL CI

REAL REMOTE AI EXTRACTION
```

Each must be:

```text
PASS
FAIL
NOT CURRENT VAPI FEATURE
EXTERNAL-RESOURCE BLOCKED
CROSS-DOMAIN DEPENDENCY
```

Nothing accepted-but-unused is PASS.

---

# 91. CHECKPOINT PLAN — MAX FIVE

Do this in at most five substantial checkpoints.

## Checkpoint 1 — Domain/API/UI persistence

Implement:

```text
fresh Vapi contract ledger
migrations
PostgreSQL domain
CRUD
list/get/update/delete
schemaOverride
assistant linking foundation
replace localStorage
OpenAPI/contracts
```

## Checkpoint 2 — Definition execution semantics

Implement:

```text
JSON Schema
AI/regex types
RE2
conditions
model config
custom prompts/Liquid
compliance configuration
Assistant artifactPlan/version freeze
inline definitions if current
```

## Checkpoint 3 — Durable post-call pipeline

Implement:

```text
PostCallAnalysisContext
Call terminal scheduling
worker
claims/leasing/retries
AI executor
regex executor
validation
result persistence
usage/cost
```

## Checkpoint 4 — Artifacts/reruns/product surfaces

Implement:

```text
call.artifact.structuredOutputs
Call API
webhook behavior
Call Logs UI
skipped/failure UI
preview
POST /structured-output/run
saved rerun
transient rerun
batch rerun
```

## Checkpoint 5 — Production hardening

Implement/verify:

```text
crash injection
multi-worker
cross-org
PII
compliance storage
large-context behavior
scale
migration upgrade
Playwright
real remote provider
canonical CI
final parity ledger
```

Do not make dozens of mini checkpoints.

---

# 92. AT EVERY CHECKPOINT REPORT

Report:

```text
branch

head SHA

commits added

files changed

migrations

features closed

focused test counts

full regression counts

frontend counts

Playwright status

canonical CI status

remaining gaps

external blockers
```

Do not overstate.

---

# 93. DO NOT CALL IT COMPLETE IF…

Do NOT say:

```text
Structured Outputs complete
```

if:

```text
localStorage still authoritative

Call end does not actually schedule execution

AI fields are stored but ignored

regex uses unsafe JS regex

conditions don't affect execution

skips appear as failures

Assistant linking bypasses versioning

Call artifact doesn't expose results

preview mutates Call

rerun wipes other output results

HIPAA toggle does nothing

provider results aren't schema-validated

manual reruns create duplicates

worker cannot recover from crash

canonical Playwright is red
```

---

# 94. DO NOT CONFUSE PHASES

Do NOT implement the full:

```text
Evals
Scorecards
Simulations
Monitoring
Analytics
```

inside this phase.

Only implement dependencies genuinely necessary for Structured Outputs.

The intended order after this phase is approximately:

```text
Structured Outputs
→ Evals / Scorecards
→ Simulations
→ Monitoring / Issues / Notifiers
→ Analytics / Boards
→ Usage/Billing
→ SDK/CLI/code export
→ final whole-platform hardening
```

---

# 95. FIRST ACTION — START NOW

Do not merely return a plan.

Begin:

```text
1. Fetch latest repository.
2. Verify Campaign phase is accepted/merged.
3. Create Structured Outputs branch from accepted main.
4. Inspect existing Structured Outputs frontend thoroughly.
5. Inspect Assistant artifactPlan/versioning.
6. Inspect Call artifact and Call terminal lifecycle.
7. Inspect durable job infrastructure/provider abstraction/usage tracking.
8. Freshly research current Vapi Structured Outputs docs + SDK.
9. Create the exact parity ledger.
10. Freeze no more than five substantial checkpoints.
11. Start implementing Checkpoint 1 immediately.
```

The final product should make this real:

```text
Create Structured Output
→ attach to Assistant
→ publish
→ make ordinary Acalys Call
→ Call ends
→ durable worker processes full conversation context
→ conditions decide run/skip
→ AI or RE2 extraction
→ JSON Schema validates
→ result stored according to compliance policy
→ usage accounted
→ Call artifact updated
→ Call Logs show it
→ webhook exposes it correctly
→ preview/rerun works later
→ crash/restart does not lose or duplicate logical results
```

That is the acceptance target.

Do production-grade depth and breadth.

Do not stop at control-plane CRUD.
