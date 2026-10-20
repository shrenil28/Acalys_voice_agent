# SMS provider architecture

Status: SMS foundation phase 1 (2026-10-03); second provider in phase 3B (2026-10-04). Twilio and
Telnyx (US only) are implemented. Both adapters are tested against fakes of their providers' APIs and
neither has been certified on the live network. Telnyx: `TELNYX_SMS_INTEGRATION.md`.

This document explains how SMS is split between a provider-neutral core and provider adapters. It
also explains how to add another provider. The work history and evidence are in
`TELEPHONY_PLATFORM_IMPLEMENTATION.md` (T7, "SMS foundation phase 1").

## The split

```
  dashboard / API / SMS Tool                       carrier webhooks (/carrier/<provider>/...)
            │                                                   │
            ▼                                                   ▼
   MessagingService (core)  ◄── normalized types ──  provider webhook controller
     policy, idempotency,                                (verify → parse → hand to core)
     opt-out, persistence,                                         │
     events, tenants                                               │
            │                                                      │
            ▼                                                      ▼
   SmsProviderRegistry  ──────────── get(provider) ──────────►  SmsProviderAdapter
     capabilities(ctx)                                        (e.g. TwilioSmsProviderAdapter)
```

**The core** is everything under `backend/src/modules/messaging/` except `providers/`. It owns:

- the send state machine (`requested → queued/sent/delivered`, or `failed`, or `outcome_unknown`)
- idempotency by caller key
- the consent and suppression ledger (`messaging_consent_events`, per organization and recipient,
  whatever the provider) and the compliance gate every send passes. Since phase 2 these live in
  `compliance/`; see `SMS_CONSENT_AND_COMPLIANCE.md`.
- the organization's SMS policy (on/off switch, destination rules, daily cap)
- persistence, events, tenancy and retention
- pricing as a sweep.

The core never imports a provider, and it never reads a provider's field names (`MessageSid`,
`AccountSid`) or error numbers (`21610`). The test
`tests/unit/sms-provider-foundation.spec.ts` ("the provider-neutral boundary") enforces this.

**An adapter** (`providers/<provider>/`) is the only code that knows a provider's API, webhook
signature scheme, status words and error numbers. It translates all of these into the types in
`sms-domain.ts`:

- `ProviderSendResult`: `accepted` | `refused` (with a normalized failure) | `outcome_unknown`
- `NormalizedInboundSms`
- `NormalizedDeliveryEvent`
- `NormalizedSmsFailure`: an Acalys `code` (closed vocabulary), a `category`, a `retryability`,
  and the provider's own code kept as opaque `providerCode` text
- `NormalizedSmsPriceResult`: `known` | `pending` | `unavailable`.

**The registry** (`SmsProviderRegistry`) maps a provider key to its adapter. If no adapter is
registered for a provider, `get()` throws `SMS_PROVIDER_NOT_IMPLEMENTED` and `capabilities()`
returns "not implemented". Production adapters are listed in `sms-providers.module.ts` and nowhere
else.

## Compliance providers (phase 3A)

Registrations (business profiles, A2P brands and campaigns, toll-free verifications, a sender's
place in a messaging service) are a second provider responsibility, behind their own contract:
`MessagingComplianceProvider` in `compliance/compliance-provider.ts`, selected by
`MessagingComplianceProviderRegistry` and wired in `compliance-providers.module.ts`. Twilio's is
`providers/twilio/twilio-compliance.provider.ts`, a separate class from the transport adapter. A
transport adapter never imports compliance code; a compliance provider imports only its contract.
See `US_MESSAGING_COMPLIANCE.md`.

Since phase 3B the contract declares each provider's *shape* in `capabilities` (campaign container
or none, brands by API or console, sole-proprietor PIN, campaign reference, toll-free identity by
business profile or contact) and what it asks for in `requirements`. The onboarding service branches
on those only; Telnyx's is `providers/telnyx/telnyx-compliance.provider.ts`.

## Inbound routing by binding (phase 3B)

Some providers deliver a number's inbound texts to a URL on the number (Twilio's `SmsUrl`); others
to a container the number is assigned to (a Telnyx messaging profile). A transport capability says
which (`inboundRouting: "number_webhook" | "provider_binding"`). For the second, the adapter offers
`bindings(credentials)` (a `MessagingBindingPort`), and the generic `MessagingProviderBindingService`
owns one binding per provider account (`messaging_provider_bindings`, 0149), assigns each sender to
it and confirms it by read-back (`messaging_endpoints.inbound_route_status`). The engine refuses a
send from such a sender until it is confirmed, so a STOP sent to it always reaches the ledger.

## Regulated senders, sender transport and unsigned reports (phase 4B)

Three generic mechanisms arrived with the first India DLT provider (Exotel,
`EXOTEL_SMS_INTEGRATION.md`). None of them names a provider or a country in the core.

- **Regulatory parameters.** A capability may declare `regulatoryParameters: "india_dlt"`. Every
  send from such a sender then carries `SmsRegulatoryParameters`: the PE's DLT Entity ID, the
  template's DLT Template ID and its DLT category. The sender's jurisdiction gatherer resolves
  them (`JurisdictionFactsGatherer.transportParametersTx`) at admission and again in the dispatch
  transaction, from verified records only, never from the request. The adapter maps them onto its
  own parameter names. Without a complete, coherent set, nothing is committed (admission) or sent
  (dispatch). Other providers' send input is unchanged: the field is absent unless needed.
- **Sender transport.** A capability may declare `senderTransport: "verified_configuration"`. That
  means a sender existing only as configuration in the provider account, which no API reads back
  (an India Header as an Exotel Sender ID). It sends only while its row in
  `messaging_sender_transports` (0151) is operator-verified, the account is enabled for messaging,
  the owner's switch is on, and no provider answer has proven the configuration wrong
  (`NormalizedSmsFailure.senderTransportAction`). Readiness reports `policyReady` separately from
  `ready`. Diagnostics are at `GET /dashboard/v1/messaging/endpoints/{id}/transport`.
- **Unsigned delivery reports.** An adapter may declare `deliveryAuthentication: "message_token"`
  for a provider that signs nothing. The core gives each message a random token in its callback
  URL and keeps only its SHA-256. `MessagingIngressService.authenticateMessageTokenDelivery`
  checks it in constant time against that message, endpoint and provider, before the adapter
  checks the account. It is a capability, not a signature. Request logs redact the token.

Applying a report is `SmsDeliveryService` (its own module), so the API's webhook routes and the
telephony worker's `reconcileSmsStatuses` sweep (`fetchStatus`, for overdue reports) apply them
identically. A report may name its `recipient`, and one naming another recipient is ignored. A
failure coded `recipient_preference_blocked` writes an expiring `messaging_preference_observations`
row, **never a consent event**. An accepted answer whose provider id another message already
holds becomes `outcome_unknown`, never a server error and never a re-send.

## Messaging endpoints

A text is sent from a **messaging endpoint**: a sending identity (`messaging_endpoints`, migration
0146). It has one of three kinds:

| kind           | address                         | phone number?        | country                   |
| -------------- | ------------------------------- | -------------------- | ------------------------- |
| `e164`         | `+14155550100`                  | optional (usually)   | derived from the number   |
| `short_code`   | 3–8 digits                      | never                | must be declared          |
| `alphanumeric` | up to 11 letters/digits/spaces  | never                | must be declared          |

`phone_numbers.sms_enabled` is still the switch the customer turns. A trigger projects it into the
number's endpoint, so every code path that writes it keeps the endpoint in step:

- SMS on → an active endpoint
- SMS off, or the number deleted → the endpoint goes inactive. The row is kept so old messages
  still name their sender.

`sms_messages.endpoint_id` names the sender, and it cannot change once set. If a row is inserted
with only a phone number (a writer from before 0146), the trigger fills in that number's endpoint.

Phase 1 adds no API for creating non-phone endpoints. The schema and the core support them, and the
test-only fake provider uses them. Registering short codes and alphanumeric/DLT senders is a later
phase.

## Capabilities

What SMS can do depends on three things: the provider, the sending country and the **sender
class**:

- `long_code`
- `10dlc`
- `toll_free`
- `short_code`
- `alphanumeric`
- `dlt_header`
- `unknown`

Each adapter has its own table (`getCapabilities`). The capability record says:

- `implemented`
- `certification`: `untested` / `fake_tested` / `live_verified`
- `inbound`, `outbound`, `twoWay`, `deliveryReceipts`, `mmsInbound`, `mmsOutbound`
- `supportedSenderClasses`, `webhookConfiguration`, `registrationType`
- `evidence`: where each claim comes from.

The backend, the API and the dashboard all read this one source:

- `PhoneNumberService` refuses to turn SMS on unless the capability is usable
  (`PHONE_NUMBER_CAPABILITY_UNAVAILABLE`).
- `MessagingService` refuses a send that has no outbound capability (`SMS_OUTBOUND_UNSUPPORTED`).
- Inbound to an endpoint with no inbound capability is ignored.
- A phone number in the API shows its capability as `smsCapability`.
- The dashboard shows the SMS toggle and the SMS Tool's senders based on that capability, never on
  the provider's name.

The provider catalogue's phone-number `sms` boolean means "a number of this provider can be an SMS
sender". A unit test keeps it in agreement with the registry. Exotel's stays `false`: its SMS
adapter carries India DLT Headers only, never ExoPhones.

Twilio today:

| Country | Sender class           | Implemented | Registration the provider documents    |
| ------- | ---------------------- | ----------- | -------------------------------------- |
| US      | long code / 10DLC      | yes         | A2P 10DLC                              |
| US      | toll-free              | yes         | toll-free verification                 |
| US      | short code             | no          | short code                             |
| IN      | alphanumeric/DLT/long  | no          | India DLT                              |
| other   | long code / toll-free  | yes         | `unknown` (behaviour kept from before) |

Exotel today (phase 4B):

| Country | Sender class | Implemented | Outbound | Inbound | Two-way | Certification |
| ------- | ------------ | ----------- | -------- | ------- | ------- | ------------- |
| IN      | DLT Header   | yes         | yes      | **no**  | **no**  | fake-tested   |
| IN      | anything else | no         | —        | —       | —       | —             |

MMS is not implemented anywhere: inbound media is recorded as metadata only.

## Errors

| Code                                 | When                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SMS_PROVIDER_NOT_IMPLEMENTED` (409) | The endpoint's provider has no registered adapter.                                                                                                     |
| `SMS_PROVIDER_UNAVAILABLE` (409)     | An adapter exists, but nothing is implemented for this country and sender class.                                                                       |
| `SMS_ENDPOINT_NOT_FOUND` (404)       | No such endpoint in this organization. Another organization's endpoint gets this same error, so "not owned" is never distinguishable from "not found". |
| `SMS_ENDPOINT_INACTIVE` (409)        | The endpoint is turned off.                                                                                                                            |
| `SMS_NOT_ENABLED_ON_NUMBER` (409)    | The number has SMS off.                                                                                                                                |
| `SMS_OUTBOUND_UNSUPPORTED` (409)     | The endpoint can only receive.                                                                                                                         |
| `SMS_INBOUND_UNSUPPORTED`            | Reserved. Inbound to an endpoint that cannot receive is ignored, never surfaced.                                                                       |
| `SMS_RECIPIENT_OPTED_OUT` (422)      | The recipient said STOP (or plainly asked to stop), or a provider refused a send as unsubscribed. Applies to every sender and every provider in the organization. Phase 2 adds compliance codes: see `SMS_CONSENT_AND_COMPLIANCE.md`. |
| `EMERGENCY_NUMBER_REFUSED`, `OUTBOUND_DESTINATION_NOT_ALLOWED` | Blocked destinations (these existing codes are kept).                                                                        |

A provider refusal is not an HTTP error. The message is returned as `failed` with a closed
`failureCode`. The provider's own code is in `providerErrorCode` (text), and in `carrierErrorCode`
when it is numeric. An unknown outcome is returned as `outcome_unknown`. Acalys never sends it
again; a delivery report settles it.

## Carrier webhook rate limits

`/carrier/<provider>/*` uses its own edge bucket, counted per provider and per source IP address:

- limit: `CARRIER_WEBHOOK_RATE_LIMIT_MAX`, default 6000 per minute
- everything else keeps the 300-per-minute per-IP bucket.

Carriers send every customer's traffic from a few shared addresses. Without a separate bucket, the
browser-sized limit would throttle a whole deployment's callbacks. The carrier bucket is still capped
per address, and it still fails closed when Redis is unavailable. Every carrier request must also
pass signature verification.

## How to add another SMS provider

1. **Research first.** Use the provider's own documentation for each of these:
   - the send API and its idempotency (most providers have none)
   - the webhook signature scheme
   - delivery status words and error codes
   - how unsubscribe/STOP is reported
   - the pricing record
   - sender classes and registration requirements, per country.

   Record your decisions in the ledger. Do not infer a capability you cannot cite.
2. **Create `providers/<provider>/`** with:
   - a client for the provider's HTTP API. Use `telephony/providers/http/provider-api.ts`, which
     has SSRF-safe egress and timeouts.
   - a vocabulary file that maps status words and error codes to `NormalizedDeliveryState` and
     `NormalizedSmsFailure`. Map unsubscribe to `recipient_opted_out` (`SMS_FAILURE_RECIPIENT_OPTED_OUT`),
     so that opt-out works across providers. Never store or return the provider's text.
   - an adapter that implements `SmsProviderAdapter`:
     - nothing about consent, purpose or registration: those are decided above the adapter. An
       adapter only maps the provider's own opt-out and registration refusal codes.
     - `verifyInboundWebhook` / `verifyDeliveryWebhook`: verify the signature over the canonical
       URL and body in constant time, and check that the signing account is the endpoint's own.
     - `parseInboundWebhook` / `parseDeliveryWebhook`: return `[]` for anything you cannot attribute.
     - `send`: return `outcome_unknown` for timeouts, 5xx responses and lost answers. Never retry.
     - `fetchPrice`: optional.
     - `deliveryCallbackPath`.
     - `getCapabilities`: give each row an evidence string and set `certification: "fake_tested"`
       until a live test passes.
   - a webhook controller under `/carrier/<provider>/sms...`. It authenticates through
     `MessagingIngressService`, then hands the normalized results to
     `MessagingService.receiveInbound` / `applyDeliveryEvent`.
3. **Register it** in `sms-providers.module.ts`: add it as a provider and to the
   `SMS_PROVIDER_ADAPTERS` array. Wire the controller in `messaging.module.ts`. Set the provider's
   telephony spec `capabilities.sms` to implemented; the registry-agreement test fails otherwise.
4. **Routing.** If the provider routes inbound SMS per number, configure it during number
   provisioning (as Twilio's `SmsUrl` is), keep read-back evidence, and never overwrite a route
   Acalys does not own. If it routes through a container, declare `inboundRouting:
   "provider_binding"` and implement `bindings`, `bindingWebhookPath` and `bindingSettingsVersion`;
   the generic binding service does the rest.
   If the provider signs an event id, set `providerEventId` on parsed events so redeliveries are
   answered from `messaging_webhook_receipts`.
5. **Provider message ids** are stored as opaque text, unique per provider. If the provider's ids
   are unique only within an account, namespace them in the adapter.
6. **Tests:**
   - contract tests of the adapter against a fake of the provider's API, like the Twilio tests in
     `sms-provider-foundation.spec.ts`
   - webhook tests with real signatures
   - an integration test through the real HTTP routes.

   Live tests go on the ledger's "Certification owed" list. They spend money and send real texts,
   so they need the owner's approval.
7. **Do not change the core.** If the provider cannot be expressed in the normalized types, extend
   the types, and say why in review.

## What phase 1 does not do

Phase 1 does not include:

- other providers' SMS
- India DLT, Exotel SMS, 10DLC or toll-free verification workflows
- short-code or alphanumeric endpoint management
- MMS
- SMS conversations with an Assistant
- provider failover
- a compliance engine (added in phase 2: `SMS_CONSENT_AND_COMPLIANCE.md`).
