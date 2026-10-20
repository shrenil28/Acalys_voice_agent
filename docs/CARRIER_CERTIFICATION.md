# Carrier certification campaign (T6)

Vonage, Plivo, Vobiz, Exotel, Cloudonix and Asterisk are `implemented`: built and covered by
automated tests against fakes. Before any of them is `certified` it has to be run against a real
account, a real number and a real phone. This is one campaign for all of them; Telnyx has its own
runbook (`docs/TELNYX_CERTIFICATION.md`, `npm run telnyx:certify`) and is part of the same
campaign.

Each carrier has a **kit**: a read-only script pass plus the live-call steps below. The script
covers everything that needs only the carrier's API. The live steps settle the rest, each named
after the item in that carrier's "certification owed" list in
`docs/TELEPHONY_PLATFORM_IMPLEMENTATION.md` (section T6). A step that fails is a bug to fix before
certification, not a note to carry.

## Common set-up

- A **staging** Acalys deployment reachable over public HTTPS with:
  - `TELEPHONY_PUBLIC_BASE_URL` set to that address;
  - `INBOUND_TELEPHONY_TRANSPORT=livekit-sip`, and a LiveKit project the organization uses (for
    Exotel, Vobiz and Plivo numbers in India, an **India-hosted** LiveKit SIP project: see "India
    media anchoring" in the ledger);
  - the telephony worker running, and the runtime worker;
  - `TRUNK_FIRST_ADMISSION_ENABLED=true` for Exotel and Asterisk;
  - for outbound: `TELEPHONY_OUTBOUND_ENABLED` on and the organization's outbound calling policy
    enabled by an operator, with the test destination's country allowed.
- A published Assistant, and a phone to call from and answer.
- One real account per carrier and **one number on it that is not in live use** (Asterisk: a PBX
  you control).
- Database read access to the deployment, for the evidence queries.
- The outbound path needs a number that is allowed to be a caller ID on that carrier (see each
  carrier's step).

Never paste a credential into a chat, a ticket or a shell command line.

### The script pass (no calls, changes nothing)

For each carrier, write the exact credential JSON Acalys stores for its account
(`backend/src/modules/telephony/providers/<carrier>/*-credentials.ts`) into a file outside the
repository, then from `backend/`:

```sh
export CARRIER_CREDENTIALS_FILE=~/certify/vonage.json     # from a file, not typed
export CARRIER_TEST_NUMBER=+91...                         # a number on that account
# After step 1 below, also:
export CARRIER_APPLICATION_ID=tcapp_...                   # the id in telephony_carrier_applications
export TELEPHONY_PUBLIC_BASE_URL=https://...
npm run carrier:certify -- vonage        # or plivo | vobiz | exotel | cloudonix | asterisk
```

It prints one line per check and never a credential, number, address or carrier id:

| Check | Meaning |
| --- | --- |
| credentials have the shape Acalys stores | the file parses under the carrier's schema |
| credentials are accepted (read-only probe) | the carrier answers the probe with them |
| the application Acalys created has every required setting | after step 1: lists drifted settings by code |
| test number is on the account and can take voice calls | exists, voice-enabled, owned by this account |
| nothing on the number diverts calls | no forwarding that would bypass the application |
| test number routing (information) | not routed / routed to Acalys / routed elsewhere |
| carrier extras | Vonage: the trunk endpoint resolves; Cloudonix: the domain has one auto alias |
| MANUAL lines | what only a live call decides; each points at a step below |

The exit code is non-zero if any check FAILED.

### Evidence queries used throughout

```sql
-- The account's application (Vonage, Plivo, Vobiz, Cloudonix, Exotel's trunk)
SELECT status, failure_code, remote_application_id
  FROM telephony_carrier_applications WHERE provider_key = '<carrier>' AND deleted_at IS NULL;

-- A number's carrier half
SELECT carrier_provisioning_status, carrier_failure_code, carrier_owned_connection_id
  FROM phone_numbers WHERE provider = '<carrier>' AND number = '+...';

-- Calls in, newest first
SELECT provider_call_id, state, refusal_code, failure_code
  FROM inbound_call_admissions WHERE provider = '<carrier>' ORDER BY received_at DESC LIMIT 10;
SELECT event_kind, outcome, identity_source
  FROM carrier_webhook_events WHERE provider = '<carrier>' ORDER BY first_received_at DESC LIMIT 10;

-- The address-trusted LiveKit trunk (Vonage, Vobiz, Exotel; Asterisk's is per account)
SELECT trust_key, status FROM livekit_sip_ip_trunks WHERE status <> 'retired';

-- Outbound
SELECT status, failure_code FROM telephony_outbound_trunk_bindings
 WHERE provider_key = '<carrier>' AND deleted_at IS NULL;

-- Cost
SELECT cost_state, cost_micros, cost_currency FROM call_carrier_facts
 WHERE provider = '<carrier>' ORDER BY created_at DESC LIMIT 5;
SELECT provider_leg_id, cost_micros FROM call_carrier_cost_parts ORDER BY reported_at DESC LIMIT 10;
```

## Vonage

You need: an API key and secret, the account's **signature secret** (Dashboard → Settings → API
settings), one Vonage number with voice, and, for outbound, a SIP trunk made in the dashboard
(Build → Voice → SIP: a domain, a digest credential, the number attached as caller ID).

### Vonage 1: Import

Dashboard: **Phone Numbers → Import → Vonage**: number, API key, API secret, signature secret.
Within about a minute Acalys creates the Voice application (`acalys-tcapp_…`), links the number to
it, and builds the address trunk for `carrier:vonage`. Then run the script pass with
`CARRIER_APPLICATION_ID` set.

**Pass:** application `ready`; number `ready`; the script reports no drift and "routed to Acalys'
application"; the address trunk for `carrier:vonage` is `ready`. **Also:**
`signed_callbacks` is on in the Vonage dashboard's application view (assumption: settable through
the API), and the number's `app_id` is the application (assumption: `app_id` and the callback
fields are accepted together).

### Vonage 2: Inbound call

Call the number. **Pass:** the Assistant answers and a conversation works.

Settles: signature secret verifies a real callback; `payload_hash` is the lower-case hex SHA-256
of the body; whether the JWT carries `application_id`; the answer request's `to`, `from`,
`conversation_uuid`; the connect leg reports `answered` with the caller's conversation; the
caller's `completed` has `duration`.

```sql
-- expect: inbound_call / answer_requested, then voice_status settled_answered ... settled_terminal
```

**Also record** the source address LiveKit logged for the INVITE, and check it is inside
`216.147.0.0/18` or `168.100.64.0/18`. LiveKit must accept it through the address trunk; if the
call never reaches a room, the ranges are wrong or incomplete: update
`inboundSignalling` in the spec (source and date) and re-run.

| What you see | Meaning |
| --- | --- |
| Vonage's webhook log shows 403 on the answer URL; no ledger row | signature secret wrong, `payload_hash` missing/different, or the body was altered: capture one JWT's claim names (not values) |
| answer 200 with an NCCO, caller hears nothing, no `voice_status` | the INVITE was refused by LiveKit: source address outside the trusted ranges |
| connect leg `failed`/`rejected` | Vonage rejected the `from`: `from` must be one of the account's numbers |
| `answered` never arrives, call works | the connect event carries another conversation id: compare it to the answer request's |

### Vonage 3: Refusal

Remove the number's routing (no Assistant) and call. **Pass:** the caller is dropped without being
answered, and Vonage's call record shows no charge. This settles "a 403 from the answer URL drops
the call unanswered and unbilled". If the call is answered or billed, the refusal must change
(for example to a connect that fails immediately) before certification.

### Vonage 4: Hangups

Assistant ends the call: your phone disconnects within about two seconds and `voice_status`
`settled_terminal` is recorded. Caller hangs up: the Call ends in Acalys within seconds.

### Vonage 5: Outbound through the SIP trunk

Declare the trunk on the account (`sipTrunk` in the provider-accounts API), then place an
outbound call from the number to your phone.

**Pass:** the binding is `ready`; your phone rings showing the Vonage number; LiveKit's trunk
dials `<domain>.sip-<region>.vonage.com:5060` over TCP. Settles the digest realm and username
Vonage expects, that the caller ID must be attached to the trunk (test an unattached number:
expect a refusal), the `From`/`To` formats, and whether the trunk's ACL (if set) blocks LiveKit.
Try TLS on 5061 manually with a softphone or `sipsak` if you intend to switch: the pass uses TCP.

### Vonage 6: Cost

Five minutes after an inbound call ends:

```sql
-- expect: 'priced', cost_currency 'EUR', and an amount matching the Vonage call record
-- expect: a part for the caller's leg and one for the leg into LiveKit
```

**Settles the currency assumption**: the amount must match the Vonage dashboard's charge for the
call **in the account's billing currency**. If the account is billed in anything but euros, stop:
`VONAGE_PRICE_CURRENCY` is wrong for it. Outbound calls show `unavailable` /
`no_carrier_call_id`; that is expected.

### Vonage 7: Release

Delete the number in Acalys. **Pass:** within a minute its `app_id` is cleared at Vonage (settles
"`app_id: \"\"` detaches a number"), and a number the owner had pointed elsewhere first is left
alone.

## Plivo

You need: an Auth ID (`MA…`/`SA…`), its Auth Token, one Plivo number, and (outbound) Zentrunk
enabled on the account.

### Plivo 1: Import and script pass

Import the number (**Phone Numbers → Import → Plivo**). **Pass:** application `ready`, number
`ready`, script shows no drift.

### Plivo 2: Inbound call

Call the number. **Pass:** answered, conversation works. Settles `<Dial><User>` to a SIP URI with
`;transport=tcp`. If the leg never reaches LiveKit, check Plivo's debug log for the dial's hangup
cause code (Plivo's four-digit codes: 2070 means an India media-anchoring violation).

### Plivo 3: Detach and unavailable answer

- **Release** the number. **Pass:** its `app_id` is empty at Plivo (settles `app_id: ""`).
- **503 handling:** on staging set `INBOUND_TELEPHONY_TRANSPORT=disabled`, restart the API, call
  the number, and record what the caller hears and whether Plivo retries. Restore the setting.
  Acalys answers 503 with no XML when it cannot decide.

### Plivo 4: Outbound

Place an outbound call. **Pass:** a Zentrunk trunk-and-credential pair appears
(`acalys-outbound-…-trunk:g1`), your phone rings with the number as caller ID. Rotate the secret
once from the operator tooling: **pass** if the new pair is created, LiveKit moves, and the old
pair is deleted with no dropped test call in between.

## Vobiz

You need: an Auth ID (`MA_…`/`SA_…`) and token, **callback credentials set in the Vobiz console**
(without them Vobiz sends unsigned callbacks and Acalys refuses them: the log shows
`vobiz_callback_unsigned`), and one DID.

### Vobiz 1: Import and script pass

**Pass:** application `ready`, number `ready`, address trunk for `carrier:vobiz` `ready`.
The script also settles account IP-auth (`ip_auth_enabled`) not blocking Acalys' API calls: it
would fail the probe.

### Vobiz 2: Inbound call

Call the DID. **Pass:** answered. Settles: signature headers present, and whether a retry reuses
its nonce (place two calls, then look for repeated rows in `carrier_webhook_nonces`); `To`/`From`
formats; the live-call API returns 404 promptly after hangup; `<User>` with `;transport=tcp`; and
that LiveKit selects the address trunk for Vobiz's IPs (the call reaches a room). Refuse one call
(no Assistant): **pass** if the caller is dropped and not billed.

### Vobiz 4: Outbound

**Pass:** an owned trunk `acalys-outbound-<id>` is created; LiveKit dials its
`<trunk_id>.sip.vobiz.ai` over UDP; the credential authenticates; the caller ID is a DID on the
account (test a non-DID: expect a refusal); a concurrency above 10 is accepted. Record whether an
India destination hits a media-anchoring refusal.

## Exotel

You need: an account SID, API key and token, the cluster (Mumbai), one ExoPhone, an India-hosted
LiveKit SIP project, and access to App Bazaar.

### Exotel 1: Import and script pass

**Pass:** the owned trunk (`acalys_…`) is `ready`, its destination is the organization's LiveKit
SIP host, the ExoPhone is mapped to it. The dashboard's number page now shows the **trunk SID**.

Then build the flow: in App Bazaar, a flow whose **Connect** applet dials `sip:<trunk SID>` (the
number page shows the exact address), and point the ExoPhone at that flow.

### Exotel 2: Inbound call

Call the ExoPhone. **Pass:** answered. Settles: `sip.trunkPhoneNumber` carries the ExoPhone in a
parseable form (a call reaching a room proves it: trunk-first admission needs it); LiveKit picks
the Exotel address trunk for Exotel's source IPs; TCP 5060 is accepted.

```sql
SELECT state, outcome_code FROM sip_trunk_first_arrivals ORDER BY received_at DESC LIMIT 5;
-- expect: admitted
```

### Exotel 3: Refusal

Call an ExoPhone with no Assistant. **Pass:** the caller is never answered (Exotel sees an
unanswered Connect): LiveKit keeps the participant ringing and removing it rejects the INVITE.
Settles "LiveKit keeps an inbound participant ringing until agent audio".

### Exotel 4: Outbound

**Pass:** the digest credential on the account's trunk authenticates at `in.voip.exotel.com:5070`
over TCP; the caller ID is an ExoPhone **mapped to the trunk** (test an unmapped one: expect a
refusal); Acalys' generated 39-character password is accepted; record the credentials list and
create payload field names if the binding fails. Record whether India media anchoring rejects the
leg.

### Exotel 5: Cost

Per-call cost needs the CallSid on the SIP leg. Capture the SIP headers of one inbound and one
outbound INVITE (LiveKit participant attributes) and record whether a CallSid is present.

## Cloudonix

You need: the domain name and a domain API key, one DNID, and (outbound) border-to-border calls
enabled in the Cloudonix cockpit and one active `auto` alias (the script checks it).

### Cloudonix 1: Import and script pass

**Pass:** application `ready`, the exact DNID bound, script shows no drift. The script's alias
check settles the `aliases[].type == "auto"` shape.

### Cloudonix 2: Inbound call

Call the DNID. **Pass:** answered. Settles: the session object's `url`, `direction` (`Inbound`),
`destination` and `callerId` (digits), `endTime` null while live; `Session` equals the session
token; the domain key can read sessions; JSON versus form body; `<Sip>` digest to LiveKit over TCP;
an exact DNID wins over a pattern. Refuse one call: **pass** if `<Reject>` first is unbilled.

### Cloudonix 3: Outbound

**Pass:** LiveKit dials the alias with no credential and your phone rings. Record TCP versus UDP,
the caller ID from LiveKit's `From`, that a call is **refused without the two domain settings**
(turn one off and retry), and whether the alias can be regenerated to rotate it. Cloudonix has no
cost API; cost stays unavailable.

## Asterisk (a customer's PBX)

You need: an Asterisk (or any SIP PBX) with a public address, PJSIP trunks in both directions
(`outbound_auth` for calls to Acalys; an endpoint LiveKit dials), and a connection declared in
Acalys with the PBX's public signalling addresses and both digests.

### Asterisk 1: Import and script pass

**Pass:** the script's probe accepts the host (public addresses only) and the address trunk for
`pbx:<account>` is `ready`. The dashboard shows the Acalys SIP host to dial.

### Asterisk 2: Inbound call

Dial the number from the PBX to `sip:<number>@<Acalys SIP host>`. **Pass:** answered. Settles: a
PJSIP `outbound_auth` answers LiveKit's challenge on the address-plus-digest trunk over UDP, TCP
and TLS (repeat per transport); `sip.trunkPhoneNumber` carries the E.164 the dialplan sends; a
number in national form is refused (international numbers only).

### Asterisk 3: Outbound

Place an outbound call to your phone. **Pass:** the binding is `ready`; LiveKit's digest is
accepted by PJSIP over the declared transport; the caller ID appears as sent in `From`. Repeat
with the PBX behind NAT and record any media-address problem. Change the host's DNS to a private
address on a test name: **pass** if the binding stops with `pbx_host_not_public`.

## Recording the result

One row per carrier per step, kept with the release evidence:

| Carrier | Step | Result | Date | Notes |
| --- | --- | --- | --- | --- |
| | script pass | | | |
| | inbound | | | |
| | refusal | | | |
| | hangups | | | |
| | outbound | | | |
| | cost | | | |
| | release | | | |

When a carrier's rows all pass, mark its tested capabilities `certified` in
`backend/src/modules/telephony/providers/telephony-provider-specs.ts` with `evidence` pointing at
this record, update the tripwire test (`records no production certification until real-PSTN
evidence exists`), and regenerate the matrix with `npm run telephony:matrix`. Resolve each
"certification owed" item in the ledger with the result, and fix the code or the documented
assumption it disproved (for example Vonage's ranges or currency) in the same change.
