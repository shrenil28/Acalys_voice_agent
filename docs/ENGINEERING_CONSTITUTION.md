# Acalys Engineering Constitution

This document is the durable architecture decision record and lessons-learned baseline for Acalys. Engineering work should preserve these invariants unless an explicit replacement decision is documented with migration and compatibility consequences.

The core product requirement has remained consistent: the existing frontend began as a completely localStorage/in-memory Vapi-style dashboard with no real HTTP calls, and the backend must replace those mocks while preserving the frontend's existing product experience.  The requirements also explicitly make every resource organization-scoped and require real authentication, API keys, uploads, async jobs, metrics, logs and monitoring. 

# 1. Product goal

Acalys is **not merely a backend for a dashboard clone**.

The target is:

> A production-grade, independently implemented, Vapi-compatible voice-AI platform whose current dashboard is one client of the platform.

That eventually means:

```text
Acalys Web Dashboard
Acalys Desktop
CLI
TypeScript SDK
Python SDK
External customer servers
                   │
                   ▼
              Acalys API
                   │
        ┌──────────┴───────────┐
        │                      │
   Control Plane          Voice Runtime
```

We match Vapi's observable:

```text
product concepts
API behavior
resource models
workflows
runtime semantics
versioning behavior
call lifecycle
tool binding semantics
```

but we do **not** attempt to clone undocumented proprietary Vapi internals.

---

# 2. The most important implementation principle

We decided to build **depth-first rather than breadth-first**.

Not:

```text
Assistants 40%
Tools      30%
Calls      20%
Files      10%
Billing     5%
```

Instead:

```text
Foundation
    ↓
finish completely

Auth + tenancy
    ↓
finish completely

Assistants
    ↓
finish deeply

Tools
    ↓
finish deeply

Calls
    ↓
finish deeply
```

Each micro-phase should include, where relevant:

```text
schema
migration
domain model
service
API
RBAC
tenant isolation
validation
concurrency behavior
idempotency
audit
outbox
OpenAPI
unit tests
integration tests
security tests
frontend adapter
edge/error states
```

The original requirements themselves recommend Assistants as the first complete vertical slice because so many later resources reference `assistantId`. 

---

# 3. Frontend rule

This became a hard constraint.

We **may modify frontend code**.

But we must retain the existing Acalys frontend's:

```text
visual identity
layouts
tabs
spacing
typography
colors
borders
menus
modals
drawers
cards
tables
interaction patterns
overall feel
```

New components must look as though they were already part of the existing application.

Preferred change hierarchy:

```text
1. Change hook/data adapter
2. Change state management
3. Add URL/server-state support
4. Reuse an existing primitive
5. Extend an existing component
6. Create a new component using the same design language
7. Replace an existing UI only if genuinely unavoidable
```

So, for example:

```text
use-assistants.ts

mock local state
       ↓
real API state
```

rather than rebuilding `AssistantsView`.

---

# 4. Frontend is allowed to evolve functionally

Preserving UI does **not** mean freezing poor prototype behavior.

We have already decided production frontend behavior should gain things such as:

```text
server state
real pagination
real filtering
URL-addressable tabs
loading states
network errors
conflict errors
live status
auth/session behavior
version review
folder operations
async remote selectors
```

while visually remaining Acalys.

---

# 5. Assistant List panel decision

The Assistant list is not just a static list anymore.

We decided to make the existing panel into a proper workspace browser without changing its visual identity.

Capabilities include/are intended to include:

```text
folders
Unfiled
assistant count per folder
collapse/expand folder
expand all
collapse all
folder-aware assistant creation
create folder + immediately add assistant
move assistant between folders
search
filter
sort
context actions
copy assistant ID
selection persistence
deep-link selection
auto-expand selected assistant's folder
safe deletion
folder empty states
better assistant row metadata
```

Important architectural decision:

```text
folderId
```

is shared workspace metadata.

It is **not part of a user's private Assistant configuration draft**.

---

# 6. Dashboard URL architecture

Tabs should be addressable by URL.

For Assistants:

```text
/assistants?assistant=asst_x&tab=assistant
/assistants?assistant=asst_x&tab=logs
/assistants?assistant=asst_x&tab=tools
/assistants?assistant=asst_x&tab=analysis
/assistants?assistant=asst_x&tab=advanced
```

Nested editor state can similarly use query parameters.

Reason:

```text
refresh-safe
shareable
browser back/forward works
direct linking works
server/client state becomes reproducible
```

But UI tabs do **not** automatically become REST resources.

The API remains resource-oriented.

---

# 7. Stack decision

We chose a modern TypeScript control plane because the frontend and domain contracts are already TypeScript.

Current direction:

| LayerDecision             |                                  |
| ------------------------- | -------------------------------- |
| Runtime                   | Node.js 24 LTS                   |
| Language                  | TypeScript                       |
| Backend                   | NestJS                           |
| HTTP                      | Fastify                          |
| Database                  | PostgreSQL 18                    |
| ORM/query                 | Drizzle                          |
| Validation                | Zod                              |
| Cache/coordination        | Redis                            |
| Jobs                      | BullMQ initially                 |
| Test runner               | Vitest                           |
| API contract              | OpenAPI 3.1                      |
| Files                     | S3-compatible object storage     |
| Realtime dashboard events | SSE later                        |
| Voice/media               | LiveKit                          |
| Telephony                 | SIP/PSTN adapters                |
| Observability             | OpenTelemetry                    |
| Infrastructure            | Docker + production orchestrator |
| Infrastructure config     | Terraform                        |

We deliberately avoid unstable/beta releases for production.

---

# 8. REST instead of GraphQL

We decided REST is the right fit.

Reasons:

```text
Vapi-compatible developer API
curl-friendly
API-key-friendly
webhook-friendly
OpenAPI generation
SDK generation
resource-oriented semantics
straightforward idempotency
easier external integration
```

No compelling need for GraphQL currently justifies the extra abstraction.

---

# 9. Control plane vs data plane

This is one of the most important architecture decisions.

## Control plane

Owns:

```text
auth
organizations
members
assistants
assistant versions
tools
tool versions
files
knowledge bases
phone numbers
campaigns
evals
simulations
monitoring
billing
webhooks
logs
analytics
API keys
credentials
```

## Voice data plane

Owns:

```text
live media
WebRTC
SIP
audio transport
STT stream
turn detection
LLM runtime
tool execution
TTS stream
call runtime lifecycle
```

This avoids turning the main API server into a long-running audio processor.

---

# 10. LiveKit decision

LiveKit is the selected media/session layer.

It has **not yet been falsely treated as implemented**.

Target:

```text
Browser
   │ WebRTC
   ▼
LiveKit Room
   ▲
   │
Acalys Voice Worker
   │
   ├─ STT
   ├─ VAD / endpointing
   ├─ model
   ├─ tool execution
   └─ TTS
```

Phone side:

```text
PSTN/SIP
   ↓
Telephony/SIP gateway
   ↓
LiveKit room
   ↓
same Acalys voice runtime
```

LiveKit is **not** the source of truth for calls.

PostgreSQL/Acalys remains authoritative for:

```text
call identity
status
version used
billing
audit
artifacts
logs
ownership
organization
```

---

# 11. Authentication is separate from API authorization

We decided there are two major authentication planes.

### Dashboard users

Use:

```text
secure HttpOnly session cookie
```

not a private API key embedded in browser JavaScript.

### Developer/server callers

Use:

```text
Authorization: Bearer ak_live_...
```

API keys.

Both converge on a unified internal request principal.

---

# 12. Multi-tenancy invariant

Every customer-owned resource belongs to an organization.

Never:

```text
const orgId = req.body.orgId;
```

for authorization.

Instead:

```text
credential/session
      ↓
authenticated principal
      ↓
membership/API-key organization
      ↓
RequestContext.orgId
```

Queries become:

```text
WHERE id = ?
AND org_id = ?
```

The requirements explicitly call every resource implicitly organization scoped. 

---

# 13. Defense-in-depth tenant ownership

Application-layer org filtering is not considered sufficient.

We learned this directly during Calls.

A regular foreign key proves:

> referenced row exists

but does **not necessarily prove**:

> referenced row belongs to the same organization.

Therefore critical relational ownership also gets database-level enforcement.

Example:

```text
Call org A
Assistant org B
```

must be impossible even with direct SQL or a future service bug.

---

# 14. Organization roles

Current direction:

```text
owner
admin
editor
viewer
billing
```

Permissions should be capability-based rather than scattered role-conditionals.

Example:

```text
assistant:read
assistant:write
billing:read
billing:write
member:manage
api-key:manage
```

---

# 15. API-key design

API keys are:

```text
server-generated
shown once
stored hashed
revocable
expirable
organization scoped
scope controlled
usage tracked
```

Capabilities include:

```text
assistant:read
assistant:write
call:read
call:write
tool:read
tool:write
...
```

They can also have restrictions such as:

```text
allowedAssistants
allowedOrigins
```

The requirements specifically call for hashed storage and assistant/origin restrictions. 

---

# 16. Secrets never round-trip

This is a platform-wide rule.

Examples:

```text
OAuth client secret
provider token
Assistant server secret
Tool HTTP header secret
API key
webhook signing secret
```

Creation/replacement can accept secret plaintext.

Subsequent reads do not return it.

The requirements explicitly say custom credential `clientSecret` must never round-trip. 

---

# 17. Secret storage

Secrets are not merely hidden fields.

Current design uses authenticated encryption such as:

```text
AES-GCM
```

with associated data tied to resource identity where appropriate.

Example:

```text
org
tool
version
header
```

can participate in AAD so ciphertext cannot simply be transplanted between contexts.

---

# 18. Secret-intent model

One subtle lesson from Assistant drafts:

A secret field needs at least three states.

```text
inherit
replace
clear
```

Why?

Because this is incorrect:

```text
user edits assistant name
→ backend decrypts production secret
→ copies secret into draft
```

Instead:

```text
inherit
    → leave current secret untouched

replace
    → draft has new encrypted value

clear
    → remove secret on publication
```

This avoids turning every draft edit into secret copying.

---

# 19. JSON secret prohibition

For critical models, we decided certain keys should be forbidden from JSON snapshots entirely.

Example:

```text
serverUrlSecret
```

must never appear inside:

```text
Assistant mutable config JSONB
Assistant draft JSONB
Assistant immutable version snapshot
```

This is enforced at DB level where possible.

That prevents future application code from accidentally turning version history into plaintext secret storage.

---

# 20. Database strategy

PostgreSQL is the authoritative transactional store.

Use relational structure for identity/relationships:

```text
assistants
tools
calls
memberships
credentials
files
notifiers
versions
bindings
```

Use validated JSONB for provider-specific configuration where normalization would cause unnecessary schema explosion.

Not:

```text
one JSONB blob for everything
```

and also not:

```text
one SQL column for every possible provider field
```

Hybrid model.

---

# 21. IDs

IDs are backend-owned.

The frontend's current `crypto.randomUUID()` behavior is prototype-only; requirements explicitly say server should own IDs. 

Preferred external IDs are opaque resource-prefixed IDs:

```text
org_...
usr_...
asst_...
tool_...
call_...
file_...
eval_...
simrun_...
```

Internally, sortable UUIDv7/ULID-style identifiers are appropriate.

---

# 22. Timestamp decision

Database:

```text
TIMESTAMPTZ
```

API:

```text
ISO-8601 UTC string
```

Example:

```text
2026-08-22T10:30:42.182Z
```

This matches the existing frontend contract. 

---

# 23. Assistant creation defaults belong on server

We found the prototype frontend embeds meaningful defaults.

Examples included:

```text
Deepgram Nova 3
GPT-4o
Elliot voice
End Call tool
analysis defaults
30-second silence timeout
600-second max duration
```

Once the backend is authoritative, defaults should be server-owned and tested.

Otherwise:

```text
web client
desktop client
SDK
CLI
```

could all create subtly different Assistants.

---

# 24. Nested update semantics

The current UI expects partial nested updates.

We decided not to break that workflow.

Example:

```text
PATCH Assistant analysis
```

should merge the relevant block according to contract rather than unintentionally resetting unrelated fields.

This behavior gets explicit tests because nested partial merging is an easy source of destructive updates.

---

# 25. Assistant version architecture

Assistants need:

```text
resource identity
shared published state
immutable version history
per-user draft
published/current pointer
```

Do not use the same mutable row as both:

```text
production assistant
```

and:

```text
editor scratchpad
```

---

# 26. Assistant per-user drafts

This was a major architecture refinement.

Alice and Bob can both edit:

```text
Assistant A
```

without seeing or overwriting one another's unpublished work.

Conceptually:

```text
Assistant
├─ shared live state
├─ Alice draft
└─ Bob draft
```

This is stronger than only relying on optimistic locking.

---

# 27. Draft contents vs shared metadata

We separated:

### Shared workspace metadata

```text
resource ID
folder
ordering
published pointer
```

### User draft configuration

```text
name
model
transcriber
voice
analysis
advanced
files
tools
secret intent
```

That prevents, for example, one person's folder move from becoming another person's unpublished configuration change.

---

# 28. ETags and optimistic concurrency

Resources/drafts have revision semantics.

Pattern:

```text
GET
ETag: "17"

PATCH
If-Match: "17"
```

If stale:

```text
409 / 412
```

rather than silently overwriting.

---

# 29. Assistant publish semantics

Normal publish:

```text
user draft
   ↓
review
   ↓
version name/description
   ↓
immutable version created
   ↓
materialize as current
   ↓
remove only caller's draft
```

Other users' drafts survive.

---

# 30. Quick Publish

Quick Publish intentionally bypasses the explicit review/name workflow.

That is a deliberate product action, not an accidental missing review token.

Normal Publish and Quick Publish therefore have different preconditions.

---

# 31. Publish review tokens

Normal Publish gained a review precondition.

A review token binds to things including:

```text
draft identity
draft revision
reviewed snapshot
current published baseline
pending secret intent
```

This prevents:

```text
review
→ edit
→ publish old review
```

or:

```text
review
→ teammate publishes new current
→ publish against old baseline
```

or even:

```text
review
→ discard draft
→ recreate byte-identical draft at same numeric revision
→ use old review token
```

Draft identity binding closes that last edge.

---

# 32. Assistant Restore semantics

We aligned this with current Vapi-style Assistant versioning semantics.

Restoring historical Assistant v1 does **not** simply move the pointer backward.

Instead:

```text
v1
v2 current

restore v1
   ↓
create v3 containing restored v1 configuration
   ↓
v3 becomes current
```

This preserves immutable history.

Restoring the already-current version is the meaningful no-op case.

---

# 33. Restore and secrets

Historical snapshots do not contain secret plaintext.

Restore should therefore not unexpectedly revive old plaintext secrets.

The secret lifecycle remains governed independently.

---

# 34. Assistant history diff

One diff engine serves:

```text
Version History → View Changes
Publish → Review Changes
```

not two implementations.

Features include:

```text
nested deterministic diff
JSON Pointer paths
wrap/no-wrap
previous change
next change
N / total
copy line
copy complete diff
```

---

# 35. Snapshot schema evolution

Assistant snapshots initially had schema V1.

Reusable Tool selections required schema V2.

So immutable snapshots are explicitly versioned:

```text
schemaVersion: 1
schemaVersion: 2
```

rather than silently changing old JSON meaning.

---

# 36. Backward-compatible snapshot restore

V1 snapshots never recorded reusable Tool bindings.

Therefore:

```text
missing reusableTools
```

cannot be interpreted as:

```text
remove every reusable Tool
```

That would corrupt old history.

Legacy behavior needs explicit migration/fallback semantics.

---

# 37. Assistant runtime resolver

This is a critical boundary.

Runtime never reads user drafts.

Its job is to resolve:

```text
published Assistant version
+
exact reusable Tool versions
+
runtime secrets
```

into an internal execution configuration.

We even treated “no draft-table reference exists in resolver implementation” as a structural invariant.

---

# 38. Runtime Assistant version rules

Outbound/web call:

```text
assistantId only
→ current published Assistant

assistantId + assistantVersion=v3
→ exact published v3
```

Inbound:

```text
current published version
```

Private drafts never affect execution.

---

# 39. Tool architecture

A Tool has:

```text
shared published identity/state
immutable versions
per-user draft
```

similar to Assistants, but Restore semantics differ.

---

# 40. Tool Restore semantics

Tool Restore means:

```text
historical tool version
    ↓
load its configuration into my draft
    ↓
published Tool remains unchanged
```

Then Publish creates the next live Tool version.

That distinction was deliberate.

---

# 41. Tool draft isolation

Alice and Bob can both edit the same reusable Tool.

Their unpublished changes remain isolated.

Published state remains shared.

---

# 42. Tool header security

HTTP headers may contain credentials.

We decided immutable Tool snapshots should **not** contain their plaintext.

Version snapshots contain safe structural/header metadata and integrity information.

Secret values are stored separately encrypted.

Historical restore decrypts server-side and re-encrypts for the target draft.

---

# 43. Child-ID collision lesson

We discovered a subtle multi-editor database issue.

If both Alice and Bob branch from one published resource, both drafts may inherit the same child IDs.

A schema such as:

```text
PRIMARY KEY(child_id)
```

therefore breaks per-user drafts.

The correct identity is scoped:

```text
(draft_id, child_id)
```

This affected both:

```text
Assistant inline tools
Tool draft headers
```

This is an important general lesson for branch/draft models.

---

# 44. Tool executable validation

Editing may temporarily create incomplete drafts.

We deliberately allow that.

Example:

```text
user temporarily clears URL while editing
```

PATCH does not necessarily fail.

But Publish enforces executable invariants.

So:

```text
draft validation
```

and:

```text
publish validation
```

are intentionally different strictness levels.

---

# 45. Tool outbound security

Executable outbound Tool URLs are hardened against:

```text
localhost
private RFC1918
link local
metadata endpoints
CGNAT
documentation ranges
benchmark ranges
non-public IPv6
embedded URL credentials
URL fragments where disallowed
DNS/SSRF hazards
```

Headers reject:

```text
CR
LF
NUL
invalid field names
```

The outbound HTTP security policy is shared with credential token URLs so two security implementations do not drift.

---

# 46. Reusable Tool bindings on Assistants

We distinguish:

```text
inline Assistant Tool
```

from:

```text
reusable Tool
```

Reusable Tool attachment stores:

```text
toolId
versionMode
toolVersionId
position
```

---

# 47. Latest vs pinned Tool

Assistant can attach reusable Tool as:

```text
Latest
```

or:

```text
Pinned v3
```

At runtime:

```text
Latest
→ resolve Tool's latest published version at Call start

Pinned
→ always exact immutable version
```

---

# 48. Tool selections belong in Assistant versions

Otherwise restoring an Assistant could restore:

```text
prompt
model
voice
```

while keeping the wrong Tool version.

So Assistant immutable version snapshot includes reusable Tool version selections.

---

# 49. Draft freezing of Tool selection

Once a user's Assistant draft starts editing, reusable Tool choices must not mutate underneath it due to another user's changes.

Therefore Tool selections get frozen into that user's Assistant draft.

---

# 50. Deletion dependency races

A reusable Tool cannot be deleted while referenced by:

```text
live/published Assistant
OR
any active Assistant draft
```

This check is lock-safe.

The same pattern exists for credential deletion when Tools reference the credential.

Lesson:

> checking dependency existence without coordinated locking is not enough.

---

# 51. Calls are durable resources

Creating a Call is not:

```text
POST
→ immediately make provider HTTP request
→ hope process survives
```

Instead:

```text
POST /call
   ↓
durable Call record
   ↓
dispatch job
   ↓
worker
   ↓
runtime/provider
```

---

# 52. Call state model

Current lifecycle:

```text
scheduled
queued
ringing
in-progress
forwarding
ended
```

`ended` is terminal.

The database independently rejects illegal transitions.

---

# 53. Append-only Call state history

Every transition has history:

```text
1  null        → queued
2  queued      → ringing
3  ringing     → in-progress
4  in-progress → forwarding
5  forwarding  → in-progress
6  in-progress → ended
```

History cannot be mutated/deleted casually.

A deferred DB constraint checks that:

```text
Call.currentStatus
```

matches the transition log at commit.

---

# 54. Call runtime version requirement

A scheduled Call may legitimately be unresolved.

Example:

```text
call scheduled for tomorrow
assistantVersion omitted
```

It should use whatever Assistant version is current when execution becomes eligible.

But:

```text
queued
ringing
in-progress
forwarding
```

must have an exact resolved immutable Assistant version.

That invariant is enforced.

---

# 55. Scheduled version semantics

Two cases:

```text
assistantId only
```

Scheduled Call:

```text
resolve current Assistant at dispatch/eligibility time
```

Explicit:

```text
assistantId + assistantVersion=v3
```

remains pinned to v3.

---

# 56. Call requests do not persist decrypted runtime config

A Call record stores:

```text
Assistant ID
resolved version ID
version label
non-secret request metadata
```

It does **not** store the full decrypted Assistant/Tool runtime configuration.

That stays ephemeral/internal.

---

# 57. Call request validation

We have been treating Call creation as a serious public contract.

Validation covers areas including:

```text
mutually exclusive request shapes
Assistant selectors
version selector rules
customer/customer batch rules
E.164 behavior
scheduling
organization phone ownership
nested JSON bounds
control characters
secret-like override fields
prototype-pollution keys
```

---

# 58. Prototype-pollution lesson

Generic future runtime config blocks such as:

```text
assistantOverrides
```

need recursive rejection of keys including:

```text
__proto__
prototype
constructor
```

because those blocks will eventually be merged with runtime objects.

---

# 59. Call batches

Vapi-style customer batch calls can be large.

We discovered sequential per-row writes would make a 1000-customer request far too expensive.

Therefore batch creation uses set-based writes for:

```text
calls
initial transitions
audit events
outbox events
dispatch jobs
```

Response order is reconstructed to match incoming customer order.

Lesson:

> API shape compatibility is not enough; implementation must be viable at maximum documented batch size.

---

# 60. Call idempotency

Side-effecting API operations support:

```text
Idempotency-Key
```

Key identity includes relevant route scope.

We explicitly learned not to make it globally collide across equivalent but separate surfaces such as:

```text
POST /call
POST /dashboard/v1/calls
```

unless desired.

Same key + same request:

```text
replay original result
```

Same key + different request:

```text
conflict
```

---

# 61. Call public API vs dashboard API

This became another important design distinction.

Public Vapi-compatible `/call` exposes the compatible public query contract.

Dashboard Logs gets richer Acalys UX query features.

We do not pollute public compatibility simply because the dashboard needs:

```text
status
endedReason
customer search
sorting
cursor navigation
remote filter options
```

---

# 62. Call query architecture

Dashboard Call Logs support things such as:

```text
Call ID
Assistant
Phone Number
Status
Call Type
Ended Reason
Customer Number
Time range
```

Server-side sort supports values such as:

```text
Start Time
Created Time
Duration
Cost
```

Cursor/keyset pagination avoids unstable offset behavior on large/high-write log tables.

---

# 63. Call Start Time correctness

We found the mock UI was tempted to treat:

```text
createdAt
```

as:

```text
startedAt
```

for queued/scheduled Calls.

That is false data.

Correct behavior:

```text
createdAt = when record created
startedAt = null until runtime actually starts
```

UI renders:

```text
—
```

until real start exists.

This is a broader lesson:

> never manufacture data just to satisfy a prototype UI type.

---

# 64. Logs frontend truthfulness

A particularly important frontend lesson:

Once the Call list becomes real, clicking a real Call **cannot** open fake transcript/recording/latency/analysis generated from fixtures.

So real Call detail now shows only authoritative information.

Unavailable future artifacts display explicit unavailable states.

No hybrid:

```text
real list
+
fake details
```

---

# 65. Shared table server mode

Existing `LogsDataTable` was extended rather than replaced.

It supports:

```text
local mode
```

for remaining mock tabs and:

```text
server mode
```

for real Calls.

This prevents server data from being incorrectly re-sorted/re-paginated on only the downloaded page.

---

# 66. Async filter options

Large organizations cannot load all Assistants/phone numbers into one dropdown.

So the existing `MultiSelectFilter` is being extended for:

```text
remote search
pagination
load more
loading
retry
selected-value preservation
```

without changing its visual style.

Filter options should be derived from Calls where needed so historical deleted Assistants/numbers can remain searchable in historical logs.

---

# 67. Hidden-filter semantics

We found another UI correctness issue:

If a user removes a filter control from the active filter toolbar, that hidden criterion must stop affecting backend queries.

Its UI value may remain locally for convenience, but it cannot secretly filter results.

---

# 68. Dispatcher architecture

Call creation creates a durable dispatch job.

Worker lifecycle is conceptually:

```text
pending
  ↓
leased
  ↓
dispatched
  ↓
completed
```

Retry path:

```text
pending
 ↓
leased
 ↓
retry_wait
 ↓
leased
 ...
 ↓
dead_letter
```

---

# 69. Dispatcher attempts

Attempts are durable, not ephemeral worker memory.

Each attempt captures things like:

```text
attempt number
worker
lease ownership
start time
finish/failure information
```

This makes retries/crashes observable and auditable.

---

# 70. Worker leases

Worker ownership uses leases.

Pattern:

```text
claim
→ lease token
→ hashed token persisted
→ worker heartbeat/renew
→ acknowledge/fail using exact token
```

Once lease ownership expires:

```text
old worker loses authority
```

A late failure from that worker is rejected rather than racing the reaper/new worker.

---

# 71. Lease heartbeat semantics

Heartbeat can only legitimately:

```text
extend expiry
```

for the same owner/token.

It must not mutate:

```text
attempt identity
worker identity
Call identity
organization
initial timestamps
```

and cannot shorten/renew an already-lost lease.

---

# 72. At-least-once execution behavior

Worker communication is assumed to be at least once.

Therefore acknowledgements need retry-safe semantics.

Example:

```text
ack dispatched
network breaks before response
worker retries ack
```

Same exact lease token should safely replay.

Wrong/expired token must fail.

---

# 73. Crash recovery

Expired leased work becomes eligible for reclamation.

But a crash is a **real failed attempt**.

It counts against maximum attempts and uses retry/backoff.

Otherwise a crashing worker could loop indefinitely without consuming retry budget.

---

# 74. Retry policy

Retries use:

```text
bounded exponential backoff
+
jitter
+
max attempt limit
```

Eventually:

```text
dead_letter
```

rather than infinite retry.

---

# 75. Tenant-fair dispatch

We discovered a fairness issue.

Org A may have:

```text
20,000 queued calls
10/10 concurrency used
```

Org B may have:

```text
500 queued calls
2/10 used
```

A naïve sorted `SKIP LOCKED` loop could churn through A's saturated backlog.

Decision:

> Once an organization is found saturated during a dispatcher poll, skip the rest of that org for that poll and continue to other tenants.

---

# 76. Concurrency model

Concurrency is an organization entitlement.

Default direction currently matches Vapi's default documented allocation of roughly:

```text
10 concurrent calls
```

but the value is modeled as organization data, not hardcoded into runtime logic.

---

# 77. Concurrency slots are durable

A slot/reservation must correspond exactly to:

```text
organization
Call
dispatch attempt
lease token
lease timestamps
```

The database validates that relationship.

This prevents direct SQL from manufacturing a fake capacity reservation.

---

# 78. Dispatch acknowledgement vs concurrency release

We caught an important bug class:

A **dispatched** Call should not have capacity automatically freed merely because the *worker claim lease* expired.

Once provider/runtime dispatch has succeeded, the resource is executing outside that claim lease.

Concurrency should be released according to Call/runtime termination semantics.

---

# 79. Billing architecture

Billing is not:

```text
Stripe tells us what happened
```

Stripe is a payment/subscription system.

Acalys maintains an internal immutable usage ledger.

Examples:

```text
STT seconds
LLM input tokens
LLM output tokens
TTS usage
telephony duration
platform duration
```

Usage:

```text
Call runtime
   ↓
usage events
   ↓
pricing version
   ↓
ledger entries
   ↓
credits/invoice/subscription
```

---

# 80. Historical pricing

Never recalculate old usage using current prices.

Each ledger entry should preserve:

```text
pricingVersion
quantity
unitPrice
amount
currency
```

Historical invoices therefore remain deterministic.

---

# 81. Credits should be ledger-based

Do not use only:

```text
organization.balance = X
```

as source of truth.

Instead:

```text
+ purchase
- usage
+ promo
- adjustment
```

with cached transactional balance if needed.

---

# 82. Files

The prototype only stores file metadata and never uploads bytes. The requirements explicitly identify this gap. 

Production flow:

```text
create upload
→ signed object-store upload
→ complete
→ metadata
→ processing
→ parse/index
```

Bytes belong in object storage.

Not PostgreSQL.

---

# 83. File processing states

Example:

```text
uploaded
processing
parsed
indexed
ready
failed
```

Retry behavior must be durable.

---

# 84. Knowledge bases

Knowledge Base architecture sits on Files rather than becoming another upload subsystem.

Conceptually:

```text
File
 ↓
extract
 ↓
chunk
 ↓
embed
 ↓
vector index
 ↓
KB retrieval
```

Initial vector storage can use PostgreSQL/pgvector.

No need to introduce a specialized vector DB prematurely.

---

# 85. Async Evals and Simulations

The prototype currently fakes runs using `window.setTimeout`; requirements explicitly demand real jobs. 

Decision:

```text
POST run
→ persist Running/Queued resource
→ return immediately
→ worker executes
→ GET run remains authoritative
```

Polling is the guaranteed protocol.

SSE can be added as a low-latency UX layer.

---

# 86. Why polling remains canonical

Because:

```text
browser refresh
network drop
tab close
SSE disconnect
worker restart
```

must not lose execution state.

Durable:

```text
GET /eval-run/:id
```

or:

```text
GET /simulation-run/:id
```

is always recoverable.

---

# 87. Events and transactional outbox

Critical side effects do not execute inside the main DB transaction.

Pattern:

```text
BEGIN
update resource
insert outbox event
COMMIT
```

Then asynchronous consumers handle:

```text
webhooks
billing
monitoring
analytics
notifications
```

This avoids:

```text
DB commit succeeded
process crashed
event disappeared
```

---

# 88. Common event envelope

Use one reusable internal event shape:

```text
event id
type
organization
timestamp
resource type
resource id
payload
```

This becomes the common backbone for:

```text
SSE
webhooks
monitoring
analytics
billing
audit integration
```

---

# 89. Webhook reliability

Never synchronously call a customer webhook from the business transaction.

Use:

```text
outbox
→ webhook delivery job
→ attempts
→ exponential backoff
→ terminal failure
```

Each delivery gets durable history.

---

# 90. Webhook signing

Target:

```text
Acalys-Webhook-Id
Acalys-Webhook-Timestamp
Acalys-Webhook-Signature
```

HMAC signing over the raw payload with replay protection.

---

# 91. Logs architecture

The requirements identify five log categories:

```text
Calls
Chat
Sessions
Webhooks
API
```

and call this one of the biggest datasets. 

We decided not to put all of them into one giant generic JSON log table.

Each has different query/access/retention needs.

---

# 92. API logging rule

Never log:

```text
Authorization
session cookie
API-key secret
password
client secret
raw provider token
```

Logs should include useful correlation:

```text
requestId
orgId
actor
API key ID
route
method
status
latency
```

---

# 93. Metrics

Prototype-generated fake Calls are temporary only.

Real metrics derive from real runtime/call events.

The requirements explicitly say fake generated CallRecords must eventually become real backend data. 

---

# 94. Analytics engine

Instead of each feature inventing aggregation independently, build one analytics/query capability that can power:

```text
metrics
boards
insights
monitoring
billing dashboards
```

That is more maintainable and gives consistent calculations.

---

# 95. Monitoring

Issue detection belongs server-side.

Not:

```text
React render
→ inspect fake Calls
→ synthesize issue
```

The requirements explicitly recommend backend issue derivation. 

Monitoring worker:

```text
evaluate time window
→ compute metric
→ compare threshold
→ deduplicate incident
→ create/update issue
→ notify
```

---

# 96. Issues

Issue state:

```text
New
Acknowledged
Resolved
```

with status history so MTTR and operational timelines can be calculated.

---

# 97. Notifications

Notifiers are reusable resources:

```text
email
webhook
Slack
```

A Monitor references notifiers.

Notification attempt delivery/retry should also be durable.

---

# 98. Static catalogue decision

The requirements specifically ask us to decide where provider/reference data belongs. 

Decision:

| DataArchitecture   |                               |
| ------------------ | ----------------------------- |
| Monitor events     | Backend seeded catalogue      |
| Model providers    | Backend catalogue             |
| Model list         | Backend/provider synchronized |
| STT providers      | Backend catalogue             |
| Voice providers    | Backend catalogue             |
| Voice library      | Backend/provider synchronized |
| Owned/cloned voice | Tenant dynamic data           |
| Phone providers    | Backend capability catalogue  |
| Tool types         | Backend catalogue             |

Reason: frontend constants become stale and cannot represent per-org owned resources.

---

# 99. Provider credentials vs provider catalogue

These are intentionally different.

```text
Provider catalogue
→ public/read-only capabilities

Credential
→ organization-owned encrypted secret
```

Do not mix them.

Otherwise provider selectors become secret-dependent and APIs risk returning sensitive configuration.

---

# 100. API errors

Consistent envelope:

```text
{
  "error": {
    "code": "ASSISTANT_NOT_FOUND",
    "message": "Assistant not found.",
    "requestId": "req_...",
    "details": {}
  }
}
```

Transport status and domain error code are both meaningful.

---

# 101. Request correlation

Every request should have:

```text
X-Request-Id
```

and propagate through:

```text
API
worker
runtime
provider
webhook
```

Call IDs and run IDs become additional correlation dimensions.

---

# 102. Audit trail

Important mutations create durable audit events.

Examples:

```text
assistant.created
assistant.published
assistant.restored
tool.published
credential.created
api_key.revoked
member.invited
billing.subscription.changed
```

Audit is not a substitute for application logs; it is a user/security history.

---

# 103. Soft deletion

Resources whose history matters generally soft-delete:

```text
Assistant
Tool
Squad
Phone Number
Campaign
Credential
```

but API treats them as gone.

Storage artifacts may require actual deletion according to retention/privacy policy.

---

# 104. Migration discipline

Migrations run under a controlled transaction strategy.

We discovered a genuine validator bug:

The migration validator initially saw:

```text
BEGIN
```

inside a PostgreSQL function's:

```text
$$
BEGIN
...
END
$$
```

and misclassified it as migration-level transaction control.

The fix was a lexical validator that ignores:

```text
dollar-quoted bodies
single-quoted strings
quoted identifiers
line comments
nested block comments
```

while still rejecting real top-level:

```text
BEGIN
COMMIT
ROLLBACK
```

Lesson:

> infrastructure validation must understand the language it validates; regex-only validation easily creates false guarantees.

---

# 105. Database invariants over application assumptions

This became one of the strongest recurring lessons.

Where practical, critical correctness lives in PostgreSQL too:

```text
tenant ownership
immutable history
legal status transitions
published-version ownership
attempt numbering
lease identity
Call state/history consistency
secret key prohibition
```

Application checks improve error messages.

Database checks preserve integrity under:

```text
bugs
race conditions
admin scripts
future services
direct SQL
```

---

# 106. Lock protocols

We repeatedly learned that:

```text
SELECT exists
then UPDATE
```

does not make cross-resource invariants race safe.

When resources participate in a constraint, coordinate via compatible locks.

Examples:

```text
Tool attach vs Tool delete
Credential attach vs Credential delete
Call admission vs org concurrency
version publication
```

---

# 107. Lock ordering

For operations locking multiple reusable Tools/resources, use deterministic order.

Otherwise:

```text
transaction A locks Tool1 then Tool2
transaction B locks Tool2 then Tool1
```

creates avoidable deadlocks.

Sort IDs before acquiring locks.

---

# 108. No-op semantics matter

Repeated clicks/retries should not manufacture state changes.

Examples we corrected:

```text
publishing already-current identical version
restoring identical draft state
retrying dispatched acknowledgement
```

A no-op should not unnecessarily:

```text
increment revision
rotate child IDs
create duplicate audit events
create duplicate versions
```

---

# 109. Idempotency is not the same as optimistic concurrency

They solve different problems.

```text
ETag / If-Match
→ "am I editing the state I think I am?"

Idempotency-Key
→ "is this repeated side effect the same request?"
```

Both are required.

---

# 110. Durable state beats UI timers

One major theme:

Prototype:

```text
setTimeout(() => status = passed)
```

Production:

```text
database resource
job
worker
state transition
poll/SSE
```

This applies to:

```text
evals
simulations
campaigns
file processing
call dispatch
webhooks
monitoring
```

---

# 111. Internal secrets never enter events

Decrypted runtime data must not enter:

```text
Call row
audit
outbox
webhooks
application logs
OpenAPI response models
```

This became an explicit review criterion.

---

# 112. OpenAPI is a contract

OpenAPI is not documentation generated after coding.

We treat it as part of implementation.

It should accurately describe:

```text
request shapes
response shapes
security
error statuses
ETags
If-Match
Idempotency-Key
secret omissions
pagination
version semantics
```

We caught mismatches where runtime was stricter than OpenAPI and corrected the contract.

---

# 113. Public API and internal/dashboard API may differ

This is intentional.

For example:

```text
Public:
/call

Dashboard:
/dashboard/v1/calls
/dashboard/v1/logs/calls
```

Both reuse domain/application services.

The dashboard endpoint can offer UX-specific pagination/filter metadata without forcing that format onto compatibility clients.

---

# 114. Do not create duplicate domain implementations

There should not be:

```text
PublicAssistantService
DashboardAssistantService
```

with separately implemented rules.

Instead:

```text
Public controller ─────┐
                       ├→ AssistantApplicationService
Dashboard controller ──┘
```

Transport differs.

Domain semantics do not.

---

# 115. Testing philosophy

“Tests exist” does not mean “tests passed.”

We distinguish:

```text
source/syntax checks
pure unit execution
structural assertions
migration validator checks
OpenAPI construction checks
real PostgreSQL integration
Nest application integration
E2E
external provider probes
```

If PostgreSQL or dependencies are unavailable, we say:

```text
test authored but not executed
```

rather than claiming green.

---

# 116. Testing failure modes, not just examples

Important tests focus on adversarial/racy scenarios.

Examples:

```text
Alice/Bob draft isolation
cross-tenant ID access
stale ETag
stale publish review
duplicate idempotency key
credential deletion race
Tool deletion race
expired worker lease
late worker response
direct SQL mutation
historical restore
old snapshot schema
scheduled Assistant changes
same child IDs in two drafts
```

---

# 117. Frontend/back-end truth must remain aligned

A recurring lesson:

If the backend becomes real for a screen, every visible claim on that screen should either become real or clearly unavailable.

Bad:

```text
real Call table
fake transcript
fake cost breakdown
```

Good:

```text
real Call table
real fields
Transcript unavailable until transcript backend exists
```

---

# 118. Current implementation direction

The broad implementation progression we've established is:

```text
Foundation
    ↓
Auth + organizations
    ↓
API keys + credentials
    ↓
Assistants
    ↓
Assistant folders
    ↓
Assistant per-user drafts
    ↓
Assistant versioning/review/restore
    ↓
Tools
    ↓
Tool drafts/versioning/security
    ↓
Reusable Assistant Tool bindings
    ↓
Assistant runtime resolver
    ↓
Call creation
    ↓
Call querying/filtering
    ↓
Dispatcher/concurrency/leases
    ↓
[next] finish dispatcher/query phase
    ↓
Phone/SIP/provider execution
    ↓
LiveKit voice runtime
    ↓
Files + KB
    ↓
Squads
    ↓
Campaigns
    ↓
Evals
    ↓
Simulations
    ↓
Structured outputs
    ↓
Logs/artifacts
    ↓
Analytics/boards
    ↓
Monitoring/issues/notifiers
    ↓
Usage metering/billing
```

Not every later ordering is immutable—we can move a dependency earlier when required—but the rule remains **one small complete phase at a time**.

---

# 119. The architecture north star

Everything should eventually fit this:

```text
                       ┌───────────────────────┐
                       │ Existing Acalys UI    │
                       │ Web / Desktop / CLI   │
                       └───────────┬───────────┘
                                   │
                                   ▼
                       ┌───────────────────────┐
                       │ API Gateway / Edge    │
                       └───────────┬───────────┘
                                   │
                    ┌──────────────▼──────────────┐
                    │      Acalys Control Plane   │
                    │                             │
                    │ Auth / Org / RBAC           │
                    │ Assistants / Versions       │
                    │ Tools / Versions            │
                    │ Squads                      │
                    │ Calls / Campaigns           │
                    │ Files / Knowledge           │
                    │ Evals / Simulations         │
                    │ Monitoring / Analytics      │
                    │ Billing                     │
                    └───────┬──────────┬──────────┘
                            │          │
                  ┌─────────▼───┐  ┌──▼──────────┐
                  │ PostgreSQL  │  │    Redis    │
                  └──────┬──────┘  └─────┬───────┘
                         │               │
                         │        jobs / coordination
                         │               │
                         └────────┬──────┘
                                  ▼
                         ┌────────────────┐
                         │ Worker Fleet   │
                         └───────┬────────┘
                                 │
                     ┌───────────▼──────────┐
                     │ Voice Runtime        │
                     │                     │
PSTN/SIP ───────────►│ LiveKit             │◄──────── WebRTC
                     │ STT → LLM → TTS     │
                     │      ↓              │
                     │    Tools            │
                     └───────────┬──────────┘
                                 │
               ┌─────────────────┼─────────────────┐
               ▼                 ▼                 ▼
           Analytics          Billing          Webhooks
               │                 │                 │
               └────────────┬────┴─────────────────┘
                            ▼
                         Monitoring
```

---

# 120. The engineering principles we should not break

These are the decisions I would treat as the project's constitution:

| PrincipleMeaning               |                                                          |
| ------------------------------ | -------------------------------------------------------- |
| Existing UI stays Acalys       | Backend integration must not turn the frontend generic   |
| Server owns truth              | No production entity depends on localStorage             |
| Org isolation everywhere       | Resource ID alone never grants access                    |
| Draft ≠ live                   | Runtime never reads private editor state                 |
| Versions are immutable         | Restore creates new history where required               |
| Secrets stay secrets           | Never round-trip or leak into snapshots/events/logs      |
| DB protects invariants         | Do not trust application code alone                      |
| Async work is durable          | Workers/jobs instead of request-lifetime work            |
| Side effects are idempotent    | Retries are assumed                                      |
| Concurrency is explicit        | ETags, locks, leases and capacity models                 |
| Historical data stays truthful | No fake timestamps/transcripts/costs                     |
| Public compatibility matters   | Dashboard features must not distort Vapi-compatible APIs |
| OpenAPI is executable contract | Not prose written afterward                              |
| Tests target races             | Happy paths alone are inadequate                         |
| No false test claims           | Separate authored/static/runtime validation              |
| Phase-by-phase                 | Finish one boundary deeply before widening scope         |
| Provider-neutral core          | Twilio/LiveKit/etc. adapt to Acalys, not vice versa      |
| Postgres is authoritative      | LiveKit/Redis/providers aren't business truth            |
| Events are first-class         | Billing/monitoring/webhooks derive from durable events   |
| Billing uses ledger            | Never reconstruct money loosely from provider dashboards |
| No silent compatibility hacks  | Mismatches are documented and deliberately resolved      |

That is the architecture and learning baseline I would carry forward for every remaining Acalys phase. It captures not only what we decided to build, but the important reasons and bugs/race conditions that caused those decisions.