-- Assistant Runtime Server configuration foundation.
--
-- This is the destination the FUTURE voice runtime will post live-call runtime messages to.
-- It is a different system from the platform webhook destination added in 0029:
--
--   platform events   control-plane facts about a resource ("assistant.updated")
--                     routed by CURRENT configuration
--                     -> assistants.platform_webhook_url            (migration 0029)
--
--   runtime messages  live-call runtime truth ("call status changed mid-call")
--                     routed by the RESOLVED IMMUTABLE Assistant version
--                     -> assistants.runtime_server                  (this migration)
--
-- Nothing in this migration makes runtime messages deliverable. The voice runtime does not
-- exist yet; this establishes configuration truth that the runtime will later consume.
--
-- ---------------------------------------------------------------------------
-- Legacy state this replaces
-- ---------------------------------------------------------------------------
--
-- `assistants.advanced.serverUrl` already existed as a versioned JSON field, validated only
-- by a bare URL check that accepted http://, localhost, private ranges and metadata
-- addresses. It is migrated into the new model here and removed from `advanced` so there is
-- exactly one source of truth. The paired `serverUrlSecret` (encrypted in
-- assistant_secrets / assistant_draft_secrets) is NOT touched: it stays current-config
-- secret material, which is the correct lifecycle and is documented below.
--
-- Historical rows in `assistant_versions.snapshot` keep `advanced.serverUrl` untouched.
-- Immutable snapshots are historical records and are never rewritten; the application
-- upcasts them on read (see upcastLegacyRuntimeServer), which is what keeps old versions
-- readable, diffable and restorable forever.

-- ---------------------------------------------------------------------------
-- Same-org credential references, enforced by the database
-- ---------------------------------------------------------------------------
--
-- Needed so a composite foreign key can prove a referenced credential belongs to the same
-- organization as the Assistant. Without this, cross-tenant reference prevention would rest
-- entirely on application checks. `assistants_org_id_id_uidx` exists for the same reason.
ALTER TABLE organization_credentials
  ADD CONSTRAINT organization_credentials_org_id_id_uidx UNIQUE (org_id, id);

-- ---------------------------------------------------------------------------
-- assistants.runtime_server
-- ---------------------------------------------------------------------------

ALTER TABLE assistants
  ADD COLUMN runtime_server jsonb NOT NULL DEFAULT jsonb_build_object(
    'url', '',
    'timeoutSeconds', 20,
    'messages', '[]'::jsonb,
    'headerNames', '[]'::jsonb,
    'retryPolicy', jsonb_build_object(
      'strategy', 'fixed',
      'maxRetries', 0,
      'baseDelaySeconds', 1,
      'maxDelaySeconds', 60,
      'nonRetryableStatusCodes', '[400, 401, 403, 404]'::jsonb
    ),
    'networkPolicy', jsonb_build_object('staticEgressEnabled', false),
    'encryptionPolicy', jsonb_build_object('encryptedPaths', '[]'::jsonb)
  );

-- The credential reference is a real column rather than a key inside the JSON document
-- specifically so the database can own its integrity. A credential id buried in jsonb can
-- be left dangling by an ordinary DELETE, and nothing would stop one organization storing
-- another organization's credential id. Tools already model it this way.
ALTER TABLE assistants
  ADD COLUMN runtime_server_credential_id text;

ALTER TABLE assistants
  ADD CONSTRAINT assistants_runtime_server_credential_fk
    FOREIGN KEY (org_id, runtime_server_credential_id)
    REFERENCES organization_credentials (org_id, id)
    ON DELETE RESTRICT;

COMMENT ON COLUMN assistants.runtime_server IS
  'Canonical non-secret Acalys Runtime Server configuration. Header VALUES and the shared signing secret live in assistant_secrets, never here, so they are not copied into diffs, logs or version snapshots.';
COMMENT ON COLUMN assistants.runtime_server_credential_id IS
  'Credential used to authenticate outbound Runtime Server requests. A real column with a composite FK so the database enforces same-organization ownership and blocks deleting a credential still in use.';

-- ---------------------------------------------------------------------------
-- assistant_drafts.runtime_server
-- ---------------------------------------------------------------------------
--
-- Runtime Server configuration is versioned Assistant behaviour, so it belongs to the draft
-- document and dirties the draft like any other Assistant configuration. Publishing freezes
-- it into an immutable version snapshot.

ALTER TABLE assistant_drafts
  ADD COLUMN runtime_server jsonb NOT NULL DEFAULT jsonb_build_object(
    'url', '',
    'timeoutSeconds', 20,
    'messages', '[]'::jsonb,
    'headerNames', '[]'::jsonb,
    'retryPolicy', jsonb_build_object(
      'strategy', 'fixed',
      'maxRetries', 0,
      'baseDelaySeconds', 1,
      'maxDelaySeconds', 60,
      'nonRetryableStatusCodes', '[400, 401, 403, 404]'::jsonb
    ),
    'networkPolicy', jsonb_build_object('staticEgressEnabled', false),
    'encryptionPolicy', jsonb_build_object('encryptedPaths', '[]'::jsonb)
  );

ALTER TABLE assistant_drafts
  ADD COLUMN runtime_server_credential_id text;

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_runtime_server_credential_fk
    FOREIGN KEY (org_id, runtime_server_credential_id)
    REFERENCES organization_credentials (org_id, id)
    ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- Encrypted header values
-- ---------------------------------------------------------------------------
--
-- Header values routinely carry API keys, so they are encrypted at rest rather than sitting
-- in plaintext jsonb.
--
-- They get their OWN tables rather than extra columns on assistant_secrets /
-- assistant_draft_secrets. Those tables exist to serve `server_url_secret_mode`, and 0007
-- enforces with two triggers that a draft-secret ROW exists if and only if the draft is in
-- 'replace' mode. Header values have a different lifecycle -- they change without touching
-- the signing secret -- so storing them there would have required weakening both of those
-- invariants for an unrelated feature. `tool_http_headers` already establishes this shape.
--
-- Values are deliberately NOT copied into version snapshots. Secret material stays
-- current-config so rotating or revoking a value takes effect immediately, including for a
-- Call pinned to an older Assistant version.

CREATE TABLE assistant_runtime_server_headers (
  assistant_id text NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name text NOT NULL,
  value_ciphertext text NOT NULL,
  value_iv text NOT NULL,
  value_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assistant_id, name)
);

CREATE UNIQUE INDEX assistant_runtime_server_headers_position_uidx
  ON assistant_runtime_server_headers (assistant_id, position);
CREATE INDEX assistant_runtime_server_headers_org_idx
  ON assistant_runtime_server_headers (org_id, assistant_id, position);

CREATE TABLE assistant_draft_runtime_server_headers (
  draft_id text NOT NULL REFERENCES assistant_drafts (id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
  name text NOT NULL,
  value_ciphertext text NOT NULL,
  value_iv text NOT NULL,
  value_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (draft_id, name)
);

CREATE UNIQUE INDEX assistant_draft_runtime_server_headers_position_uidx
  ON assistant_draft_runtime_server_headers (draft_id, position);
CREATE INDEX assistant_draft_runtime_server_headers_org_idx
  ON assistant_draft_runtime_server_headers (org_id, assistant_id, position);

-- Header names must be RFC 7230 tokens here as well as in the API, so a direct writer
-- cannot store a name that would allow header injection at delivery time.
ALTER TABLE assistant_runtime_server_headers
  ADD CONSTRAINT assistant_runtime_server_headers_name_chk
    CHECK (name ~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$' AND char_length(name) <= 128);
ALTER TABLE assistant_draft_runtime_server_headers
  ADD CONSTRAINT assistant_draft_runtime_server_headers_name_chk
    CHECK (name ~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$' AND char_length(name) <= 128);

-- ---------------------------------------------------------------------------
-- Database-owned shape invariants
-- ---------------------------------------------------------------------------
--
-- The API validates with Zod, but a direct SQL writer, a future migration or a bug must not
-- be able to persist a configuration the runtime would later choke on or, worse, act on.
-- These constraints encode the invariants that matter operationally.

-- Mirrors isForbiddenLiteralHost() in src/common/security/outbound-http.ts.
--
-- The 0029 platform-webhook constraint checks only scheme, userinfo and fragment, leaving
-- literal-host filtering to the application. That is a weaker floor than it looks: a direct
-- SQL writer -- or a data migration, as the legacy backfill below very nearly proved -- can
-- persist https://127.0.0.1/ and the runtime would later treat it as a real destination.
-- Encoding the host rules here means the database refuses an SSRF-capable destination even
-- when the application layer is bypassed entirely.
--
-- This is the cheap store-time layer ONLY. The eventual runtime sender must still re-resolve
-- DNS and re-check every resolved address and redirect target immediately before connecting.
CREATE OR REPLACE FUNCTION acalys_url_host(url text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN authority LIKE '[%' THEN lower(split_part(substring(authority FROM 2), ']', 1))
    ELSE lower(split_part(authority, ':', 1))
  END
  FROM (SELECT split_part(split_part(url, '://', 2), '/', 1) AS authority) AS parts;
$$;

CREATE OR REPLACE FUNCTION acalys_is_forbidden_literal_host(hostname text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  host text := lower(coalesce(hostname, ''));
  a int; b int; c int;
  first_group int; second_group int; third_group int;
  groups text[];
BEGIN
  IF host = '' THEN RETURN true; END IF;
  IF host = 'localhost' OR host LIKE '%.localhost' OR host LIKE '%.local' THEN RETURN true; END IF;

  -- IPv4 literal
  IF host ~ '^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$' THEN
    a := split_part(host, '.', 1)::int;
    b := split_part(host, '.', 2)::int;
    c := split_part(host, '.', 3)::int;
    RETURN a = 0                              -- this network
        OR a = 10                             -- RFC1918
        OR a = 127                            -- loopback
        OR (a = 100 AND b BETWEEN 64 AND 127) -- carrier-grade NAT
        OR (a = 169 AND b = 254)              -- link-local / metadata
        OR (a = 172 AND b BETWEEN 16 AND 31)  -- RFC1918
        OR (a = 192 AND b = 0 AND c = 0)      -- IETF protocol assignments
        OR (a = 192 AND b = 0 AND c = 2)      -- TEST-NET-1
        OR (a = 192 AND b = 88 AND c = 99)    -- deprecated 6to4 relay anycast
        OR (a = 192 AND b = 168)              -- RFC1918
        OR (a = 198 AND b IN (18, 19))        -- benchmark
        OR (a = 198 AND b = 51 AND c = 100)   -- TEST-NET-2
        OR (a = 203 AND b = 0 AND c = 113)    -- TEST-NET-3
        OR a >= 224;                          -- multicast / reserved / broadcast
  END IF;

  -- IPv6 literal. Fail closed to globally-routable unicast (2000::/3), then carve out the
  -- special-purpose ranges that live inside it, exactly as the application does.
  IF host ~ ':' THEN
    IF host IN ('::', '::1') OR host LIKE '::ffff:%' THEN RETURN true; END IF;
    groups := string_to_array(host, ':');
    first_group  := ('x' || lpad(nullif(groups[1], ''), 4, '0'))::bit(16)::int;
    second_group := ('x' || lpad(coalesce(nullif(groups[2], ''), '0'), 4, '0'))::bit(16)::int;
    third_group  := ('x' || lpad(coalesce(nullif(groups[3], ''), '0'), 4, '0'))::bit(16)::int;
    IF first_group < 8192 OR first_group > 16383 THEN RETURN true; END IF;  -- outside 2000::/3
    RETURN (first_group = 8193 AND second_group <= 511)     -- 2001::/23 special purpose
        OR (first_group = 8193 AND second_group = 3512)     -- 2001:db8::/32 documentation
        OR first_group = 8194                               -- 2002::/16 6to4
        OR (first_group = 16383 AND second_group <= 4095);  -- 3fff::/20 documentation
  END IF;

  RETURN false;
EXCEPTION
  -- A host shape this function cannot parse is treated as unsafe rather than allowed
  -- through. Failing closed is the only safe default for an SSRF boundary.
  WHEN others THEN RETURN true;
END;
$$;

COMMENT ON FUNCTION acalys_is_forbidden_literal_host(text) IS
  'Store-time literal-host filter mirroring isForbiddenLiteralHost() in the application, so the database refuses an SSRF-capable destination even when the application layer is bypassed.';

CREATE OR REPLACE FUNCTION acalys_runtime_server_config_is_valid(config jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    jsonb_typeof(config) = 'object'
    -- Exactly the known keys: an unexpected key means a writer disagreed with the model.
    AND (SELECT count(*) FROM jsonb_object_keys(config)) = 7
    AND config ? 'url'
    AND config ? 'timeoutSeconds'
    AND config ? 'messages'
    AND config ? 'headerNames'
    AND config ? 'retryPolicy'
    AND config ? 'networkPolicy'
    AND config ? 'encryptionPolicy'

    -- Destination: empty, or an HTTPS URL with no embedded credentials and no fragment.
    -- Mirrors the platform-webhook constraint added in 0029 so both outbound destinations
    -- are held to the same store-time floor.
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
    AND (config ->> 'timeoutSeconds')::numeric BETWEEN 1 AND 300
    AND (config ->> 'timeoutSeconds')::numeric = floor((config ->> 'timeoutSeconds')::numeric)

    -- Every subscribed message must be a string in the Acalys `runtime.` namespace. The
    -- database does not carry the full catalog -- that would need a migration per catalog
    -- addition -- but it does refuse anything from the platform-event namespace, which is
    -- the confusion that actually matters.
    AND jsonb_typeof(config -> 'messages') = 'array'
    AND jsonb_array_length(config -> 'messages') <= 100
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(config -> 'messages') AS m
      WHERE jsonb_typeof(m) <> 'string' OR m #>> '{}' !~ '^runtime\.'
    )

    -- A subscription with no destination can never fire; storing one is a lie.
    AND (config ->> 'url' <> '' OR jsonb_array_length(config -> 'messages') = 0)

    AND jsonb_typeof(config -> 'headerNames') = 'array'
    AND jsonb_array_length(config -> 'headerNames') <= 25
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(config -> 'headerNames') AS h
      WHERE jsonb_typeof(h) <> 'string'
        OR char_length(h #>> '{}') = 0
        OR char_length(h #>> '{}') > 128
        -- RFC 7230 token characters only. Anything else risks header injection downstream.
        OR h #>> '{}' !~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$'
    )

    AND jsonb_typeof(config -> 'retryPolicy') = 'object'
    AND config -> 'retryPolicy' ->> 'strategy' IN ('fixed', 'exponential')
    AND (config -> 'retryPolicy' ->> 'maxRetries')::numeric BETWEEN 0 AND 10
    AND (config -> 'retryPolicy' ->> 'baseDelaySeconds')::numeric BETWEEN 1 AND 60
    AND (config -> 'retryPolicy' ->> 'maxDelaySeconds')::numeric BETWEEN 1 AND 600
    -- An exponential schedule whose ceiling is below its base delay is incoherent.
    AND (config -> 'retryPolicy' ->> 'maxDelaySeconds')::numeric
        >= (config -> 'retryPolicy' ->> 'baseDelaySeconds')::numeric
    AND jsonb_typeof(config -> 'retryPolicy' -> 'nonRetryableStatusCodes') = 'array'
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(config -> 'retryPolicy' -> 'nonRetryableStatusCodes') AS c
      WHERE jsonb_typeof(c) <> 'number'
        OR (c #>> '{}')::numeric NOT BETWEEN 100 AND 599
    )

    -- Capabilities whose infrastructure does not exist yet must not be storable in an
    -- enabled state. A stored `true` here would be an operational guarantee Acalys is not
    -- providing. Relax these in the migration that delivers the capability.
    AND jsonb_typeof(config -> 'networkPolicy') = 'object'
    AND (config -> 'networkPolicy' ->> 'staticEgressEnabled')::boolean IS FALSE
    AND jsonb_typeof(config -> 'encryptionPolicy') = 'object'
    AND jsonb_typeof(config -> 'encryptionPolicy' -> 'encryptedPaths') = 'array'
    AND jsonb_array_length(config -> 'encryptionPolicy' -> 'encryptedPaths') = 0
$$;

COMMENT ON FUNCTION acalys_runtime_server_config_is_valid(jsonb) IS
  'Database-owned shape invariants for Acalys Runtime Server configuration, so a direct SQL writer cannot persist a configuration the runtime would act on incorrectly.';

ALTER TABLE assistants
  ADD CONSTRAINT assistants_runtime_server_shape_chk
    CHECK (acalys_runtime_server_config_is_valid(runtime_server));

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_runtime_server_shape_chk
    CHECK (acalys_runtime_server_config_is_valid(runtime_server));

-- ---------------------------------------------------------------------------
-- Migrate the legacy destination forward
-- ---------------------------------------------------------------------------
--
-- Only values that clear the new store-time floor are carried across. A legacy
-- `advanced.serverUrl` could be http://, localhost or a private address, because the old
-- validator accepted those. Carrying such a value into the new model would immediately
-- violate the CHECK above, and silently "fixing" it by rewriting the host would be worse:
-- it would invent a destination the operator never chose. Unsafe legacy values are dropped
-- to '' so the Assistant reads as not-configured and the operator sets a valid destination
-- deliberately. This is reported by the accompanying integration test rather than hidden.

UPDATE assistants
SET runtime_server = jsonb_set(runtime_server, '{url}', to_jsonb(advanced ->> 'serverUrl'))
WHERE advanced ? 'serverUrl'
  AND advanced ->> 'serverUrl' <> ''
  AND advanced ->> 'serverUrl' ~ '^https://'
  AND char_length(advanced ->> 'serverUrl') <= 2048
  AND position('@' IN split_part(split_part(advanced ->> 'serverUrl', '://', 2), '/', 1)) = 0
  AND position('#' IN advanced ->> 'serverUrl') = 0
  AND NOT acalys_is_forbidden_literal_host(acalys_url_host(advanced ->> 'serverUrl'));

UPDATE assistant_drafts
SET runtime_server = jsonb_set(runtime_server, '{url}', to_jsonb(advanced ->> 'serverUrl'))
WHERE advanced ? 'serverUrl'
  AND advanced ->> 'serverUrl' <> ''
  AND advanced ->> 'serverUrl' ~ '^https://'
  AND char_length(advanced ->> 'serverUrl') <= 2048
  AND position('@' IN split_part(split_part(advanced ->> 'serverUrl', '://', 2), '/', 1)) = 0
  AND position('#' IN advanced ->> 'serverUrl') = 0
  AND NOT acalys_is_forbidden_literal_host(acalys_url_host(advanced ->> 'serverUrl'));

-- One source of truth from here on. Version snapshots keep their historical copy.
UPDATE assistants SET advanced = advanced - 'serverUrl' WHERE advanced ? 'serverUrl';
UPDATE assistant_drafts SET advanced = advanced - 'serverUrl' WHERE advanced ? 'serverUrl';
