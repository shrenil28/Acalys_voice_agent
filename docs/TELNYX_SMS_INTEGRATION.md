# Telnyx SMS integration

Status: SMS phase 3B (2026-10-04). Telnyx is the second SMS provider. It covers US long codes
(10DLC) and US toll-free numbers, two-way, with delivery reports. Everything is proven against a
fake of Telnyx's API. Nothing has been certified on the live network, and nothing has been submitted
to Telnyx for real: no brand, campaign, number assignment, toll-free verification or text.

Telnyx goes through the same architecture as Twilio. There is one `MessagingService`, one consent
ledger, one compliance engine, one US policy and one registration lifecycle and journal. What is
Telnyx's lives under `backend/src/modules/messaging/providers/telnyx/` and nowhere else. The tests in
`tests/unit/sms-provider-foundation.spec.ts` ("the provider-neutral boundary") enforce this: no core
file names Telnyx, no class is a per-provider service, engine or policy, no table names a provider,
and the dashboard never branches on a provider's name.

Related: `SMS_PROVIDER_ARCHITECTURE.md` (the split), `US_MESSAGING_COMPLIANCE.md` (the US policy
and registration lifecycle), `SMS_CONSENT_AND_COMPLIANCE.md` (the ledger and engine).

## Sources

Retrieved 2026-10-04 from developers.telnyx.com (markdown endpoints of each page).

| Fact | Source |
| - | - |
| Send: `POST /v2/messages` (`from`, `to`, `text`, `webhook_url`, `use_profile_webhooks`); 200 has `data.id` and `data.to[].status`; 4xx has `errors[]` with a string `code`. No idempotency key is documented. | API reference, Send a message |
| A per-message `webhook_url` takes priority over the profile's | Webhooks guide, "Webhook URL hierarchy" |
| Webhooks are signed: `telnyx-signature-ed25519` over `{timestamp}\|{raw body}`, plus `telnyx-timestamp`. Reject when more than 5 minutes old. | Webhooks guide, signature verification |
| Retries: 3 per URL, then 3 on the failover URL. Answer with a 2xx within 2 s. Deduplicate by `data.id`. Events can arrive out of order. | Webhooks guide, delivery semantics |
| Events: `message.received`, `message.sent`, `message.finalized`. Statuses: queued, sending, sent, delivered, sending_failed, delivery_failed, delivery_unconfirmed (also expired and read in the send response). | Webhooks guide; API reference |
| Error codes: 40300 blocked by STOP, 40010 not 10DLC registered, 40329 toll-free not verified, etc. | Messaging Error Code Reference |
| STOP family blocks at the messaging-profile level; START/UNSTOP removes the block; `autoresponse_type` is on the inbound event; AI opt-out detection is optional | Advanced Opt-In/Out |
| Every messaging number must be on a messaging profile; the profile's `webhook_url` receives inbound texts | Messaging Profiles Overview |
| Profile create needs `name` and `whitelisted_destinations`; `webhook_api_version` "2" | API reference, Create a messaging profile |
| A number's profile: `GET/PATCH /v2/phone_numbers/{id}/messaging`; `messaging_profile_id: ""` unassigns, `null` keeps | API reference, Number Settings |
| Brands: `POST/GET /v2/10dlc/brand`. `status` is OK, REGISTRATION_PENDING or REGISTRATION_FAILED. `identityStatus` is VERIFIED, UNVERIFIED, SELF_DECLARED or VETTED_VERIFIED. | API reference, Brands; Brand Registration guide |
| Sole proprietor: PIN by `POST/GET/PUT /v2/10dlc/brand/{id}/smsOtp`. Verified sets identityStatus VERIFIED and charges the fee. Limit of 1 campaign and 1 number. | Sole Proprietor guide; API reference |
| Campaigns: `POST /v2/10dlc/campaignBuilder` with a caller-supplied `referenceId`, "unique across all submitted campaigns. Can be used to prevent duplicate campaign registrations". `campaignStatus` runs TCR_PENDING … MNO_PROVISIONED; a new campaign defaults to `status: ACTIVE`. | API reference, Submit/Get Campaign; Event Notifications (status flow) |
| Number assignment: `POST/GET/DELETE /v2/10dlc/phone_number_campaigns`. `assignmentStatus` is PENDING_ASSIGNMENT, ASSIGNED, FAILED_ASSIGNMENT, PENDING_UNASSIGNMENT or FAILED_UNASSIGNMENT. The number must be on a messaging profile first. | Phone Number Assignment guide; API reference |
| Toll-free verification: `POST/GET/PATCH /v2/messaging_tollfree/verification/requests`. Fields include the business's contact and address and a single `useCase`. The business registration number fields are required from 2026-02-17. `verificationStatus` is Verified, Rejected, Waiting For Customer/Vendor/Telnyx or In Progress. | API reference, Verification Requests; Toll-Free Verification guide |
| 10DLC event webhooks (brand, campaign, number) are not documented as signed | 10DLC Event Notifications ("Consider implementing signature verification") |

**Conflicts found, and how each was resolved:**

- **40300.** The Webhooks guide's short table calls 40300 "destination unreachable". The error-code
  reference and the opt-out guide both say "Blocked due to STOP message". Acalys follows the
  reference. Reading a block as an opt-out errs toward not texting.
- **Campaign approval.** The campaign guide's status table calls `ACTIVE` "approved and ready to
  send". The API reference says a new campaign defaults to `ACTIVE`. Acalys treats only
  `campaignStatus: MNO_PROVISIONED` (provisioned with the carriers) as approval.
- **Verification endpoint.** The toll-free guide shows `/public/api/v2/requests`; the API reference
  shows `/v2/messaging_tollfree/verification/requests`. Acalys follows the API reference.
- **Response envelopes.** The 10DLC and verification references return records at the top level,
  while the guides show them under `data`. The provider reads both.

## Account model and credentials

Each organization brings its own Telnyx account, the same one it already uses for Call Control.
There is no second credential system. The stored Telnyx credential has two parts:

- `apiKey` authenticates Acalys to Telnyx.
- `publicKey` is the account's Ed25519 public key. It authenticates Telnyx to Acalys, for SMS
  webhooks exactly as for Call Control events.

Telnyx takes brands, campaigns, number assignments and toll-free verifications by API from the
account itself, so Acalys drafts and submits all of them. This differs from Twilio, where brands are
registered in the console and discovered. The difference is declared in the compliance provider's
capabilities (`brandRegistration: "api"`); it is never inferred from the provider's name.

## Transport (`TelnyxSmsProviderAdapter`)

- **Send.** `POST /messages` with `type: "SMS"`, a per-message `webhook_url` naming Acalys' row
  (`/carrier/telnyx/sms-status/{endpointId}/{messageId}`) and `use_profile_webhooks: false`.
  - A 4xx response is `refused`, mapped through `telnyx-sms-vocabulary.ts`. A 429 is a retryable
    rate limit, and nothing was sent.
  - A 5xx, 408, network failure or unreadable 200 is `outcome_unknown`. The client never retries,
    and the core never resends (mutation M).
- **Webhooks.** Both routes verify Ed25519 over the exact bytes received, using the public key of
  the account the path names. The timestamp must be within 300 seconds (the shared
  `verifyTelnyxSignature`). Nothing is parsed before the signature holds. Every failure gets the same
  403 with an empty body.
  - `/carrier/telnyx/messaging/{bindingId}` (the profile's URL) takes `message.received`. The text is
    attributed only to the signing account's own sender at the `to` address: the active one first,
    else the most recently turned off, so that a STOP sent in flight still counts.
  - `/carrier/telnyx/sms-status/{endpointId}/{messageId}` takes `message.sent` and
    `message.finalized`. A message only moves forward (mutation N).
  - A signed event already processed is answered 200 from `messaging_webhook_receipts` without being
    read again (mutation Q). Every effect is also idempotent on its own: inbound texts by message id,
    delivery reports because they only move forward.
- **Opt-out.**
  - Inbound STOP-family texts go through Acalys' own classifier.
  - Telnyx's `autoresponse_type: STOP` (a custom keyword, or Telnyx's AI detection) is also a
    revocation (source `provider`).
  - Telnyx's START or HELP signal changes nothing. Only the recipient's own START resubscribes
    (mutation P).
  - Error 40300 on a send or a delivery report records a provider revocation.
  - All of this goes into the one per-organization ledger, so it applies to every provider in both
    directions (mutations D and E).
- **Prices.** `GET /messages/{id}` returns `cost` once rated.
- **Capabilities.** US `long_code`/`10dlc` (a2p_10dlc) and US `toll_free` (toll_free_verification)
  are implemented, two-way, with delivery receipts, `fake_tested` and `inboundRouting:
  "provider_binding"`. Not implemented: short codes, India, any other country, and MMS (inbound
  media is described, never fetched).

## Inbound routing: the messaging profile Acalys owns

A Telnyx number's inbound texts go to the messaging profile it is assigned to. A sender that is not
on Acalys' profile would send texts whose STOP replies go somewhere else and never reach the ledger.
So a sender whose provider routes this way (`inboundRouting: "provider_binding"`) **may send only
once its assignment to Acalys' profile is confirmed by a read-back**. The engine refuses it
otherwise (`endpoint_inbound_route_unconfirmed`, API `SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY`, checked
at admission and again at dispatch; mutation O).

- **The binding** (`messaging_provider_bindings`, generic). There is one per provider account,
  converged like a carrier application:
  - It is observed by its adopted id, else by its owned name `acalys-<binding id>`. A create whose
    answer was lost is adopted, never duplicated. Two profiles with the owned name stop for a person.
  - Settings Acalys requires: the webhook URL, no failover URL, `webhook_api_version` "2", enabled,
    no number pool, no URL shortener, and destinations limited to US and CA. A pool would send from a
    sender the decision was not about; a shortener would rewrite content after the decision.
  - Drift is corrected. `ready` is recorded only on a matching read-back.
- **Assignment.** `PATCH /phone_numbers/{id}/messaging`, then read back. A write that is not applied
  is `failed: assignment_not_applied`. When SMS is turned off, the sender is taken off Acalys'
  profile, and only off Acalys' profile.
- **The sweep.** `MessagingProviderBindingService.sweep` runs on the telephony worker's tick:
  - bindings not ready, or older than 12 hours
  - senders unconfirmed, or older than 6 hours (failed ones every 30 minutes)
  - senders turned off whose route is still Acalys'.

  If the provider cannot be reached, nothing changes: a confirmed sender stays confirmed.
- **The endpoint projection** (re-created in 0149) starts a sender's route over when its provider,
  account or address changes, or when it is turned back on. It also drops its pre-enforcement
  standing (`compliance_grandfathered_at`) when the provider, account or address changes. So a sender
  moved onto Telnyx, or adopted onto an account, is never grandfathered by its history elsewhere.
  New Telnyx senders are never grandfathered.
- **Block rules.** Telnyx's block rules are per profile, which is narrower than Acalys'
  per-organization ledger. The ledger is checked before every send whatever the profile says.

## Compliance (`TelnyxMessagingComplianceProvider`)

The provider declares its shape:

| Capability | Telnyx | Twilio |
| - | - | - |
| `businessProfile` | `not_supported` | `discover` |
| `brandRegistration` | `api` | `console_only` |
| `soleProprietorVerification` | `otp` | `not_supported` |
| `campaignContainer` | `none` (stand-alone, senders assigned directly) | `messaging_service` |
| `campaignReference` | `reference_id` | `none` (the service identifies it) |
| `campaignTermsAcknowledgement` | true (`termsAndConditions`) | false |
| `tollFreeBusinessIdentity` | `contact_and_address` | `business_profile` |
| `tollFreeReference` | `none` | `external_reference_id` |

- **Brands.**
  - A brand is drafted here. Tax id, names, e-mails, phones and address are encrypted (domain
    `us_a2p_brand_sensitive`, AAD bound to the organization and row) and returned masked.
  - It is registered only on an explicit request that acknowledges the fee, with an Idempotency-Key
    (journal op `create_brand`).
  - A lost answer is found by display name, entity type and creation time; if two match, it is left
    for a person.
  - A brand is approved only when its status is `OK` and its identity is `VERIFIED` or
    `VETTED_VERIFIED`.
- **Sole proprietor.**
  - `POST /brands/{id}/otp` asks Telnyx to text the PIN (op `request_brand_otp`).
  - `POST /brands/{id}/otp/verify` hands the PIN to Telnyx (op `verify_brand_otp`). The PIN is never
    stored, logged, audited or hashed: the journal's request hash does not include it, and a test
    searches the operations, audit, brand and registration rows for it.
  - Approval comes from reading the brand back.
- **Campaigns.**
  - A campaign is stand-alone. Submitting it needs the fees and Telnyx's campaign terms acknowledged,
    and it carries `referenceId` = the Acalys campaign row id.
  - A lost answer is found exactly by that reference: Telnyx refuses a duplicate reference, and the
    reconciler lists the brand's campaigns.
  - `autoRenewal` is left to Telnyx's default. Whether a campaign keeps billing is the business's
    choice.
  - Status mapping:
    - TCR_PENDING is submitted.
    - Accepted and MNO-pending states are pending.
    - MNO_PROVISIONED is approved, unless `status: EXPIRED` (expired) or T-Mobile suspended
      (suspended).
    - Failures and rejections are rejected (mutation H).
- **Assignment.**
  - `POST /10dlc/phone_number_campaigns`, then read back by `GET /…/{phone}`:
    - ASSIGNED (or FAILED_UNASSIGNMENT) is assigned.
    - PENDING_ASSIGNMENT is pending: the sender may not send (mutation I).
    - FAILED_ASSIGNMENT is failed.
    - Another campaign is `sender_in_other_campaign`.
    - PENDING_UNASSIGNMENT or 404 is absent.
  - The sender must be on the campaign's own account (mutation J), and its inbound route must
    already be confirmed (`US_SENDER_INBOUND_ROUTE_NOT_READY`).
  - Unassigning never removes a number that is on another campaign.
- **Toll-free verification.**
  - It carries the business's contact and address (encrypted), one `useCase` from Telnyx's list, the
    opt-in described (`optInWorkflow`), `additionalInformation`, and the registration number, type
    and country (required since 2026-02-17).
  - Telnyx's enumerations are published as `providerRequirements` and enforced when a draft is saved
    (`US_TFV_VALUE_NOT_OFFERED`).
  - A lost answer is found by number and creation time, since Telnyx echoes no reference; if two
    match, it is left for a person.
  - "Waiting For Customer" maps to `action_required` and can be corrected and resubmitted (PATCH).
  - The rejection reason is free text and is never kept.
- **Registration webhooks are not consumed.** Telnyx does not document signing its 10DLC events, so
  they give no evidence. The reconciliation sweep polls the provider's records.
- **Sync** is read-only: it lists brands, then each brand's campaigns and assigned numbers, then
  toll-free verifications.

## Cross-provider policy parity

The same US policy (`us-sms@2026-10-03.1`) decides for both providers. Each row was tested over Twilio
in phase 3A and over Telnyx in `telnyx-messaging.e2e.spec.ts`.

| Rule | Twilio | Telnyx |
| - | - | - |
| Recipient STOP (any provider) blocks every provider | yes | yes (both directions tested) |
| 10DLC needs an approved brand and an approved campaign on the sender's own account | yes | yes |
| 10DLC sender must be confirmed in its campaign by read-back | in the messaging service | assigned to the campaign (ASSIGNED) |
| Toll-free needs an approved verification for that number | yes | yes |
| Marketing needs a recorded grant | yes | yes |
| Pending registrations never send | yes | yes (ACTIVE is not approval) |
| Pre-enforcement grace | existing senders at 0148 only | never for new senders; reset on provider or account change |
| Sender's inbound route must reach Acalys | SmsUrl checked at assignment and reconciliation | confirmed on Acalys' profile before any send |
| Policy URLs required (campaign from 2026-06-30, toll-free from 2026-09-15) | yes | yes (Acalys' rule, applied whatever the provider) |
| Decisions at admission and again at dispatch | yes | yes |

## Not done, and why

- **Live certification.** It is owed, and it needs the owner's approval. Brands, campaign vetting
  and verification cost money, and real texts reach real people. The run-book is below.
- **Short codes, MMS, India, other countries over Telnyx.** Not modelled. They stay not implemented
  in the capability table.
- **Number pools, alphanumeric senders.** A profile with a pool is drift and is corrected.
- **10DLC event webhooks.** Not signed, so not consumed (see above).
- **Automatic provider failover.** None. A sender belongs to one provider and account. Outbound is
  resolved by endpoint, never by E.164 across providers.

## Live certification run-book (not run)

1. **Read-only first.** Use a real Telnyx account with one US long code:
   - Sync the account (lists only).
   - Let the sweep create the messaging profile and assign the number. This is a configuration
     change on the customer's account: get it approved.
   - Read the profile back in the Telnyx portal.
2. **One inbound STOP.** From a test handset, text STOP to the number. Check the ledger and that a
   send to the handset is refused, over Telnyx and over a Twilio sender of the same organization.
3. **Paid steps, each needing approval:**
   - Register a brand. A sole proprietor's PIN goes to the owner's mobile.
   - Submit a campaign (vetting fee).
   - Assign the number.
   - Wait for MNO_PROVISIONED.
   - Send one text to a consenting handset and check the delivery report and price.
4. **Toll-free.** Submit a verification and follow it through "In Progress" and "Verified".
5. Record each result in the ledger before changing `certification` to `live_verified`.
