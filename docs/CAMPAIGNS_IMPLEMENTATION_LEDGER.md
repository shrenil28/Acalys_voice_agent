# Acalys Campaigns — implementation ledger and architecture contract

Status: **in progress.** Written before implementation, updated at each checkpoint.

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

The SDK HEAD at the time of writing was **exactly** the commit named in the task brief, so
there is no drift to reconcile and no newer behaviour to prefer.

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
| `0082_campaign_call_link.sql` | The `campaign_contacts.call_id` uniqueness and the Call-side reconciliation index |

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
| `workflowId` targets | Acalys has no Workflow execution domain. Faking one to satisfy a field would be worse than refusing. | Refused with a stable capability error |
| `campaign.job.continued` emission | Emission semantics are not publicly defined. | Type exists; never emitted |
| `campaign.unarchived` emission | No documented V2 unarchive operation exists. | Type exists; no endpoint invented |
| Dashboard exposes single-phone-number mode only | Matches the current product surface. `dialPlan` is fully supported by the backend and public API. | Backend complete, UI deliberately simple |
| CSV `name` column | The quickstart example shows `number,name` together; the field is documented as optional. | `number` required, `name` optional — the stricter-input, looser-acceptance reading |
| Real PSTN campaign execution | Carrier acceptance is externally blocked and deliberately out of scope. | Deferred — see §16 |

---

## 15. Test strategy

Race and crash guarantees are proven with database latches and advisory locks, never with
`sleep` timing. Mutation testing covers the highest-risk predicates: the org predicate, the
campaign and contact status predicates, the capacity guard, the contact→Call uniqueness
guard, the `latestAt` bound, the pre-dial fail-closed check, the cancellation lock, the
request-hash comparison, the variable size check, the CSV row ceiling and the SSRF
revalidation. Every one of those mutations must make a test fail.

Migration acceptance includes an upgrade from a **seeded, realistic existing database** —
org, Assistant, Squad, Phone Number, Calls, dispatcher rows, provider credentials, Files/KB
rows — not only an empty schema.

---

## 16. Acceptance framing

Campaign implementation completion and Campaign real-PSTN acceptance are **different gates**.
This slice reaches the first. The second stays blocked on the same external carrier
dependency that paused Phase 3B.5, and nothing here reopens it: no numbers are bought, no
accepted LiveKit SIP architecture is changed, no trunk or dispatch rule is deleted, and no
SIP attachment invariant is weakened. Tests use the deterministic transport seam that
already exists.

Final verdicts are recorded in §17 as each checkpoint completes, and "production ready" is
not written anywhere that only deterministic carrier transport has been exercised.

---

## 17. Checkpoint log

| # | Scope | Status |
| --- | --- | --- |
| Campaign 1 | Domain, schema, V2 API, contacts, CSV | in progress |
| Campaign 2 | Scheduler, DB-authoritative concurrency, pre-dial | not started |
| Campaign 3 | Exactly-once Campaign→Call, results, finalization | not started |
| Campaign 4 | Dashboard end-to-end, analytics, serverMessages | not started |
| Campaign 5 | Adversarial, crash, load, migration, real-stack acceptance | not started |
