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

## Slice 2 — Email verification (delivered)

- Hashed single-use tokens, 24-hour expiry, bound to the address they were issued for, with a rate-limited resend that supersedes any outstanding link.
- The verification message is enqueued on signup, inside signup's own transaction, through slice 1.
- **Gate:** an unverified account signs in and reads, and every mutating route refuses with `EMAIL_NOT_VERIFIED`, enforced in `SessionAuthGuard` so later routes are covered by default.
  - Switching organizations stays allowed: it creates nothing and moves into an existing membership. Creating an organization is refused, being new tenant state.
- The session response carries `emailVerified`, so the dashboard can show the state rather than letting a customer discover it through a refusal. The banner itself is not in this slice.

## A note on `Acalys_IAM`

The repository contains `Acalys_IAM/` (gitignored): a production-grade authentication specification and a complete Next.js implementation of it, built for a **different** project. Owner direction, 16 September 2026: it is a reference, not a contract — this program continues as designed, and that codebase is consulted only where a pattern is genuinely useful. Its MFA (TOTP with backup codes) and invitation flows are worth reading before slices 4 and 5.

Where the two differ, this program's decisions stand: slice 2 verifies through a single-use link rather than the emailed OTP code that specification describes.

## Slice 3 — Password reset and change (delivered)

- Requesting a link answers the same way for a registered address, an unknown one and a disabled account, and mails only the first.
- Digest-only, single-use, one-hour tokens bound to the address they were sent to; asking again expires the previous link.
- A completed reset replaces the password, revokes EVERY session, clears the browser cookie, and confirms the address — an emailed link proves the same mailbox control verification proves.
- Changing a password requires the current one, keeps the caller signed in, revokes every other session, and is allowed before the address is confirmed.

## Slice 4 — Invitations, roles and members (delivered)

- Invite by address with one of the five roles; accept, decline, withdraw and resend. Re-inviting supersedes the live invitation, so one inbox never holds two redeemable links.
- An invitation is redeemable only by the account holding the address it was sent to; anything no longer valid answers identically.
- Member list, role change and removal. Only an owner grants or withdraws ownership, and the last owner can be neither demoted nor removed.
- Removal ends that organization's sessions through the membership foreign key's cascade, leaving the member's other organizations untouched.
- Every change is audited.

## Slice 5 — MFA (TOTP) (delivered)

- RFC 6238 implemented in-repo and proven against the RFC's published test vectors, rather than taken from an unaudited dependency. The secret is encrypted with the provider-credential keyring, bound to its user, and shown once.
- Enrolment is not in force until a code confirms it; recovery codes are issued once and stored as digests.
- Login is two-step where a factor exists: the password yields a challenge and no cookie, and the session is issued only after a code. Codes cannot be replayed, and guessing is bounded per challenge.
- Optional per person. An organization may require it: an unenrolled member reads but cannot change anything until they enrol, rather than being locked out. Owner-only to turn on.
- **Known gap:** losing both the phone and every recovery code has no administrative reset path. An organization enforcing MFA should know that before turning it on.

## Slice 6 — the dashboard for account security (delivered)

The screens for a person's own account, which slices 2, 3 and 5 deliberately left out.

- A login that returns a challenge is no longer treated as a session — the defect that arrived with slice 5 and would have made MFA unusable from the dashboard. The same card asks for the code, and accepts a recovery code.
- Public pages for the emailed links (`/verify-email`, `/reset-password`, `/forgot-password`), exempt from the sign-in redirect because whoever opens them may hold no session.
- Banners for the two states the session guard refuses on, so neither is first discovered through a failed save.
- Settings → Security: password change, and enrolment or removal of a second factor. The secret and the recovery codes are shown once and never stored, which a structure rule enforces.
- **Not included:** a QR code at enrolment. The setup key and `otpauth:` link are offered for manual entry; adding a QR dependency is an owner decision, recorded in the audit.

## Slice 7 — the dashboard for members and invitations (delivered)

The organization half, and the end of R3.

- The roster with role changes and removal, showing the server's rules — last owner, ownership, and who may grant what — and enforcing none of them in the browser.
- Invitations: send, resend, withdraw, and the history of those already answered.
- `/invitations/accept`, which needs a session and nothing more. Accepting does not move the session; the move is offered.
- The owner-only switch that requires a second factor of everyone, stated where the members it governs are listed.
- `/settings/members` leaves the hidden list; the `localStorage` roster and its invitation array are gone from the settings store.
- **Not included:** leaving an organization yourself. The server would allow it; the screen does not offer it, so a member who wants out asks an owner.

## R3 status

**Delivered.** Five backend slices, the account security screens (slice 6) and the membership screens (slice 7). The open items are recorded in the audit: no administrative reset when both a phone and every recovery code are lost, no QR code at enrolment, and no self-removal.

## Order and why

Slice 1 first, because slices 2 to 4 all send mail and would otherwise each invent their own delivery. Verification before reset, because both share the token machinery and verification proves the address. Invitations after that, since an invitation is an unverified address plus a role. MFA last, as it changes the login flow itself and is safest once recovery by email exists.
