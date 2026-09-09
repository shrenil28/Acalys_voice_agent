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
