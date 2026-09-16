-- ---------------------------------------------------------------------------
-- Production readiness R3, slice 1: the transactional email outbox
-- ---------------------------------------------------------------------------
--
-- Every account-security message (verification, password reset, invitation) is enqueued in the SAME
-- transaction as the state change that justifies it. A signup that rolls back sends nothing; a signup that
-- commits cannot lose its verification mail. Delivery then happens outside that transaction, so a slow or
-- unreachable SMTP server never holds a request open or fails a signup that already succeeded.
--
-- `org_id` and `user_id` are nullable on purpose: a verification message exists before its organization does,
-- and an invitation is addressed to someone who has no user row yet.
--
-- Bodies carry live links. `body_text` and `body_html` are cleared the moment a message is handed to the
-- transport (see the publisher), so the table does not keep usable credentials after delivery. What remains
-- is what an operator needs: kind, recipient, state, attempts and timing.
CREATE TYPE transactional_email_state AS ENUM ('pending', 'sending', 'sent', 'failed');

CREATE TABLE transactional_emails (
  id text PRIMARY KEY,
  org_id text REFERENCES organizations(id) ON DELETE CASCADE,
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  -- What the message is for, e.g. 'email.verification'. Kept as text, checked in the application, so a new
  -- message kind is one slice's change and not a migration on a hot table.
  kind text NOT NULL,
  recipient_email text NOT NULL,
  subject text NOT NULL,
  body_text text,
  body_html text,
  state transactional_email_state NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- Fences a claim: a lease that expired mid-send cannot have its outcome written by the old holder.
  claim_generation integer NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  leased_by text,
  sent_at timestamptz,
  last_error text,
  -- Deduplicates a resend the customer asked for twice: the same key for the same kind and recipient is one
  -- message. NULL means "no deduplication", which is why the index is partial.
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transactional_emails_sent_chk CHECK ((state = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT transactional_emails_lease_chk CHECK ((lease_expires_at IS NULL) = (leased_by IS NULL))
);

CREATE INDEX transactional_emails_claim_idx ON transactional_emails(available_at, created_at, id)
  WHERE state = 'pending';
CREATE INDEX transactional_emails_lease_recovery_idx ON transactional_emails(lease_expires_at)
  WHERE state = 'sending';
CREATE UNIQUE INDEX transactional_emails_idempotency_uidx ON transactional_emails(kind, recipient_email, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
