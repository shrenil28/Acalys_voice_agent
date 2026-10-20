# Runbook — moving phone-number carrier credentials onto provider accounts

Operator procedure for T1 "Safe migration from credentials duplicated per phone number"
(migration `0104_phone_number_provider_accounts.sql`).

Before this change every registered phone number held its own encrypted copy of its carrier
credentials, so rotating one Twilio token meant replacing a secret on every number. After it,
a number references a **telephony provider account**, and the account holds the credentials once.

Deploying the code changes nothing about existing numbers. New registrations use accounts right
away; existing numbers keep authenticating with their own copy until this procedure moves them.

---

## What the migration does

For each active Twilio registration that still holds a per-number credential envelope, in its
own transaction:

1. Lock the number and decrypt its envelope exactly as the carrier webhook and provisioning do.
2. Check the credentials against the account schema. A document the account reader would refuse
   is **skipped**, so a working number is never moved onto credentials that would fail.
3. Find the organization's active account holding **exactly** the same credentials, or create
   one named `Twilio account`, `Twilio account 2`, …. Numbers that share a Twilio account SID
   but have **different tokens** go to different accounts. One of those tokens may be stale, and
   merging them would silently change which token authenticates a live number.
4. In one `UPDATE`, point the number at the account and erase its private envelope. Every reader
   sees either the old envelope or the account, never neither.
5. Write an audit row and an internal `phone_number.provider_account_adopted` event. Neither
   contains credential material.

Not moved:

- **Numbers awaiting teardown** (deleted but not yet deprovisioned). The deprovision worker is
  using their envelope right now, and they finish on it.
- **Unsupported providers** (historical Vonage/Telnyx rows). No carrier path reads them.
- **Unreadable or incompatible envelopes.** Reported and skipped; the number keeps working as
  before.

The database enforces the result: a number has at most one credential source, the account link
is written once and never cleared or moved, and an account cannot be deleted while a number that
has not finished teardown references it.

---

## Commands

```bash
npm run telephony:accounts:migrate -- preflight [--org <orgId>]                # counts only
npm run telephony:accounts:migrate -- migrate [--org <orgId>] [--batch <n>]    # move numbers
npm run telephony:accounts:migrate -- verify [--org <orgId>]                   # gate for removing legacy reads
```

In production images use `npm run telephony:accounts:migrate:prod -- …` (compiled output).

`migrate` exits with code 2 if any number was skipped as unreadable or incompatible.

## Procedure

1. **Preflight.** Run `preflight` and record the counts in the change ticket. The output
   contains counts only.
2. **Canary.** Run `migrate --org <internal org>` for one internal organization. Place a test
   call to a migrated number and confirm it rings through. Check that
   `migrated + skipped = scanned`.
3. **Fleet.** Run `migrate` without `--org`. It is safe to interrupt and re-run, because
   migrated numbers are no longer eligible. Re-run until `scanned` equals only the known skips.
4. **Skipped numbers.** For each unreadable or incompatible number, ask the customer to
   re-register it with valid credentials, or delete it.
5. **Verify.** Run `verify` in every environment. It passes only when no active number and no
   number awaiting teardown still holds a per-number envelope.

## Rollback

- **Before any `migrate`:** redeploy the previous release. Nothing was changed.
- **After `migrate`:** do **not** roll back to a release older than 0104. Those releases read
  only per-number envelopes, and migrated numbers no longer have one, so their webhooks would be
  rejected. Roll forward instead. This release still reads legacy envelopes, so a partially
  migrated fleet is fully supported.

## Removing the legacy read path

This is a separate code change. It may land only after `verify` passes in every environment.
It deletes the legacy branch of `TelephonyCarrierCredentialResolver` and the
`phone_number_provider_secret` encryption domain once no row holds that ciphertext.
