# ACTION REGISTER — everything currently waiting on someone

Compiled when telephony was paused. Split by who can actually do it, because most of the
telephony backlog is not waiting on engineering.

## A. Needs YOU — external, paid, or dashboard-only

| # | Action | Unblocks | Cost |
| --- | --- | --- | --- |
| A1 | **Upgrade Twilio and buy a voice number.** Trials no longer include one. | Every carrier-facing gate: real webhook, carrier adapter, Twilio -> LiveKit SIP | ~$20 top-up; number ~$1.15/mo |
| A2 | **Or rent the LiveKit-managed US number** (Cloud -> Telephony -> Phone Numbers). | Real PSTN -> LiveKit -> runtime -> STT/LLM/TTS. Bypasses the Twilio adapter, so it does NOT close carrier acceptance. | Free on Build plan |
| A3 | **Verify `+919723611323` under Twilio Verified Caller IDs.** Trial rejects inbound from unverified numbers, and that list is empty. | Any Twilio inbound test | Free |
| A4 | **Send the LiveKit support ticket** for the `404 No trunk found`. Written and ready in this ledger; never sent. | The direct-SIP path, currently INCONCLUSIVE | Free |
| A5 | **Assign a rented number to a dispatch rule in the dashboard.** No SDK or CLI exposes a Phone Numbers API. | Any LiveKit-native PSTN test | Free |
| A6 | **Be present with a headset.** Audio and barge-in verdicts cannot be taken from logs. | `REAL TWO-WAY AUDIO`, `REAL BARGE-IN` | Free |
| A7 | **Decide: $5 OpenAI top-up?** The runtime currently points at a third-party OpenAI-compatible gateway on free models. | `DIRECT OPENAI PROVIDER`, currently NOT TESTED | $5 |

## B. Needs a DECISION from you before work starts

| # | Question | Why it blocks |
| --- | --- | --- |
| B1 | **3B.7 scope:** reconcile the `calls` table against carrier truth (status, duration, ended reason -- meaning carrier-driven Call state transitions that touch the 3B.3 state machine), or only normalize carrier failures into the owner taxonomy without touching Call lifecycle? | Changes the slice shape materially. The ledger phrase "Call status reconciliation" suggests the former. |
| B2 | **`OPENAI_BASE_URL`:** promote to its own PR, or leave parked? | Sits on `acceptance/3b5-real-livekit-sip` (`4a9a130`), approved but deliberately not on main. |
| B3 | **Carrier breadth priority:** Vonage, Telnyx, BYO-SIP. Only Twilio has an adapter. | A programme, not a slice. Needed for Vapi-level parity. |

## C. Needs a CODING SESSION — no external dependency

These can all be implemented now; only their *acceptance* is blocked.

| # | Work |
| --- | --- |
| C1 | **Campaigns** -- the agreed next slice |
| C2 | 3B.5 Outbound: `outboundPhoneCall` through the SIP transport |
| C3 | 3B.6 `transferCall` and DTMF send/receive |
| C4 | 3B.7 carrier status reconciliation (after B1) |
| C5 | Worker-fleet provisioning (inherited 3A.1) -- what makes private-project isolation self-service |
| C6 | LiveKit provider-side key validation (inherited 3A.1) |
| C7 | Binding GC for projects no organization uses |
| C8 | Deprovisioning a retired binding's remote trunk and rule |

## D. Housekeeping on this machine

| # | Item | Note |
| --- | --- | --- |
| D1 | **18 stale `acalys-test-postgres-*` containers** | Left by integration runs. `docker rm` them. |
| D2 | **API on :4100 and cloudflared still running** | The tunnel URL is stale for any future test; a *named* tunnel would survive restarts. |
| D3 | **Ten stale local branches** | `acceptance/3b5-real-livekit-sip` and `slice/3b4-livekit-sip-transport` are worth keeping; the rest look abandoned. |
| D4 | **`backend/.env` holds live third-party secrets** | Deepgram key, the apinex gateway key, LiveKit key/secret. Gitignored and verified clean, but real. |
| D5 | **`.env.example` incident** | Real LiveKit credentials were pasted into the tracked template once. Caught before commit, moved, template restored. Worth remembering: `.env.example` ships in the repo. |

## E. Process lessons worth keeping

| # | Lesson |
| --- | --- |
| E1 | **An externally mutating command succeeding is not evidence it worked.** `gh pr edit` returned 0 while silently failing on a GitHub GraphQL deprecation, leaving the PR body unchanged. Recorded in `docs/ORCHESTRATION.md`. |
| E2 | **Same class, second occurrence:** a docs commit landed on the wrong branch, so `git push origin main` was a silent no-op. Caught only by a failing branch delete. Verify the resulting state, not the exit code. |
| E3 | **`attachSipDispatch()` refusing arbitrary rooms is a correlation invariant**, not an inconvenience. It was tempting to weaken it to make acceptance easier. Do not. |

---

# PHASE 3B — PAUSED. EVERYTHING STILL OUTSTANDING, IN ONE PLACE

Telephony is set down here deliberately, not abandoned. Work resumes only on an explicit
instruction. The next implementation work is **Campaigns**, started in a fresh session.

## The one thing that unblocks most of this

> **A real, dialable phone number is required, and there isn't one.** Nothing below marked
> BLOCKED can move without it. Twilio now requires an account upgrade before a number can be
> bought (trial accounts get none), and the LiveKit-managed number was never rented.

Everything downstream of a number is therefore untested against reality: no PSTN call has ever
reached Acalys, no caller has ever heard an Assistant, and no carrier has ever sent us a webhook
we did not sign ourselves.

## What IS real today

| | |
| --- | --- |
| Inbound control plane | Code-complete, merged at `3ea9e31`, CI green |
| LiveKit trunk + dispatch rule | **Provisioned for real** on project `shrenil-i6loyiha`, verified field by field |
| Reconciliation | Real second-apply idempotency, real drift repair, real fail-closed recovery |
| Ringing path | Proven end to end with locally signed carrier events -- admission, binding freeze, UUID room, TwiML |
| `INBOUND_TELEPHONY_TRANSPORT` | `disabled` by default. Nothing answers a call unless an operator turns it on. |

## Outstanding — telephony slices

| Slice | State | Needs a number? |
| --- | --- | --- |
| **3B.5 Outbound** (`outboundPhoneCall` through the SIP transport) | **Not started.** The slice number was temporarily reused for provider acceptance; the outbound work itself does not exist. | Yes, to accept |
| **3B.6 Transfer + DTMF** (`transferCall`, DTMF send/receive) | **Not started.** | Yes, to accept |
| **3B.7 Carrier status reconciliation** | **Not started.** Branch was empty and has been deleted. Scope below. | Partly |

### 3B.7, in detail, since the branch is gone

What exists from 3B.3/3B.4: `InboundCallbackService.reconcile()` drives
`answer_requested -> answered | answer_failed`, and `expireUnsettled()` sweeps rows the carrier
never came back about.

What does NOT exist, and is the actual slice:

- **Post-answer carrier truth.** `reconcile()` is scoped to `answer_requested` only. A
  `completed`, `busy`, `no-answer` or `failed` arriving once a call is live is ignored, so the
  Call's status never reconciles against what the carrier says happened.
- **Carrier failure normalization** into `runtime-provider-failures.ts`'s owner taxonomy. Twilio
  error codes map to nothing today.
- **Duration and disposition truth** -- `CallDuration`, `SipResponseCode`, answered-by -- never
  reaches the Call record. This is the gap that costs money to get wrong.

An open scoping question, recorded rather than guessed: does 3B.7 reconcile the `calls` table
itself (status, duration, ended reason -- which means carrier-driven Call state transitions,
touching the 3B.3 state machine), or only normalize carrier failures without touching Call
lifecycle? The ledger phrase "Call status reconciliation" suggests the former.

## Outstanding — provider acceptance

| Gate | State |
| --- | --- |
| Real Twilio webhook -> Acalys | **BLOCKED — no number.** Twilio requires an upgrade to buy one. |
| Twilio number provisioning via the carrier adapter | **BLOCKED — no number.** Code is written and untested against Twilio. |
| Twilio -> LiveKit SIP INVITE | **BLOCKED — no number.** |
| Real PSTN -> STT/LLM/TTS -> two-way audio -> barge-in | **DEFERRED.** Needs a number and a person with a headset. |
| Direct softphone -> third-party trunk | **INCONCLUSIVE.** LiveKit Cloud returns `404 No trunk found`; a control trunk with `numbers=[E.164]` fails identically, so it is not an Acalys defect. Support reproduction written and unsent. |
| Direct OpenAI provider | **NOT TESTED.** A third-party OpenAI-compatible gateway stood in. Needs its own acceptance row. |

## Outstanding — inherited and structural

| Gate | Why it matters |
| --- | --- |
| Worker-fleet provisioning (3A.1) | Serving a customer's own LiveKit project still needs an operator to run a worker. This is what makes private-project isolation self-service instead of a support ticket. |
| LiveKit provider-side key validation (3A.1) | Only serveability is checked; the credential is never proven against LiveKit. |
| Carrier breadth | Only Twilio has an adapter. Vonage and Telnyx are registry entries with no implementation, and BYO-SIP does not exist. Vapi-level breadth is a separate programme. |
| Binding GC | A binding for a project no organization uses is never collected. |
| Retired-binding deprovisioning | Its remote trunk and rule are left behind; deleting them needs the credential that became unusable. |
| Upstream LiveKit request | Auth-based wildcard inbound-trunk disambiguation. Tracked, non-blocking. |
| `OPENAI_BASE_URL` | Approved and committed on `acceptance/3b5-real-livekit-sip` (`4a9a130`), deliberately not on main. Needs its own reviewed PR. |

## Live resources left in place

Do not delete these; the reconciler would simply recreate them, and they are the evidence behind
3B.5A acceptance.

```
binding        lksip_01m25de03w8zjtgrbwf3xkfkb0
trunk          ST_NqyNn8gfNMiv
dispatch rule  SDR_wWXzq3yfNGTW
project        wss://shrenil-i6loyiha.livekit.cloud
SIP endpoint   shrenil-i6loyiha.sip.livekit.cloud
```

## Two invariants discovered under real conditions -- keep them

- **`attachSipDispatch()` refuses arbitrary rooms.** A PSTN acceptance call must be injected into
  a room Acalys froze. That refusal is what makes "this agent belongs to this Call" true rather
  than assumed. It was tempting to weaken it for test convenience; it must not be.
- **No SDK or CLI exposes a LiveKit Phone Numbers API.** Assigning a rented number to a dispatch
  rule is a dashboard step, so any future acceptance runbook has a manual link in it.

---

# PHASE 3B.5 — FROZEN: PARTIALLY ACCEPTED / RESOURCE-BLOCKED

Provider acceptance is **frozen** pending external resources. Do not resume without an explicit
instruction that they are ready.

```
REAL LIVEKIT CONTROL PLANE             PASS
REAL TRUNK/RULE PROVISIONING           PASS
REAL PROVIDER READBACK                 PASS
SECOND APPLY IDEMPOTENCY               PASS
REAL DRIFT REPAIR                      PASS
DB CONVERGENCE                         PASS
SECRET-GENERATION CONVERGENCE          PASS

LOCAL SIGNED CARRIER REPLAY            PASS
ADMISSION BINDING FREEZE               PASS
UUID ROOM                              PASS
CALLSID IDEMPOTENCY                    PASS
TWIML SIP GENERATION                   PASS

REAL SIP MEDIA                         INCONCLUSIVE / DEFERRED
REAL PSTN CARRIER PATH                 BLOCKED
REAL TWILIO WEBHOOK                    BLOCKED — NO USABLE NUMBER
REAL PSTN -> STT/LLM/TTS               DEFERRED
```

## What is genuinely proven

Against the real LiveKit project `shrenil-i6loyiha`: Acalys created the inbound trunk and the
trunk-scoped callee dispatch rule, every field read back correctly through the LiveKit API, a
second apply produced no duplicates and no secret rotation, and a deliberate provider-side drift
(`randomize` flipped to true) was detected and repaired -- the rule replaced, the trunk kept, no
orphans. A transient network failure mid-run also proved the fail-closed path unplanned: the
binding went `failed` rather than falsely `ready`, then recovered by ADOPTING the same objects.

Long-lived objects, preserved and not to be recreated:

| | |
| --- | --- |
| binding | `lksip_01m25de03w8zjtgrbwf3xkfkb0` |
| trunk | `ST_NqyNn8gfNMiv` |
| dispatch rule | `SDR_wWXzq3yfNGTW` |

## The 404 is NOT an Acalys defect

A direct softphone INVITE to `sip:<UUID>@shrenil-i6loyiha.sip.livekit.cloud;transport=tcp`
returned `100 Processing` then `404 No trunk found`, before any digest challenge. Three findings
settle its classification:

- The same call **matches** under `livekit/protocol v1.51.0`: `MatchTrunk -> ST_NqyNn8gfNMiv`.
- A malformed duplicate `;transport=tcp;transport=tcp` from the test harness was ruled out; a
  clean single-parameter URI fails identically.
- **A disposable control trunk with `numbers=["+15551234567"]` and a `direct` rule, dialled at
  exactly that E.164 from the same source, also returns `404 No trunk found`.**

That control is decisive: a textbook per-number trunk fails the same way, so this is not a
destination-format restriction, not the wildcard pattern, and not the UUID. It points at LiveKit
Cloud ingress/project routing or direct SIP-UA acceptance. **Do not redesign Phase 3B.4 on the
strength of it.** A support reproduction is written up and ready to send.

## What blocks resumption

| Resource | State |
| --- | --- |
| Twilio phone number | Account owns none; Twilio now requires an upgrade to buy one |
| LiveKit-managed number | Rental not completed |
| Direct SIP media path | Inconclusive pending LiveKit's answer on the 404 |
| Direct OpenAI provider | Not tested; a third-party OpenAI-compatible gateway stands in |

Two constraints discovered during the run and worth keeping:

- **`attachSipDispatch()` refuses arbitrary rooms**, so a PSTN acceptance call must be injected
  into a room Acalys froze. That refusal is the correlation invariant that makes "this agent
  belongs to this Call" true rather than assumed, and must not be weakened for test convenience.
- **Neither `livekit-server-sdk` nor `lk` exposes a Phone Numbers API**, so assigning a rented
  LiveKit number to a dispatch rule is a dashboard step.

---

# PHASE 3B.4 — ACCEPTED, CODE-COMPLETE, NOT YET PROVIDER-ACCEPTED

**Canonical Phase 3B.4 code-level SIP baseline: `3ea9e3112e8359ba012c72e13ce36587b011df04`**
(squash merge of PR #36 into `main`, 10 September 2026). Its tree is identical to the reviewed
head `ea445eb15971282571d96d269e8710870114bcef`, on which canonical GitHub Actions CI run
`34429940820` was green across all six jobs: `repository-hygiene`, `frontend`, `backend`,
`playwright-e2e`, `production-boot-gateway-smoke`, `containers`.

Counts at acceptance: **1185 unit · 1117 integration · 103 contract · 349 frontend behavior**,
plus both builds, native ESM import of every entrypoint, and API + all three workers booted from
`dist`. Migrations `0074`-`0077`.

## The distinction this banner exists to hold

> **Inbound PSTN/SIP is code-complete and production-safe-by-default. It is NOT provider-accepted.**

Every layer is proven against a fake provider and a real PostgreSQL. What has never happened is
a real call: LiveKit accepting the trunk and rule Acalys asks for, a real Twilio INVITE landing
in the expected room, and a caller hearing an Assistant. Until that succeeds under the failure
and retry cases below, inbound telephony is not production-ready, and nothing in this repository
should describe it as such.

`INBOUND_TELEPHONY_TRANSPORT` remains `disabled` by default. Merging this baseline changes
nothing on a live deployment until an operator sets it.

## What is settled and must not be relitigated without new provider evidence

- **The LiveKit project is the SIP infrastructure isolation boundary.** Trunk selection happens
  before authentication, so credentials cannot disambiguate two wildcard trunks in one project.
  Proven by executing `livekit/protocol v1.51.0`; see the constraint section below.
- Organizations sharing a project share its trunk and SIP credential. A private boundary comes
  from bringing a private LiveKit project.
- Rotation is fenced on genuinely live execution, read from the runtime session -- never from a
  terminal `active` admission state.

## Carried forward

| Gate | State |
| --- | --- |
| **Real provider acceptance (3B.PA)** | **Deferred to the end of Phase 3B**, at the customer's direction, to be run once during final testing. Scope recorded below. See the risk note there. |
| Worker-fleet provisioning | Inherited from 3A.1. It is what makes private-project isolation self-service rather than a support ticket. |
| LiveKit provider-side key validation | Inherited from 3A.1. Still unverified; only serveability is checked. |
| Collecting a binding for a project no organization uses | Bindings are keyed by server; an idle one costs a row and a reconciliation pass. |
| Deprovisioning a retired binding's remote objects | Needs the credential that made retirement necessary. |
| Upstream: auth-based wildcard trunk disambiguation | Tracked, non-blocking. |

---

# PHASE 3B.PA — REAL PROVIDER TELEPHONY ACCEPTANCE (DEFERRED)

**Not a numbered slice, and deliberately not `3B.5` -- that number is Outbound, below.** An
earlier revision of this document used `3B.5` for both; the collision is recorded rather than
quietly renamed, because two things sharing a slice number is exactly how a branch gets cut
against the wrong scope.

**Deferred to the end of Phase 3B at the customer's direction**, to be run once during final
testing rather than immediately after 3B.4.

## The risk that deferral accepts

Every telephony slice from here until this gate runs is built and proven against a FAKE
provider. 3B.4's fake caught real design errors -- the trunk-per-number refutation, the
duplicate-trunk conflict, the lost-response retry -- but it cannot catch what LiveKit and Twilio
actually do on the wire.

So each further slice adds unverified provider surface on top of unverified provider surface,
and the first real call will be diagnosing several integrations at once instead of one. That is
a real cost and it is being taken knowingly. The mitigation is to keep every provider
interaction behind a port with a fake, exactly as `LiveKitSipAdminPort` and
`CarrierNumberAdminPort` already are, so that when this gate finally runs the failures land in
adapters rather than in domain logic.

Narrow but deep when it runs. It adds no fake-provider telephony features; it proves the
existing ones against real Twilio and real LiveKit, or finds out where they are wrong.

The chain that has to work end to end:

```
real Twilio number
  -> real signed inbound webhook
  -> Acalys admission
  -> frozen SIP binding + UUID room
  -> real TwiML <Dial><Sip>
  -> real LiveKit wildcard trunk
  -> real trunk-scoped callee dispatch rule
  -> the EXPECTED UUID room
  -> real SIP participant
  -> exactly one runtime worker
  -> real STT -> real LLM -> real TTS
  -> caller hears the Assistant
  -> two-way conversation
  -> interruption / barge-in
  -> hangup
  -> signed Twilio callback
  -> runtime/session termination
  -> usage, artifacts, reconciliation, cleanup
```

A hard acceptance gate, not a smoke call. Minimum scenarios:

| # | Scenario | What it would catch |
| --- | --- | --- |
| 1 | Normal inbound call | The chain above, at all |
| 2 | Concurrent callers to one number | The room-per-call design under real load |
| 3 | Duplicate / retried voice webhook | **Two SIP legs or two agents** -- the sharpest one. Acalys-side idempotency is proven; whether a carrier retry produces a second INVITE is not. |
| 4 | Caller hangup during provisioning | `caller_abandoned` versus `provisioning_failed` on real timing |
| 5 | Carrier hangup after `active` | Session termination and artifact finalisation |
| 6 | Invalid SIP credential | That LiveKit actually rejects, and how Acalys observes it |
| 7 | Temporarily missing LiveKit trunk / rule | Reconciliation adopting rather than duplicating |
| 8 | Runtime-worker failure and restart | Fencing and recovery against a live dialog |
| 9 | BYO-LiveKit project | Private trunk, credential and dispatch rule end to end |

Scenario 3 is the one to design for first. Everything upstream of the carrier is idempotent by
construction here; what no test in this repository can currently establish is what Twilio does
on the wire when it retries a voice webhook that already produced a `<Dial><Sip>`.

---

# PHASE 3B.4 P0 — THE ROTATION FENCE, CORRECTED TWICE

Found in the second review of PR #36. The fence built for the first round was right in intent
and wrong in two mechanisms.

## 1. Rotation and admission were not serialized

`rotateSecret` counted live calls and then wrote, with no lock shared with admission. Classic
write skew:

```
T1 rotation:  count = 0
T2 inbound:   reads the binding as READY at generation N
T1:           persists N+1, stands the binding down, changes LiveKit to N+1
T2:           admits and is answered with generation N
```

The carrier receives credential N moments before LiveKit stops accepting it, and the caller
never connects. Nothing reports a failure.

Both sides now take the binding's row lock, and the locks conflict:

| | lock | then |
| --- | --- | --- |
| admission | `FOR SHARE`, inside the transaction that commits `admitted` | revalidates every readiness condition under it |
| rotation | `FOR UPDATE`, before counting anything | counts live calls, then writes |

Shared on the admission side deliberately: concurrent admissions are not in conflict with each
other and must not queue behind each other on a busy number. Only the two orderings are
possible, and both are safe — admission first commits a live call that rotation then counts and
defers on; rotation first stands the binding down, and admission's revalidation refuses rather
than admitting against a generation about to be replaced.

**The controller's readiness read is a precheck, not authority.** It keeps an unservable
deployment from writing anything; correctness lives in the transaction that commits `admitted`.

### The claim had to move with it

Binding revalidation is a new way for admission to fail *after* the `admitting` claim existed —
and the claim used to commit on its own. Any such failure left a row nothing would ever move,
and every later retry of that CallSid replayed it as `admission_unavailable`: a transient
problem became a permanently unanswerable call.

The claim is now inside the same transaction as the decision, so a rollback removes it. Two
concurrent deliveries still cannot both admit — the unique index makes the loser wait for the
winner to commit and then read what it wrote, which is a better answer than the `admitting`
replay it used to get.

## 2. `active` is terminal, so it could not be the liveness test

The admission state machine has no outgoing edge from `active`. That table records the admission
and its bridge outcome; the Call and its runtime session own execution lifetime. So

```sql
state IN ('admitted','answer_requested','answered','provisioning','active')
```

did not mean "a call is running". It meant **"any call that ever reached active"** — and one
successful production call would have deferred rotation on that project forever.

Liveness now comes from the canonical runtime source:

```
block rotation when an admission on this binding is
    admitted | answer_requested | answered | provisioning
  OR
    active AND its runtime session is state IN (provisioning, ready, active)
             AND ended_at IS NULL
```

A session that has ended or failed leaves a historical `active` admission that no longer holds a
credential hostage. Proven with ninety-nine ended admissions plus one genuinely live session:
ninety-nine count as none, one counts as one.

**The conservative policy is unchanged.** `active` with a live session is still protected,
because a SIP dialog can be re-challenged on an in-dialog request and there is no provider
evidence here that LiveKit never does. The correction is to fence on live execution rather than
on historical admission outcome. It was not weakened; it was made to mean what it said.

---

# PHASE 3B.4 P0 — TWO CRASH WINDOWS CLOSED

Found in review of PR #36, before merge. Both ended the same way: a call carried by
configuration it was never admitted against, with nothing on either side reporting a failure.

## P0-1 — the binding was frozen one transaction too late

The room and its binding were committed when the ANSWER was produced. A process that died
between admitting the call and answering it left an `admitted` row with no runtime session, and
the carrier's retry then resolved the organization's CURRENT project:

```
readiness passes on P1  ->  Call admitted  ->  CRASH
  ->  organization moves to P2  ->  carrier retries
  ->  no session exists  ->  the P1-era Call is carried through P2
```

The existing project-change test could not catch it, because its first webhook already froze a
session before the project changed. The new test reproduces the window literally: it calls
`handle()` and deliberately does not call `prepareAnswer()`.

**`sip_binding_id` now commits in the same transaction as `admitted`** (migration `0077`), is
refused as NULL for any state past `admitting`, and is immutable once written. The room token is
still minted at answer time -- it is per-call and derived from nothing -- but WHICH project and
trunk carry the call is part of the admission decision, exactly like the Assistant version and
the provider accounts frozen beside it.

The controller now distinguishes the two cases explicitly, because they are answered from
different truths:

| | consults |
| --- | --- |
| a call not yet admitted | the organization's CURRENT project |
| a retry of an admitted call | the binding its admission FROZE |

Asking current readiness for a retry would strand a call that was admitted perfectly well
against a project the organization has since left.

## P0-2 — a rotated SIP secret had two truths and recorded one

`secret_generation` said what Acalys wants LiveKit to hold. Nothing said what LiveKit actually
holds, and LiveKit does not return an inbound trunk's password, so no readback can establish it.
A binding therefore became answerable with generation N+1 the instant the local ciphertext
changed, while the trunk still expected N -- every answering document emitted in that window
carried a credential the provider would reject.

The previous rotation test wrote the ciphertext directly and asserted the replay returned it.
That proved the opposite of production safety, and it has been deleted.

**`remote_secret_generation` is explicit write evidence.** It advances only after
`UpdateSIPInboundTrunk` has successfully applied that exact secret. Readiness requires
`remote_secret_generation = secret_generation`, enforced by the same CHECK that already refuses
`ready` without matching observations -- so "no call receives generation N+1 while LiveKit still
expects N" is structural rather than remembered.

The new secret is persisted BEFORE it is applied, which is what makes a lost response safe: the
retry sends the SAME secret rather than generating another, because the one to apply is already
durable. Generating a second would leave LiveKit holding a secret nothing recorded.

Rotation is fenced. One wildcard trunk means one credential, and an answering document already
emitted carries it, so rotation is deferred while this binding has any call in `admitted`,
`answer_requested`, `answered`, `provisioning` or `active`. **`active` is drained too**: a SIP
dialog can be re-challenged on an in-dialog request, and there is no provider evidence here that
LiveKit never does. Until there is, the conservative answer is the production-safe one.

## Frozen-binding usability is a different question from eligibility

`frozenBinding()` returned any binding whose remote ids were still recorded. That let a call be
answered into a trunk observed to be broken -- and because the controller's readiness gate had
passed against whatever project the organization had moved to since, nothing upstream noticed.

Now split, and named for the question each answers:

| | requires |
| --- | --- |
| `eligibleBindingForNewCall(orgId)` | the organization's current project, health, and `retired_at IS NULL` |
| `usableForFrozenCall(bindingId)` | health alone -- the account still resolves, the credential decrypts, and `status = 'ready'` |

Retirement is no longer conflated with health. It answers "may a NEW call choose this", so it no
longer overwrites `status` -- doing so destroyed the only record of whether the binding could
still carry the calls that had already frozen it, which is the entire reason retirement is not a
delete. A call whose frozen project is broken is deferred with 503, never answered through the
organization's newer healthy one.

---

# PHASE 3B.4B — THE SIP CALL TRANSPORT

**In progress on `slice/3b4-livekit-sip-transport`, on top of 3B.4A.**

3B.4A made the trunk, the dispatch rule and the carrier's webhook record durable local truth.
This half carries one call over them: an admitted Call gets a room, the carrier is told to dial
it, and the states after `answered` are driven by evidence rather than left unreachable.

## One value carries the whole design

Acalys generates an opaque room token, commits it to the Call **before** the carrier is
answered, and puts it in the SIP destination username. LiveKit's long-lived `callee` dispatch
rule names the room after that username verbatim (`EvaluateDispatchRule`: `room = to`, with no
prefix and no randomisation). So the room the caller lands in is the room Acalys chose — not one
LiveKit invented after the call arrived and that nothing on our side could have predicted.

A UUID, and nothing derived. Room names reach LiveKit's logs, traces and dashboards, so a name
built from the caller's number, the Assistant, or an Acalys id would put identity there on every
call. Migration `0075` turns that into a database fact rather than a convention: a SIP-carried
session's `provider_room_name` must match a UUID pattern, which a phone number, an email address
and an Acalys id all fail.

## `freeze` then `buildAnswer`, and the split is the point

`freezeTx` writes durable truth inside the ingress's own transaction — the room, the binding,
the frozen project — and the admission's move to `answer_requested` commits with it. They are
one fact: a room frozen for a call never marked as answering is a room nothing will join, and an
admission marked as answering with no room is a caller told to connect to nowhere.

`buildAnswer` is pure. Nothing on this path calls a provider administration API, because a caller
is waiting.

Idempotency is structural: `runtime_sessions_call_uidx` permits one session per Call, so a
carrier retry physically cannot mint a second room token. Two tokens for one ringing phone would
put the caller in one room and the worker in another, with no error on either side.

## Three web-Call invariants re-stated rather than removed

`runtime_sessions` was built for web Calls, and migration `0075` had to widen three of its rules.
Each became a `CASE` on `sip_binding_id`, so both shapes stay constrained and neither can borrow
the other's:

| Invariant | Web | SIP |
| --- | --- | --- |
| room identity | `provider_room_name = id` | a UUID room token |
| `provisioning` | must hold a provisioning lease | must hold none — LiveKit's dispatch rule does the work, and a lease nobody holds would make an unowned row look owned to the recovery path |
| parent Call | must be a `webCall` | must be an `inboundPhoneCall` |

`sip_binding_id` is immutable, so a call that has been answered cannot be moved to another
trunk — not another tenant's, and not its own organization's new project either.

## Readiness gates the media path, not the carrier's record

`isReady()` consults the SIP binding and deliberately **not** the carrier's provisioning state.
A signed webhook arriving for a number is evidence that the carrier is delivering here; refusing
it because our own record says otherwise would refuse a call on the strength of a belief the
call itself disproves. Our observation is the stale thing in that moment, not the caller.

"Readiness requires both halves" still holds where it belongs: `TelephonyProvisioningService`
reports a NUMBER ready only when the carrier record and the binding are both converged, and that
is what the customer sees.

## The states after `answered`, and what proves each

| Transition | Evidence |
| --- | --- |
| `answered` | the carrier's own status callback. Unchanged from 3B.3. |
| `answered → provisioning` | a runtime worker holding a job for the room this Call froze, bound to it by `attachSipDispatch` in the same transaction that moves the session to `ready` |
| `provisioning → active` | the worker, from **inside** the room: the room name matches what the Call froze, and the participant that joined is a SIP participant |
| `answered`/`provisioning` → `provisioning_failed` | the worker ended without carrying the call, or the sweep found the row overdue |
| `answered`/`provisioning` → `caller_abandoned` | the session ended with `participant_left` |

`active` means **both** halves, not either. A room existing proves nothing — LiveKit creates one
the moment a SIP participant arrives, with or without an agent, and an agent can be dispatched
into a room no caller ever reached. Either alone is a caller listening to silence.

Migration `0076` adds the two edges a real bridge needs and 0072 did not: `answered →
provisioning_failed` (without it, a call the carrier connected and nothing carried is stuck at
`answered` forever, which reads identically to one still being brought up) and
`answered`/`provisioning` → `caller_abandoned` (a person hanging up is not a defect, and it is
exactly the population an operator excludes when asking how often the bridge breaks).

## Agent dispatch has exactly one owner

The SIP dispatch rule's `roomConfig.agents` brings the fixed Acalys runtime worker into the
room; `RuntimeProvisioningService` is untouched and still refuses anything that is not a
`webCall`. The worker identifies its session by the room name rather than by job metadata,
because a long-lived dispatch rule's metadata is the same string for every call on its trunk and
cannot name one. The room name is a better identity anyway: Acalys chose it, committed it before
answering, and it is unique by database constraint.

## What 3B.4B leaves open

| Gate | Why |
| --- | --- |
| A real LiveKit/Twilio end-to-end run | Every layer is proven against a fake provider and a real database. The provider-facing halves — that LiveKit accepts the trunk and rule Acalys asks for, and that a real INVITE lands in the expected room — need credentials this environment does not have. |
| Outbound (`3B.5`), transfer and DTMF (`3B.6`) | Unchanged in scope. The SIP binding and room-token model are what they will build on. |
| Automatic private-project isolation | A customer wanting a private trunk and credential gets one by bringing their own LiveKit project, but serving it still needs an operator-provisioned worker fleet. Closing the inherited 3A.1 worker-fleet gate is what makes that boundary self-service rather than a support ticket. |

---

# PHASE 3B.4A — THE SIP CONTROL PLANE

**In progress on `slice/3b4-livekit-sip-transport`, from baseline
`b2f15160e6d34eb6eade98da790eca667720193c`.**

3B.4 was split in two at the customer's direction. **3B.4A** owns the long-lived configuration
an inbound call depends on and never touches while ringing: a LiveKit inbound trunk, a dispatch
rule scoped to it, the SIP credential the carrier authenticates with, and the carrier's own
webhook record. **3B.4B** owns the per-call transport — room token, `SipAnswerPlan`, the
answering document, and driving `answered → provisioning → active`.

## ACCEPTED CONSTRAINT: LiveKit selects a trunk before it authenticates one

The slice was specified with **one inbound trunk per Acalys Phone Number**, each with its own
SIP credential, so every number would have an independent lifecycle, credential, revocation
boundary and blast radius. It was then re-specified with `numbers = []` plus distinct
`authUsername`/`authPassword` per number, on the reading that LiveKit permits an empty number
list when access is restricted by credentials.

**Neither is implementable, and this was proven by execution rather than by reading.** Run
against `github.com/livekit/protocol v1.51.0` — LiveKit's own published library, the same code
its server calls:

```
CASE 1  two inbound trunks, numbers=[], distinct authUsername/authPassword
  ValidateTrunks (what create enforces)   ERROR: twirp error invalid_argument:
      Conflicting inbound SIP Trunks: "ST_B" and "ST_A", using the same number(s) <any>
      without AllowedNumbers set
  MatchTrunk on a UUID To-user            ERROR: twirp error failed_precondition:
      Multiple default SIP Trunks matched for "8ad6d53b-1111-4222-8333-444455556666"

CASE 2  a single inbound trunk, numbers=[], auth set
  ValidateTrunks                          ok
  MatchTrunk on a UUID To-user            matched ST_A

CASE 3  two inbound trunks, numbers=[<E.164>], distinct auth
  ValidateTrunks                          ok
  MatchTrunk on the dialled E.164         matched ST_D
  MatchTrunk on a UUID To-user            <nil>   (no trunk matches)

CASE 4  two wildcard trunks with IDENTICAL auth (is auth consulted?)
  ValidateTrunks                          ERROR: ...the same error, verbatim
```

**CASE 4 is what settles it.** Identical credentials produce the same conflict as distinct
credentials, so `authUsername`/`authPassword` play no part in either the conflict check or
selection. `InboundTrunkAuthPrompt(trunk)` takes an already-selected trunk: LiveKit challenges
for credentials *after* choosing one, and therefore cannot use them to choose.

It is enforced by the server, not only the library — `livekit/livekit`, `pkg/service/sip.go`:

```go
func (s *SIPService) CreateSIPInboundTrunk(...) {
    // Validate all trunks including the new one first.
    it, err := ListSIPInboundTrunk(ctx, s.store, ...)
    if err = sip.ValidateTrunksIter(it); err != nil { return nil, err }
```

So the **second** Acalys Phone Number in a project would fail `CreateSIPInboundTrunk` outright.

### Why per-number trunks cannot be rescued by moving the token elsewhere

Every composite `To`-user that might carry both a number and a per-call token was tested:

```
per-number trunk numbers=["+14155551001"] — which To-user values select it?
  "+14155551001"                            matched ST_C
  "14155551001"                             matched ST_C
  "+14155551001-8ad6d53b1111422283334444"   NO TRUNK
  "+14155551001;acalys=8ad6d53b"            NO TRUNK
  "8ad6d53b-1111-4222-8333-444455556666"    NO TRUNK
```

Only the bare E.164 selects a per-number trunk, and a `callee` rule then names the room after it
verbatim. That forces one of two broken rooms:

- `randomize = false` → **every concurrent caller to that number lands in one room**, meeting
  each other and a single Assistant;
- `randomize = true` → `<E164>_<guid>`, which Acalys cannot know before answering (so the room
  cannot be frozen, and replay/recovery cannot target it) and which carries the number.

Both are unacceptable, and the second breaks retry idempotency at the media layer: a carrier
retry would produce a different room, putting the caller and the worker in separate ones.

## Accepted architecture and isolation semantics

One wildcard inbound SIP ingress binding per LiveKit project:

```
LiveKit project P1
  → one wildcard inbound SIP trunk        (numbers = [])
  → one SIP credential
  → allowedAddresses restricted to carrier egress where supported
  → one long-lived callee dispatch rule   (roomPrefix = "", randomize = false)
  → sip:<UUID_ROOM_TOKEN>@P1-SIP-ENDPOINT
  → room = UUID_ROOM_TOKEN
```

Stated honestly, without softening:

| | SIP ingress / trunk credential |
| --- | --- |
| same LiveKit project | **shared** |
| different LiveKit project | independent |

**The LiveKit project is the SIP infrastructure isolation boundary.** Acalys does not claim
per-number SIP credential isolation inside one project, and nothing in this codebase should be
written as though it did.

For the platform-managed project, several ordinary tenants share the underlying SIP ingress.
That is acceptable managed multi-tenant infrastructure *provided* tenant authorization is
enforced above it and the shared secret stays internal — which is what
`tests/integration/livekit-sip-transport.e2e.spec.ts` ("two tenants sharing one LiveKit
project") exists to prove, between two real tenants whose calls genuinely travel one trunk.

A customer needing a hard media-infrastructure boundary gets one by bringing their own LiveKit
project: private trunk, private credential, private dispatch rule, private worker fleet. Phase
3A.1 already supports selecting and freeze-routing it. **The open worker-fleet provisioning gate
is therefore what stands between that boundary being automatic and being operator-managed**, and
it is the gate that matters most for this story.

Every other tenant boundary is unchanged and separately asserted: carrier webhook
authentication, organization ownership, Phone Number ownership, Call ownership, provider-account
resolution, frozen runtime resolution, UUID room identity, usage and quota attribution, audit,
and secret isolation. The project SIP secret reaches exactly one place — the answering document
handed to the carrier — and never an API response, frontend state, Call row, log line, audit or
outbox record, or error body.

## The key is the SERVER, not the credential — and the room-adapter key is still the credential

The live-binding unique index is on `project_server_url` alone. A LiveKit project has one trunk
namespace and may have several API keys, so two organizations holding different credentials for
one server are two accounts against one namespace; giving each its own binding would put two
wildcard trunks in one project.

This is the mirror image of the Round 5b defect and both facts are true at once. There, the
**address was too coarse** to identify a signing account, so `LiveKitRoomAdapterFactory` keys on
`source · credentialId · secretVersion · url`. Here, the **credential is too fine** to identify
a trunk namespace. Two different questions, two legitimately different keys.

The consequence is recorded rather than hidden: organizations sharing a project share its trunk
and its SIP credential. The way to get a private one is to bring a private project.

## Correction: Twilio does NOT retry a 5xx by default

The 3B foundation baseline carried a gate reading *"Twilio retry policy — not provisioned on the
number. The 503 path assumes a policy an operator must set; Twilio's default is not 'retry every
5xx'."* That was **right**, and it matters more than it looked.

Twilio's HTTP connection overrides default to `rp=ct` — retry on TCP connect failure only, with
`rc=1`, `ct=5000`, `rt=15000`. So an honest 503 from the readiness boundary PR #35 built is not
retried at all by default: a transient outage silently **drops** calls instead of deferring them,
which is the opposite of what the 503 was for. Acalys now provisions
`#rp=5xx,ct,rt&rc=2&ct=5000&rt=15000` onto both webhook URLs, which closes that gate.

Sent as a URL **fragment**, which is safe: Twilio excludes the fragment from the signature
computation (*"these URL fragments do not make it into the signature computation and should be
left out on your side as well"*), and `CarrierWebhookService` builds the URL it verifies from
`TELEPHONY_PUBLIC_BASE_URL` plus the route path, with no fragment either. Pinned by test.

## The two overrides that make a correct webhook URL do nothing

Twilio ignores every voice URL on a number while `voice_application_sid` **or** `trunk_sid` is
set. A number configured by Acalys would then read back with a perfectly correct voice URL and
still never call it — an imported number is exactly where a leftover application or trunk
assignment lives. Both are therefore part of the desired state as fields Acalys wants **empty**,
and the mismatch codes are named for the consequence (`voice_application_overrides_url`) rather
than for the field.

## Readiness is a conjunction, and both halves are observed

`livekit_sip_bindings.status = 'ready'` is refused by a CHECK constraint unless both remote ids
exist **and** `observed_revision = desired_revision`. `phone_numbers` carries the same rule for
the carrier half. Neither is a label a service may set because a provider call returned 200:
every apply pass ends by reading the object back, and a binding that cannot be repaired is
`degraded`, never `ready`.

`isReady()` is therefore answerable from one local row, which is what keeps SIP administration
off the ringing path structurally rather than by convention.

## What 3B.4A closes

| Carried gate | State |
| --- | --- |
| Twilio retry policy | **closed.** Provisioned and verified as connection overrides on both webhook URLs. |
| `expireUnsettled` scheduled | **closed.** Runs on the telephony worker's tick, claimed by a state-scoped update so ten replicas do it once. Proven by driving the worker, not the method. |

## What 3B.4A leaves open, deliberately

| Gate | Why |
| --- | --- |
| Real SIP bridge | 3B.4B. `INBOUND_TELEPHONY_TRANSPORT` still defaults to `disabled`, and `livekit-sip` still resolves to the unavailable transport — nothing on the ringing path changed in this slice. |
| `answered → provisioning → active` | 3B.4B. Needs the bridge and the room token. |
| Collecting a binding for a project no organization uses | Bindings are keyed by server, so a binding an organization moves away from may still carry another organization's calls. Answering "can any call still require this" needs a scan this slice does not own; an idle binding costs one row and one reconciliation pass. |
| Upstream: auth-based wildcard trunk disambiguation | **Tracked, not blocking.** The behaviour Acalys wants is: within one project, several `numbers = []` inbound trunks with different inbound auth credentials, selected by auth identity. LiveKit does not do this today (CASE 1/CASE 4 above). If it ever does, revisit whether per-number or per-tenant trunks inside one project buy worthwhile isolation *without* giving up deterministic UUID rooms. 3B.4 does not wait for it. |
| Deprovisioning a retired binding's remote objects | A binding retired because its administering credential became unusable leaves its trunk and rule behind in LiveKit — deleting them needs the credential that is gone. `delete_pending` records the intent; nothing acts on it. The orphan is inert: the project has a new live binding with its own trunk, and the retired row is never applied again. |
| Re-pointing a shared binding when its administering credential is revoked | Self-heals only when some organization still resolves that project: `ensureForOrganization` retires the unusable binding and provisions a fresh one. If nobody does, the binding goes `failed`, `isReady()` is false, and calls get 503 — fail-closed and visible, but not self-repairing. |
| LiveKit provider-side key validation | Inherited from 3A.1. Still unverified; only serveability is checked. |
| Worker-fleet provisioning | Inherited from 3A.1. |

## A method note, again

The trunk-per-number requirement would have compiled, passed a fake, and failed against the
first real project with a second phone number on it. What caught it was reading
`livekit/protocol/sip/sip.go` — the matcher itself — rather than the prose documentation, which
does not state the precedence rules at all. The same read confirmed the `callee` room-name
derivation the whole token design rests on. **When a design depends on a provider's selection
or matching behaviour, read the selection code.**

---

# PHASE 3B — TELEPHONY FOUNDATION ACCEPTED

**Canonical telephony-foundation baseline: `b2f15160e6d34eb6eade98da790eca667720193c`**
(merge of PR #35 into `main`, 9 September 2026). Canonical GitHub Actions CI was green on the
exact pre-merge head `45e9a6c94d3c35401e970072aaec5bc65f2ba384`: `repository-hygiene`,
`frontend`, `backend`, `playwright-e2e`, `production-boot-gateway-smoke`, `containers`.

Counts at acceptance: **1058 integration · 1133 unit · 103 contract**, plus `build` and a native
ESM import of `dist/app.module.js`.

## What is safe about this baseline

An inbound call can be authenticated, admitted and refused, and a carrier can settle whether it
answered. What CANNOT happen is a call being answered by a deployment that has no way to carry
it: `INBOUND_TELEPHONY_TRANSPORT` defaults to `disabled`, the readiness check runs after the
carrier signature verifies, and an unavailable transport's `buildAnswer` throws rather than
returning an inert document. Pointing a live carrier number at this baseline yields 503 and
nothing written -- not dead air a customer pays for.

## Carried forward as explicit gates

| Gate | State |
| --- | --- |
| Real SIP bridge | absent. `livekit-sip` resolves to the unavailable transport on purpose -- setting the variable must not conjure a media path. |
| `answered -> provisioning -> active` | accepted by the state machine, never driven. Needs the bridge. |
| `expireUnsettled` | tested, not scheduled. Nothing invokes the crash sweep in production. |
| Twilio retry policy | not provisioned on the number. The 503 path assumes a policy an operator must set; Twilio's default is not "retry every 5xx". |

Inherited from Phase 3A.1 and still open: LiveKit provider-side key validation, and worker-fleet
provisioning.

---

# PHASE 3B — TELEPHONY

**Started from the Phase 3A.1 canonical baseline `ddfdb28a1cae614936909069fe9a5aab10d9c471`.**

Phase 3A.1 closed with per-organization provider credentials, usage and cost attribution,
quotas, a failure taxonomy by owner, and an organization's own LiveKit project. Telephony was
deliberately sequenced after it, and this document records why that ordering was right rather
than cautious: every one of those primitives is something telephony would otherwise have had to
invent in parallel and reconcile later.

| What telephony would have needed | What 3A.1 already provides |
| --- | --- |
| carrier credentials per organization | `organization_credentials`, encrypted, org-scoped, rotatable |
| whose account a Call bills | frozen provider accounts on `call_runtime_resolutions` |
| carrier failure classification | `runtime-provider-failures.ts`, owner-classified |
| per-organization call limits | `organization_provider_quotas` + `organization_concurrency_limits` |
| per-minute cost attribution | `provider_usage_events`, seconds recorded per provider per Call |

---

## 1. What actually exists today

Read from the baseline, not assumed.

| | State |
| --- | --- |
| `call_type` enum | already `webCall`, `outboundPhoneCall`, `inboundPhoneCall` |
| `phone_numbers` (migration 0053) | `provider`, `number`, `sip_uri`, `registration_status`, and an ENCRYPTED provider secret |
| `CallTransportProvider` | a real seam, with exactly one implementation: `LiveKitWebCallTransportProvider` |
| Runtime provisioning | `if (call.type !== "webCall") throw CALL_NOT_WEB` |
| Dispatcher | explicitly excludes `inboundPhoneCall` from outbound dispatch |
| Phone number → Assistant | **EXISTS**, in `0070_phone_number_inbound_routing.sql`: `inbound_assistant_id`, `inbound_squad_id` (mutually exclusive, same-org composite FKs) and a `fallback_destination` |
| Phone number → Server URL | **EXISTS**, in `0071_phone_number_server_config.sql`: `server` (url, timeout, header names, network policy), `server_credential_id`, and encrypted header values in `phone_number_server_headers` |

So the shape is honest: the control plane can represent a phone number, its route and a phone
Call, and the runtime refuses to execute one. Nothing pretends to work. What is missing is a
telephony TRANSPORT.

**Correction, 9 September 2026.** This section first stated that phone-number routing did not
exist. That was wrong, and the error is recorded rather than quietly fixed because of how it
happened: the survey read migration `0053` and stopped, instead of reading every migration that
touches `phone_numbers`.

**Second correction, same day.** The first correction then described the delivered design as a
`inbound_target_kind` discriminator, and called that better than two nullable ids "inferred from
each other". Both halves were wrong once the two parallel drafts were reconciled:

- What shipped is two nullable ids plus `phone_numbers_single_inbound_target_chk`. With that
  constraint the kind is DERIVED, not inferred: at most one id is ever non-null, so the mapping
  to none/assistant/squad is total and cannot disagree with the row. A discriminator would be a
  third column stating what the other two already state, and the CHECK tying them together is
  the same amount of work it was supposed to save.
- Tenancy is a composite `(org_id, id)` foreign key with `ON DELETE RESTRICT`, not a row
  trigger: the same mechanism `squads_entry_assistant_org_fk` already uses, it costs no per-row
  plpgsql, and it cannot be left disabled by an `ALTER TABLE ... DISABLE TRIGGER`.
- The API surface is the discriminated union -- `inboundTarget: {kind, ...}` -- so "an Assistant
  AND a Squad" is not expressible in a request. The union belongs at the boundary that has to
  reject it; the storage is already exclusive by constraint.

The lesson is specific: "does X exist" is answered by searching the whole migration set and the
schema, never by reading the migration that introduced the table -- and when two drafts of the
same slice exist, the ledger records the reconciled design rather than whichever was read first.

## 2. The one constraint that shapes the phase

The same one that shaped Round 5b, for the same reason.

A media worker connects outward to exactly one LiveKit server and answers rooms there. Phone
media reaches Acalys through a SIP gateway that bridges into a LiveKit room -- so an inbound
call is, after the bridge, the runtime that already exists. The telephony work is therefore
NOT a second runtime. It is:

1. getting a carrier's call into a room, and
2. deciding which Assistant that room should run.

Anything that duplicates the runtime is the wrong answer.

## 3. Slices, in forced order

The ordering is forced, not preferential, in the same way 3A.1's was.

| Slice | Boundary | Depends on |
| --- | --- | --- |
| ~~3B.1~~ | ~~Inbound routing as configuration~~ -- **delivered by `0070` and `0071`**, with the dashboard surface that edits it. Not this phase's to build. | — |
| ~~3B.2~~ | ~~Carrier credentials as first-class provider credentials~~ -- **struck: it reverses a decision the registry already took.** See below. | — |
| **3B.3** | Inbound admission: a carrier webhook becomes an admitted `inboundPhoneCall` with a frozen resolution, or is refused | 3B.1, 3B.2 |
| **3B.4** | SIP transport: a `CallTransportProvider` that bridges a carrier leg into a LiveKit room | 3B.3 |
| **3B.5** | Outbound: `outboundPhoneCall` dispatched through the SIP transport | 3B.4 |
| **3B.6** | `transferCall` and DTMF send/receive | 3B.4 |
| **3B.7** | Call status reconciliation against carrier truth, and carrier failure normalization into the existing owner taxonomy | 3B.4 |

## 3B. Two slices struck, and the same mistake behind both

**3B.1 was already delivered** (`0070`/`0071`), and **3B.2 reverses a decision already taken.**
`provider-registry.ts` records it in the code, as `CARRIER_CREDENTIALS_LIVE_ELSEWHERE`:

> Carrier credentials belong to the Phone Number registration domain (migration 0053), which
> already stores them encrypted and organization/number-bound. A second store for the same
> secret is a divergence waiting to happen, not a feature.

Twilio, Vonage, Telnyx and BYO-SIP are therefore `credential: { supported: false }` in the
registry ON PURPOSE. Making them credential-bearing would build precisely the second store that
note exists to prevent. §4 listed "where carrier secrets live" as a decision to take; it was
already taken, and taken against 3B.2.

Both errors have one cause: the plan was written from a partial read. 3B.1 was surveyed by
reading only the migration that introduced `phone_numbers`; 3B.2 by reading the phase's own
ambitions rather than the registry that already answered them. **A slice is not real until the
existing code has been searched for it** -- the whole migration set, the registry, and the
module list, not the one file that seems most relevant.

The first slice this phase actually owns is **3B.3**, verified unbuilt: `inboundPhoneCall`
exists as an enum value and as an EXCLUSION in the dispatcher, nothing constructs one, and
there is no carrier ingress module.

## 3A. Coordination with parallel work

Phone-number routing is being worked on in parallel outside this phase. Two consequences,
recorded so they are not rediscovered:

- **This phase does not touch `phone_numbers` routing columns.** Anything needing them reads
  them.
- **Migration numbers must be reserved before use.** `0070` and `0071` are taken. A slice here claims its
  number by writing the file first and checking nothing else holds it, exactly as Phase 3A.1
  and the Files/KB branch kept `0057`-`0059` and `0060`-`0064` apart.

## 4. Decisions to take before 3B.3, not during

Recorded now so they are decisions rather than accidents.

- ~~Where carrier secrets live.~~ **Already settled** by the registry: the Phone Number
  registration domain, per number, encrypted. Not a decision this phase reopens.
- **Whether an inbound Call is admitted before or after the carrier is answered.** Admitting
  first risks paying for a leg that is then refused; answering first risks a caller hearing
  silence while admission runs.
- **What a number bound to a deleted Assistant does.** Refusing an inbound call is visible to a
  caller; falling back silently is worse.

## 5. Explicitly out of scope for 3B

- **Number provisioning/purchase through a carrier API.** Importing an existing number is in
  scope; buying one is a billing relationship, not a telephony primitive.
- **Answering-machine detection.** A provider capability, not an Acalys one, and it belongs
  after outbound works at all.
- **Telephony recording.** The recording coordinator exists and is unavailable-by-default in
  this build; wiring it to phone media is its own slice with its own consent questions.

## 6. Inherited gates

Phase 3A.1 closed with two follow-up gates. Neither blocks 3B, and 3B must not silently close
either:

- **LiveKit provider-side key validation** -- still unverified; only serveability is checked.
- **Worker-fleet provisioning** -- serving an organization's LiveKit project still requires an
  operator to run a worker registered with it.

3B.4 touches the same media plane, so it is the slice most likely to be tempted into solving
worker-fleet provisioning by accident. It should not: a SIP bridge into an existing room does
not need a new worker topology, and if it appears to, that is a signal the design has drifted.
