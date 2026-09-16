-- ---------------------------------------------------------------------------
-- Production readiness R3, slice 2: email verification tokens
-- ---------------------------------------------------------------------------
--
-- The token itself is never stored. Only its SHA-256 digest is, so a database copy cannot be used to verify
-- anyone's address: the same rule the session table already follows for session tokens.
--
-- One row per issued token, single use. `consumed_at` records the moment it was spent.
--
-- "At most one live link per mailbox" is enforced when a token is ISSUED, not by an index: expressing
-- "unconsumed and unexpired" in a partial index would need now(), which Postgres will not accept there. So a
-- resend expires the user's outstanding tokens in the same transaction as the new one, and the service is the
-- single place that rule lives.
--
-- Rows are kept after consumption on purpose: "this address was verified by a token issued at T" is the
-- evidence behind an account's verified state, and slice 4's invitations will lean on the same shape.
CREATE TABLE email_verification_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The address the token was issued for. A user who changes their email before verifying must not have the
  -- old token verify the new address, so the value is bound here and re-checked on consumption.
  email_normalized text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  -- The outbox row that carried it, so an operator can answer "was it actually sent?" without guessing.
  transactional_email_id text REFERENCES transactional_emails(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_verification_tokens_expiry_chk CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX email_verification_tokens_hash_uidx ON email_verification_tokens(token_hash);
CREATE INDEX email_verification_tokens_user_idx ON email_verification_tokens(user_id, created_at DESC);
