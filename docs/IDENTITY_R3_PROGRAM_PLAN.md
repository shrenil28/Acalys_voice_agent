# R3 identity: program plan

Production readiness R3 (P0, account security). Owner decision, 15 September 2026: **all four capabilities are in the first release** — email verification, password reset and change, invitations and roles, and MFA (TOTP).

Supporting decisions (16 September 2026):

- **Email:** generic SMTP, behind an `EmailTransport` interface, with a durable transactional email outbox.
- **Unverified accounts:** may sign in, but act on nothing.
- **MFA:** optional per user; an organization can require it.
- **Roles:** the existing five — owner, admin, editor, viewer, billing.

Each slice is one branch, one PR, and is accepted only when all six `ci.yml` jobs pass locally on its head, with mutation evidence in the audit's remediation log.

## Slice 1 — EmailTransport and the transactional email outbox (this branch)

The foundation every other slice sends through. No user-facing route changes.

- **`EmailTransport`** interface plus an injection token, modelled on `WEBHOOK_SENDER`: one `send()` returning a delivered or failed result, with `retryable` on failure. Implementations own their own timeouts.
- **Transports:**
  - generic SMTP (the production transport);
  - a log transport for development, which records that a message would have been sent and never opens a socket.
- **Outbox table `transactional_emails`** (migration 0095): the message, its state, attempt count, lease and backoff. A send is enqueued in the same transaction as the state change that caused it, so an email is never sent for a signup that rolled back, and never lost once one committed.
- **Publisher:** claims one row at a time with a lease, sends, then records the outcome. It retries a retryable failure with exponential backoff and jitter, and dead-letters after the attempt budget. It follows `OutboxPublisherService` rather than inventing a second delivery pattern.
- **Bodies are cleared on success.** Verification and reset messages contain live links. The row keeps kind, recipient, state and timing for operators; the body is removed once it has been handed to the transport, so the database does not hold usable credentials for longer than delivery takes.
- **Runs in the API process** behind an environment flag, the way the webhook publisher does.

**Out of slice 1:** templates for specific messages, and any route that sends one. Slice 1 ships the pipe and its tests.

## Slice 2 — Email verification

- Token table with hashed tokens, single use, expiry, and a resend path that is rate limited.
- A verification email is enqueued on signup, through slice 1.
- **Gate:** an unverified account signs in and reads, and every mutating route refuses with a named error. The gate is enforced server-side; the dashboard reflects it.

## Slice 3 — Password reset and change

- Reset request, always answering the same way whether or not the address exists.
- Hashed, single-use, expiring tokens; every session revoked on a completed reset.
- Password change for a signed-in user requires the current password.

## Slice 4 — Invitations, roles and members

- Invite by email with one of the five roles; accept, decline, revoke and resend.
- Member list, role change and removal, with the last owner protected.
- Every change is audited.

## Slice 5 — MFA (TOTP)

- Enrolment with a verified first code, recovery codes shown once and stored hashed.
- Optional per user; an organization can require it, and a required organization refuses a session without it.
- Login becomes two-step where MFA is enabled.

## Order and why

Slice 1 first, because slices 2 to 4 all send mail and would otherwise each invent their own delivery. Verification before reset, because both share the token machinery and verification proves the address. Invitations after that, since an invitation is an unverified address plus a role. MFA last, as it changes the login flow itself and is safest once recovery by email exists.
