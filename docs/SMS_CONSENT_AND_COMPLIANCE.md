# SMS consent, suppression and compliance

Status: SMS phase 2 (2026-10-03). Phase 2A adds the consent and suppression ledger. Phase 2B adds
the compliance engine and the registration foundation. Since phase 3A the US policy is enforced:
see `US_MESSAGING_COMPLIANCE.md`. Since phase 4A the India policy is enforced, with templates, a
transport preflight and no India provider yet: see `INDIA_MESSAGING_COMPLIANCE.md`.

Read `SMS_PROVIDER_ARCHITECTURE.md` first. It explains the provider-neutral core, the adapters and
messaging endpoints that this document builds on.

## Two distinctions to keep in mind

- **Consent facts are not jurisdiction interpretation.** The ledger records what happened: "the
  recipient texted STOP", "the organization says it holds a signed web form, reference X". Whether
  a fact is enough for a purpose in a country is a jurisdiction policy's decision. The ledger and
  the consent service never make it.
- **A registration record is not a legal certification.** A record says what is known about a
  registration and where that knowledge came from. `approved` means "approved, according to the
  recorded source". The dashboard never says "compliant"; it says "Messaging ready", "Registration
  pending", "Legacy policy" and so on.

Acalys implements compliance controls. It does not certify anyone's compliance.

## Where things live

```
                       MessagingService.send   (API, SMS Tool, any later campaign)
                                │
                                ▼
                 MessagingComplianceService    (gathers local state, records decisions)
                                │
                                ▼
                  MessagingComplianceEngine    (pure: context in, decision out)
                ┌───────────────┼────────────────────┐
                ▼               ▼                    ▼
   MessagingConsentService  MessagingRegistration  JurisdictionPolicyRegistry
   (ledger, current state)  Service (lifecycle)    (Default, US, India policies)
                                │
                                ▼
                       ALLOW  /  refuse (typed)
                                │
                                ▼
                SmsProviderRegistry → SmsProviderAdapter
```

Everything above the adapters is in `backend/src/modules/messaging/compliance/`.
`MessagingComplianceModule` has no HTTP and no provider in it. The API (`MessagingModule`) and the
runtime worker (the SMS Tool) both import it, so both send through the same gate.

Provider adapters never import anything from `compliance/`, and the compliance domain never names
a provider. `tests/unit/sms-compliance.spec.ts` ("the compliance boundary") enforces both, and
also checks that the generic core holds no country conditions or regulatory names.

## The consent ledger (phase 2A)

`messaging_consent_events` (migration 0147) is an append-only record of facts. Each row has:

- **Scope:** organization, recipient (E.164) and channel (`sms`). Provider, provider account and
  sender are deliberately not part of the key.
- **Purpose:** optional. `null` means every purpose, and also transport-level suppression.
- **Event:**
  - `granted`
  - `imported`
  - `revoked`
  - `resubscribed`: the recipient texted START. This is transport only, never consent to a purpose.
  - `expired`
  - `superseded`: a correction of an earlier event.
- **Source:** `inbound_keyword`, `inbound_free_text` and `provider` are things Acalys observes.
  `web_form`, `api`, `dashboard`, `crm_import`, `checkout`, `account_signup` and `other` are
  attested by the organization. There is also `system`.
- **Actor:** `recipient`, `provider`, `organization_user`, `organization_api_key` or `system`. A
  check constraint ties actor to source, so an organization can never record an event as if the
  recipient had sent it.
- **Evidence:** `evidence_type`, `evidence_reference` and `disclosure_version`. These are
  references, never the evidence itself. A grant recorded by the organization must name evidence.
- **Time:** `occurred_at`, `effective_at` and `expires_at`, all filled from the database clock.
  `recorded_at` is set by trigger.
- **Message text:** never stored, in any column.

The database enforces:

- **No update or delete.** The only exception is the organization's own deletion, which removes
  the ledger by cascade.
- **Corrections.** A correction must name an earlier event of the same recipient. A recipient's or
  carrier's event can never be superseded.
- **Deduplication.** Replays record once, by dedupe key: per inbound message, per refused message,
  and per Idempotency-Key for the API.

### Current state is derived

`deriveConsentState(events, { purpose, now })` in `consent-ledger.ts` is pure and deterministic.
It returns:

- `globallySuppressed`: the latest effective, unsuperseded all-purpose grant, revocation or
  resubscription is a revocation. Facts are ordered by effective time, then recorded time, then id.
- `purposeSuppressed`: a revocation for this purpose is in effect. For purpose `unknown`, a
  revocation of any purpose counts, because a text whose purpose nobody stated could be exactly
  the kind the recipient refused.
- `granted` and `grantScope`: a grant is in effect for the purpose, or a general grant is.
  Resubscribing (START) is never a grant.
- `certainty`: `known` when the deciding fact is the recipient's or carrier's word, or a grant
  with evidence. Otherwise `unknown`, which includes no facts at all and backfilled legacy grants.
  Suppression is enforced whatever the certainty.

### The legacy projection

`sms_recipient_consents` is kept, unchanged in meaning: one row per organization and recipient,
`opted_out` or `opted_in`. Since 0147 it is a projection of the ledger's all-purpose events:

- An `AFTER INSERT` trigger on the ledger recomputes the row from the ledger, with the same rule
  `deriveConsentState` uses for the global part.
- A guard trigger refuses any write to the projection that does not name a ledger event
  (`last_event_id`) whose kind matches the status. Any other writer fails instead of drifting from
  the ledger.
- Migration 0147 backfilled one ledger event per existing row, with its original time.
- `tests/integration/sms-compliance.e2e.spec.ts` checks, for every recipient, that the projection
  equals what the ledger derives.

The application no longer reads or writes the projection. A unit test enforces that. It will be
removed in a later phase, once nothing outside the application reads it.

### How STOP reaches every provider

```
Inbound text (any provider)
  → adapter verifies and normalizes
  → MessagingService.receiveInbound, in ONE transaction:
      1. record the message (deduplicated per provider message id)
      2. classify: exact system keyword, then the conservative free-form detector
      3. append the consent event (revoked / resubscribed), keyed by organization + recipient
      4. the trigger updates the projection
      5. emit sms_message.received (with keyword and consent fields; never number or text)
  → commit
  → (later) any consumer, such as a future SMS Assistant, reads the text
```

A text to an endpoint that is turned off is not recorded, but a STOP (or a plain request to stop)
in it still is recorded as a `revoked` fact, deduplicated by the provider's message id. This covers a
STOP in flight while SMS was being turned off. It fails closed: a START to an endpoint that is off
changes nothing.

A provider refusing a send as unsubscribed is normalized by its adapter to `recipient_opted_out`.
The core records that as a `revoked` event with source `provider`, once per message, whether the
refusal arrives in the send answer, a delivery report, or both (Twilio 21610, Telnyx 40300).

A provider that reports its own keyword handling on an inbound text (Telnyx's `autoresponse_type`,
including its optional AI opt-out detection) sets `providerSignal` on the normalized text. An
`opt_out` signal is a `revoked` fact with source `provider` even when Acalys' classifier read no
revocation. An `opt_in` or `help` signal changes nothing: a resubscription is only ever the
recipient's own START.

A sender whose provider routes inbound texts through a binding (a messaging profile) may send only
once it is confirmed on Acalys' binding (`endpoint_inbound_route_unconfirmed`, checked at admission
and dispatch), so a STOP sent to it cannot go elsewhere. See `TELNYX_SMS_INTEGRATION.md`.

Because no provider, account or sender is part of the key, a STOP received through one provider
blocks every sender of the organization on every provider.

### Inbound commands

The engine is `compliance/inbound-commands.ts`. It runs before anything else reads the text.

- **System keywords** (`sms-keywords.ts`). The whole message must be the keyword. Before matching,
  the text is normalized: case, NFKC (so full-width "ＳＴＯＰ" matches), Unicode spaces and
  zero-width characters, punctuation, symbols and emoji at either end, and spaces, hyphens or
  underscores inside ("STOP ALL", "OPT-OUT").
  - Opt-out: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE.
  - Opt-in: START, YES, UNSTOP.
  - Help: HELP, INFO.
- **HELP** is recognized and reported (`keyword: "help"`). It changes no consent. Acalys sends no
  reply; the provider's own HELP handling stays in force.
- **Free-form revocation** (`compliance/revocation-detector.ts`, `RevocationDetector`). There is
  no model in the opt-out path. `ConservativeRevocationDetector` (English, version 1) gives one of
  three outcomes:
  - `DEFINITE_REVOCATION`: the whole message, give or take politeness, is a plain request such
    as "stop texting me", "don't text me anymore", "unsubscribe me" or "remove me from texts".
    Messages longer than 160 characters are never definite. This is recorded as `revoked`, source
    `inbound_free_text`, with the matching rule in the metadata.
  - `UNCERTAIN`: the message may be a revocation but is not plainly one, for example "what
    happens if I text STOP?" or "don't stop texting me". It changes nothing. It emits the internal
    event `sms_message.revocation_uncertain` (rule only) for review.
  - `NOT_REVOCATION`: everything else, such as "my bus stop changed" or "please stop by tomorrow".

  This does not claim completeness. Recipients can always text STOP.
- **START** removes transport-level suppression only. It grants no purpose, and the event history
  keeps the earlier revocation.

## The compliance engine (phase 2B)

`MessagingComplianceEngine.evaluateOutbound(context)` is pure. Its input,
`MessagingComplianceContext`, is provider-neutral:

- organization, recipient, endpoint, provider key, sender class
- destination country and sender country
- purpose and body. The body is for future content policies and is never persisted.
- capabilities, current consent state, the endpoint's linked registrations
- stage (`admission` or `dispatch`) and the database time.

It evaluates in this order, and the first refusal decides:

1. The endpoint is the organization's own (`ENDPOINT_NOT_ELIGIBLE`).
2. The endpoint is active.
3. Its capability can send. An unregistered provider has no capability.
4. **Global suppression** (`RECIPIENT_SUPPRESSED`). This is the platform's rule. It runs before
   any policy, and no policy can relax it.
5. The jurisdictions involved: the recipient's country, then the sender's country (`*` when
   neither is known).
6. Each jurisdiction's policy, in that order:
   - purpose suppression and purpose acceptance
   - consent requirement
   - registration
   - content, in a later phase.
7. ALLOW.

The decision (`MessagingComplianceDecision`) contains:

- `allowed` and `code` (`ALLOW`, `RECIPIENT_SUPPRESSED`, `CONSENT_REQUIRED`, `CONSENT_UNKNOWN`,
  `REGISTRATION_REQUIRED`, `REGISTRATION_PENDING`, `REGISTRATION_REJECTED`,
  `REGISTRATION_SUSPENDED`, `ENDPOINT_NOT_ELIGIBLE`, `DESTINATION_UNSUPPORTED`,
  `PURPOSE_UNSUPPORTED`, `POLICY_ACTION_REQUIRED` or `POLICY_UNAVAILABLE`)
- the deciding policy's `id`, `version` and jurisdiction
- every policy consulted (`id@version`)
- closed reason codes, remediation actions, `retryable`, `stage` and `evaluatedAt`.

Nothing branches on human-readable text.

The engine fails closed. If no policy may decide, or a policy throws, the decision is
`POLICY_UNAVAILABLE` and nothing is sent.

### Fail closed versus legacy compatibility

Some refusals always apply, under every policy:

- the recipient revoked (globally, or for this purpose)
- the endpoint is inactive or cannot send
- an unknown provider
- no usable policy.

Registration, however, is checked only where the customer configured it, until a jurisdiction
phase activates it. Today's US and India policies use the `when_linked` registration requirement.
A sender with no linked registration behaves exactly as before phase 2. Linking a registration
opts that sender into gating. Every decision allowed this way carries the reason `legacy_policy`.

### Purpose

`MessagingPurpose`: `conversational`, `customer_support`, `transactional`, `service`, `security`,
`otp`, `marketing`, `promotional` or `unknown`.

Purpose comes only from the sender's configuration: the API's optional `purpose` field, and later
a Tool's settings or a campaign. It never comes from model output. The SMS Tool sends `unknown`
today. Existing traffic is never relabelled; anything unstated is `unknown`.

A stated purpose is part of the API request's idempotency hash. An unstated one is not, so keys
issued before phase 2 still replay.

### One gate, two decisions

`MessagingService.send` is the only code that hands a text to a provider. A unit test enforces
this, and the SMS Tool's `sendForCall` goes through `send`.

1. **Admission**, inside the send's transaction. The service takes the recipient's consent lock
   shared, then reads the ledger, the registrations and the capability, then asks the engine.
   - Refused: the transaction rolls back, the decision is recorded in its own transaction, and a
     typed error is returned. No message row is written.
   - Allowed: the organization's SMS policy (switch, destination rules, daily cap) is applied, the
     message is written as `requested`, and the allowing decision is recorded with the message id.
     A refused recipient therefore never counts toward the cap.
2. **Dispatch**, in a short transaction just before the provider is asked. The endpoint is re-read
   and the decision taken again. If something changed in between (a STOP, the sender turned off, a
   registration suspended), the message is failed unsent with `recipient_opted_out` or
   `compliance_blocked`, and the refusing decision is recorded against it. This is also what a
   future scheduled send will do at its dispatch time: compliance is never only an admission
   snapshot.

A replayed idempotency key returns the original message and is never evaluated or sent again.

### STOP versus send

Every ledger write takes `pg_advisory_xact_lock(messaging_consent_lock_key(org, recipient))`
exclusively, in the insert trigger and also in the API path before it reads state. A send takes
the same key shared, before it reads consent, and holds it until it commits. So:

- A STOP committed before the send reads consent is seen.
- A STOP arriving while a send's admission transaction is open waits for that commit. That send
  was decided first, and its dispatch decision runs again just before the provider is asked.

The only remaining window is between the dispatch decision and the provider call. It is
milliseconds long and cannot be closed without holding a database lock across a network call.

This uses a PostgreSQL transaction-scoped lock (the repository already uses them, see
`advisory-lock.ts`). It is not a distributed lock.
`tests/integration/sms-compliance.e2e.spec.ts` holds a STOP open and proves the send waits for it
and is refused.

### Decisions are recorded

`messaging_compliance_decisions` stores one row per decision:

- stage and origin (`api` or `tool`)
- the message id (allowed admissions and dispatch decisions), or the idempotency-key hash
  (refused admissions)
- endpoint, recipient, purpose, jurisdiction
- policy id and version, and the policies evaluated
- allowed, decision code and reason codes
- the ledger event behind the consent state, and its certainty
- the registration ids considered.

Rows are references only; the message text is never stored. Rows are immutable.

### Errors

Published codes keep their names. A recipient who revoked everything is still
`SMS_RECIPIENT_OPTED_OUT`, and endpoint refusals keep the phase 1 codes. New codes:

| Code                                    | Status | When                                                                 |
| --------------------------------------- | ------ | -------------------------------------------------------------------- |
| `SMS_RECIPIENT_SUPPRESSED`              | 422    | The recipient revoked this purpose (or any, for an unstated purpose). |
| `SMS_CONSENT_REQUIRED`                  | 422    | A policy requires a recorded grant for the purpose and there is none. |
| `SMS_PURPOSE_UNSUPPORTED`               | 422    | The policy does not accept this purpose.                              |
| `SMS_REGISTRATION_REQUIRED`             | 409    | A required registration is missing, expired or cancelled.             |
| `SMS_REGISTRATION_PENDING`              | 409    | A linked registration is submitted, pending, or approved only by an unverified source. |
| `SMS_REGISTRATION_REJECTED`             | 409    | A linked registration was rejected.                                   |
| `SMS_REGISTRATION_SUSPENDED`            | 409    | A linked registration is suspended.                                   |
| `SMS_COMPLIANCE_ACTION_REQUIRED`        | 409    | A linked registration is a draft or needs action.                     |
| `SMS_COMPLIANCE_POLICY_UNAVAILABLE`     | 503    | No policy could decide. Nothing was sent.                             |

Every refusal carries these details:

- `decisionId`
- `decision`: the internal code
- `policyId` and `policyVersion`
- `jurisdiction`
- `reasons`
- `remediation`.

The SMS Tool maps every new code to `sms_compliance_blocked`, or to `sms_recipient_opted_out` for
a purpose revocation. The model is told "the organization's messaging settings do not allow
texting this person now".

## Jurisdiction policies

`JurisdictionMessagingPolicy` has three parts:

- `metadata`:
  - `id`, `version`, `jurisdiction` (ISO alpha-2, or `*`)
  - `lifecycle`: `active`, `future`, `superseded` or `disabled`
  - `effectiveFrom` and `effectiveUntil`. Publication is not effect.
  - `enforcement`: `legacy_compatible` or `enforced`
  - `verifiedAt` and `sourceReferences`.
- `registrationTypes`: the registration kinds this jurisdiction knows.
- `evaluateOutbound(context)` and `evaluateSender(context)`. The second is used for readiness.

`JurisdictionPolicyRegistry` maps a jurisdiction to the policy in effect at a given time. Several
in effect at once is a configuration mistake; the latest start wins. A jurisdiction without its
own policy falls back to `*`, unless it is listed in `requireOwnPolicy`. In that case there is no
fallback, and the result is `POLICY_UNAVAILABLE`.

Policies shipped in this build (`messaging-compliance.engine.ts`, `defaultPolicyRegistry`). All
three are `legacy_compatible`, with `verifiedAt` null and no source references.

| Policy        | Version              | Jurisdiction | Registration                                                    |
| ------------- | -------------------- | ------------ | --------------------------------------------------------------- |
| `default-sms` | `2026-10-03.1`       | `*`          | none                                                            |
| `us-sms-base` | `2026-10-03.skeleton`| US           | superseded by `us-sms@2026-10-03.1` (enforced, phase 3A); kept so its decisions stay explainable |
| `in-sms-base` | `2026-10-03.skeleton`| IN           | superseded by `in-sms@2026-10-05.1` (enforced, phase 4A); kept so its decisions stay explainable |

The engine's own checks (ownership, eligibility, global suppression) are versioned as
`acalys-platform@2026-10-03`.

### What is not enforced

The US policy (phase 3A) and the India policy (phase 4A) each enforce what their own documents
describe. Neither encodes quiet hours or calling-time rules for SMS. A rule whose source is not yet
in effect, such as India's Third Amendment 2026, is not applied.

Two generic hooks let a jurisdiction carry more without the core naming it (phase 4A):

- `JURISDICTION_FACTS_GATHERERS` gathers a jurisdiction's own records into `jurisdictionFacts`.
- `MESSAGE_TEMPLATE_RENDERERS` renders a registered template and passes the result, with any failed
  slots, as `content.template`.

A policy may also declare `missingTransport(endpoint)`. Its senders are then judged in full before
any provider can carry them (`transportPreflight`), and refused afterwards with the declared code.

### Adding or activating a jurisdiction

1. Write a policy. `RuleBasedMessagingPolicy` covers purpose refusal, purposes requiring a grant,
   and the registration requirement (`none`, `when_linked` or `required`). Write a class of your own
   for anything else.
2. Give it a new `version`. Set `effectiveFrom` if it starts later. Keep the old version as
   `superseded` so past decisions stay explainable.
3. Add it to `defaultPolicyRegistry()`. Nothing else changes: not `MessagingService`, not an adapter.
4. Add cases to the table in `tests/unit/sms-compliance.spec.ts`.

## Registrations

`messaging_registrations` holds one lifecycle for every kind of registration:

- **US:** `us_a2p_brand`, `us_a2p_campaign`, `us_toll_free`, `us_short_code`
- **India:** `india_principal_entity`, `india_header`, `india_content_template`,
  `india_consent_template`, `india_telemarketer_chain`

Each kind belongs to one jurisdiction, and the database holds the two in agreement.
Country-specific details belong in typed tables later. There is no generic key-value store.

Statuses and transitions are below. Expired and cancelled are final: a renewal is a new record.
The database trigger and `REGISTRATION_TRANSITIONS` hold the same table.

```
draft            → action_required | submitted | cancelled
action_required  → draft | submitted | cancelled
submitted        → pending | approved | rejected | action_required | cancelled
pending          → approved | rejected | action_required | cancelled
approved         → suspended | expired | cancelled
suspended        → approved | expired | cancelled
rejected         → draft | submitted | cancelled
expired, cancelled: final
```

### Who may do what

- **The customer**, through the API with `phone_number:write`, may:
  - create a draft record of a registration made elsewhere. Its source is `external_portal`.
  - submit, reopen or cancel it.
- **An Acalys operator** records what a regulator or carrier decided. They do this only after
  checking the regulator's own record, using `npm run messaging:registration -- transition --org …
  --id … --to approved --by <operator> [--external-id …]`. The source becomes `manual_verified`.
  The change is audited with the operator's name.
- **A provider integration** will record decisions with source `provider_api` (a later phase).

Approval rules:

- The database refuses `approved` unless the source is `provider_api`, `manual_verified` or
  `system`.
- Approval by a verified source is the only way a registration becomes usable.
- `external_portal` and `imported` are never usable as approval.
- An external id, once recorded, cannot change.

Acalys submits nothing anywhere. No external id and no approval is ever invented.

### Linking registrations to senders

`messaging_endpoint_registrations` links a sender to the registrations it relies on:

- **Tenancy.** The foreign keys name one `org_id` on both sides, so a sender can never be linked
  to another organization's registration. Service lookups make another organization's
  registration indistinguishable from none (404).
- **Uniqueness.** One registration of each kind per sender, except India content and consent
  templates, of which a header has many.
- **Country and provider.** The registration's jurisdiction must be the sender's country, and its
  provider, when named, the sender's provider.

### Readiness

`GET /dashboard/v1/messaging/endpoints` and `GET /dashboard/v1/messaging/endpoints/:id` give each
sender a `messagingCompliance` object:

- `status`, one of:
  - `legacy`: the legacy-compatible policy is in effect. Acalys' earlier behaviour, not a
    statement of legal compliance.
  - `ready`: every relevant linked registration is usable.
  - `pending`
  - `action_required`
  - `blocked`
- `reasons`
- `policy`
- `suppressionPolicy`: `organization_recipient`
- the registration ids.

Readiness is judged from the sender alone, under its own country's policy. A recipient's consent
and country are decided per send.

## API (dashboard, session-authenticated)

Reading needs `phone_number:read`. Writing needs `phone_number:write`. Every write is audited in
`audit_events`.

| Route | What |
| ----- | ---- |
| `GET /messaging/recipients/:recipient/consent?purpose=` | Current state (facts) |
| `GET /messaging/recipients/:recipient/consent/events` | Ledger history, newest first |
| `POST /messaging/recipients/:recipient/consent/events` | Record a fact the organization attests to (optional Idempotency-Key) |
| `GET/POST /messaging/registrations`, `GET /messaging/registrations/:id` | Registration records |
| `POST /messaging/registrations/:id/transitions` | Submit / reopen / cancel (customer authority) |
| `GET /messaging/endpoints[?phoneNumberId=]`, `GET /messaging/endpoints/:id` | Senders with readiness |
| `POST /messaging/endpoints/:id/registrations`, `DELETE …/:registrationId` | Link / unlink |
| `POST /messages` | Now accepts an optional `purpose` |

`:recipient` is E.164, URL-encoded (`+` as `%2B`).

`POST …/consent/events` refuses three things:

- Sources only Acalys observes.
- A grant without evidence (`SMS_CONSENT_EVIDENCE_REQUIRED`).
- Lifting or correcting a revocation the recipient made (`SMS_RECIPIENT_REVOCATION_RECIPIENT_OWNED`
  and `SMS_CONSENT_EVENT_NOT_CORRECTABLE`). Only the recipient can lift their own revocation, by
  texting START. The organization may lift a suppression it recorded itself.

## Dashboard

A number with SMS on shows a "Messaging compliance" section:

- the readiness label: Legacy policy, Messaging ready, Registration pending, Action required or
  Blocked
- a one-line explanation
- the registrations the number relies on. An approval only the customer reported reads as
  "Approval not verified".

A text stopped at dispatch reads "Stopped before sending by your organization's messaging controls".

There is no A2P or DLT onboarding form yet.

## Privacy and observability

The following never contain a message body, a number, an evidence reference or a credential:

- consent events, which also hold no message body
- registrations, which also hold no message body
- decision rows, which also hold no message body
- outbox events
- audit metadata.

Inbound events carry only ids, the keyword and the consent change.

There is no metrics stack in this repository. Counts by decision, purpose, jurisdiction or
registration type come from `messaging_compliance_decisions` and `messaging_consent_events`, which
are indexed on `(org_id, evaluated_at)` and `(org_id, recipient, effective_at)`. Add
low-cardinality counters when a metrics stack exists. Never label a metric with a recipient,
endpoint id, external id or text.
