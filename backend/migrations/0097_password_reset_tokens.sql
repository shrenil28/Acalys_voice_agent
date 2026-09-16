-- ---------------------------------------------------------------------------
-- Production readiness R3, slice 3: password reset
-- ---------------------------------------------------------------------------
--
-- A reset link is a credential that takes over an account, so it is held to the same rules as a session
-- token: only its SHA-256 digest is stored, it works once, and it expires quickly. One hour rather than the
-- verification link's day -- a verification link only proves an address, while this one changes a password.
--
-- `email_normalized` binds the token to the address it was sent to. If the address changes before the link
-- is used, the link stops working: otherwise a reset sent to an old mailbox would still open the account.
CREATE TABLE password_reset_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_normalized text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  -- The outbox row that carried it, so an operator can answer "was it actually sent?" without guessing.
  transactional_email_id text REFERENCES transactional_emails(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT password_reset_tokens_expiry_chk CHECK (expires_at > created_at)
);

CREATE UNIQUE INDEX password_reset_tokens_hash_uidx ON password_reset_tokens(token_hash);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens(user_id, created_at DESC);

-- A completed reset revokes every session, and a password change revokes the others. Both need a reason the
-- revocation CHECK accepts, and the whole list is replaced rather than appended to, so the constraint stays
-- readable as one statement of what may revoke a session.
ALTER TABLE auth_sessions DROP CONSTRAINT auth_sessions_revocation_state_chk;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_revocation_state_chk CHECK (
  (state = 'active' AND revoked_at IS NULL AND revoked_reason IS NULL)
  OR (
    state = 'revoked' AND revoked_at IS NOT NULL
    AND revoked_reason IN (
      'logout',
      'logout_all',
      'user_session_management',
      'organization_switch',
      'active_session_limit',
      'idle_expired',
      'absolute_expired',
      'password_reset',
      'password_change',
      'legacy'
    )
  )
);
