# India messaging compliance (DLT)

Status: SMS phase 4B (2026-10-21), building on phase 4A (2026-10-05). Covers the India DLT
domain, the enforced India policy and its dated versions, the template and variable engine, the
PE–Telemarketer route model, how consent and network preferences fit in, and the transport.
**Exotel is the India domestic delivery provider** (outbound only; `EXOTEL_SMS_INTEGRATION.md`).
A Header on any other provider's account is still judged in full and then refused with
`INDIA_DELIVERY_PROVIDER_REQUIRED`: nothing is recorded or sent. No live text has been sent yet.

Read `SMS_PROVIDER_ARCHITECTURE.md` and `SMS_CONSENT_AND_COMPLIANCE.md` first. Acalys implements
compliance controls. It does not certify anyone's compliance, and nothing here is legal advice.

## Sources and what is in effect

The source ledger is `backend/src/modules/messaging/compliance/policies/india-policy-sources.ts`. It
was retrieved from trai.gov.in on 2026-10-05. A rule applies only while its source is in effect at
the time of the decision. Publication is never commencement: Acalys never treats "today is after
publication" as "in force".

| Source | Status | In effect from | What Acalys applies |
| --- | --- | --- | --- |
| TCCCPR 2018 (6 of 2018) | active | 2018-07-19 | Registered Sender (PE), Header and Content Template |
| Second Amendment 2025 (1 of 2025, notified 12 Feb 2025) | active | 2025-04-30 (conservative: 30 or 60 days after a February Gazette) | Categories; at most two Telemarketers; 7-day explicit service consent; 90-day consent re-acquisition wait; Header and Template deactivation after 90 days unused; more than 3 variables only with recorded justification and at least 30% fixed content; contiguous same-type variables only with justification; 30-character variables; one Template per Header; whitelisted URL/APK/OTT/callback-number scrubbing; preference scrubbing by the Access Provider |
| Directions of 16 Feb 2023 and 12 May 2023 (variables) | transitional | — | History only. The 2025 amendment's variable rules supersede them. |
| Direction of 18 Nov 2025 (pre-tagging) | active | 2026-02-16 (end of the logger-mode window) | Tags `#numeric#`, `#alphanumeric#` (40), `#url#`, `#urlott#`, `#cbn#`, `#email#`; a value that fails its tag is rejected |
| Third Amendment 2026 (05 of 2026, notified 18 Sep 2026): the phase 4A entry | future, no date | never | Kept exactly as phase 4A recorded it. Superseded by the three dated stages below. |
| Third Amendment, stage 1: everything except regs 4, 6, 8(a), 18 and the Annexure | active | **2026-10-29 00:00 IST** | Schedule II Note-3: BLOCK PROMO blocks promotional content only, so a preference refusal holds back promotional texts only (policy `2026-10-29.1`). The new consent, explicit-consent and service definitions (reg 2) change no Acalys gate: the 7-day explicit-consent validity is already enforced, and the Consent Register is not readable by Acalys. |
| Third Amendment, stage 2: regs 4, 6, 8(a), 18 | active | **2026-11-28 00:00 IST** | No SMS rule change. 8(a) (misused Header or Template suspended within six hours, plus Sender remediation) is Access Provider procedure; a suspended Header or Template is already refused. 6 (VNO interfaces) binds Access Providers. |
| Third Amendment, stage 2: regs 4 and 18 | active, **voice** | 2026-11-28 00:00 IST | Nothing for SMS. Reg 4 (declare A2P calls and CLI ranges to the OAP in advance) affects Acalys **outbound voice** and is owed separately. Reg 18 is an A2P call termination charge. |
| Third Amendment, Annexure | active | **2026-12-28 00:00 IST** | No SMS rule change. Reg 9(a) (appeals) and reg 11 (complaint corroboration; a template in a wrong category is blacklisted, and five in ninety days suspend the Sender) are Access Provider procedure; a blacklisted template is already refused. |
| Press Release 119/2026 | future, **voice** | — | Nothing. The 140xx and 1600xx/1601xx series are voice numbering, never SMS rules. |

The Third Amendment's commencement is counted from its Gazette publication: Gazette of India,
Extraordinary, Part III Section 4, 28 September 2026, `CG-DL-E-28092026-276548`. The phase brief
supplied that date and identifier; the TRAI PDF of 18 September 2026 is the "to be published"
copy, so neither appears in it. Each stage starts at 00:00 IST, which is 18:30 UTC the day
before, and is evaluated by the database's clock. Tests pin each boundary to the minute.

**Policy versions** (never edited once shipped; the registry picks the latest version that has started):

| Version | From (IST) | Adds |
| --- | --- | --- |
| `2026-10-05.1` | 5 Oct 2026 | Phase 4A |
| `2026-10-21.1` | 21 Oct 2026 | Preference hold: a refusal a provider reported holds back promotional and explicit-consent service texts in its category for the observation's lifetime (owner decision: 7 days) |
| `2026-10-29.1` | 29 Oct 2026 | Third Amendment stage 1: the hold applies to promotional texts only |

Stage 2 and the Annexure add no version, because they change no SMS rule Acalys applies.

## Records

Migration 0150 adds typed tables beside the generic registration lifecycle. Each typed record has
one `messaging_registrations` row of the same organization and kind, tied by foreign key. The
generic row owns status, source and the external id. The typed row owns what the India record is.
Relations between India records carry both the organization and the PE in their keys, so the
database itself refuses a Template on another PE's Header or a route on another PE's chain.

| Table | Holds |
| --- | --- |
| `india_principal_entities` | Legal name; the DLT Entity ID (only as issued) |
| `india_headers` | Up to 11 letters and digits, without the recipient-visible -P/-S/-T/-G suffix; category; DLT activity state; the endpoint it became |
| `india_content_templates` | Versioned; one Header; category; AST (`fixed` and `variable` segments); counts computed by Acalys; exception reference; activity state; frozen once filed |
| `india_content_template_variables` | Key, tag, max length per slot |
| `india_template_allowed_resources` | Literal domains, URLs, OTT/APK links and callback numbers, never patterns; `declared` until verified |
| `india_consent_templates` | Brand and scope a consent-seeking message names |
| `india_telemarketer_chains`, `..._hops` | The PE's chain (aggregator and delivery hops; the schema allows up to 4, the policy allows 1 of each) |
| `india_messaging_routes` | A Header sender's domestic route: PE, chain, status; `ready` only on verified evidence and with a chain (a database check) |

Templated sends add `template_id`, `template_version` and `rendered_body_sha256` to `sms_messages`.
Decisions add `template_id` and `template_version`. Variable values are never stored anywhere
except inside the body, under its retention rules.

**Identifiers.** Acalys never generates a PE ID, Header ID, Template ID, Consent Template ID or
chain reference. The business copies them from its DLT portal.

**Approval.** The business can only mark a record as filed (`submitted`). Approval comes only from
an Acalys operator who checked the DLT record (`manual_verified`), or from a provider in phase 4B.
A customer-reported approval (`external_portal`) is never usable.

**Freezing.** A trigger on `messaging_registrations` freezes a template's content as soon as its
registration is filed, whichever path filed it. Guards then refuse any change to its body, AST,
Header, category, version or variables. To change a filed template, create a new version.

**Existing IN endpoints** are not reinterpreted. An Indian number that is not a Header cannot text
Indian recipients under the enforced policy (`INDIA_HEADER_REQUIRED`).

## Senders

A Header becomes a sender when the business names one of its own provider accounts. The resulting
messaging endpoint has kind `alphanumeric`, country `IN`, sender class `dlt_header`, and no phone
number. It is outbound only: India two-way messaging is not offered. Its provider is the account's
provider.

- On **Exotel** (phase 4B), the Header uses the organization's existing Exotel connection. It sends
  only once an Acalys operator has verified its Sender ID on that account
  (`messaging_sender_transports`, `transport-verify`). Until then readiness is `action_required`
  with `policyReady: true`, and sends are refused with `SMS_SENDER_TRANSPORT_NOT_READY`.
- On any **other** provider, there is no India DLT adapter, so the policy's declared missing
  transport applies (below).

## The send path

A send names `{ endpointId, to, template: { id, variables } }`; `body` and `template` are mutually
exclusive. The generic core knows no country:

1. The sender is resolved. When its provider has no implemented transport, the core asks the
   sender's country policy whether it wants a **transport preflight**
   (`missingTransport(endpoint)`). India answers yes, but only for `dlt_header` senders. Every
   other sender is refused as not implemented, as before.
2. The template is rendered by the `MessageTemplateRegistry`. The India renderer finds the template
   only when it belongs to this very Header. Anything else is `SMS_TEMPLATE_NOT_FOUND`. Each value
   is validated against its slot and the verified whitelist **before** placement, and the fixed
   text goes through exactly as registered. Failures are carried as `(slot, code)`, never as
   values.
3. Jurisdiction facts are gathered by the `JURISDICTION_FACTS_GATHERERS` registry. The India
   gatherer reads the Header, PE, template, consent template, route and chain from local tables.
   It never fetches anything.
4. The engine decides. During a preflight it skips only the capability and binding checks, never
   suppression or policy.
5. Then the organization's SMS policy (switch, destinations, cap).
6. If allowed and in preflight: `409 INDIA_DELIVERY_PROVIDER_REQUIRED` (no India DLT adapter for the
   provider) or `409 SMS_SENDER_TRANSPORT_NOT_READY` (Exotel, but the Sender ID is not verified).
   The transaction rolls back, so no message, no reservation and no decision row is kept. Refusals
   are recorded as decisions, as for every send.
7. Otherwise, the sender's regulated identities must exist, or the send is refused with
   `409 SMS_SENDER_REGISTRATION_INCOMPLETE`. These are the PE's DLT Entity ID and the template's
   DLT Template ID, gathered by `IndiaFactsGatherer.transportParametersTx` from this Header's own
   PE and template. The message is then recorded as `requested`.
8. At dispatch, all of it is judged again: the policy, the transport (verified, enabled, no
   provider-proven mismatch) and the identities. The provider receives only what the dispatch
   transaction read. A PE suspended, a Header disabled, a template inactive, consent revoked, a
   route blocked, a chain invalidated or a transport switched off in between stops the text,
   unsent.

The India policy (`in-sms@2026-10-05.1`, in effect from 00:00 IST 5 Oct 2026) checks, upstream first:

- recipient suppression for the purpose;
- the destination: a Header never texts abroad (`DESTINATION_UNSUPPORTED`), and India's rules apply
  to Indian recipients;
- the sender is a registered Header, and its PE and Header are approved by a verified source and
  active on DLT;
- the body comes from a template (`INDIA_FREEFORM_SMS_NOT_ALLOWED`) of this Header, approved,
  frozen and active;
- the template's category matches its Header's and the stated purpose (`categoryCompatibility`; a
  marketing purpose never rides a transactional or service template, and the caller or model never
  picks the category);
- every variable is valid and every link or callback number is whitelisted;
- for `service_explicit`: a registered Consent Template, and a ledger grant through it
  (`evidenceType: india_consent_template`, `evidenceReference: <consent template id>`) at most 7 days
  old. A grant the business recorded within 90 days of the recipient's own revocation does not
  count (`INDIA_CONSENT_REACQUISITION_WAIT`). The recipient may opt back in themselves at any time.
- the route: a chain of at most one aggregator and one delivery Telemarketer, approved, and a route
  verified ready.

Preferences (DND categories) are held and scrubbed by the Access Provider. Acalys never claims a
recipient "allows" a category. An allowed decision carries
`india_preference_scrubbed_by_access_provider`.

**Preference refusals (phase 4B).** When a provider reports that the network refused a text for
the recipient's preference (Exotel `failed-dnd`, 23005), Acalys fails the message with
`recipient_preference_blocked`. It records one row in `messaging_preference_observations`:
recipient, the refused text's category, provider, provider code, observed time, and an expiry
seven days later. **It writes no consent event.** A DND refusal is not the recipient telling the
organization to stop. From version `2026-10-21.1`, an unexpired observation holds back further
texts in the same category to that recipient (`INDIA_RECIPIENT_PREFERENCE_BLOCKED`). That covers
promotional and explicit-consent service texts until 28 October, and promotional only from 29
October. It never covers transactional, implicit-service or government texts. Once the
observation expires, nothing is assumed.

**No compliance fallback.** A missing domestic route is never answered with an international one,
a US number, or another provider's sender. A US sender texting an Indian number is refused with
`INDIA_HEADER_REQUIRED`.

Public errors keep the generic codes (`SMS_COMPLIANCE_ACTION_REQUIRED`, `SMS_REGISTRATION_PENDING`
and so on). `details.requirement` carries the India code (`india-requirement-codes.ts`):
`INDIA_PRINCIPAL_ENTITY_REQUIRED/PENDING`, `INDIA_HEADER_REQUIRED/PENDING/INACTIVE`,
`INDIA_TEMPLATE_REQUIRED/PENDING/INACTIVE/CATEGORY_MISMATCH`,
`INDIA_TEMPLATE_VARIABLE_MISSING/INVALID/TYPE_MISMATCH`, `INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED`,
`INDIA_CONSENT_REQUIRED`, `INDIA_CONSENT_REACQUISITION_WAIT`,
`INDIA_TELEMARKETER_CHAIN_REQUIRED/PENDING`, `INDIA_ROUTE_REQUIRED/NOT_READY`,
`INDIA_FREEFORM_SMS_NOT_ALLOWED`, `INDIA_RECIPIENT_PREFERENCE_BLOCKED`.
`INDIA_DELIVERY_PROVIDER_REQUIRED` and `SMS_SENDER_TRANSPORT_NOT_READY` are the top-level codes
for a missing or unverified transport. Acalys never fabricates DND state: an observation exists
only when a provider reported one.

**The SMS Tool and the model.** A model may at most choose among registered templates and supply
values (a later Tool feature). It never writes the final body. Today's SMS Tool sends free-form
text, so from a Header it fails with `sms_template_required`.

**Preview.** `POST /dashboard/v1/messages/preview` runs the whole send, then rolls it back. It
returns the rendered body, its encoding and segments (GSM-7 160/153, UCS-2 70/67 in code units;
surrogate and escape pairs are never split; `sms-encoding.ts`), failed slots, the decision, the
organization's SMS policy and transport. `sent` is always `false`.

## Template structure rules

`india-template.ts` (pure) validates and measures a template:

- Every slot has a declared, tagged variable, used once.
- At most 3 variables, unless an exception reference is recorded. With more than 3, the fixed
  content must be at least 30% of the maximum length (fixed characters ÷ (fixed + every slot at
  its maximum)).
- Contiguous slots (adjacent, or separated only by spacing or punctuation) need an exception
  reference and must share one tag.
- Variables are 30 characters (40 for `#alphanumeric#`) unless an exception is recorded.
- There must be some fixed content.
- Characters are counted in code points on the server. A client's count is never trusted.

Variable values: `numeric` is digits only (a non-negative integer is accepted). `alphanumeric` is
letters of any script, digits and an ID's or name's spacing and punctuation, never anything that
looks like a link, a domain or an address. `url` and `urlott` must already be canonical
`http(s)` links (no credentials, no rewriting) on a verified whitelist entry. A domain also covers
its subdomains, never a lookalike suffix. `cbn` is a whitelisted callback number. Control and
invisible format characters (including U+2028/2029 and zero-width) are refused in every slot.

## API

`/dashboard/v1/messaging/india/*`: requirements, readiness, principal entities (and their
resources), headers (and `delivery`), consent templates, templates (validate, preview, versions,
submit), telemarketer chains, routes. Reading needs `phone_number:read`; writing needs
`phone_number:write`. Everything is tenant-scoped in the service and by foreign key. Audit
metadata holds identities and counts only, never template text, values, numbers or links.

**Operator CLI** (`npm run messaging:registration -- …`):

- `transition` approves PE, Header, Template, Consent Template and chain registrations.
- `india-route --status ready` verifies a route.
- `india-resource --verification manual_verified` verifies a whitelist entry.
- `india-header-activity` and `india-template-activity` record DLT activity states.
- `transport-verify --verified yes --account-messaging enabled` verifies a Header's Sender ID on
  its provider account (phase 4B).

Every change names `--by` and is audited.

**Readiness** is never "ready" without a transport. `policyReady` is the policy alone. On a provider
with no India DLT adapter, a Header whose records are all met reads `blocked` with
`delivery_provider_not_implemented` ("Delivery provider not configured"). On Exotel it reads
`action_required` until the Sender ID is verified ("Exotel setup action required"), and then `ready`
("Messaging ready"). Readiness also reports the delivery account and the transport: provider,
outbound, inbound (`false`), two-way (`false`), delivery receipts and certification. Diagnostics
are at `GET /dashboard/v1/messaging/endpoints/{id}/transport`. The requirements endpoint lists the
India DLT delivery providers and the policy version in effect.

## Dashboard

`/phone-numbers/india-messaging` covers:

- the Principal Entity;
- Headers and each Header's delivery account;
- a structured template editor: fixed text and tagged slots, checked by the backend as they change;
- template preview with values, marked "Not sent";
- the Telemarketer chain and route;
- each Header's readiness checklist, and its delivery: provider, the existing account and its
  region, Sender ID verification, delivery reports, certification, and always "Outbound SMS:
  Supported / Inbound SMS: Not supported / Two-way SMS: Not supported". The owner can pause and
  resume a Header's sending. No reply keyword is shown, because a Header cannot receive one.

It offers "Mark as filed on DLT", never "approve".

## Not done

- India inbound and two-way messaging.
- Consent seeking through 127xxx.
- Explicit-consent templates from the dashboard. The API supports them; the dashboard points to
  support.
- Model-selected templates in the SMS Tool. From a Header, the Tool still fails with
  `sms_template_required`.
- Bulk and scheduled campaign sending; India provider failover; a second India domestic provider.
- The Third Amendment's A2P voice-call declaration (reg 4, from 28 Nov 2026) for Acalys outbound
  voice.
- Live certification with a real DLT registration (run-book in `EXOTEL_SMS_INTEGRATION.md`).
