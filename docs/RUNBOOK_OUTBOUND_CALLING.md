# Runbook — enabling outbound phone calling

Outbound PSTN calling (T3) is off by default. Two switches must both be on for an
organization to place outbound phone Calls:

1. **Deployment:** `TELEPHONY_OUTBOUND_ENABLED=true`. With it off, admission refuses
   outbound phone Calls exactly as before, and the provider catalogue does not advertise
   outbound voice.
2. **Organization:** an operator-set policy row, created and changed only with the CLI
   below. Every change names the operator and is audited
   (`organization.outbound_calling_policy.updated`).

## Prerequisites per organization

- A registered phone number backed by a telephony provider account. Legacy registrations
  cannot dial: they hold no carrier credentials.
- A ready outbound trunk binding for that account in the organization's LiveKit project. The
  first outbound Call requests one automatically and is retried until it is ready. Watch the
  `telephony.outbound_trunk.*` durable jobs.

## Commands

```bash
npm run telephony:outbound:policy -- show    --org <orgId>
npm run telephony:outbound:policy -- enable  --org <orgId> --by <operator> [--countries 1,44] [--calls-per-minute 10] [--daily-minutes 60]
npm run telephony:outbound:policy -- set     --org <orgId> --by <operator> [--countries ...] [--calls-per-minute ...] [--daily-minutes ...]
npm run telephony:outbound:policy -- disable --org <orgId> --by <operator>
```

Use `telephony:outbound:policy:prod` in production images.

## What the policy enforces

| Control | Default | Where it is enforced |
|---|---|---|
| Enabled | off | admission and again at dial time |
| Country calling codes | `1` | admission and dial; premium-rate and satellite ranges (`+1900`, `+1976`, `+870`, `+881`–`+883`, `+888`, `+979`) are always refused |
| Calls per rolling minute | 10 | dial time; excess dials wait and are retried |
| Daily outbound minutes (UTC day) | 60 | dial time; each dial reserves its maximum duration until its Call ends, then counts actual connected minutes |

Concurrency is not part of this policy. Inbound, outbound and web Calls share the
organization's single concurrency allocation.

## Rollback

Disable the organization, or turn the deployment switch off. New dials stop at their next dial
check. Calls already connected continue until they end, and outbound trunks are not torn down.
