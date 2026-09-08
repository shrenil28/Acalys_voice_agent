-- Phase 3A.1 Round 3D: make encryption key rotation possible for published Tool headers.
--
-- `ENCRYPTED_DOMAINS` has listed `tool_version_http_headers` as a domain to re-encrypt since the
-- rotation tooling was written. It could never actually do it: migration 0005 made these rows
-- immutable against EVERY update, so a key rotation on a deployment holding published Tool
-- headers fails outright at the re-encryption step. The preflight counts rows that need the old
-- key, the worker tries to move them, and the trigger refuses.
--
-- That is the deeper half of a defect whose visible half was in the runtime: the frozen version
-- also compared its snapshot's `encryptedValueHash` against a hash of the LIVE ciphertext, so
-- even a successful re-encryption would have made the version reject its own headers. Round 3D
-- removed that comparison after proving the AAD already provides the binding it claimed
-- (tests/unit/tool-version-header-binding.spec.ts, scenario by scenario).
--
-- Both halves have to go, or rotation stays broken by whichever one is left.

-- ---------------------------------------------------------------------------
-- Append-only, with ONE exemption shaped exactly like a re-encryption
-- ---------------------------------------------------------------------------
--
-- The rule these rows exist under is unchanged: a published secret envelope may not be
-- rewritten in place, and even an application bug must not be able to. What is now permitted is
-- the one update that does not change the secret at all -- re-sealing the SAME plaintext under a
-- different key.
--
-- It is identified by shape rather than by trusting the caller: the ciphertext, IV, tag and key
-- version may move together, the key version MUST actually change, and every other column --
-- identity, name, position, and the published envelope hash the frozen version records -- must
-- be untouched. An update that alters a name, reorders a header, or rewrites the envelope hash
-- is still refused, which is what the original rule was protecting.
--
-- `encrypted_value_hash` is deliberately in the immutable set. It records the envelope AT
-- PUBLICATION and is compared against the version snapshot's copy; letting a rotation move it
-- would destroy the one comparison that still binds a row to the version that published it.
CREATE OR REPLACE FUNCTION enforce_tool_version_header_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.tool_id IS DISTINCT FROM OLD.tool_id
    OR NEW.version_id IS DISTINCT FROM OLD.version_id
    OR NEW.name IS DISTINCT FROM OLD.name
    OR NEW.position IS DISTINCT FROM OLD.position
    OR NEW.encrypted_value_hash IS DISTINCT FROM OLD.encrypted_value_hash
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'tool version header rows are immutable' USING ERRCODE = '23514';
  END IF;

  -- A key rotation always moves the row to a different key. Permitting an envelope rewrite
  -- under the SAME key version would allow exactly the in-place secret replacement this rule
  -- exists to prevent -- the attacker would simply re-seal their own value under the key they
  -- already hold and leave the version none the wiser.
  IF NEW.key_version IS NOT DISTINCT FROM OLD.key_version THEN
    RAISE EXCEPTION 'tool version header envelopes may only be rewritten by a key rotation' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

COMMENT ON FUNCTION enforce_tool_version_header_immutable() IS
  'Published Tool header rows stay append-only in every respect except re-encryption: the ciphertext, IV, tag and key version may move together to a NEW key version, and nothing else may change. The published encrypted_value_hash is immutable, so the row keeps agreeing with the version snapshot that published it.';
