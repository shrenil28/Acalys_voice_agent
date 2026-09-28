# Telnyx certification runbook

Telnyx support is `implemented`: built and covered by automated tests against fakes. Before it
can be called `certified`, it has to be run against a real Telnyx account and a real phone
number. This runbook covers that, and confirms the four assumptions the implementation makes
that Telnyx's documentation does not settle:

1. A ringing inbound call accepts the `transfer` command without being answered first.
2. Transferring to a SIP URI (the LiveKit room) needs no outbound voice profile on the Call
   Control application.
3. Setting a number's `connection_id` to `""` detaches it.
4. When the LiveKit side of a call hangs up, Telnyx ends the caller's leg too.

It also captures the usage report's real shape, which the account usage adapter (ledger slice
5c) is waiting for.

## What you need

- A Telnyx account with an API v2 key, the account's public key (portal: **Keys & Credentials →
  Public Key**), and one phone number that is not in live use.
- A deployed Acalys backend reachable over public HTTPS, with:
  - `TELEPHONY_PUBLIC_BASE_URL` set to that address;
  - `INBOUND_TELEPHONY_TRANSPORT=livekit-sip`, and a LiveKit project the organization uses;
  - the telephony worker running.
- For outbound (step 6): `TELEPHONY_OUTBOUND_ENABLED` on, and the organization's outbound
  calling policy enabled by an operator.
- A phone to call from and to answer.
- Database read access to the deployment, for the evidence queries below.

Never paste the API key into a chat, a ticket or a shell command line. Put it in a file and
`source` it, or export it in a shell whose history is off.

## Step 1: API checks (no calls)

From `backend/`:

```sh
export TELNYX_API_KEY=...          # from a file, not typed
export TELNYX_PUBLIC_KEY=...
export TELNYX_TEST_NUMBER=+1...
npm run telnyx:certify -- --mutate --usage-shape
```

The script prints one line per check. It never prints the key, the public key, the number or a
cost.

- **Assumption 3** is decided here. `--mutate` sets the test number's `connection_id` to `""`,
  reads it back, and restores the original. The number cannot take calls for those few
  seconds. If the script says it could not restore, set the connection back in the portal to
  the id it prints.
- **The usage report shape** is written to `telnyx-usage-report-shape.json`: field names and
  types only, never values. Send that file to whoever implements slice 5c.
- The exit code is non-zero if any check failed.

## Step 2: Import the number

In the dashboard: **Phone Numbers → Import → Telnyx**. Enter the number, the API key and the
public key, and route the number to a published Assistant.

Within about a minute, Acalys creates a Call Control application in the account (named
`acalys-tcapp_…`) and points the number at it. Evidence:

```sql
SELECT status, failure_code, remote_application_id
  FROM telephony_carrier_applications WHERE provider_key = 'telnyx' AND deleted_at IS NULL;
-- expect: status = 'ready', failure_code IS NULL

SELECT carrier_provisioning_status, carrier_failure_code, carrier_owned_connection_id
  FROM phone_numbers WHERE provider = 'telnyx' AND number = '+1...';
-- expect: 'ready', NULL, and the application's remote id
```

In the portal, the number's connection should be that application, with call forwarding off.

## Step 3: Inbound call (assumptions 1 and 2)

Call the number from your phone. **Pass:** the Assistant answers and a conversation works.

Evidence, in order:

- **Worker log:** one `telnyx_command` line with `action: "transfer"` and `outcome: "sent"`.
- **Ledger:** the incoming call's event recorded:
  ```sql
  SELECT event_kind, outcome, facts FROM carrier_webhook_events
   WHERE provider = 'telnyx' ORDER BY first_received_at DESC LIMIT 10;
  -- expect: inbound_call / answer_requested, then voice_status / settled_answered
  ```
- **Admission and Call:**
  ```sql
  SELECT state FROM inbound_call_admissions WHERE provider = 'telnyx' ORDER BY received_at DESC LIMIT 1;
  -- expect: 'answered' (then 'provisioning'/'active' as the runtime joins)
  ```

If it fails, the signature says which assumption broke:

| What you see | Meaning |
| --- | --- |
| `telnyx_command` transfer with `outcome: "call_gone"` or `"refused"`, caller keeps ringing, then silence | **Assumption 1 fails**: Telnyx wants `answer` before `transfer`. |
| Transfer `sent`, then a `voice_status` with `settled_not_answered` and a `hangup` command in the log; the caller is disconnected | **Assumption 2 fails** (or LiveKit refused the leg): check the placed leg's hangup cause in the Telnyx call detail. A missing outbound voice profile shows up here. |
| No ledger row at all, and the Telnyx portal's webhook log shows 403s | **The public key is from another account** (step 2 of the import). Rotate the account with the right key. |
| No ledger row, and the portal shows no delivery | The application's events URL is not reachable: check `TELEPHONY_PUBLIC_BASE_URL`. |

## Step 4: Refusals

Remove the number's routing (no Assistant) and call again. **Pass:** the call is declined at
once, not rung out, and the log shows `telnyx_command` with `action: "reject:reject"` and
`outcome: "sent"`.

## Step 5: Hangups (assumption 4)

1. Call the number and let the Assistant end the call: use an End Call Tool, or an End Call
   Phrase from its settings. **Pass:** your phone disconnects within about two seconds, and the
   ledger records `voice_status` / `settled_terminal` for the call.
2. Call again and hang up yourself. **Pass:** the Call ends in Acalys within a few seconds.

**Assumption 4 fails** if, in the first case, your phone stays connected to silence after the
Assistant has left. Record how long it stays up.

## Step 6: Outbound

Place an outbound call from the Telnyx number to your phone, from the dashboard or the API.

The first call creates the outbound path: an outbound voice profile `acalys-outbound:lkout_…`
and a credential connection `acalys-outbound-auth:lkout_…:g1` in the account.

**Pass:**

- your phone rings, showing the Telnyx number as caller ID;
- the profile's allowed destinations are exactly the organization's allowed countries;
- the credential connection has SIP URI calling **disabled**.

```sql
SELECT status, failure_code FROM telephony_outbound_trunk_bindings
 WHERE provider_key = 'telnyx' AND deleted_at IS NULL;
-- expect: 'ready', NULL
```

Also try a number in a country the policy does not allow. **Pass:** Acalys refuses it before
dialling.

## Step 7: Cost

About five minutes after an inbound call from step 3 ends:

```sql
SELECT cost_state, cost_micros, cost_currency FROM call_carrier_facts
 WHERE provider = 'telnyx' ORDER BY created_at DESC LIMIT 5;
-- expect: 'priced', with an amount matching the Telnyx portal's call detail
SELECT provider_leg_id, cost_micros FROM call_carrier_cost_parts ORDER BY reported_at DESC LIMIT 10;
-- expect: a part for the caller's leg and one for the leg into LiveKit
```

Outbound calls show `unavailable` / `no_carrier_call_id`. That is expected: those calls carry no
Telnyx call id for Acalys to look up.

## Step 8: Release

Delete the number in Acalys. **Pass:** within a minute its connection in the portal is empty,
and a number that its owner had pointed at another connection first is left untouched.

## Recording the result

Fill in the table and keep it with the release evidence:

| Check | Result | Date | Notes |
| --- | --- | --- | --- |
| Step 1 script (incl. assumption 3) | | | |
| Assumption 1 | | | |
| Assumption 2 | | | |
| Assumption 4 | | | |
| Refusal | | | |
| Outbound | | | |
| Cost | | | |
| Release | | | |

When every row passes, mark the tested capabilities `certified` in
`backend/src/modules/telephony/providers/telephony-provider-specs.ts`. Point `evidence` at this
record, then update the tripwire test (`records no production certification until real-PSTN
evidence exists`) and regenerate the matrix with `npm run telephony:matrix`.

A failed assumption is a bug to fix before certification, not a note to carry. Its signature
above says where to start.
