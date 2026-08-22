-- Phase 1A: make browser sessions a first-class, membership-bound security resource.
-- Existing rows were created from authenticated memberships, so this migration can harden
-- the relationship without rewriting historical data.

ALTER TABLE auth_sessions
  ADD COLUMN revoked_reason text;

-- Older checkpoints could already contain revoked rows. Preserve them without inventing a more
-- specific explanation, then require every future revoked row to carry an explicit reason.
UPDATE auth_sessions SET revoked_reason = 'legacy' WHERE state = 'revoked';

ALTER TABLE auth_sessions
  ADD CONSTRAINT auth_sessions_membership_fk
  FOREIGN KEY (org_id, user_id)
  REFERENCES organization_memberships(org_id, user_id)
  ON DELETE CASCADE;

ALTER TABLE auth_sessions
  ADD CONSTRAINT auth_sessions_token_hash_shape_chk
  CHECK (token_hash ~ '^[A-Za-z0-9_-]{43}$'),
  ADD CONSTRAINT auth_sessions_ip_hash_shape_chk
  CHECK (ip_hash IS NULL OR ip_hash ~ '^[A-Za-z0-9_-]{43}$'),
  ADD CONSTRAINT auth_sessions_user_agent_length_chk
  CHECK (user_agent IS NULL OR char_length(user_agent) <= 1024),
  ADD CONSTRAINT auth_sessions_revocation_state_chk
  CHECK (
    (state = 'active' AND revoked_at IS NULL AND revoked_reason IS NULL)
    OR
    (
      state = 'revoked'
      AND revoked_at IS NOT NULL
      AND revoked_reason IN (
        'logout',
        'logout_all',
        'user_session_management',
        'organization_switch',
        'active_session_limit',
        'idle_expired',
        'absolute_expired',
        'legacy'
      )
    )
  ),
  ADD CONSTRAINT auth_sessions_expiry_after_creation_chk
  CHECK (expires_at > created_at),
  ADD CONSTRAINT auth_sessions_last_seen_window_chk
  CHECK (last_seen_at >= created_at AND last_seen_at <= expires_at),
  ADD CONSTRAINT auth_sessions_revoked_at_window_chk
  CHECK (revoked_at IS NULL OR revoked_at >= created_at);

CREATE INDEX auth_sessions_user_active_created_idx
  ON auth_sessions(user_id, created_at DESC)
  WHERE state = 'active';

CREATE INDEX auth_sessions_active_last_seen_idx
  ON auth_sessions(last_seen_at)
  WHERE state = 'active';

CREATE INDEX auth_sessions_revoked_at_idx
  ON auth_sessions(revoked_at)
  WHERE state = 'revoked';
