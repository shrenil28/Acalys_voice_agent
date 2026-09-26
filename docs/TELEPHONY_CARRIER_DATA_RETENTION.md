# Telephony carrier data: redaction and retention

Status: implemented on `phase/telephony-platform` (T4). This document is the policy.
`backend/tests/unit/carrier-ingress-redaction.spec.ts` and the migration contract tests
enforce it.

Carrier webhooks and call records carry personal data: the caller's and callee's numbers,
caller names and locations, forwarding numbers and digits pressed. They also carry account
identifiers. This policy says what Acalys keeps from them, in what form, where, and for how long.

## What is never stored or logged

- Raw request bodies. Carrier routes keep the bytes in memory only for as long as the request
  runs, to verify the signature. No other route retains a raw body at all.
- Phone numbers, caller names or locations, forwarding numbers, digits, or STIR/SHAKEN
  attestation text in the event ledger or the carrier facts.
- Signatures, auth tokens, SIP passwords or any decrypted credential.
- Anything from a request that failed authentication. Nothing is written for it, including a
  ledger row, an admission, a Call or a log line.

The carrier ingress and facts paths have no logger. A failure there is reported as a closed
code or an HTTP status, never as provider text. The structural test fails if a logger or
`console` call is added to them.

The Call itself still holds the numbers it needs to function (`calls.caller_number`,
`calls.customer_phone`) under the Call's own retention. This policy covers what carrier
ingress adds on top of that.

## Data classes

| Data | Where | Content | Class (owner decision R9) | Retention |
| --- | --- | --- | --- | --- |
| Carrier event ledger | `carrier_webhook_events` (0113) | Event identity (digest or signed provider id), unsigned delivery token, provider sequence and timestamp, redacted facts (status, duration, SIP code, answered-by), delivery count, processing outcome | Logs (forensic) | `CARRIER_EVENT_RETENTION_DAYS`, 30 days by default, range 1 to 3650. `retain_until` is fixed when the row is written. The telephony worker deletes expired rows every tick, in bounded `SKIP LOCKED` batches. |
| Carrier call facts | `call_carrier_facts` (0114) | Final status, duration, SIP code, answered-by, carrier price in micro-units, currency | Call metadata | Kept with the Call and deleted with it (`ON DELETE CASCADE`). R9 keeps Call metadata (status, duration, cost). |
| Inbound admissions | `inbound_call_admissions` | Carrier call id, admission state, closed refusal and failure codes | Call metadata | Kept with the Call's history. |

Deleting an organization deletes all three (`ON DELETE CASCADE` from `organizations`).

## Per-organization retention

R9 lets an organization choose its own retention for each class, from 1 day up to "keep until
deleted". That configuration framework is not built yet. Until it is, the ledger's period is the
deployment setting above, and the default matches R9's default for logs.

When the R9 round adds organization retention for logs, `CarrierEventLedgerService.record`
should compute `retain_until` from the organization's setting instead of the deployment default.
Every existing row already carries its own deadline, so the purge does not change. A "keep until
deleted" setting needs `retain_until` to become nullable, which is a migration in that round.

## Why the ledger is short-lived and the facts are not

The ledger answers forensic questions: which deliveries arrived, how many times, and what Acalys
did with them. Those questions are about recent operation, and the rows repeat what the
reconciled state already records. Carrier facts are billing evidence: what the carrier says the
call cost and how long it ran. They are reconciled against usage and invoices after the month
closes, so they stay with the Call.
