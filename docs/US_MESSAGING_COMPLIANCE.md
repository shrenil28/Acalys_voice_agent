# US messaging compliance

Status: SMS phase 3A (2026-10-03). The US policy is enforced. Twilio is the only provider with a
compliance integration. It is tested against a fake of Twilio's API; nothing has been submitted to
Twilio for real.

Read `SMS_CONSENT_AND_COMPLIANCE.md` first. It explains the compliance engine, jurisdiction policies
and the registration lifecycle this document builds on.

Acalys implements controls that correspond to verified requirements. It does not certify legal
compliance, and nothing in the product says "compliant".

## Sources and what is in effect

Every activated rule cites a source in
`backend/src/modules/messaging/compliance/policies/us-policy-sources.ts`. A source records:

- its authority, URL and retrieval date (2026-10-03)
- its publication date and effective date, which are not assumed to be the same
- its status: `active`, `future`, `superseded` or `uncertain`.

A rule applies only while its source is active and inside its dates (`requirementInEffect`).

| Requirement | Source | In effect | What Acalys does |
| --- | --- | --- | --- |
| A2P 10DLC registration for application texts from US long codes to US numbers | Twilio A2P 10DLC overview | yes | 10DLC route needs approved brand + approved campaign + confirmed sender |
| Campaign privacy policy and terms URLs | Twilio changelog, published 2026-04-06 | from 2026-06-30, new submissions only | required at campaign submission |
| One messaging service per sender | Twilio error 21712 | yes | one campaign per sender, enforced by unique index |
| Toll-free verification | Twilio TFV API guide | yes | toll-free route needs an approved verification for that number |
| Toll-free privacy policy and terms URLs | Twilio TFV resource / changelog | from 2026-09-15, new submissions only | required at TFV submission |
| Revocation by reasonable means; the per-se keywords; 10 business days; one confirmation text allowed | 47 CFR 64.1200(a)(10), (a)(12), FCC 24-24 | from 2025-04-11 | exact keywords plus conservative free text, suppressed immediately |
| Revoke-all (one revocation stops unrelated messages) | FCC delay order of 2026-01-06 | no (2027-01-31, `uncertain`) | revocations stay scoped to their purpose |
| Narrowed revoke-all, exclusive opt-out method | FCC order adopted 2026-09-30, not yet published | no (`future`) | not activated |
| Prior express written consent for marketing texts | 47 CFR 64.1200(a)(2) | yes | marketing and promotional sends to US numbers need a recorded grant |

Notes on the table:

- **Revocation keywords.** The FCC's per-se list is stop, quit, end, revoke, opt out, cancel and
  unsubscribe. Acalys' keyword set already covers all of them; "opt out" normalizes to OPTOUT.
- **Revocation timing.** Acalys suppresses at once. The 10-business-day limit is a maximum, not a
  delay to use.
- **Confirmation text.** Acalys does not send one. Twilio's default and Advanced Opt-Out already
  confirm STOP keywords on long codes and toll-free numbers, so a platform confirmation would
  duplicate it.
- **Revoke-all.** When the FCC's 2026-09-30 order is published, the change becomes a new policy
  version with its effective date. Historical behavior is never edited in place.

### Rules not automated

The following are not automated:

- consent rules for informational texts, which depend on facts Acalys does not hold
- quiet hours and state telemarketing laws
- carrier content categories beyond registration consistency
- short codes.

## The account model: why Twilio brands are discovered, not created

Since SMS phase 3B a second provider, Telnyx, goes through the same lifecycle, journal, policy and
reconciliation. Its shape differs (brands drafted and registered here, sole-proprietor PIN,
stand-alone campaigns found again by Acalys' own reference, senders assigned directly, toll-free
verification carrying the business's contact) and is declared in its compliance provider's
capabilities; see `TELNYX_SMS_INTEGRATION.md`, including the cross-provider parity table. What
follows describes Twilio.

Acalys organizations bring their own, independent Twilio accounts, stored as encrypted
`telephony_provider_accounts`. Twilio's ISV API (Secondary Customer Profile → TrustProduct →
BrandRegistration, created by the ISV) requires the customer's profile to be assigned the ISV's
Primary Business Profile "from the same account or the parent account". An independent account is
neither.

Two more facts close off that path:

- Twilio refuses API creation of a `direct_customer` secondary profile ("can only be created
  through Twilio console").
- Twilio documents Brand registration for a business's own account through its Console.

So:

| Step | How |
| --- | --- |
| Business profile (Trust Hub primary customer profile) | The business, in its Twilio Console. Acalys discovers it and follows its status. |
| A2P brand | The business, in its Twilio Console. Acalys discovers it and follows its review. |
| Messaging Service | Acalys creates one at campaign submission (or uses one the business names). It is always set so each sender's own inbound webhook is used. |
| A2P campaign | Drafted in Acalys, submitted by Acalys (`UsAppToPerson`), only on an explicit request that acknowledges the fees. |
| Sender assignment | Acalys adds the number to the campaign's Messaging Service and reads it back. |
| Toll-free verification | Drafted in Acalys, submitted by Acalys (`Tollfree/Verifications`), naming the business's approved profile. |

The ISV path (brands created by Acalys) is blocked by the account architecture, not by code. It
would need customers' numbers in subaccounts of an Acalys parent account that holds an approved
"ISV Reseller or Partner" Primary Business Profile. The requirements API reports
`isvBrandRegistration: "unavailable_independent_accounts"`.

Campaign creation through `UsAppToPerson` on a Console-registered direct brand is the provider's
generic resource. It is tested against the fake only; certifying it live is owed (see "Live
certification").

## Two provider responsibilities, two contracts

(Telnyx's are `TelnyxSmsProviderAdapter` and `TelnyxMessagingComplianceProvider`, in the same places.)

```
MessagingService ── SmsProviderRegistry ── TwilioSmsProviderAdapter          (transport)
MessagingComplianceEngine ── UsMessagingPolicy                               (decides)
UsMessagingOnboardingService / Reconciliation ── MessagingComplianceProviderRegistry
                                              ── TwilioMessagingComplianceProvider   (registrations)
```

- `MessagingComplianceProvider` (`compliance/compliance-provider.ts`) is provider-neutral:
  - normalized statuses with the provider's own word kept beside them
  - error codes, never text
  - a `capabilities` record that says how far the integration reaches
  - mutations that report `outcome_unknown` distinctly from a refusal.
- `TwilioMessagingComplianceProvider` (`providers/twilio/twilio-compliance.provider.ts`) is the only
  code that knows Twilio's compliance endpoints and status words
  (`twilio-compliance-vocabulary.ts`). It uses the same bounded, no-redirect HTTP client as
  transport, and the credentials of the account a record lives on, handed in per call through the
  existing encrypted resolver.
- `MessagingComplianceEngine` and the US policy never name a provider; a boundary test enforces it.
  Twilio's transport adapter never imports anything from compliance.

## Data

Migration 0148 adds:

- **`us_messaging_business_profiles`, `us_a2p_brands`, `us_a2p_campaigns`,
  `us_toll_free_verifications`.** Each is typed, one-to-one with its generic
  `messaging_registrations` row. Organization, id and kind are tied together by foreign key. Each
  record lives on a provider account, also by foreign key (organization, account, provider). A
  campaign's brand must be on the same account.
- **One campaign per Messaging Service** (unique index), and one campaign per sender (unique index
  from 0147).
- **Toll-free sensitive fields.** The business registration number and notification e-mail are
  encrypted, with AAD bound to the organization and row, and registered for key rotation. Contact
  names and addresses are not collected; Twilio takes them from the profile. The API shows only the
  last four characters of the number.
- **Sender assignment state** on `messaging_endpoint_registrations`:
  - `unverified`, `pending`, `confirmed`, `failed` or `removed`
  - meaningful only for campaigns (a check constraint enforces this).
- **`messaging_registration_operations`.** The journal of provider mutations.
- **`messaging_registrations`** gains `provider_status`, `provider_error_codes`,
  `last_reconciled_at` and `next_reconcile_at`.
- **`messaging_endpoints.compliance_grandfathered_at`.** Set on every endpoint that existed at
  migration.

The next free migration is 0149.

## Lifecycle mapping

| Twilio | Acalys |
| --- | --- |
| CustomerProfile `draft` / `pending-review` / `in-review` / `twilio-approved` / `twilio-rejected` | draft / submitted / pending / approved / rejected |
| Brand `PENDING` / `IN_REVIEW` / `APPROVED` / `FAILED` / `SUSPENDED` / `DELETION_*` | submitted / pending / approved / rejected / suspended / cancelled |
| Campaign `IN_PROGRESS` / `VERIFIED` / `FAILED` / `SUSPENDED` | pending / approved / rejected / suspended |
| TFV `PENDING_REVIEW` / `IN_REVIEW` / `TWILIO_APPROVED` / `TWILIO_REJECTED` | submitted / pending / approved / rejected |

- **Unknown words.** A status word not in the table is not guessed. The record keeps its status
  and the provider's word is recorded.
- **Applying provider status.** Provider-observed statuses are applied through the lifecycle one
  allowed step at a time (`transitionPath`), with source `provider_api`, and audited. A move the
  lifecycle forbids, such as expired to approved, is never forced.
- **What counts as approval.** Approval counts only from `provider_api` (or an operator's
  `manual_verified`). A customer can never set a status, a source or a provider ID; the request
  schemas are strict.

## Policy (`policies/us-messaging-policy.ts`, `us-sms@2026-10-03.1`, enforced)

The route is decided from the sender's class and country and the recipient's country, never from
the provider:

- **10DLC.** A US long code texting a US number needs all of the following:
  - a linked campaign on the sender's own provider and provider account
  - that campaign's brand, on the same account
  - both approved by a verified source and not lapsed
  - the sender's assignment `confirmed`.

  The order of checks is: campaign missing; account mismatch; brand (upstream first); campaign;
  assignment. A toll-free verification does not count.
- **Toll-free.** A NANP toll-free number texting the US or Canada needs an approved verification
  for that exact number, on the same account. An A2P campaign does not count.
- **Unknown sender class** (US): `POLICY_ACTION_REQUIRED`.
- **Short code:** there is no transport, so it is refused earlier with `ENDPOINT_NOT_ELIGIBLE`.
- **Use case versus purpose** (`us-use-cases.ts`): one mapping between purposes and the provider's
  use-case codes (A2P) and categories (TFV):
  - an incompatible purpose: `PURPOSE_UNSUPPORTED`
  - a code the table does not know: `POLICY_ACTION_REQUIRED`
  - purpose `unknown`: allowed, with reason `us_purpose_unverified`. It is never reinterpreted.
- **Consent:**
  - Marketing and promotional sends to US numbers need a recorded grant (Phase 2 ledger).
  - START is never a grant.
  - Purpose revocations stay scoped, because revoke-all is not in effect.
  - Global suppression (STOP) is the engine's rule, decided before any policy.

Refusals keep the generic public codes (`SMS_REGISTRATION_REQUIRED`, `…_PENDING`, `…_REJECTED`,
`…_SUSPENDED`, `SMS_COMPLIANCE_ACTION_REQUIRED`, `SMS_CONSENT_REQUIRED`). `details.requirement`
carries the US code: `US_A2P_BRAND_PENDING`, `US_A2P_CAMPAIGN_REQUIRED`,
`US_A2P_ENDPOINT_ASSIGNMENT_REQUIRED`, `US_TFV_REJECTED` and so on.

Admission and dispatch both apply the policy. Precedence at admission is:

1. the recipient's opt-out
2. the organization's SMS switch, destinations and cap
3. registration and consent.

## Rollout: existing senders

Every sender created since migration 0148 is enforced from the start. Senders that existed at
migration (`compliance_grandfathered_at`) behave as follows:

- They may keep sending without a usable registration until `SMS_US_REGISTRATION_GRACE_UNTIL`. When
  it is unset, they may send until an operator sets it.
- Every allowed decision records `us_registration_grace` plus what is missing, and readiness shows
  `action_required` with `grace: true`.
- The grace covers only what is not done yet (missing, in review). A registration the provider
  rejected or suspended stops a grandfathered sender too.
- Migration impact report (read-only): `npm run messaging:registration -- us-report` for operators,
  and `GET /dashboard/v1/messaging/us/endpoint-report` per organization.

**Owner decision needed:** the date for `SMS_US_REGISTRATION_GRACE_UNTIL`, which ends grandfathering.

## Side effects, idempotency and lost answers

Every provider mutation is one of:

- create a Messaging Service
- create a campaign
- attach or detach a sender
- create or resubmit a toll-free verification.

Each is run under the journal (`us-registration-operations.ts`):

1. **Idempotency-Key required.** A replay is answered from the journal and the record as they are
   now, before anything is checked or asked again. A key reused for something else gets 409.
2. **Intent committed first.** The operation is committed as `started` before the provider is
   asked. At most one of a kind can be in flight per registration (and sender), and an attempt
   by someone else while one is unsettled gets 409 `US_REGISTRATION_OPERATION_IN_PROGRESS`.
3. **One call, settled in a transaction.** The provider is asked once. Its answer (`succeeded`,
   `refused`, `outcome_unknown`) is recorded in the same transaction as its effect on the record.
4. **A lost answer is reconciled, never repeated.**
   - attach: settled at once when the read-back proves it
   - campaign: found by the one campaign on its service
   - Messaging Service: found by name
   - toll-free verification: found by the `ExternalReferenceId` Acalys sent (the row id).
   - When the provider shows nothing, the operation is `verified_absent`, and only then may the
     action be tried again.

Other guarantees:

- **Explicit submission.** Nothing is submitted on page load, on save, by a migration or by a test.
  Campaign submission also needs `acknowledgeFees: true`.
- **Validated first.** Submissions are validated locally first, by the submission date
  (`us-registration-validation.ts`). URLs must be public https; localhost, private, link-local and
  metadata hosts are refused. Nothing is fetched.

## Sender assignment and the inbound route

Acalys' inbound SMS route is per number (`/carrier/twilio/sms/:phoneNumberId`, the number's own
`SmsUrl`). A Messaging Service that does not defer to senders' webhooks would take inbound texts
away from Acalys. So:

- Acalys creates services with `UseInboundWebhookOnNumber=true`.
- Acalys refuses to submit to, or attach to, a service with it off
  (`US_A2P_SERVICE_OVERRIDES_INBOUND`).
- After attaching, Acalys reads back that the sender is in the service and that its `sms_url` is
  still the URL Acalys owns, with no `sms_application_sid` in front. Only then is the assignment
  `confirmed`; otherwise it is `failed` with `inbound_route_changed`.

Reconciliation repeats these checks for every confirmed sender twice a day.

## Reconciliation

`UsMessagingReconciliationService.sweep()` runs on the telephony worker's existing tick:

- It claims due records with `FOR UPDATE SKIP LOCKED`, pushing each out ten minutes first.
- Cadence: every 30 minutes while submitted, pending or action required; every 12 hours once
  approved; daily when rejected or suspended; never for drafts and final states.
- **Brands, campaigns, toll-free verifications, profiles:** status (a record the provider no longer
  has becomes `cancelled`).
- **Campaign senders:** in the service and inbound intact means `confirmed`; gone means `removed`;
  route changed means `failed`.
- **Lost operations:** resolved after a minute (after five for a `started` left by a crash).

The send path never asks the provider. Until reconciliation reads an approval, the record stays as
it was. `POST /messaging/us/registrations/:id/reconcile` refreshes one record on request, at most
once a minute.

Polling, not webhooks: no generic provider-event intake exists for these resources, and status
changes take hours to days.

## API

All routes are under `/dashboard/v1/messaging/us`. Reading needs `phone_number:read`; writing needs
`phone_number:write`. Writes are audited, with IDs and codes only, never registration numbers or
e-mails.

| Route | What |
| --- | --- |
| `GET /requirements` | Policy version, routes, grace date, account model, provider capabilities, sources |
| `POST /accounts/:providerAccountId/sync` | Discover profiles, brands, campaigns, sender assignments, verifications (read-only on the provider) |
| `GET /business-profiles`, `GET /brands`, `GET /brands/:id/use-cases` | Discovered records; the provider's own use cases, cached ten minutes |
| `GET/POST /campaigns`, `GET/PATCH /campaigns/:id` | Campaign drafts (no side effect) and records |
| `POST /campaigns/:id/submit` | Submit (Idempotency-Key, `acknowledgeFees`) |
| `POST /campaigns/:id/senders`, `DELETE /campaigns/:id/senders/:endpointId` | Attach / detach a sender (Idempotency-Key) |
| `GET/POST /toll-free-verifications`, `GET/PATCH /toll-free-verifications/:id` | Toll-free drafts and records |
| `POST /toll-free-verifications/:id/submit` | Submit, or resubmit a correctable rejection (Idempotency-Key) |
| `POST /registrations/:id/reconcile` | Refresh from the provider now |
| `GET /endpoint-report` | Every US sender with readiness, route, grace and checklist |

Endpoint readiness (`GET /dashboard/v1/messaging/endpoints`) adds `senderClass`, `route`,
`requirements` (each `met`, `pending`, `action_required`, `blocked` or `missing`) and `grace`.

## Dashboard

- **Number detail.** A number with SMS on shows the checklist from the backend and, for a US sender
  that is not ready, "Set up US messaging".
- **US messaging setup** (`/phone-numbers/us-messaging`). Everything shown is the backend's answer:
  - find registrations in the number's provider account
  - brand review status
  - campaigns, with "Attach this number" and "Refresh"
  - a campaign draft form (use cases fetched from the provider)
  - submission behind a fee acknowledgment
  - a toll-free verification form with save, submit and resubmit
  - rejection codes and whether correction is allowed.

  The wording is "Registration approved", "Under review", "Approval not verified" and the like; it
  never says "compliant".

## Live certification (owed)

Fake-tested only. A live certification, which needs the owner's approval:

1. On a real business account, `POST /accounts/:id/sync`. This is read-only on Twilio: it compares
   discovered profiles, brands, services, campaigns, senders and verifications with the Console.
2. Confirm that `findSender` shows each number's `sms_url` as Acalys' route.
3. Only with approval to spend money and submit real data: one campaign submission on an approved
   Console brand (this certifies `UsAppToPerson` for direct brands), one sender attach with
   inbound texts still arriving, and one toll-free verification.
