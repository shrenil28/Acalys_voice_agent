# Exotel SMS integration (India domestic DLT)

Status: SMS phase 4B (2026-10-21). Exotel carries India domestic DLT texts, outbound only, through
the provider-neutral messaging core. Proven against a fake of Exotel's documented API
(`certification: fake_tested`). **No live text has been sent.** See the run-book at the end.

Read `SMS_PROVIDER_ARCHITECTURE.md` and `INDIA_MESSAGING_COMPLIANCE.md` first. The India policy
decides whether a text may go. Exotel only carries a text the policy already allowed.

## Provider selection record

Kept so nobody "adds Plivo" later from stale documentation.

| | Exotel | Plivo |
|---|---|---|
| Domestic India DLT | Yes: `DltEntityId` mandatory for India | **No**: "Domestic India SMS requiring DLT registration is not currently available through Plivo" (DLT registration page) |
| Entity ID parameter | `DltEntityId` | Not documented on the current API page |
| Template ID parameter | `DltTemplateId` | Not documented on the current API page |
| Registered Sender ID | `From`: an approved Sender ID | Whitelisted by support (coverage page, which contradicts the DLT page) |
| Delivery callback | `StatusCallback` per message | n/a for domestic |
| Indian languages | `EncodingType=unicode` | n/a for domestic |
| Existing Acalys integration | Yes: voice (inbound, outbound, number import) | Yes: voice |
| Inbound / two-way India | Not implemented, not claimed | "Two-Way SMS: Not Supported" (coverage page) |
| Decision | **Selected** for phase 4B | **Not selected** for domestic DLT |

Plivo's own two pages disagree. The DLT registration page says domestic DLT is not available. The
coverage page still describes whitelisting DLT headers. Acalys follows the newer and stricter
statement. Plivo routes India traffic over ILDO (international) routes by default. Acalys never
uses an international route for a domestic DLT text.

The phase brief also said that Plivo's DLT API parameters are deprecated. Acalys could not find
that statement on any official Plivo page on 2026-10-21, so this document does not claim it.

## Sources (retrieved 2026-10-21)

| Source | What it establishes | Used for |
|---|---|---|
| developer.exotel.com/docs/sms-api/api-reference/send-sms | `POST /v1/Accounts/{sid}/Sms/send`, form-encoded, basic auth (API key and token). `From`, `To`, `Body` (max 2000), `EncodingType` (`plain`/`unicode`), `Priority`, `StatusCallback`, `DltEntityId` (mandatory for India), `DltTemplateId`, `SmsType` (`transactional`, `transactional_opt_in`, `promotional`), `CustomField`. 200 means accepted, not delivered. Errors are `RestException`. No idempotency is documented. | the request, the result |
| developer.exotel.com/docs/sms-api/api-reference/sms-details | `GET /v1/Accounts/{sid}/SMS/Messages/{SmsSid}`: `Status`, `DetailedStatusCode`, `DetailedStatus`, `Price`. An unknown SID returns 200 "No matching results". 429 / 40403 for too many GETs. | status lookup |
| developer.exotel.com/docs/sms-api/api-reference/status-codes | Every `DetailedStatusCode`, including the DLT failures (23070, 23080 to 23084, 23181 to 23186, 23281), DND (23005), the send API codes (40000 to 40502) and 503 / 40405 throttling | the vocabulary |
| developer.exotel.com/docs/sms-support/sms-webhooks | The callback is a form POST of `SmsSid`, `AccountSid`, `To`, `Status`, `DetailedStatus`, `DetailedStatusCode` and more. Retries after 30 s, 2, 10 and 30 min. **No signature, secret or authentication scheme.** An IP allowlist is available only through Exotel support. HTTPS is required. | callback security |
| developer.exotel.com/docs/sms-api/quickstart | `api.exotel.com` (Singapore) and `api.in.exotel.com` (Mumbai) | the region |

Exotel's pages disagree on two points, and the adapter accepts both readings. The DND status is
spelled `failed-dnd` on one page and `failed_dnd` on another. The delivered code is 20005 on the
API reference and 20000 on a support page. Acalys follows the API reference: 20005 means
delivered to the handset. An unknown code is never treated as delivered.

## Account model, credentials and region

There is no second Exotel credential. A Header sends on one of the organization's existing Exotel
provider accounts, the same `ExotelCredentialsV1` document (`accountSid`, `apiKey`, `apiToken`,
`region`) that voice uses. That document is encrypted under the organization and account, and
rotating it is the existing rotation. The credential is resolved for each send through
`TelephonyCarrierCredentialResolver`, so a rotation takes effect on the next send. The
integration test rotates the credential mid-run and checks this.

The host is the account's own cluster: `mumbai` is `api.in.exotel.com` and `singapore` is
`api.exotel.com`. A cluster Acalys does not know is refused (`carrier_credentials_unavailable`)
and never sent to another cluster's host.

Exotel SMS has no Acalys inbound and no ExoPhone SMS. The provider catalogue's phone-number `sms`
flag for Exotel stays `false`, because it describes ExoPhones. Header SMS capability comes from
the SMS capability table:

| provider | country | sender class | implemented | certification | outbound | inbound | two-way | delivery receipts | MMS |
|---|---|---|---|---|---|---|---|---|---|
| exotel | IN | `dlt_header` | yes | `fake_tested` | yes | **no** | **no** | yes | no |
| exotel | IN | anything else | no | untested | no | no | no | no | no |
| exotel | any other country | — | no | — | — | — | — | — | — |

## DLT mapping

The core hands the adapter provider-neutral `SmsRegulatoryParameters`. The India facts gatherer
reads them in the dispatch transaction from the sender's own records, scoped to the organization:
the template must belong to this Header and this Header's PE. They never come from the request:
the send schema is strict, so `dltEntityId`, `from` or `provider` in a request is a 422.

| Exotel parameter | Comes from |
|---|---|
| `From` | the endpoint's address, which is the Header (`india_headers.header`) |
| `To` | the recipient (E.164, India, checked by the policy) |
| `Body` | the deterministic renderer's output, byte for byte |
| `EncodingType` | `unicode` when the body needs UCS-2, otherwise `plain`; the body is unchanged either way |
| `DltEntityId` | the Header's PE: `india_principal_entities.principal_entity_id` |
| `DltTemplateId` | the named template: `india_content_templates.dlt_template_id` |
| `SmsType` | the template's DLT category, mapped in `exotel-sms-vocabulary.ts`: `transactional` and `service_implicit` become `transactional`; `service_explicit` becomes `transactional_opt_in`; `promotional` stays `promotional`; `government` has **no Exotel type** and is refused as `provider_category_unsupported`, never guessed |
| `StatusCallback` | `{TELEPHONY_PUBLIC_BASE_URL}/carrier/exotel/sms-status/{endpointId}/{messageId}/{token}` |

`Priority` and `CustomField` are never sent. Exotel reserves `high` priority for OTP, bank and
delivery texts, and `CustomField` is an echo, not an idempotency key. If either DLT id is missing
when the text is admitted, it is refused with 409 `SMS_SENDER_REGISTRATION_INCOMPLETE` and nothing
is written. If one is missing at dispatch, the message fails with `sender_registration_incomplete`
and is never sent.

## Sender transport: Sender ID verification

Exotel has no API that reads back an account's approved Sender IDs, DLT entities or templates.
Acalys therefore does not fake that read-back. A Header on Exotel is ready only when an Acalys
operator has checked the account's own record and run:

```
tsx src/bin/messaging-registration.ts transport-verify --org <orgId> --id <endpointId> \
  --verified yes --account-messaging enabled --by <operator>
```

That writes `messaging_sender_transports` (`manual_verified`) and an audit event. Until then,
readiness reads `action_required` with `policyReady: true`, and sends are refused with
`SMS_SENDER_TRANSPORT_NOT_READY` after being judged in full. A provider answer that proves the
configuration wrong sets `action_code` again until it is re-verified. These answers are 23080
(Sender blocked by DLT), 23081 and 23281 (Entity), 23072 (invalid Sender ID), 40205, 40210, 40300
and 40301 (`From`), and 40002 or 40003 (account inactive, or not enabled for India). **This is a
transport state, never a statement that the regulatory registration was rejected.** The Header's
registration is untouched. The owner can pause and resume a Header (`PATCH .../transport`), and
that never verifies anything.

## Send results

| Exotel answer | Acalys |
|---|---|
| 200 with a readable `SMSMessage.Sid` | `accepted`, state `queued` or `sent` |
| 200 that cannot be read | `outcome_unknown` |
| 4xx (429 included) | `refused` with a typed failure (table in `exotel-sms-vocabulary.ts`); 429 is `rate_limited`, retryable but never retried automatically |
| 503 with 40405 (throttle) | `refused`, `rate_limited` |
| any other 5xx, a 408, a timeout or a dropped connection | `outcome_unknown`: **never sent again** |

An accepted answer whose SID another message already holds becomes `outcome_unknown`, not a 500.
Exotel documents nothing about SID uniqueness across accounts.

## Delivery reports

Route: `POST /carrier/exotel/sms-status/{endpointId}/{messageId}/{token}`. There is no inbound
route.

**Exotel does not sign its callbacks.** This route is not cryptographically authenticated. In
place of a signature:

1. **A capability token.** Each message gets 32 random bytes (base64url) in its callback URL.
   Only its SHA-256 is kept (`sms_messages.delivery_token_sha256`). It is compared in constant
   time, and it is valid for that one message, its endpoint, `provider = exotel`, outbound only,
   for seven days. That covers Exotel's retries, which stop after about 42 minutes.
2. **Account binding.** A report that names an `AccountSid` must name the endpoint's own account.
3. **Message binding.** The report applies only to the message's own `SmsSid` (or teaches a
   message the SID it lost) and the message's own recipient. Anything else is ignored.
4. **Bounds.** An 8 KB body, at most 32 fields of 256 characters, and strict field formats.
5. **Rate limit.** Requests share the per-source carrier bucket every `/carrier/*` route has.
6. **Logging.** The token segment is replaced with `[REDACTED]` in every logged request URL
   (`common/http/log-redaction.ts`).
7. **Monotonic state.** A report moves a message forward only. Duplicates, and late `submitted`
   after `delivered`, change nothing: no repeated event, no repeated observation, no repeated
   transport action.

What remains: anyone who obtains a callback URL can report on that one message within seven days.
They cannot touch another message, sender or organization, cannot make a message go backwards, and
cannot reach the consent ledger. A DND report only records a dated observation. Exotel offers an IP
allowlist through support. Acalys does not rely on it, because the ranges are not published.

## Status mapping

| Exotel `Status` / `DetailedStatusCode` | Acalys state | Failure |
|---|---|---|
| `queued` 21010, `sending` 21015 | `queued` | — |
| `submitted` 21020 | `sent` (with the operator, awaiting delivery) | — |
| `sent` 20005 `DELIVERED_TO_HANDSET` | `delivered` | — |
| `sent` 20006 `DELIVERED_TO_OPERATOR` | `sent`: **not** treated as handset delivery | — |
| `failed-dnd` 23005; `failed` 23020 | `failed` | `recipient_preference_blocked` (permanent) |
| 23070, 23080 to 23084, 23181 to 23186, 23281 | `failed` | `dlt_*` (permanent; 23185 is `dlt_template_mismatch`) |
| 23010, 23040 | `failed` | `invalid_recipient` |
| 23035, 23050, 24105, 24120 | `undelivered` | retryable (never retried automatically) |
| an unknown code under `failed` | `failed` | `delivery_failed` (ambiguous) |
| an unknown status | ignored | — |

Exotel's own code is kept in `provider_error_code`. `SmsUnits` is kept as `provider_units`, which
is never the local segment estimate.

## DND is not STOP

`failed-dnd` means the network refused the text for the recipient's registered DND preference. It
does not mean the recipient told this organization to stop. So it writes **no consent event**.
Instead it records one row in `messaging_preference_observations`: recipient, jurisdiction, the
refused text's category, provider, provider code, and an expiry seven days after it was observed.
The India policy then holds back texts in that same category to that recipient until the expiry
(owner decision 2026-10-21). That applies to promotional and explicit-consent service texts until
28 October 2026, and to promotional texts only from 29 October (Third Amendment Schedule II
Note-3). It never applies to transactional, implicit-service or government texts. The refusal
code is `INDIA_RECIPIENT_PREFERENCE_BLOCKED`.

## Reconciliation

The telephony worker's existing tick runs `reconcileSmsStatuses`. It handles outbound texts that
have a provider id and are still `queued` or `sent`, are older than ten minutes, and are due for a
look. It looks up Exotel's SMS Details, at most 25 per tick, backing off from 10 minutes to 6
hours, with 12 looks per message (about two days). What it finds is applied exactly as a webhook
report would be.

A text whose send answer was lost has no SID. Exotel offers no lookup by any other key, so that
text is **never looked up and never re-sent**. It stays `outcome_unknown` until a report naming it
arrives through the callback URL (which carries the message id).

There is no Exotel scheduler, no bulk API and no campaign API.

## Pricing

Exotel's `Price` has no documented currency, so `fetchPrice` returns `unavailable`. Acalys never
guesses a rupee amount.

## No fallback

An Exotel refusal, outage or rate limit fails or holds the text. Nothing routes it through Twilio,
Telnyx, Plivo or an international route. The India policy refuses any non-Header sender for an
Indian recipient, and nothing in the core picks another provider.

## Live certification run-book (prepared, NOT run)

A live send costs money and reaches a real phone, so it needs explicit approval first.

1. Connect, or reuse, a real Exotel account whose region is `mumbai`. Check that diagnostics
   (`GET /dashboard/v1/messaging/endpoints/{id}/transport`) show `region: mumbai` and
   `credentialsReadable: true`.
2. Record the real PE, with its DLT Entity ID, the Header and a transactional Content Template
   with its DLT Template ID, exactly as the DLT portal holds them. An operator verifies each one.
3. In the Exotel dashboard, confirm that the Header is an approved Sender ID and that SMS to India
   is enabled. Then run `transport-verify --verified yes --account-messaging enabled`.
4. Confirm the chain and route with the Telemarketer, then run `india-route --status ready`.
5. Send one transactional text to a consenting test handset you control.
6. Check that the StatusCallback arrives and settles the message, and that `provider_units` is set.
7. Check SMS Details: look up the SID, or let the worker's sweep pick up a message whose callback
   you blocked.
8. Optionally, send a Unicode (Hindi) template. The handset must show the text exactly as rendered.
9. Run a template-mismatch negative test safely: send a body that deliberately differs from the
   registered template, to your own handset only. Expect 23185 `dlt_template_mismatch`, permanent,
   with no retry.
10. Only after steps 5 to 9 pass, change `certification` to `live_verified` in
    `EXOTEL_SMS_CAPABILITIES`, and record the date and the evidence.

## Not done

India inbound and two-way SMS; ExoPhone SMS; Exotel bulk and campaign APIs; consent seeking through
127xxx; reading back Sender IDs, entities or templates (Exotel exposes no API for them); a second
India provider; India failover; live certification.
