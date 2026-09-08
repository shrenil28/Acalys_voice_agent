-- ---------------------------------------------------------------------------
-- Round 5b -- freeze WHICH ACCOUNT a room was created with, not only where
-- ---------------------------------------------------------------------------
--
-- Migration 0068 froze `provider_server_url`, and resolution then compared it against whatever
-- project the organization currently defaults to. Two things are wrong with that.
--
-- 1. A URL is not an identity. Two organizations can legitimately hold different LiveKit API
--    key/secret pairs for the SAME server -- a self-hosted deployment serving several
--    tenants, or two keys issued on one LiveKit project. Comparing URLs cannot tell them
--    apart, so nothing stops one organization's rooms being created and signed with another's
--    credential.
--
-- 2. Consulting the CURRENT default breaks a session whose frozen truth is intact. Provision
--    under P1, change the organization's default to P2, and the P1 room becomes unreachable
--    even though it is exactly where the session says it is.
--
-- So the session freezes the ACCOUNT as well: which source backed it, and for an organization
-- source, which credential. Never the secret, and never the ciphertext -- an identifier only,
-- resolved through the ordinary credential path when it is needed.

ALTER TABLE runtime_sessions
  ADD COLUMN provider_project_source text,
  ADD COLUMN provider_credential_id text;

COMMENT ON COLUMN runtime_sessions.provider_project_source IS
  'organization = the customer''s own LiveKit project backed this room; platform = the deployment''s. NULL predates per-organization projects.';
COMMENT ON COLUMN runtime_sessions.provider_credential_id IS
  'The organization credential whose project this room lives in. An identifier, never secret material. Deliberately not a foreign key: a revoked credential must still be identifiable so the failure can say WHICH account is gone rather than losing the reference.';

-- The shape rule. An organization source names the credential that backed it; a platform
-- source has none to name. Without this, `provider_credential_id` could be left null on an
-- organization row and resolution would have nothing to resolve.
ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_project_source_shape_chk CHECK (
    CASE provider_project_source
      WHEN 'organization' THEN provider_credential_id IS NOT NULL
      WHEN 'platform' THEN provider_credential_id IS NULL
      -- NULL source is a session created before any of this existed; it names nothing.
      ELSE provider_credential_id IS NULL
    END
  );

ALTER TABLE runtime_sessions
  ADD CONSTRAINT runtime_sessions_project_source_value_chk CHECK (
    provider_project_source IS NULL OR provider_project_source IN ('organization', 'platform')
  );

-- ---------------------------------------------------------------------------
-- The account is frozen for the same reason the address is
-- ---------------------------------------------------------------------------
--
-- 0068 made the URL immutable once written. The account identity has to be immutable on
-- exactly the same terms, or a later write could point a live session at a different
-- credential -- signing with a key that has no authority over the room this session holds.
--
-- NULL -> a value is permitted once, so a session created before these columns existed can be
-- pinned by the first write that knows its account. Value -> different value never is.
CREATE OR REPLACE FUNCTION reject_runtime_session_project_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.provider_server_url IS NOT NULL
     AND NEW.provider_server_url IS DISTINCT FROM OLD.provider_server_url THEN
    RAISE EXCEPTION 'runtime session provider_server_url is immutable once set'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.provider_project_source IS NOT NULL
     AND NEW.provider_project_source IS DISTINCT FROM OLD.provider_project_source THEN
    RAISE EXCEPTION 'runtime session provider_project_source is immutable once set'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.provider_credential_id IS NOT NULL
     AND NEW.provider_credential_id IS DISTINCT FROM OLD.provider_credential_id THEN
    RAISE EXCEPTION 'runtime session provider_credential_id is immutable once set'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
