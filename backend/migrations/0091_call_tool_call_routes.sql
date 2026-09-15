-- Function Tool parity P1b: where each admitted Tool's tool-call envelope is delivered.
--
-- A Function Tool that sends a tool-call envelope is delivered, in order, to the Tool's own
-- Server URL, the Assistant Runtime Server, or the Call's phone number server -- an inherited
-- destination only when it subscribed to tool calls. That choice is made once, at admission, and
-- frozen onto the Call's Tool entry, so the worker never re-decides where a live caller's Tool
-- call goes.
--
-- THE ROUTE, NEVER THE CONFIGURATION.
--
--   frozen:      the destination kind, and a SHA-256 of the destination URL
--   never here:  the URL, headers, credential material, signing secrets
--
-- The hash lets the worker prove the destination is still the one routing chose. A destination
-- whose URL has changed since admission is refused, rather than sent its CURRENT secrets at a
-- URL they are no longer configured for.
--
-- ---------------------------------------------------------------------------
-- Validation
-- ---------------------------------------------------------------------------
--
-- Extends `validate_call_runtime_resolution` in place, as 0058 did. The body below is 0058's,
-- unchanged except for the `route` key in the tool-entry allowlist, the route checks that
-- follow it, and the Call's phone number read alongside its other parent columns.

CREATE OR REPLACE FUNCTION validate_call_runtime_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_org text;
  parent_assistant text;
  parent_status call_status;
  parent_version_id text;
  parent_version_label text;
  parent_phone_number text;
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

  SELECT org_id, assistant_id, status, resolved_assistant_version_id, resolved_assistant_version_label, phone_number_id
    INTO parent_org, parent_assistant, parent_status, parent_version_id, parent_version_label, parent_phone_number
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
      IF key_name NOT IN ('toolId', 'toolVersionId', 'toolVersion', 'selectionMode', 'requestedVersion', 'configHash', 'route') THEN
        RAISE EXCEPTION 'runtime resolution tool entries may not contain executable configuration or secrets' USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF entry ? 'route' THEN
      -- Exactly a destination kind and a URL hash. A closed shape for the same reason the entry
      -- has one: a route must never become somewhere a URL, header or secret could be stored.
      IF jsonb_typeof(entry -> 'route') <> 'object'
        OR (SELECT count(*) FROM jsonb_object_keys(entry -> 'route')) <> 2
        OR NOT ((entry -> 'route') ? 'destination')
        OR NOT ((entry -> 'route') ? 'urlHash')
        OR jsonb_typeof(entry -> 'route' -> 'destination') <> 'string'
        OR jsonb_typeof(entry -> 'route' -> 'urlHash') <> 'string'
        OR entry -> 'route' ->> 'destination' NOT IN ('tool', 'assistant_runtime_server', 'phone_number_server')
        OR entry -> 'route' ->> 'urlHash' !~ '^[0-9a-f]{64}$'
      THEN
        RAISE EXCEPTION 'runtime resolution tool route must record only a known destination and a URL hash' USING ERRCODE = '23514';
      END IF;

      IF entry -> 'route' ->> 'destination' = 'phone_number_server' AND parent_phone_number IS NULL THEN
        RAISE EXCEPTION 'a phone number tool route requires a Call placed through a phone number' USING ERRCODE = '23514';
      END IF;
    END IF;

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
  'Judges an entire call_runtime_resolutions row. Tool and provider entries are closed allowlists: a Tool route records only a destination kind and a URL hash, and provider entries are references only, checked against organization_credentials rather than trusted.';

-- ---------------------------------------------------------------------------
-- Phone number server subscriptions
-- ---------------------------------------------------------------------------
--
-- A phone number's server now names the runtime messages it receives: subscribing to
-- `runtime.tool.calls.requested` makes it the last destination for a Function Tool's calls.
-- The store-time floor from 0071 accepted exactly four keys, so it is replaced in place -- the
-- constraint calls the function, and CREATE OR REPLACE leaves no window in which it is unchecked.
--
-- Rows written before this migration carry no `messages` key and stay valid unchanged: the
-- application reads a missing subscription as none. Every other rule is 0071's, unchanged.
CREATE OR REPLACE FUNCTION acalys_phone_number_server_is_valid(config jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    jsonb_typeof(config) = 'object'
    -- Exactly the known keys: an unexpected key means a writer disagreed with the model.
    AND (SELECT count(*) FROM jsonb_object_keys(config)) = CASE WHEN config ? 'messages' THEN 5 ELSE 4 END
    AND config ? 'url'
    AND config ? 'timeoutSeconds'
    AND config ? 'headerNames'
    AND config ? 'networkPolicy'

    -- Destination: empty, or an HTTPS URL with no embedded credentials, no fragment and no
    -- host the runtime must never be pointed at.
    AND jsonb_typeof(config -> 'url') = 'string'
    AND (
      config ->> 'url' = ''
      OR (
        config ->> 'url' ~ '^https://'
        AND char_length(config ->> 'url') <= 2048
        AND position('@' IN split_part(split_part(config ->> 'url', '://', 2), '/', 1)) = 0
        AND position('#' IN config ->> 'url') = 0
        AND NOT acalys_is_forbidden_literal_host(acalys_url_host(config ->> 'url'))
      )
    )

    AND jsonb_typeof(config -> 'timeoutSeconds') = 'number'
    AND (config ->> 'timeoutSeconds')::numeric = floor((config ->> 'timeoutSeconds')::numeric)
    AND (config ->> 'timeoutSeconds')::numeric BETWEEN 1 AND 300

    -- Header NAMES only. A value here would be a plaintext secret in a diffable, loggable
    -- document, which is the whole reason the values table exists.
    AND jsonb_typeof(config -> 'headerNames') = 'array'
    AND jsonb_array_length(config -> 'headerNames') <= 25
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(config -> 'headerNames') AS element
      WHERE jsonb_typeof(element) <> 'string'
        OR element #>> '{}' !~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$'
        OR char_length(element #>> '{}') > 128
    )

    -- Subscriptions: runtime message type names only, bounded, and only with a destination to
    -- deliver them to. Which names exist is the application catalog's to judge; the floor keeps
    -- the field from holding anything but short, dotted identifiers.
    AND (
      NOT (config ? 'messages')
      OR (
        jsonb_typeof(config -> 'messages') = 'array'
        AND jsonb_array_length(config -> 'messages') <= 100
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(config -> 'messages') AS element
          WHERE jsonb_typeof(element) <> 'string'
            OR element #>> '{}' !~ '^runtime\.[a-z_]+(\.[a-z_]+)+$'
            OR char_length(element #>> '{}') > 128
        )
        AND (jsonb_array_length(config -> 'messages') = 0 OR config ->> 'url' <> '')
      )
    )

    -- Static egress is modelled but unsupported; storing it enabled would record an
    -- operational guarantee Acalys is not providing.
    AND jsonb_typeof(config -> 'networkPolicy') = 'object'
    AND (SELECT count(*) FROM jsonb_object_keys(config -> 'networkPolicy')) = 1
    AND jsonb_typeof(config -> 'networkPolicy' -> 'staticEgressEnabled') = 'boolean'
    AND (config -> 'networkPolicy' ->> 'staticEgressEnabled')::boolean = false
$$;

COMMENT ON FUNCTION acalys_phone_number_server_is_valid(jsonb) IS
  'Store-time floor for phone_numbers.server, so a direct SQL writer cannot persist a destination, a subscription or a shape the runtime would later act on.';
