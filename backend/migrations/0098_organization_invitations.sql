-- ---------------------------------------------------------------------------
-- Production readiness R3, slice 4: invitations, roles and members
-- ---------------------------------------------------------------------------
--
-- An invitation grants access to an organization's Calls, recordings and provider credentials, so its token
-- is held to the same rules as a session or reset token: digest only, single use, and expiring.
--
-- `email_normalized` binds the invitation to the address it was sent to. Accepting requires the signed-in
-- account to hold that same address, so forwarding the message does not hand over the organization.
CREATE TABLE organization_invitations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email text NOT NULL,
  email_normalized text NOT NULL,
  role org_role NOT NULL,
  -- History survives the inviter's deletion: who invited whom stays answerable.
  invited_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_user_id text REFERENCES users(id) ON DELETE SET NULL,
  declined_at timestamptz,
  revoked_at timestamptz,
  revoked_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  transactional_email_id text REFERENCES transactional_emails(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_invitations_expiry_chk CHECK (expires_at > created_at),
  -- An invitation ends exactly once, in exactly one way.
  CONSTRAINT organization_invitations_outcome_chk CHECK (
    (accepted_at IS NULL)::int + (declined_at IS NULL)::int + (revoked_at IS NULL)::int >= 2
  ),
  CONSTRAINT organization_invitations_accepted_chk CHECK ((accepted_at IS NULL) = (accepted_user_id IS NULL))
);

CREATE UNIQUE INDEX organization_invitations_hash_uidx ON organization_invitations(token_hash);
CREATE INDEX organization_invitations_org_idx ON organization_invitations(org_id, created_at DESC);

-- At most one live invitation per address per organization. Re-inviting supersedes rather than accumulating,
-- so two messages in one inbox cannot both be redeemable.
CREATE UNIQUE INDEX organization_invitations_pending_uidx
  ON organization_invitations(org_id, email_normalized)
  WHERE accepted_at IS NULL AND declined_at IS NULL AND revoked_at IS NULL;

-- Sessions need no change here. `auth_sessions` already references `organization_memberships` on
-- (org_id, user_id) with ON DELETE CASCADE (migration 0014), so removing a member removes exactly the
-- sessions they held in that organization. Adding a revocation reason for it would be a value nothing
-- writes, because the cascade deletes the rows rather than marking them.
