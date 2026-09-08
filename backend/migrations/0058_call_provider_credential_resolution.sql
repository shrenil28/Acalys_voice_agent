-- Phase 3A.1 Round 2: the provider account a Call was admitted against.
--
-- Round 1 made a per-organization provider credential storable. Nothing consumed it: the worker
-- still reads one platform key for every tenant. This records WHICH ACCOUNT a Call bills,
-- decided once at admission and never re-decided, so the answer survives the credential being
-- rotated, re-defaulted or deleted afterwards.
--
-- THE REFERENCE, NEVER THE MATERIAL.
--
--   frozen:      credential id, secret version, source, platform account
--   never here:  ciphertext, IV, tag, key version, plaintext
--
-- Freezing material would put a provider key into durable Call history, where it would outlive
-- rotation, deletion, and the customer's own revocation. The reference is sufficient: the worker
-- resolves the secret at execution time, so a rotation during a Call takes effect on the next
-- provider connection -- which is the entire point of rotating a compromised key.

ALTER TABLE call_runtime_resolutions
  ADD COLUMN provider_credentials jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN call_runtime_resolutions.provider_credentials IS
  'Which provider account this Call was admitted against, per provider. References only -- never secret material. Empty for Calls admitted before this column existed, and for a deployment where every provider falls back to the platform account.';

-- ---------------------------------------------------------------------------
-- Validation
-- ---------------------------------------------------------------------------
--
-- Extends `validate_call_runtime_resolution` rather than adding a second trigger, so the whole
-- row is judged by one function and no ordering question exists between two validators. The
-- body below is 0054's, unchanged except for the provider-credential section at the end --
-- CREATE OR REPLACE swaps it in place, so no window exists in which the table is written
-- unvalidated.

CREATE OR REPLACE FUNCTION validate_call_runtime_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_assistant text;
  parent_status call_status;
  parent_version_id text;
  parent_version_label text;
  version_org text;
  version_assistant text;
  version_label text;
  version_published timestamptz;
  entry jsonb;
  warning_entry jsonb;
  key_name text;
  tool_org text;
  tool_parent text;
  tool_label text;
  tool_published timestamptz;
  tool_count integer;
  unique_tool_count integer;
  tool_snapshot_hash text;
  credential_count integer;
  unique_credential_count integer;
  credential_org text;
  credential_family text;
  credential_provider text;
  credential_deleted timestamptz;
  credential_secret_version integer;
  credential_verification text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'call runtime resolutions are immutable' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM calls
      WHERE id = OLD.call_id AND status IN ('queued', 'ringing', 'in-progress', 'forwarding')
    ) THEN
      RAISE EXCEPTION 'runtime resolution cannot be removed from an executable call' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;

  SELECT org_id, assistant_id, status, resolved_assistant_version_id, resolved_assistant_version_label
    INTO parent_org, parent_assistant, parent_status, parent_version_id, parent_version_label
  FROM calls WHERE id = NEW.call_id;
  IF parent_org IS NULL OR parent_org <> NEW.org_id OR parent_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'runtime resolution must belong to the exact call organization and assistant' USING ERRCODE = '23514';
  END IF;
  IF parent_status = 'ended' THEN
    RAISE EXCEPTION 'runtime resolution cannot be fabricated after a Call is terminal' USING ERRCODE = '23514';
  END IF;

  SELECT org_id, assistant_id, label, published_at
    INTO version_org, version_assistant, version_label, version_published
  FROM assistant_versions WHERE id = NEW.assistant_version_id;
  IF version_org IS NULL
    OR version_org <> NEW.org_id
    OR version_assistant <> NEW.assistant_id
    OR version_published IS NULL
    OR version_label IS DISTINCT FROM NEW.assistant_version_label
  THEN
    RAISE EXCEPTION 'runtime resolution assistant version must be an exact published version of the call assistant' USING ERRCODE = '23514';
  END IF;

  IF parent_version_id IS NOT NULL AND (
    parent_version_id IS DISTINCT FROM NEW.assistant_version_id
    OR parent_version_label IS DISTINCT FROM NEW.assistant_version_label
  ) THEN
    RAISE EXCEPTION 'runtime resolution must match the version already recorded on the call' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(NEW.tool_versions) <> 'array' OR jsonb_typeof(NEW.warnings) <> 'array' THEN
    RAISE EXCEPTION 'runtime resolution tool_versions and warnings must be arrays' USING ERRCODE = '23514';
  END IF;

  SELECT count(*), count(DISTINCT value ->> 'toolId')
    INTO tool_count, unique_tool_count
  FROM jsonb_array_elements(NEW.tool_versions);
  IF tool_count <> unique_tool_count THEN
    RAISE EXCEPTION 'runtime resolution contains duplicate tool ids' USING ERRCODE = '23514';
  END IF;

  FOR entry IN SELECT value FROM jsonb_array_elements(NEW.tool_versions)
  LOOP
    IF jsonb_typeof(entry) <> 'object'
      OR NOT (entry ? 'toolId') OR NOT (entry ? 'toolVersionId') OR NOT (entry ? 'toolVersion')
      OR jsonb_typeof(entry -> 'toolId') <> 'string'
      OR jsonb_typeof(entry -> 'toolVersionId') <> 'string'
      OR jsonb_typeof(entry -> 'toolVersion') <> 'string'
    THEN
      RAISE EXCEPTION 'runtime resolution tool entries must contain string toolId/toolVersionId/toolVersion only' USING ERRCODE = '23514';
    END IF;

    FOR key_name IN SELECT jsonb_object_keys(entry)
    LOOP
      IF key_name NOT IN ('toolId', 'toolVersionId', 'toolVersion', 'selectionMode', 'requestedVersion', 'configHash') THEN
        RAISE EXCEPTION 'runtime resolution tool entries may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF entry ? 'selectionMode' THEN
      IF jsonb_typeof(entry -> 'selectionMode') <> 'string'
        OR entry ->> 'selectionMode' NOT IN ('latest', 'pinned')
      THEN
        RAISE EXCEPTION 'runtime resolution tool selectionMode must be latest or pinned' USING ERRCODE = '23514';
      END IF;

      IF entry ->> 'selectionMode' = 'pinned' THEN
        IF NOT (entry ? 'requestedVersion')
          OR jsonb_typeof(entry -> 'requestedVersion') <> 'string'
          OR entry ->> 'requestedVersion' IS DISTINCT FROM entry ->> 'toolVersion'
        THEN
          RAISE EXCEPTION 'a pinned runtime resolution must record the requested label, and it must equal the resolved label' USING ERRCODE = '23514';
        END IF;
      ELSIF entry ? 'requestedVersion' AND jsonb_typeof(entry -> 'requestedVersion') <> 'null' THEN
        RAISE EXCEPTION 'a latest runtime resolution must not record a requested pinned label' USING ERRCODE = '23514';
      END IF;
    END IF;

    SELECT org_id, tool_id, label, published_at, snapshot_hash
      INTO tool_org, tool_parent, tool_label, tool_published, tool_snapshot_hash
    FROM tool_versions WHERE id = entry ->> 'toolVersionId';
    IF tool_org IS NULL
      OR tool_org <> NEW.org_id
      OR tool_parent <> entry ->> 'toolId'
      OR tool_label IS DISTINCT FROM entry ->> 'toolVersion'
      OR tool_published IS NULL
    THEN
      RAISE EXCEPTION 'runtime resolution tool version must be an exact published version in the call organization' USING ERRCODE = '23514';
    END IF;

    IF entry ? 'configHash' THEN
      IF jsonb_typeof(entry -> 'configHash') <> 'string'
        OR entry ->> 'configHash' IS DISTINCT FROM tool_snapshot_hash
      THEN
        RAISE EXCEPTION 'runtime resolution configHash must equal the resolved tool version snapshot hash' USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  -- ---------------------------------------------------------------------------
  -- Provider credential references (Round 2)
  -- ---------------------------------------------------------------------------
  IF jsonb_typeof(NEW.provider_credentials) <> 'array' THEN
    RAISE EXCEPTION 'runtime resolution provider_credentials must be an array' USING ERRCODE = '23514';
  END IF;

  SELECT count(*), count(DISTINCT value ->> 'providerKey')
    INTO credential_count, unique_credential_count
  FROM jsonb_array_elements(NEW.provider_credentials);
  IF credential_count <> unique_credential_count THEN
    -- Two answers to "which account backs this provider" is the ambiguity the whole round
    -- exists to remove.
    RAISE EXCEPTION 'runtime resolution names a provider account twice' USING ERRCODE = '23514';
  END IF;

  FOR entry IN SELECT value FROM jsonb_array_elements(NEW.provider_credentials)
  LOOP
    IF jsonb_typeof(entry) <> 'object'
      OR NOT (entry ? 'providerKey') OR NOT (entry ? 'source')
      OR jsonb_typeof(entry -> 'providerKey') <> 'string'
      OR jsonb_typeof(entry -> 'source') <> 'string'
    THEN
      RAISE EXCEPTION 'runtime resolution provider entries must contain string providerKey and source' USING ERRCODE = '23514';
    END IF;

    -- A closed allowlist, for the same reason tool entries have one: this record answers
    -- "which account did this Call bill", and secret material must remain impossible to store
    -- here BY CONSTRUCTION rather than by the writing service being careful.
    FOR key_name IN SELECT jsonb_object_keys(entry)
    LOOP
      IF key_name NOT IN ('providerKey', 'source', 'credentialId', 'secretVersion', 'platformAccount') THEN
        RAISE EXCEPTION 'runtime resolution provider entries may not contain credential material' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF entry ->> 'source' NOT IN ('organization', 'platform') THEN
      RAISE EXCEPTION 'runtime resolution provider source must be organization or platform' USING ERRCODE = '23514';
    END IF;

    IF entry ->> 'source' = 'organization' THEN
      IF NOT (entry ? 'credentialId') OR jsonb_typeof(entry -> 'credentialId') <> 'string'
        OR NOT (entry ? 'secretVersion') OR jsonb_typeof(entry -> 'secretVersion') <> 'number'
      THEN
        RAISE EXCEPTION 'an organization provider account must record credentialId and secretVersion' USING ERRCODE = '23514';
      END IF;
      IF entry ? 'platformAccount' THEN
        RAISE EXCEPTION 'an organization provider account must not name a platform account' USING ERRCODE = '23514';
      END IF;

      -- Verified against the credential itself, not accepted as caller-supplied strings. A
      -- resolution naming another tenant's credential, a deleted one, a server-auth one, or one
      -- belonging to a different provider would otherwise be storable by anything that could
      -- write this table.
      SELECT org_id, family, provider_key, deleted_at, secret_version, verification_status
        INTO credential_org, credential_family, credential_provider, credential_deleted,
             credential_secret_version, credential_verification
      FROM organization_credentials WHERE id = entry ->> 'credentialId';

      IF credential_org IS NULL
        OR credential_org <> NEW.org_id
        OR credential_family <> 'provider'
        OR credential_provider IS DISTINCT FROM entry ->> 'providerKey'
        OR credential_deleted IS NOT NULL
      THEN
        RAISE EXCEPTION 'runtime resolution provider credential must be a live provider credential for that provider in the call organization' USING ERRCODE = '23514';
      END IF;

      IF credential_secret_version IS DISTINCT FROM (entry ->> 'secretVersion')::integer THEN
        -- Recorded so attribution can name WHICH secret was current at admission. Checked here
        -- so it is evidence rather than an unverified claim; a rotation after admission moves
        -- the credential's version and legitimately leaves this row describing the older one.
        RAISE EXCEPTION 'runtime resolution secretVersion must equal the credential secret version at admission' USING ERRCODE = '23514';
      END IF;

      IF credential_verification = 'failed' THEN
        -- The provider positively rejected this key. Admitting a Call on it puts the failure in
        -- front of a customer mid-sentence.
        RAISE EXCEPTION 'a Call cannot be admitted against a provider credential the provider rejected' USING ERRCODE = '23514';
      END IF;
    ELSE
      IF entry ? 'credentialId' OR entry ? 'secretVersion' THEN
        RAISE EXCEPTION 'a platform provider account must not reference an organization credential' USING ERRCODE = '23514';
      END IF;
      IF NOT (entry ? 'platformAccount') OR jsonb_typeof(entry -> 'platformAccount') <> 'string'
        OR entry ->> 'platformAccount' NOT IN ('openai', 'deepgram')
      THEN
        -- Named rather than implied, so "which Acalys account paid for this" is answerable from
        -- the row alone. Deliberately NOT an environment variable name: env names are a
        -- deployment detail, and a later rename would silently reinterpret frozen history.
        RAISE EXCEPTION 'a platform provider account must name the Acalys account that backs it' USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  FOR warning_entry IN SELECT value FROM jsonb_array_elements(NEW.warnings)
  LOOP
    IF jsonb_typeof(warning_entry) <> 'object'
      OR NOT (warning_entry ? 'code') OR NOT (warning_entry ? 'message')
      OR jsonb_typeof(warning_entry -> 'code') <> 'string'
      OR jsonb_typeof(warning_entry -> 'message') <> 'string'
    THEN
      RAISE EXCEPTION 'runtime resolution warnings must contain string code/message only' USING ERRCODE = '23514';
    END IF;
    FOR key_name IN SELECT jsonb_object_keys(warning_entry)
    LOOP
      IF key_name NOT IN ('code', 'message') THEN
        RAISE EXCEPTION 'runtime resolution warnings may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF NOT (
      (warning_entry ->> 'code' = 'LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED'
       AND warning_entry ->> 'message' = 'This legacy Assistant version predates reusable Tool version snapshots; current materialized Tool selections were used.')
      OR
      (warning_entry ->> 'code' = 'LEGACY_CALL_RUNTIME_REHYDRATED'
       AND warning_entry ->> 'message' = 'This queued Call predates durable Call runtime snapshots; its exact Assistant version was preserved and Tool versions were re-resolved during dispatcher migration recovery.')
      OR
      -- Round 2. The message is pinned exactly, like the two above, so a warning cannot become
      -- a free-text channel on an immutable row.
      (warning_entry ->> 'code' = 'PROVIDER_CREDENTIAL_UNVERIFIED'
       AND warning_entry ->> 'message' = 'This Call was admitted against a provider credential that has not been verified against its provider.')
    ) THEN
      RAISE EXCEPTION 'runtime resolution warning is not a recognized non-secret durable warning' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

COMMENT ON FUNCTION validate_call_runtime_resolution() IS
  'Judges an entire call_runtime_resolutions row. Provider entries are references only: a closed key allowlist makes credential material impossible to store, and every organization reference is checked against organization_credentials rather than trusted.';
