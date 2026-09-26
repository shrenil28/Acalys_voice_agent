# Runbook: carrier usage and invoice reconciliation

Compares what the carrier billed with what Acalys measured. The command is read-only: it
writes nothing, changes no Call and corrects no figure.

```
npm run telephony:carrier:reconcile -- --from 2026-09-01 --to 2026-10-01 [--org <orgId>] [--invoice]
```

`--from` is the first UTC day and is included. `--to` is the day after the last and is
excluded. A window can cover up to 93 days. The command prints one JSON report and never a
phone number, name or credential.

## Reading the report

`calls.byClass` counts ended phone Calls by how the carrier's record compares with Acalys'
measured `duration_ms`:

| Class | Meaning | Action |
| --- | --- | --- |
| `matched` | Durations agree within max(5 s, 5%) | None |
| `duration_drift` | They disagree by more | Check the samples: carrier answer earlier than the media bridge, a hung leg, clock trouble |
| `not_connected` | The carrier says it never connected | None, unless it was billed |
| `carrier_pending` | No final carrier record yet | Rerun later; the worker keeps looking for up to 24 h |
| `carrier_unavailable` | It will not come (see `call_carrier_facts.cost_unavailable_reason`) | `not_found` or `carrier_unreachable` on many Calls means an account or credential problem |
| `no_carrier_facts` | The worker has not reached the Call, or the Call predates T4 | Check that the telephony worker is running |
| `acalys_duration_missing` | The carrier billed a connected Call that Acalys has no duration for | Investigate: a Call ended without runtime completion |

`calls.samples` lists up to 20 Call ids for each class that needs a look.

`totals` shows the carrier's cost per organization and currency, in micro-units. It also shows
billed seconds on each side.

With `--invoice`, `invoice` sets each carrier account's priced per-call facts beside the
carrier's own usage records for the same days. For Twilio these are the `calls`,
`trunking-origination` and `trunking-termination` categories. Read it as evidence, not a
pass/fail check: an account can carry traffic Acalys did not place, and categories can
overlap. Which categories Acalys traffic falls under is confirmed during carrier certification.

## Limits

- The facts sweep only seeds Calls that ended within the last 72 hours. Older Calls that were
  never swept stay in `no_carrier_facts`.
- Legacy numbers that still hold their own credential envelope have no carrier account id.
  They appear in the per-Call counts and `totals`, but not in `invoice`.
