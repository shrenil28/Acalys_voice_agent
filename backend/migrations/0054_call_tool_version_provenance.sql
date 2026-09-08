-- Durable Tool-version resolution provenance.
--
-- `call_runtime_resolutions.tool_versions` already answered "which immutable Tool version
-- executed for Call X". It could not answer "and was that version PINNED by the Assistant, or
-- was it whatever Latest happened to be at admission" -- and those two facts lead an incident
-- investigation in opposite directions. Reconstructing it after the fact is impossible: the
-- Assistant version may since have been restored, and Latest has almost certainly moved.
--
-- The entry keys are a closed database-enforced allowlist, so widening the record is necessarily
-- a migration rather than an application-side change. Three optional keys are added:
--
--   selectionMode      'latest' | 'pinned'  -- what the Assistant asked for
--   requestedVersion   the pinned label, and only for a pinned selection
--   configHash         the resolved version's snapshot hash, verified against it here
--
-- They are OPTIONAL by design. Rows written before this migration keep exactly the shape they
-- were written with -- this history is immutable and is not rewritten -- and during a rolling
-- deploy an older node keeps writing three-key entries that must still be admitted.
--
-- No DDL: the column is already jsonb with an array CHECK. Only the validator changes.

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
    RAISE EXCEPTION 'runtime resolution must match the call resolved assistant version' USING ERRCODE = '23514';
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

    -- The provenance keys stay a closed allowlist. This record answers "which Tool version
    -- executed for this Call", so anything beyond identity and selection provenance -- executable
    -- configuration, headers, credentials -- must remain impossible to store here by construction.
    FOR key_name IN SELECT jsonb_object_keys(entry)
    LOOP
      IF key_name NOT IN ('toolId', 'toolVersionId', 'toolVersion', 'selectionMode', 'requestedVersion', 'configHash') THEN
        RAISE EXCEPTION 'runtime resolution tool entries may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    -- The three provenance keys are OPTIONAL, not required. During a rolling deploy an older
    -- node still writes three-key entries against this newer trigger, and rejecting those would
    -- fail Call admission outright for the duration of the rollout.
    IF entry ? 'selectionMode' THEN
      IF jsonb_typeof(entry -> 'selectionMode') <> 'string'
        OR entry ->> 'selectionMode' NOT IN ('latest', 'pinned')
      THEN
        RAISE EXCEPTION 'runtime resolution tool selectionMode must be latest or pinned' USING ERRCODE = '23514';
      END IF;

      -- A pinned selection names the label the Assistant asked for; a Latest selection asked for
      -- no label at all. Storing a requested label against Latest would make a floating reference
      -- look retrospectively pinned, which is exactly the confusion this record exists to settle.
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

    -- Recorded so an investigator can tell whether the configuration behind a version id is the
    -- one that actually executed, without trusting that the row was never touched. Checked
    -- against the version at admission time rather than accepted as a caller-supplied string.
    IF entry ? 'configHash' THEN
      IF jsonb_typeof(entry -> 'configHash') <> 'string'
        OR entry ->> 'configHash' IS DISTINCT FROM tool_snapshot_hash
      THEN
        RAISE EXCEPTION 'runtime resolution configHash must equal the resolved tool version snapshot hash' USING ERRCODE = '23514';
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
    ) THEN
      RAISE EXCEPTION 'runtime resolution warning is not a recognized non-secret durable warning' USING ERRCODE = '23514';
    END IF;
  END LOOP;

  RETURN NEW;
END $$;


-- The trigger declaration itself is unchanged; CREATE OR REPLACE FUNCTION swaps the body in
-- place, so no window exists in which call_runtime_resolutions is written unvalidated.
