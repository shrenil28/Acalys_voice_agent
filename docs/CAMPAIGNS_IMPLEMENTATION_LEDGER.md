# Acalys Campaigns — implementation ledger and architecture contract

Status: **implementation complete; real-PSTN acceptance deferred.** The V2 duplicate header
defect is closed (§19). Written before implementation, updated at each checkpoint. See §17 for
verdicts and §19 for what is still open.

Campaigns is bulk-call *orchestration*. It is not a second Call system. Everything about
placing, running, recording, transcribing, analysing and charging for a call already exists
and stays exactly where it is. What did not exist is the thing that decides **which contact
becomes a Call, when, and exactly once**. That is the whole slice.

The boundary this ledger exists to protect:

```text
Campaign
  -> Campaign Contact orchestration
     -> eligibility / schedule window / campaign concurrency
        -> ONE ordinary Acalys Call, created exactly once
           -> existing Call dispatcher
              -> existing carrier / LiveKit transport
                 -> existing runtime
```

---

## 1. Reference sources

| Source | What was taken from it |
| --- | --- |
| `VapiAI/server-sdk-typescript` @ `c72b9ab9123b5295946c314d3716ae8b9f2378f7` | The authoritative wire shapes: every enum value, every query parameter, every DTO field. Cloned and read directly rather than transcribed from prose. |
| `docs.vapi.ai/outbound-campaigns/overview` | 10,000-contact ceiling, seven-day dashboard scheduling horizon, "caller, contacts and schedule are locked at creation". |
| `docs.vapi.ai/outbound-campaigns/quickstart` | CSV authoring flow, additional columns becoming per-contact variables, `assistantOverrides.variableValues` mapping. |
| `docs.vapi.ai/outbound-campaigns/voicemail-and-call-screening` | The two voicemail mechanisms (a model-invoked voicemail Tool, and provider detection), and call screening as ordinary Assistant configuration. §12c |
| `VapiAI/server-sdk-typescript` @ `dfa08b87a134e80306796d17d5aa55d1f434e516` (2026-09-10) | Re-read for drift. See below. |

The SDK HEAD at the time of the first writing was exactly the commit named in the task brief.

**Re-checked 2026-09-11 against `dfa08b8`.** Across every Campaign type the only change is the
`maxConcurrency` description, which now reads "Maximum of 500, and may not exceed your
organization's concurrency limit". Both halves were already enforced — the 1–500 bound by
`campaigns_max_concurrency_chk` and by the schema, the organization limit by
`CAMPAIGN_CONCURRENCY_ABOVE_ORGANIZATION_LIMIT` at create — so the drift needed no change.
The same read settled Workflow targets; see §4.

### What "parity" means here, and what it does not

Parity is **observable behaviour**: the routes, the enum spellings, the status transitions,
the pre-dial decision contract, the counter definitions. A customer pointing a Vapi-shaped
client at Acalys must get Vapi-shaped answers.

Parity is **not** a copied implementation. Nothing in this slice mirrors Vapi's internals,
because we cannot see them and would not want them. Every structure below is derived from a
primitive Acalys already had:

| Campaign structure | Acalys primitive it is derived from |
| --- | --- |
| `campaigns.server` + `campaign_server_headers` + `server_credential_id` column | `phone_numbers.server` + `phone_number_server_headers` + `server_credential_id` — same split of non-secret document, encrypted header values, and a real column so a composite FK can prove same-org ownership |
| `campaign_capacity_leases` + `campaigns.active_slot_count` | `call_concurrency_leases` + `organization_concurrency_limits.active_lease_count` |
| Campaign worker process | `telephony-worker` / `files-worker` — own Nest container, no controllers, self-scheduling tick, `FOR UPDATE SKIP LOCKED` claims |
| Contact claim ownership | The durable-job lease model, reduced to what a contact actually needs |
| Campaign create idempotency | The existing `idempotency_keys` table and `requestHash`, used exactly as `POST /call` uses them |
| Contact → Call admission | The existing `CallService.create` transaction body, extracted rather than reimplemented |

Where Vapi's public shape and an existing Acalys convention disagree, the compatibility
presenter absorbs the difference. The domain keeps the Acalys convention.

---

## 2. Migration ownership

Current head at branch point: `0077_sip_binding_frozen_at_admission.sql`.

Reserved for Campaigns: **0078–0082**. Nothing else on any branch may take these.

| Migration | Contents |
| --- | --- |
| `0078_campaign_domain.sql` | `campaigns`, `campaign_contacts`, `campaign_server_headers`, enums, invariant CHECKs, triggers |
| `0079_campaign_capacity_leases.sql` | `campaign_capacity_leases`, the slot counter, the exactly-once constraints |
| `0080_campaign_lifecycle.sql` | `campaign_state_transitions`, `campaign_server_message_deliveries` |
| `0081_campaign_indexes.sql` | The eligibility/claim/aggregate indexes, added separately so their plans can be reasoned about on their own |
| `0082_campaign_call_rollup.sql` | The covering index behind `sortBy=duration` / `sortBy=cost`, replacing 0081's dialed index |
| `0083_call_answer_classification.sql` | `calls.answer_kind` and its provenance, plus the trigger that makes the first observation final. A Call-domain migration, driven by a Campaign need — see §12a |
| `0084_campaign_service_rotation.sql` | `campaigns.last_serviced_at` and the rotation index behind fair runnable-campaign selection — see §7a |

**0082 is now used**, by the thing that actually needed it. The contact→Call uniqueness and the
reconciliation access path both belonged in 0078 and 0079, where the constraints they enforce
already live, so the number stayed free rather than being filled with a migration invented to
justify it. Ordering the campaign list by duration and cost is a genuinely new access path, and
`0082_campaign_call_rollup.sql` is the index it needs. See §10b.

`0078` additionally adds `phone_numbers (org_id, id)` — the tenancy key every other referenced
table already carried and phone numbers never needed until something referenced one. It is
applied to a populated table, which is why the upgrade test in §15 exists.

---

## 3. Public V2 contract

### Routes

```text
POST   /v2/campaign
GET    /v2/campaign
GET    /v2/campaign/:id
GET    /v2/campaign/:id/contacts
PATCH  /v2/campaign/:id          status-only cancellation
DELETE /v2/campaign/:id          soft archive
```

Dashboard surface lives at `/dashboard/v1/campaigns` and calls **the same domain services**.
Two presenters, one domain. The dashboard presenter is allowed to expose things the public
one must not (internal timezone, per-contact call projections); the public presenter is
allowed to expose things the dashboard does not need. Neither may become the other.

### Two response shapes, and which route returns which

The generated contract has two campaign shapes, and they are not interchangeable:

| Shape | Returned by | Carries |
| --- | --- | --- |
| `CampaignSummary` | `GET /v2/campaign`, `GET /v2/campaign/:id` | configuration, plus `contactCounters` / `callMetrics` when `includeCounters=true` |
| `Campaign` | `POST`, `PATCH`, `DELETE /v2/campaign[/:id]`, and **every** legacy `/campaign` route | configuration, the audience itself (`customers`, or `dialPlan`), a `calls` map, and five Call counters |

Until 2026-09-11 Acalys returned the summary from V2's mutations too — a wire-shape divergence
nobody had written down, and one no test could catch because the campaign suites drove the
dashboard routes. `presentCampaign` now builds the full shape in two queries however large the
page, sharing `CampaignSummary`'s field logic so the two cannot drift.

What the full shape does with its underspecified parts:

* **`calls`** is typed `Record<string, unknown>` and documented only as "campaign call details";
  no field of its values is defined anywhere public. So the keys — every Call id the campaign
  placed — are served, and the values are `{}` rather than fields invented to look complete.
* **The five counters** map onto Acalys's Call statuses, which are exactly Vapi's:
  `scheduled`, `queued`, in-progress = `ringing`|`in-progress`|`forwarding`, `ended`.
  `callsCounterEndedVoicemail` is documented as "ended reason is 'voicemail'"; it is counted from
  `answer_kind = 'machine'` on ended Calls, the same evidence `callMetrics.voicemail` reads.
* **`customers`** round-trips everything stored. `numberE164CheckEnabled` is not echoed: it
  instructed validation and is not a property of the contact.
* **`dialPlan`** is re-grouped from consecutive runs of `phone_number_id` in audience order;
  two adjacent entries naming the same number come back as one, with identical meaning.

**An audience budget, not truncation.** Only the full shape serves audiences, so only it can
be enormous — a legacy list page of one hundred maximum-size campaigns is a million contacts.
`FULL_CAMPAIGN_AUDIENCE_BUDGET` (five maximum-size campaigns, 50,000) caps one response; past it
the page is refused with `422 CAMPAIGN_RESPONSE_AUDIENCE_TOO_LARGE`, naming the count and how to
ask for less. Returning a truncated audience would hand a caller a campaign that looks complete
and is not. A single campaign can never trip it.

**Create's idempotency record stays the summary.** The full body is presented by id after the
commit, so the replay store never holds a ten-thousand-contact body, and a replay returns the
same campaign as it stands now.

**`?includeCounters=false` meant true.** The query parameter was `z.coerce.boolean()`, which is
`Boolean(value)` — and `"false"` is a non-empty string. It is now exactly `true` / `false`, and
anything else is a 422.

### Legacy `/campaign`

The current SDK still publishes `GET/POST /campaign` and `GET/PATCH/DELETE /campaign/:id`, so
they are served — as a compatibility **edge**, not a second Campaign. `LegacyCampaignController`
translates onto the same `CampaignService` the V2 controller calls and presents the full shape.

* List shares `listPage` with V2, so the two cannot filter, sort or paginate differently. It
  has V2's query minus `includeCounters`, which it never had; sending it is refused.
* Legacy PATCH takes the same `UpdateCampaignDto` V2 takes. Configuration is locked at creation
  in both, so it cancels and refuses every configuration field. Canonical V2 lifecycle is not
  loosened to fit the older route.
* Create has its own idempotency namespace (`POST /campaign`): one key on both routes is two
  requests, not one.
* No `/campaign/:id/contacts` exists in the legacy contract, so none is invented.

### Enums — exact spellings, frozen

```text
campaign status      scheduled | in-progress | ended | cancelled | archived
campaign endedReason campaign.scheduled.ended-by-user
                     campaign.in-progress.ended-by-user
                     campaign.ended.success
contact status       contact.pending | contact.dispatched | contact.completed
                     contact.failed  | contact.skipped    | contact.predial-failed
serverMessages       campaign.started | campaign.cancelled | campaign.ended
                     campaign.archived | campaign.unarchived
                     contact.dispatched | contact.completed | contact.failed
                     contact.skipped | contact.predial-failed
                     campaign.job.continued
```

`campaign.predial` is deliberately **not** in the serverMessages enum. It is a blocking
decision RPC, not a notification, and conflating them would let a customer "subscribe" to
something that is actually a synchronous gate.

### PATCH — the SDK/documentation conflict, resolved

The generated SDK still wires `PATCH /v2/campaign/:id` to the **shared** `UpdateCampaignDto`,
which carries `name`, `assistantId`, `workflowId`, `squadId`, `phoneNumberId`, `dialPlan`,
`schedulePlan` and `status`. Current V2 lifecycle documentation says the opposite: campaign
configuration is immutable after creation and PATCH performs status-only cancellation.

**Acalys follows the documented V2 lifecycle semantics.** Canonical V2 PATCH accepts
`{ "status": "cancelled" }` and nothing else; every configuration field is rejected rather
than silently ignored, because silently ignoring them would tell a caller their edit landed.

`status: "ended"` is accepted as the V1 alias and translated to cancellation, which is what
the SDK's own field documentation says it means. It is translated **at the compatibility
edge**, never inside the state machine — the domain has one cancellation verb.

---

## 4. Target resolution, and the Workflow gap

Exactly one of `assistantId` / `squadId` / `workflowId`.

**Workflow is not a current Vapi Campaign target** (re-audited 2026-09-11 against the
published SDK, not only the docs):

* **Workflows are retired.** The official Workflows overview: "Workflows will be retired on
  August 18, 2026. From August 19, 2026 onward, existing workflows will no longer run." It
  directs builders to Assistants or Squads. As of this audit that date has passed.
* The current Campaigns overview says campaigns call "with an assistant or squad".
* The generated SDK **removed the Workflow resource client** — create, list, get, update,
  delete — in Release 0.10.1 (`171edc9`, 2025-09-08).
* **But the field is still in the latest SDK.** `@vapi-ai/server-sdk@2.0.1` (published
  2026-09-10) still types `workflowId` on `CreateCampaignDto`, `UpdateCampaignDto` and the full
  `Campaign` (not `CampaignSummary`), and — wider than Campaigns — on `Call`,
  `CreateOutboundCallDto` (with inline `workflow` and `workflowOverrides`), `CreateWebCallDto`
  and the phone-number create/import DTOs, alongside 66 `Workflow*` types. None of it carries a
  deprecation marker. These are generated types lagging the platform: they describe a target
  that no longer runs anywhere.

The discrepancy is therefore between the SDK's types and the platform's behaviour, and it is
resolved in favour of behaviour: a client built from those types can still SEND `workflowId`,
so the field stays in the schema and is answered with a specific capability error rather than
a generic unknown-field rejection. Acalys has no Workflows and will not build them — building a
retired product to satisfy a vestigial field is the opposite of what this slice is for.

So building a Workflow execution domain to satisfy that field would be building a legacy product
to match a vestigial one. It is not built. The field keeps its explicit refusal, which is the
brief's own rule for this case: never advertise a target that cannot execute.

Acalys has **no Workflow execution domain**. There is no workflow table, no workflow runtime
resolver, and no way for a Call to execute one. Therefore:

```text
workflowId supplied
  -> 422 CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE
```

This is a stable, documented capability error in the same shape as the existing
`CALL_TARGET_MODE_UNAVAILABLE`. It is **not** reinterpreted as an Assistant or a Squad, and
it is **not** accepted-then-failed-later. A caller learns at create time that the platform
cannot run this campaign.

Recorded as an intentional parity gap in §14.

---

## 5. Immutability

A Campaign is a one-shot, immutable orchestration resource. There is no persisted draft; the
browser wizard's form state is browser state and dies with the tab.

Creation is **one transaction** producing campaign + complete audience + execution intent.
There is no state in which a campaign exists with half its contacts.

After creation these are fixed and unreachable through canonical V2: caller, audience,
phone-number mode, schedule, concurrency, overrides, server configuration, predial plan.
The database enforces it — a trigger refuses an UPDATE that changes any of them, so direct
SQL cannot do what the API refuses. Changing anything means duplicating into a new Campaign.

---

## 6. The exactly-once Contact → Call seam

This is the seam the whole slice exists to protect.

**There is no HTTP call to ourselves.** The Campaign worker does not `POST /call`. The
transaction-capable admission primitive is extracted out of `CallService.create` as
`CallService.admitTx(tx, ...)` and both the public Call route and the Campaign worker call
the same function. The Call route keeps its existing behaviour exactly; it now wraps the
extracted primitive instead of inlining it.

Inside **one** PostgreSQL transaction:

```text
lock the Campaign Contact                     FOR UPDATE
re-read and lock the Campaign                 FOR UPDATE
assert campaign is in-progress
assert DB_NOW < dispatch_deadline_at
assert contact is still contact.pending
bind the already-held campaign slot to a Call

resolve target (assistant/squad) and the contact's phone number
create the ordinary Call, its runtime resolution, its frozen Squad universe,
  its dispatch job, its first state transition, its audit row, its platform events
  -- all through the SAME admission primitive the Call API uses

campaign_contact.call_id      = call.id
campaign_contact.status       = contact.dispatched
campaign_contact.dispatched_at= DB_NOW
campaign_capacity_lease.call_id = call.id      (lease becomes Call-bound)
emit contact.dispatched
COMMIT
```

Either all of that is durable or none of it is. There is no window where a Call exists with
an unlinked contact, and none where a contact claims `dispatched` with no Call.

Enforced structurally, not only in TypeScript:

```sql
UNIQUE (call_id)                       -- one Campaign Contact per Call
CHECK (status = 'contact.dispatched' OR status IN (terminal...) OR call_id IS NULL)
CHECK ((status = 'contact.dispatched') <= (call_id IS NOT NULL))
```

A contact that is skipped or pre-dial-failed reaches a terminal status with `call_id` still
NULL, which the constraints permit and the reconciler expects.

### Version freeze

Campaign freezes **resource identities**, not resource contents. It stores `assistantId` /
`squadId` and nothing about their configuration. When a contact becomes eligible, ordinary
Call admission resolves and fixes the executable version, and the Call owns that resolution
from then on — including the existing complete reachable-Squad-universe freeze, reused
verbatim. There is no Campaign-specific snapshot of anything, and no second Squad freeze.

---

## 7. Campaign concurrency

Campaign concurrency and organization concurrency are **different limits with different
owners**, and a campaign slot never reserves org capacity.

```text
active Calls for a Campaign     <= campaigns.max_concurrency
active Calls for an Organization<= organization_concurrency_limits.concurrency_limit
```

The org limit is untouched: the Call dispatcher still acquires it at dispatch time, exactly
as it does for a non-campaign Call. A campaign can therefore hold ten campaign slots while
the org grants it two dispatches, and that is correct.

`max_concurrency`: default 10, minimum 1, maximum 500, additionally clamped at create time to
the organization's configured concurrency limit.

### Slot authority

PostgreSQL only. No in-memory semaphore, no single-process counter, no Redis truth.

`campaign_capacity_leases` holds one row per held slot; `campaigns.active_slot_count` is the
counter, mutated only under `SELECT ... FOR UPDATE` on the campaign row. Two workers seeing
one remaining slot serialize on that row lock, so exactly one wins.

The lease has two lives, and one column says which:

```sql
CHECK ((call_id IS NULL) = (expires_at IS NOT NULL))
UNIQUE (contact_id) WHERE released_at IS NULL
```

* **Unbound** (`call_id IS NULL`, `expires_at` set) — held across the blocking pre-dial
  request, when no Call exists yet and nothing else can vouch for the slot. This is the only
  window that needs a time-based expiry, and the recovery sweep reclaims it.
* **Bound** (`call_id` set, `expires_at` NULL) — the Call now exists and is authoritative.
  No expiry, because a lease must never be reclaimed from underneath a live call. It is
  released by Call-terminal reconciliation.

Acquisition and Call creation commit together, so a rolled-back admission rolls back the
slot with it. The unique partial index makes acquire exactly-once and double-release
impossible. Release is idempotent: it is a conditional UPDATE on `released_at IS NULL`, and
the counter decrement rides the same statement's row count.

The lease is also the **claim token**. A contact being worked on is a contact with an
unbound active lease, so there is exactly one ownership mechanism rather than two that can
disagree — and the public contact status stays inside its six documented values instead of
growing an internal `claimed`.

---

## 8. Scheduling

Wire object stays exactly `{ earliestAt, latestAt? }`. **No `timezone` on the wire.**

Acalys additionally persists an internal IANA `schedule_timezone` so the dashboard can show
and duplicate the user's original choice faithfully. It is dashboard-presentation truth and
is never consulted for an eligibility decision.

Execution authority is absolute timestamps compared against `clock_timestamp()` inside the
deciding transaction. Never a browser clock, never a worker clock, never a fixed offset.

Capacity horizon, persisted once at activation so eligibility is one indexed comparison:

```text
dispatch_deadline_at = min(started_at + 1 hour, latest_at)   -- latest_at may be absent
```

Past the deadline no new Call may be created; remaining pending contacts terminalize as
`contact.failed` with `campaign.window-expired`, and the campaign finalizes. Waiting for
capacity is **not** redial — no Call exists yet, so there is nothing being re-dialled.

---

## 9. Pre-dial

Controlled by `predialPlan`. Presence opts in; `enabled: false` keeps the plan without
running the webhook. Requires a campaign server URL. Absent `predialPlan` means no pre-dial
request is ever made.

Immediately before dialing, the worker performs a **blocking** POST and waits for a strict
decision:

```text
{ "eligible": true }   -> proceed toward Call creation
{ "eligible": false }  -> contact.skipped, no Call
anything else          -> contact.predial-failed, no Call
```

"Anything else" is: missing `eligible`, non-boolean `eligible` (including the string
`"true"`), malformed JSON, any HTTP error status, unreachable server, DNS failure, timeout,
oversized body, wrong content type. **It fails closed.** An ambiguous decision never places
a call.

The request reuses the hardened outbound HTTP path — store-time public-destination check,
DNS re-resolution at connect time, connection pinned to the resolved addresses, no redirects,
bounded body, bounded timeout, validated header names and values, credential applied from the
credential store. A customer-controlled URL cannot reach localhost, RFC1918, link-local,
metadata services, loopback, private IPv6, a DNS-rebinding target or a redirect-to-private
target.

Pre-dial happens **before a Call exists**, which is a real architectural difference from
Vapi's message envelope. We do not fabricate a Call to fill the payload. The compatibility
presenter emits `type`, `campaignId`, `contact`, `timestamp`, `phoneNumber` and
`assistantVersion` where meaningful, and omits `call`, `artifact` and `chat`, which the
public schema marks optional precisely so they can be absent.

### Crash idempotency

Intent is committed before the request and carries a stable `predial_attempt_id`, sent as an
idempotency header so a well-behaved server can dedupe. A process that dies after the server
answered but before the result committed retries **with the same attempt id**, never a fresh
one, under a bounded attempt budget. Budget exhausted → `contact.predial-failed`. The
attempt id, count, request time, decision, failure code and decision time are all persisted,
so the retry behaviour is deterministic and the history is auditable.

---

## 10. Campaign server configuration

Vapi-compatible `Server`: `url`, `timeoutSeconds` (default 20), `credentialId`,
`staticIpAddressesEnabled` (default false), `encryptedPaths`, `headers`, `backoffPlan`.

Stored the way phone numbers already store theirs, because that shape is already correct:

* `campaigns.server` — non-secret document: url, timeout, **header names only**, network
  policy, encrypted paths, backoff plan.
* `campaign_server_headers` — header **values**, encrypted, one row per header.
* `campaigns.server_credential_id` — a real column, not a JSON key, so a composite foreign
  key proves same-organization ownership and `ON DELETE RESTRICT` refuses to delete a
  credential a campaign still authenticates with.

No plaintext credential material is ever persisted on a campaign, and a read never echoes a
header value. Header validation refuses CRLF and NUL, refuses hop-by-hop names, refuses
duplicates, and refuses an `Authorization` header when a credential is attached — a raw
header shadowing a credential would bypass that credential's rotation and revocation.

There is no second credential subsystem.

---

## 11. Events, and the three HTTP paths that must not be collapsed

Three things in this slice send HTTP. They are different contracts and stay separate:

| Path | What it is | Delivery |
| --- | --- | --- |
| **A. Campaign serverMessages** | Customer-selected, per-campaign destination, Vapi-compatible payload | Durable, transactional outbox + retry + delivery history |
| **B. Platform organization webhooks** | The existing org-wide subscription mechanism | Untouched by this slice |
| **C. `campaign.predial`** | A synchronous decision RPC | Blocking, not retried into duplicate side effects |

Campaign lifecycle events are registered in the typed platform event catalog under a new
`campaigns` domain — registration is about completeness, compile-time safety, observability
and internal consumers. They are registered `visibility: internal`,
`webhookDeliverable: false`: customer delivery for campaigns happens through path A, and
making the same fact deliverable through path B as well would leave subscribers
double-counting it and guessing which is authoritative. That is the same reasoning the
catalog already applies to knowledge-base changes.

Every state transition and its event are written in **one commit**. Campaign → in-progress
and `campaign.started`; contact → dispatched and `contact.dispatched`; contact → skipped and
`contact.skipped`. No state/event split-brain. Delivery is at-least-once with stable event
identity; state mutation stays exactly-once.

### An empty `serverMessages` selection

The public material does not characterize `serverMessages: []` versus omitting the field, so
Acalys makes the distinction explicit rather than collapsing it:

```text
serverMessages omitted   ->  serverMessagesSelected = false
                             nothing delivered; the field is ABSENT from a read
serverMessages: []       ->  serverMessagesSelected = true
                             nothing delivered; the field reads back as []
```

Both deliver nothing, which is the only sane reading of an empty selection. They differ in
what a read reports, because "I chose none" and "I did not choose" are different statements
and a campaign is immutable — the operator cannot revisit the question later, so the record of
which one they made is worth keeping. A non-empty selection still requires a server URL; an
empty one does not, because it promises nothing.

### `campaign.unarchived` and `campaign.job.continued`

Both are in the current official enum, so both exist in our compatibility enum and event
catalog. Neither has a defined public emission path:

* There is **no** documented V2 unarchive endpoint, and we do not invent one. `campaign.unarchived`
  is a type the platform knows and no current product path emits.
* Public material does not define when `campaign.job.continued` fires. Emitting it on
  arbitrary worker ticks would be fabricated parity, so it is **not emitted**. The type is
  accepted in a `serverMessages` selection and simply never produced.

Knowing a type without pretending to emit it is honest. Emitting one on a guess is not.

---

## 12. Call result reconciliation

Once `campaign_contacts.call_id` exists, the Call is authoritative for call execution and the
Campaign only projects the outcome. The Call state machine is not duplicated, not wrapped and
not second-guessed.

Reconciliation is idempotent and driven by authoritative Call terminal transitions:

```text
Call reaches a terminal status
  -> find campaign_contact by call_id
  -> lock it
  -> if still contact.dispatched: map to a terminal contact status
  -> record the projected ended reason
  -> release the campaign slot exactly once
  -> emit the contact terminal event
  -> attempt campaign finalization
```

### Status mapping

| Call outcome | Contact status |
| --- | --- |
| Call ended after being placed — answered, voicemail, no answer, busy, hangup, customer-ended, assistant-ended | `contact.completed` |
| Call never reached the network — dispatch dead-lettered, transport refused, provider/credential resolution failure, admission failure | `contact.failed` |
| Call cancelled before dispatch | `contact.failed` |

The line is **"was a call actually placed"**, not "was the outcome commercially good". A
voicemail is a completed dialed call; it does **not** count as `connected`. Mapping from HTTP
exception shapes is explicitly not how this decision is made — it reads the Call's own
terminal status and ended reason.

Duration, cost, transcript, recording and analysis stay Call-owned. They are joined for
presentation and never copied into Campaign Contact.

---

## 13. Metrics

```text
Audience  = pending + dispatched + completed + failed + skipped + predialFailed
Remaining = pending + dispatched
Dialed    = contacts for which a Call was actually placed
Connected = dialed Calls a HUMAN answered   (voicemail excluded)
Pickup    = connected / dialed
```

`includeCounters=false` (the default) pays no aggregate cost at all. `includeCounters=true`
batches the aggregates across the whole returned page — a fixed small number of indexed
queries per request, never N+1 per campaign.

---

## 14. Intentional parity gaps

| Gap | Why | Status |
| --- | --- | --- |
| `workflowId` targets | **Retired upstream** on 2026-08-18; existing workflows no longer run. The field survives only in generated SDK types (2.0.1). Acalys has no Workflows. §4 | **Resolved.** Refused at create with `CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE` |
| `campaign.job.continued` emission | Emission semantics are not publicly defined. | Type accepted in a selection; never emitted |
| `campaign.unarchived` emission | No documented V2 unarchive operation exists. | Type accepted in a selection; no endpoint invented |
| `server.backoffPlan` was modelled but not executed | Delivery ran a fixed exponential schedule regardless of the configured plan. | **Closed.** `type`, `maxRetries` (1 initial + N retries) and `excludedStatusCodes` now drive delivery. See §10a |
| Dashboard exposes single-phone-number mode only | Matches the current product surface. | `dialPlan` fully supported by the backend and public API |
| CSV `name` column | The quickstart example shows `number,name` together; the field is documented as optional. | `number` required, `name` optional |
| Real PSTN campaign execution | Carrier acceptance is externally blocked and deliberately out of scope. | Deferred — see §16 |

### §10a. The four server fields that were configuration without a consumer

Four fields were stored, validated, tenancy-checked and then ignored at delivery. Each now has
a real consumer, and each was closed in the layer it belonged to rather than inside Campaigns.

| Field | What it does now |
| --- | --- |
| `server.credentialId` | A Bearer, OAuth2 or HMAC credential is resolved **at delivery time** from current secret storage — never frozen onto the campaign — and applied to `campaign.predial` and Campaign serverMessages. OAuth tokens are cached by credential id **+ secret version**, so a rotation invalidates them rather than outliving it; acquisition is single-flight and the TTL is bounded. A credential that would overwrite a customer-authored `Authorization` header is refused, not silently preferred. |
| `server.backoffPlan` | `type` selects fixed or exponential, `maxRetries` bounds attempts as **1 initial + N retries**, and `excludedStatusCodes` ends the retry loop. Acalys's safety ceiling stays internal rather than becoming a field in somebody else's public contract. |
| `server.encryptedPaths` | The runtime Tool field-encryption envelope was **extracted into a shared primitive** and reused, so Campaigns encrypt with the same AEAD, the same path-as-AAD binding and the same fail-closed behaviour instead of a second scheme. Encryption and signing share one credential resolution, so a rotation cannot encrypt with one version and sign with the next. |
| `staticIpAddressesEnabled` | Routes the request through a deployment-configured CONNECT proxy to a pinned, already-validated public address, with TLS still verifying the authored hostname via SNI. A deployment that has not configured static egress **fails closed** rather than returning `true` over arbitrary networking. |

The credential consumer is deliberately platform-level, not Campaign-level: the Assistant
runtime server and Phone Number server can adopt the same one rather than each growing its own
notion of outbound authentication.

### §10b. Ordering by duration and cost

`sortBy=duration` and `sortBy=cost` were accepted and then ordered by `createdAt`. That is worse
than refusing them — a client asking for its most expensive campaigns received its newest ones
and had no way to notice.

Both now roll up the campaign's Calls: duration in the milliseconds the Call already stores
(itself a generated column, `ended_at - started_at`), cost in micros. They are correlated
aggregates rather than a join-and-group, so a campaign with no Calls still sorts — as zero —
instead of being multiplied away before `LIMIT`. `id` is the tiebreak in every ordering, so a
page boundary can neither repeat nor skip a campaign.

Migration **0082** replaces `campaign_contacts_dialed_idx` with
`campaign_contacts_call_rollup_idx`, which carries `call_id` in an `INCLUDE`. The contacts side
of the rollup becomes index-only and the Calls side a primary-key probe; the predicate and
leading column are identical, so keeping both would have meant maintaining two indexes over the
same rows for the same queries.

### §7a. Fairness — the bound was limiting the wrong thing

The worker takes a bounded number of runnable campaigns per tick
(`CAMPAIGN_WORKER_MAX_CAMPAIGNS_PER_TICK`, default 25). The bound is right: unbounded fan-out
across campaigns is how one tick starves everything else. The **ordering** was not:

```sql
ORDER BY started_at ASC, id ASC LIMIT 25
```

That is stable. With more than 25 runnable campaigns, the same oldest 25 were selected on every
tick, forever, and the 26th ran only once one of them stopped being runnable — which a
ten-thousand-contact campaign does not do for a long time. A large campaign did not go *before*
the others; it went **instead of** them, and nothing in the system noticed.

Migration **0084** adds `campaigns.last_serviced_at` and makes selection a rotation: the take is
an atomic `UPDATE ... RETURNING` that stamps the key *before* any work happens, so a campaign
that throws, claims nothing, or is poisoned by a slow pre-dial server still yields its turn.
NULL sorts first, so a newly started campaign is served ahead of the rotation rather than behind
all of it. `SKIP LOCKED` keeps two workers ticking simultaneously from contending on the same
rows; it does not stop them sharing a campaign's contacts, which is the intended design.

The bound now limits how **many** campaigns are served per tick rather than **which** campaigns
are ever served. Three tests hold it, and each fails under the previous ordering: four runnable
campaigns against a bound of two are all served within four ticks; a newly started campaign does
not wait a full cycle; and a campaign that dispatches nothing does not keep the front of the
queue.

### §12b. Contact outcomes stopped being a word search too

`contactOutcomeFor` answered "did this Call reach the network?" by searching the ended reason:

```ts
const neverDialed = ["dispatch", "dead-letter", "transport", "provider",
                     "credential", "admission", "cancel", "unavailable", "refused", "error"];
return neverDialed.some((marker) => reason.includes(marker)) ? "contact.failed" : "contact.completed";
```

Same defect as the pick-up counters, with a sharper edge: a customer whose ended reason merely
*contained* the word `error` was recorded as a contact that was never dialed. Rename one ended
reason to mention "provider" and live campaigns start failing contacts; rename a genuine
transport failure to something else and they start passing. Nothing would have failed either way.

It now reads the Call's **own append-only transition history**: a Call that ever reached
`ringing`, `in-progress` or `forwarding` got to the network, and one with `started_at` was
answered. Both are facts the Call state machine already records, neither can be changed by
renaming a description, and reading them duplicates nothing — the ledger's rule that the Call is
authoritative for its own outcome is exactly what this now relies on.

The fixtures moved with it. Tests that meant "this call rang" now ring the Call through its real
state machine instead of jumping from `queued` to `ended`, and `answered` and `reachedNetwork`
became separate knobs because the outcome genuinely distinguishes them: a call that rang and was
not picked up completes, one dead-lettered before it ever rang fails. An earlier attempt forged
`call_dispatch_jobs.dispatched_at` instead and was refused by migration 0017 — that column may
only be written on the exact `leased -> dispatched` transition. The refusal was right, and it
pointed at better evidence.

### §12a. Who answered, and why it stopped being a substring search

`callMetrics.connected` and `callMetrics.voicemail` were separated like this:

```sql
count(*) FILTER (WHERE started_at IS NOT NULL
                   AND coalesce(ended_reason, '') NOT ILIKE '%voicemail%')
```

An ended reason is **prose**. The platform renames them freely because they are descriptions,
not identifiers — and a rename would silently move numbers on a customer's campaign dashboard
with no test failing anywhere. It also cannot represent the case that matters most: a machine
that answers and hangs up with a perfectly ordinary ended reason.

Migration **0083** makes the classification evidence in its own right, on the Call:

| Column | Meaning |
| --- | --- |
| `answer_kind` | `human` \| `machine` \| `unknown` |
| `answer_detection_source` | what observed it — `carrier-amd`, `sip-signal`, `runtime-detector` |
| `answer_detection_confidence` | `0..1` where the source reports one; absent is not zero |
| `answer_detection_at` | when it was **observed**, not when it was stored |

`unknown` and NULL are deliberately different claims: *something looked and could not tell*
versus *nothing looked*. Collapsing them loses exactly the distinction that decides whether a
pick-up should have been counted.

**The first observation wins, permanently**, enforced by trigger rather than only in the
service. Carrier callbacks are replayed, arrive out of order and sometimes contradict each
other; if a later message could rewrite the classification then arrival order would decide what
happened on the call. A contradicting signal is a fact about the signal — it is logged and
discarded. A replayed one returns `{ recorded: false }` rather than raising, because a duplicate
callback is normal traffic and a webhook handler that fails on its own retry is worse than one
that shrugs.

What the counters now mean:

* `connected` — answered, and **not observed to be a machine**. A call nobody ran detection on
  still counts, because "answered" is authoritative on its own; refusing it would report zero
  pick-ups on every deployment without AMD.
* `voicemail` — only ever a **positive machine observation**. Zero where no detector runs,
  rather than a guess.

**The producer is what is missing, not the consumer.** No carrier AMD is wired to
`CallService.recordAnswerDetection` in this deployment, because carrier acceptance is the same
externally blocked dependency that paused Phase 3B.5. The evidence model, its invariants, the
conflict and replay behaviour and the metrics that read it are all real and tested; a carrier
signal or runtime detector becomes a **caller**, not a redesign. That is the honest shape of
this gap, and it is why the row below says what it says.

### §12c. The voicemail Tool, and a campaign that could never run

Vapi documents two voicemail mechanisms. **Provider detection** needs a carrier signal and stays
blocked (§12a). **The voicemail Tool** needs nothing external — the model hears a greeting and
calls it — and until this round Acalys refused it at admission as `unsupported_api_type`.

It now executes, in the runtime, as a Tool of an ordinary Call. The Campaign worker knows nothing
about it: `Campaign → normal Call → Assistant runtime → voicemail Tool`.

| Mode | Behaviour |
| --- | --- |
| `custom` | Renders the script **strictly** against the Call's own `RuntimeVariableBag` — the same one prompts use, so a contact's CSV columns reach it with no second template system — speaks it, and ends the Call as `runtime_voicemail`. |
| `skip` | Ends the Call as `runtime_voicemail` without speaking. |
| `assistant` | Speaks the **admitted Assistant version's** `voicemailMessage`, strictly rendered like any other message. Refused at admission (`voicemail_assistant_message_empty`) when the Assistant has authored none: reaching a mailbox to record silence is worse than not dialling. Judged in the Tool SET rather than in Tool resolution — resolution sees Tools, and only the snapshot knows the message. |
| `beepDetection: true` | **Honoured.** The runtime's own audio analysis of the callee's leg waits for the recording cue: a beep, 1.5 s of end-of-greeting silence (the beep may already have passed while the model decided), or at most 20 s. Barge-in stays off while it waits, so the greeting's tail cannot cut the message; a Call that ends while waiting leaves nothing. (It was refused at admission as `voicemail_beep_detection_unavailable` until the runtime could hear the beep itself.) |

The decisions that matter, because a voicemail cannot be taken back:

* **A script that cannot render in full is not spoken.** The ordinary renderer keeps `{{name}}`
  literally and keeps raw text on a parse error — right for a prompt the model reads, wrong for a
  recording on somebody's phone. `renderTemplateStrict` reports instead; the model gets a Tool
  error and the Call stays up so it can recover.
* **The model's own words are not spoken onto the mailbox**, only the configured message, which
  IS recorded in the transcript because it is what the Call actually said.
* **One message per turn.** A model that calls the Tool twice leaves one, and the second result
  says so rather than claiming a message that was never spoken.
* **Barge-in is off while the message is left.** A greeting tail or a transcribed beep is not a
  person taking their turn; yielding to it would clip the message or abandon it half-spoken on a
  line nobody ends. If a barge-in aborted the turn just before, a fresh response is used so the
  message is not silently skipped.
* **It is evidence.** The terminal write records `answer_kind = machine`,
  source `assistant-voicemail-tool`, in the same transaction that ends the session — only when
  nothing observed the answer first. So a campaign's `voicemail` counter moves, and `connected`
  stops counting that mailbox, **in a deployment with no carrier AMD at all**.

**Call screening** in Vapi's documentation is not a feature of its own: it is smart endpointing,
a 45–60 second silence timeout, and a system prompt telling the Assistant not to mistake a
screener for voicemail. All three are ordinary Assistant configuration the Acalys runtime already
executes (`advanced.silenceTimeoutSeconds` arms the session's silence deadline; the prompt is the
prompt). There is nothing Campaign-specific to build, and building one would be a second
conversation engine.

**A campaign that could never run is now refused at create.** Before this, an immediate campaign
whose Assistant bound an unrunnable Tool was accepted, and then every contact was admitted as a
Call only to be refused at provisioning — across up to ten thousand contacts. `POST /v2/campaign`
now asks Call admission's own question first: `CallService.assertTargetExecutableTx` resolves the
version admission would select right now (for a Squad, its entry member), runs the same pipeline
check and the same Tool resolution provisioning runs, and throws the **same**
`409 RUNTIME_PIPELINE_UNSUPPORTED` with the same secret-free reasons. One function, reused, so the
early answer cannot disagree with the late one.

A **scheduled** campaign is deliberately not judged this way, exactly as a scheduled Call is not:
contacts resolve the Assistant when they dispatch, and the version that runs may not be published
yet. If an unrunnable version is published after create, each contact is refused at provisioning
— which happens before any room, dispatch or carrier resource exists, so it is a classified
failure that costs nothing. Any future outbound SIP transport must preserve that ordering:
**provision (and judge Tools) before dialling**.

### §15b. What the red Playwright job actually was

The canonical `playwright-e2e` job was failing on the campaign suite. It was **not** a Campaign
regression: all three failures were defects in the test, and the product was right each time.

| Failure | Cause |
| --- | --- |
| `getByRole("button", { name: "Next" })` matched two elements | The audience pager's `Next audience page` control is a legitimate, correctly-labelled button. The selector was not exact. |
| `getByLabel("Start")` matched two elements | `aria-label="Start immediately"` on the schedule-mode control is also correct. Same cause. |
| `getByText(/3 contacts/)` found nothing | The campaign list reports call outcomes — Total Calls, Completed, Pick Up, Voicemail — and has never had an audience-size column. The assertion was written against a UI that does not exist, and had never actually run because the job failed earlier. |

Replaced with exact selectors and an assertion that proves what the reload was there to prove:
that the row was rehydrated from the server, carrying its live status, rather than from browser
state. Both campaign specs now pass against the real stack.

### One limit that had to change

The contract's 10,000-contact ceiling was **unreachable through the HTTP API** as the platform
was configured: the global Fastify body limit is 1 MiB, and ten thousand contacts carrying a
name and a couple of variables each is right at it. The ceiling would have been a promise the
API could not keep, failing at exactly the size that matters most.

The global limit stays at 1 MiB — it protects every other JSON route, and the repo's existing
position is that it must not move. Campaign create gets a per-ROUTE limit instead
(`CAMPAIGN_MAX_CREATE_BODY_BYTES`, 16 MiB), applied to those two routes only. Both are
authenticated and require `campaign:write`, Fastify refuses an oversized body while reading
rather than after buffering, and the audience ceiling is still validated on contents afterwards.

## 15. Test strategy, and what it actually caught

Race and crash guarantees are proven with real workers against real PostgreSQL, never with
`sleep` timing. Four workers race eight contacts; two workers race one remaining slot;
cancel-versus-dispatch runs eight times and must land on one of its two valid outcomes every
time. Crashes are **injected** at the seams — around a pre-dial answer, after a slot is taken,
mid-Call-insert — because a crash window that is never entered is not tested.

One assertion is shared by every crash scenario (`assertCoherent`), so each is held to an
identical standard rather than to whatever its author thought of: at most one Call per contact,
no Call without a contact, no contact claiming dispatch without a Call, no skipped contact
carrying one, and the slot counter equal to the leases it claims to count.

The database-level invariants are exercised directly rather than through the service, because
the constraint is what actually holds — a removed or reordered TypeScript guard is caught by
the CHECK behind it. 21 hostile SQL statements, 21 refusals.

Migration acceptance builds a database at **0077**, seeds the row shapes a live deployment
already holds — organization, Assistant, Squad with a coherent member, two phone numbers, a
Call with its dispatcher rows and transition history — and then applies 0078–0081. The seeded
data is re-read afterwards, because "the migration succeeded" and "the data survived" are
different claims.

### Scale, in both directions

`campaign-scale` proves one **ten-thousand-contact campaign** behaves: create, claim, plan.

`campaign-history-scale` proves the other dimension, which is the one that degrades quietly —
a deployment that has been *running for months*. It seeds 200,000 finished contacts, a hundred
retired campaigns, and every released lease and delivered message they produced, into the same
tables the worker reads every two seconds, beside a handful of rows that are actually live.
Each of its nine cases `EXPLAIN`s the predicate the service really runs and asserts the plan
reads the live rows rather than the archive: finding runnable campaigns, claiming contacts,
recovering leases, reconciling terminal Calls, finalizing, claiming and recovering server
messages, and serving a list page in a fixed number of queries.

That is what the partial indexes are for, and this is what fails when one is quietly dropped
from a `WHERE` clause — here, rather than six months into production. The volume is a constant;
the assertions are plan shapes and counts, so raising it does not move them.

### Defects this work found and fixed

| Found by | Defect |
| --- | --- |
| Integration test | Duplication copied configuration but never the source's contacts, so every duplicate was refused as an empty audience |
| Integration test | A Zod default on `maxConcurrency` made "omitted" indistinguishable from "sent 10" — a duplicate of a five-at-a-time campaign silently became ten |
| Integration test | An inherited audience collapsed a dial-plan campaign into simple mode |
| Scale test | The contracted 10,000-contact ceiling was unreachable: the 1 MiB body limit refused it. Fixed with a per-route limit; see §14 |
| Adversarial test | `CampaignPredialService.ask` documented "never throws" but did not enforce it. A throwing client aborted the entire worker tick — every other campaign with it — while holding a capacity slot |
| Adversarial test | One contact's failure abandoned the rest of its batch. A single poisoned row could stall a 10,000-contact campaign |
| Frontend test | `new Date("not-a-date:00Z")` parses to a real instant in this engine, so a malformed picker value would have scheduled a campaign for a time nobody chose |
| Worker boot | The worker container could not start: reusing real Call admission transitively requires Redis. Wired deliberately, and the module docstring corrected rather than left overclaiming |
| History-scale fixture | Two seeded archive shapes no real deployment could hold — terminal contacts without `terminal_at`, and `contact.*` server messages without a `contact_id`. The database refused both. Fixed by seeding what the writer actually writes, not by loosening the constraint to admit the fixture: an archive that cannot occur is not one worth planning against |

---

## 15a. Observability, and why there are no metrics

Every operational signal is a **structured log event** carrying `event`, `component` and
identifiers: `campaign_contacts_claimed`, `campaign_capacity_wait`, `campaign_predial_result`,
`campaign_contact_dispatched`, `campaign_dispatch_failed`, `campaign_window_expired`,
`campaign_capacity_lease_recovered`, `campaign_contact_progress_failed`. Lifecycle facts
additionally exist as durable platform events.

They are not emitted to a metrics registry because **this repository has none** — no
prom-client, no OpenTelemetry, no `/metrics` route. The Constitution lists OpenTelemetry as
future direction, and every existing worker (dispatcher, telephony, files) reports the same way.
Building a metrics subsystem whose only consumer was Campaigns would have been a second
observability convention, and the wrong slice to introduce it in.

What every one of these deliberately omits: phone numbers, contact names, dynamic variable
values, credentials, headers, webhook bodies and Assistant prompts. Identifiers, counts, status
values and classified error codes only — a log line is durable, exported, and read by people
who have no business seeing an audience.

---

### §15c. Operating the worker

**Stopping.** The worker used to clear its timer and close the database pool underneath
whatever tick was running. That was crash-safe — every claim is a lease — but not graceful: the
tick kept claiming contacts for later campaigns against a closing pool, and every deploy read as
a crash. Now `stop()`:

1. stops starting new work: dispatch, and each campaign and each contact within it, checks a
   stop flag before it begins (the settling phases before dispatch only move existing state);
2. **hands back** contacts it had claimed but not started — their slots are released
   (`worker_shutdown`) and the contacts stay pending, so a successor takes them immediately
   instead of waiting out a lease;
3. lets the contact in hand finish, so a pre-dial server that was already asked has its answer
   recorded rather than being asked again;
4. waits for all of that at most `CAMPAIGN_WORKER_SHUTDOWN_GRACE_MS` (25 s, inside a typical
   30 s orchestrator grace), then closes the probe port and the pool, in that order.

A second signal exits at once. A boot failure exits non-zero with a sanitized reason.

**Probes.** `CAMPAIGN_WORKER_HEALTH_PORT` (default 0 = no socket) serves:

* `/livez` — the process answers. Deliberately nothing more: a tick of blocking pre-dial calls
  can legitimately run long, and a liveness probe keyed on tick duration would restart a
  healthy worker mid-work.
* `/readyz` — a bounded `SELECT 1` answers, fewer than three ticks have failed in a row, and
  shutdown has not begun. Verified against a real outage: with PostgreSQL paused it answers
  503 while `/livez` stays 200, and it recovers on its own.

Bodies are a status word only; an error from a dependency is a connection string, and the probe
port is reachable from the pod network. The helper (`common/health/worker-health-server.ts`) is
platform code — any worker can adopt it — but only the Campaign worker does so far.

**Running several.** Every unit of work is claimed in SQL, so replicas need no coordination and
no leader. Give each its own probe port per pod; nothing else differs between one and many.

**Metrics.** Still structured logs and durable events (§15a). Whether the platform standardises
on Prometheus scraping or OpenTelemetry export is a platform decision with its own dependency
and network surface, and it is not taken inside the Campaign slice.

## 16. Acceptance framing

Campaign implementation completion and Campaign real-PSTN acceptance are **different gates**.
This slice reaches the first. The second stays blocked on the same external carrier dependency
that paused Phase 3B.5, and nothing here reopens it: no numbers were bought, no accepted
LiveKit SIP architecture was changed, no trunk or dispatch rule was deleted, and no SIP
attachment invariant was weakened.

Every test uses the deterministic transport seam that already existed. **No campaign in this
work has caused a telephone to ring**, and nothing below should be read as claiming otherwise.

---

## 17. Verdicts

| Area | Verdict | Evidence |
| --- | --- | --- |
| CAMPAIGN CONTROL PLANE | **PASS** | 45 domain integration tests; create/read/cancel/archive/duplicate through the real HTTP surface |
| CAMPAIGN ORCHESTRATION | **PASS** | Worker boots, ticks, claims, recovers; 38 orchestration tests |
| CAMPAIGN→CALL INTEGRATION | **PASS** | One extracted admission primitive, shared with `POST /call`; exactly-once proven with four concurrent workers |
| CAMPAIGN UI | **PASS** | Server-backed list, detail, wizard; 28 behaviour tests; production build clean |
| VAPI V2 API CONTRACT | **PASS** | Enums pinned by value; OpenAPI route-coverage gate green; gaps in §14 |
| CSV / VARIABLES | **PASS** | 37 CSV tests including 10,000 rows; variables proven to arrive in the existing `RuntimeVariableBag` at operator trust |
| SCHEDULE / CONCURRENCY | **PASS** | DB-clock authority; slot authority proven under concurrent workers; query plans bounded at 10,000 contacts |
| PREDIAL | **PASS** | Fails closed on every ambiguity; retry reuses the attempt identity; crash-injected |
| LIFECYCLE / CANCEL / ARCHIVE | **PASS** | Cancellation linearization proven over 13 forced races; archive preserves all history |
| WEBHOOKS | **PASS** | Transactional outbox; selection frozen and honoured; suppressed rows recorded; SSRF refusals asserted |
| CRASH / RACE HARDENING | **PASS** | 16 adversarial tests; 21 database-level invariant refusals |
| SERVER CREDENTIAL EXECUTION | **PASS** | Bearer/OAuth2/HMAC resolved at delivery and applied to pre-dial and serverMessages; rotation invalidates cached tokens; header collisions refused. §10a |
| BACKOFF PLAN EXECUTION | **PASS** | `type`, `maxRetries`, `excludedStatusCodes` drive delivery. §10a |
| PAYLOAD ENCRYPTION (`encryptedPaths`) | **PASS** | Shared AEAD primitive with the runtime Tool path; encryption and signing share one credential resolution. §10a |
| STATIC EGRESS | **PASS (deployment-gated)** | Pinned CONNECT tunnel; fails closed where unconfigured. §10a |
| SCHEDULER FAIRNESS | **PASS** | Round-robin rotation stamped before the work; bound limits how many are served, not which. §7a |
| CONTACT OUTCOME CLASSIFICATION | **PASS** | Reads the Call's own transition history and `started_at`, never ended-reason wording. §12b |
| ANSWER CLASSIFICATION (evidence + consumer) | **PASS** | Authoritative `answer_kind` on the Call; first observation immutable by trigger; replay and contradiction proven; counters read evidence, never prose. §12a |
| AUTOMATIC VOICEMAIL DETECTION (carrier/provider producer) | **EXTERNAL-RESOURCE BLOCKED** | No carrier AMD signal exists to call `recordAnswerDetection`; same dependency that paused Phase 3B.5. §12a |
| VOICEMAIL TOOL | **PASS** | `custom`, `assistant` and `skip` execute in the runtime; strict rendering; one message per turn; barge-in held; records `machine` evidence in the terminal transaction. beep detection and an unauthored assistant message refused at admission, and the Tool editor says so. §12c |
| VOICEMAIL EXCLUSION (via Tool evidence) | **PASS** | A voicemail-Tool Call is `machine` on the Call, so `connected` excludes it and `voicemail` counts it with no carrier. §12c |
| CALL SCREENING | **PASS** | Per current docs: smart endpointing, silence timeout and prompt — ordinary Assistant configuration the runtime executes. No Campaign-specific engine. §12c |
| WORKER OPERATIONS | **PASS** | Drain on stop (no new claims; unstarted claims handed back; bounded grace); `/livez` and `/readyz` verified against a paused database; boot failures exit non-zero. §15c |
| METRICS / TELEMETRY EXPORT | **FAIL** | No metrics subsystem exists on any branch. Structured logs and durable events only; the platform convention is an open decision. §15c |
| V2 RESPONSE SHAPES | **PASS** | Mutations return the full `Campaign`, reads `CampaignSummary`, per the generated contract; driven with a real API key. §3 |
| LEGACY `/campaign` | **PASS** | Five routes over the same domain; shared list query; same immutability; own idempotency namespace; audience budget refuses rather than truncates. §3 |
| TARGET EXECUTABILITY AT CREATE | **PASS** | Immediate campaigns refused with admission's own `RUNTIME_PIPELINE_UNSUPPORTED`; scheduled ones judged at dispatch, as scheduled Calls are. §12c |
| DURATION / COST SORT | **PASS** | Real Call rollups, both directions, zero-Call campaigns retained, pagination stable; migration 0082. §10b |
| FULL-STACK PLAYWRIGHT | **PASS** | Both campaign specs green against real browser + Next gateway + backend + PostgreSQL. §15b |
| CONTACT → CALL DETAIL (UI) | **PASS** | A dialed contact opens the ordinary `CallDetailPanel` in place; campaigns still own no transcript or analysis view |
| `workflowId` TARGET | **NOT CURRENT VAPI FEATURE** | Workflow API removed from the SDK 2025-09; current docs name Assistant and Squad only. Explicitly refused at create. §4 |
| **REAL CAMPAIGN PSTN EXECUTION** | **DEFERRED — EXTERNAL-RESOURCE BLOCKED** | Carrier acceptance unchanged since Phase 3B.5 |

---

## 18. Checkpoint log

| # | Scope | Status |
| --- | --- | --- |
| Campaign 1 | Domain, schema, V2 API, contacts, CSV | complete |
| Campaign 2 | Scheduler, DB-authoritative concurrency, pre-dial | complete |
| Campaign 3 | Exactly-once Campaign→Call, results, finalization | complete |
| Campaign 4 | Dashboard end-to-end, analytics, serverMessages | complete |
| Campaign 5 | Adversarial, crash, load, migration, real-stack acceptance | complete |

## 19. Still open

* **Playwright E2E now runs green** against the real stack — real browser, real Next gateway
  over TLS, real backend, real PostgreSQL. See §15b for what was actually wrong.
* **`workflowId` — resolved (§4).** Refused, on evidence that Workflows were retired upstream
  on 2026-08-18 and the field lingers only in generated SDK types. Outside Campaigns there is
  one inconsistency left: `POST /call` and the phone-number routes do not know the field, so an
  SDK client sending `workflowId` there gets a generic unknown-field 422 instead of a named
  capability code. Harmless — nothing runs either way — but not yet uniform.
* **Closed: a V2 duplicate advertised webhook headers it never sent.** With
  `duplicateFromCampaignId` and no `server`, the copy inherited the source's header NAMES with
  empty values, and `writeServerHeadersTx` dropped every empty value — so the copy listed the
  header and delivered without it, usually its credential. Now `withInheritedServerHeadersTx`
  reads the source's header rows inside the create transaction, decrypts them under the
  SOURCE's AAD, and hands the plaintext to the ordinary write path, which re-validates it and
  encrypts under the COPY's AAD. Ciphertext is never copied: the AAD binds it to the campaign
  id, so a moved row would fail authentication. The header set is rebuilt from stored rows,
  so a name the source never had a value for is not advertised. An undecryptable source value
  refuses the duplicate with `409 CAMPAIGN_DUPLICATE_SERVER_HEADER_UNAVAILABLE` rather than
  creating a copy without it. A supplied `server` is the whole server and inherits nothing.
  Values are never presented, logged, audited or hashed. Proven in
  `campaign-duplicate-headers.e2e.spec.ts` at the outbound seam (pre-dial and server messages),
  including ciphertext separation, credential and header overrides, idempotent replay, and a
  scan of every table for plaintext; six of its tests fail against the pre-fix service.
  Dashboard `duplicatedFromCampaignId` is unchanged: lineage only, values re-entered.
* **Dashboard duplication records lineage without copying configuration.** The wizard sends a
  complete campaign plus the dashboard-only `duplicatedFromCampaignId`
  (`campaign-dashboard.schemas.ts`). The public `duplicateFromCampaignId` still fills omitted
  fields from the source, unchanged; under those semantics a webhook, pre-dial check or event
  feed the operator switched off in the wizard would have inherited straight back. The public
  schema is strict, so V2 callers cannot send the dashboard field. The wizard also refuses to
  launch while a webhook header has a name and no value — every duplicate meets that case,
  since header values are write-only.
* **Other Assistant Advanced-tab controls remain UI-only.** `voicemailMessage` is now real
  (§12c), but End Call Message, End Call Phrases, the Voicemail Detection provider picker,
  keypad input and the HIPAA/ZDR toggles in that tab are still component state that nothing
  saves. None is a Campaign dependency, so none was changed here; they are recorded because they
  are dead controls of exactly the kind this work exists to remove.
* **Reusable Tools apply to a Squad's entry member only.** On handoff the runtime rebuilds the
  arriving member's Tools from its inline snapshot. That is existing behaviour for HTTP Tools and
  the voicemail Tool follows it; it is recorded here because a Squad campaign whose second member
  should leave the voicemail would not.
* **Legacy `/campaign` is served** as a translation edge over the canonical domain (§3).
