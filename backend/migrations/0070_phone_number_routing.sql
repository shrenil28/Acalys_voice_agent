-- Phone number call routing and per-number Server URL.
--
-- Until now a registration held only its provider identity: the number, the encrypted carrier
-- credentials and a label. Nothing recorded what should HAPPEN when a call arrives on it, so
-- the dashboard could show a number it could not describe the behaviour of, and the future
-- inbound ingress had nowhere to read an answer from.
--
-- Three things are added, all of them configuration truth rather than delivered behaviour:
--
--   inbound routing   which Assistant or Squad answers a call to this number, and where a
--                     call goes when that target cannot take it
--   Server URL        where per-call runtime messages for THIS number are posted
--   authorization     the credential and header names those requests carry
--
-- As with migration 0030, nothing here makes anything deliverable. Acalys has no inbound
-- telephony ingress yet; this establishes the configuration the ingress will consume, with
-- the integrity rules owned by the database rather than by whoever writes to it next.
--
-- ---------------------------------------------------------------------------
-- Why routing targets are columns with composite foreign keys
-- ---------------------------------------------------------------------------
--
-- An assistant id stored inside a JSON document can be left dangling by an ordinary DELETE,
-- and nothing stops one organization storing another organization's id. Both are answered by
-- real columns with composite (org_id, id) foreign keys, exactly as assistants.runtime_server
-- _credential_id does for credentials. ON DELETE RESTRICT means an Assistant a live number
-- routes to cannot be hard-deleted out from under it.

-- ---------------------------------------------------------------------------
-- Per-number Server URL
-- ---------------------------------------------------------------------------
--
-- Deliberately NARROWER than assistants.runtime_server. That object carries message
-- subscriptions, a retry policy and an encryption policy because an Assistant's Runtime
-- Server is versioned behaviour resolved per Call. A number's server configuration is
-- current config for one destination, so it models only what it can honour: where to post,
-- how long to wait, what to send, and how to authenticate. Modelling the rest would store
-- knobs nothing reads.
ALTER TABLE phone_numbers
  ADD COLUMN server jsonb NOT NULL DEFAULT jsonb_build_object(
    'url', '',
    'timeoutSeconds', 20,
    'headerNames', '[]'::jsonb,
    'networkPolicy', jsonb_build_object('staticEgressEnabled', false)
  );

ALTER TABLE phone_numbers
  ADD COLUMN server_credential_id text;

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_server_credential_fk
    FOREIGN KEY (org_id, server_credential_id)
    REFERENCES organization_credentials (org_id, id)
    ON DELETE RESTRICT;

COMMENT ON COLUMN phone_numbers.server IS
  'Non-secret Server URL configuration for calls on this number. Header VALUES live encrypted in phone_number_server_headers, never here, so they are not copied into diffs or logs.';
COMMENT ON COLUMN phone_numbers.server_credential_id IS
  'Credential authenticating outbound Server URL requests for this number. A real column with a composite FK so the database enforces same-organization ownership and blocks deleting a credential still in use.';

-- Reuses the store-time validity floor established in 0030, narrowed to this object's keys.
-- acalys_url_host and acalys_is_forbidden_literal_host are defined there; a second copy of
-- the SSRF host rules would be a second thing to keep in step with the application.
CREATE OR REPLACE FUNCTION acalys_phone_number_server_is_valid(config jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT
    jsonb_typeof(config) = 'object'
    -- Exactly the known keys: an unexpected key means a writer disagreed with the model.
    AND (SELECT count(*) FROM jsonb_object_keys(config)) = 4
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

    -- Header NAMES only. A value appearing here would be a plaintext secret in a diffable,
    -- loggable document, which is the whole reason the values table exists.
    AND jsonb_typeof(config -> 'headerNames') = 'array'
    AND jsonb_array_length(config -> 'headerNames') <= 25
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(config -> 'headerNames') AS element
      WHERE jsonb_typeof(element) <> 'string'
        OR element #>> '{}' !~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$'
        OR char_length(element #>> '{}') > 128
    )

    -- Static egress is modelled but unsupported; storing it enabled would record an
    -- operational guarantee Acalys is not providing.
    AND jsonb_typeof(config -> 'networkPolicy') = 'object'
    AND (SELECT count(*) FROM jsonb_object_keys(config -> 'networkPolicy')) = 1
    AND jsonb_typeof(config -> 'networkPolicy' -> 'staticEgressEnabled') = 'boolean'
    AND (config -> 'networkPolicy' ->> 'staticEgressEnabled')::boolean = false
$$;

COMMENT ON FUNCTION acalys_phone_number_server_is_valid(jsonb) IS
  'Store-time floor for phone_numbers.server, so a direct SQL writer cannot persist a destination or shape the runtime would later act on.';

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_server_chk
    CHECK (acalys_phone_number_server_is_valid(server));

-- ---------------------------------------------------------------------------
-- Encrypted header values
-- ---------------------------------------------------------------------------
--
-- Header values routinely carry API keys, so they are encrypted at rest and kept out of the
-- configuration document, exactly as tool_http_headers and assistant_runtime_server_headers
-- already do. Their own table rather than columns on phone_numbers: a header set changes
-- independently of the carrier credentials that live there, and the position column has no
-- meaning on a single row.
CREATE TABLE phone_number_server_headers (
  phone_number_id text NOT NULL REFERENCES phone_numbers (id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  name text NOT NULL,
  value_ciphertext text NOT NULL,
  value_iv text NOT NULL,
  value_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (phone_number_id, name)
);

CREATE UNIQUE INDEX phone_number_server_headers_position_uidx
  ON phone_number_server_headers (phone_number_id, position);
CREATE INDEX phone_number_server_headers_org_idx
  ON phone_number_server_headers (org_id, phone_number_id, position);

-- Header names must be RFC 7230 tokens here as well as in the API, so a direct writer cannot
-- store a name that would allow header injection at delivery time.
ALTER TABLE phone_number_server_headers
  ADD CONSTRAINT phone_number_server_headers_name_chk
    CHECK (name ~ '^[!#$%&''*+\-.^_`|~0-9A-Za-z]+$' AND char_length(name) <= 128);

-- ---------------------------------------------------------------------------
-- Inbound routing
-- ---------------------------------------------------------------------------

ALTER TABLE phone_numbers
  ADD COLUMN inbound_target_kind text NOT NULL DEFAULT 'none';
ALTER TABLE phone_numbers
  ADD COLUMN inbound_assistant_id text;
ALTER TABLE phone_numbers
  ADD COLUMN inbound_squad_id text;
ALTER TABLE phone_numbers
  ADD COLUMN fallback_destination text NOT NULL DEFAULT '';

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_inbound_assistant_fk
    FOREIGN KEY (org_id, inbound_assistant_id)
    REFERENCES assistants (org_id, id)
    ON DELETE RESTRICT;
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_inbound_squad_fk
    FOREIGN KEY (org_id, inbound_squad_id)
    REFERENCES squads (org_id, id)
    ON DELETE RESTRICT;

-- One arm at a time, and the arm must match the kind.
--
-- Without this, 'assistant' with both ids set is representable, and the ingress would have to
-- invent a precedence rule at the worst possible moment. A call has exactly one answerer, so
-- the database refuses to hold a row that names two -- or that names a kind with nothing
-- attached, which would read as "routed" while going nowhere.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_inbound_target_chk
    CHECK (
      (inbound_target_kind = 'none'
        AND inbound_assistant_id IS NULL AND inbound_squad_id IS NULL)
      OR (inbound_target_kind = 'assistant'
        AND inbound_assistant_id IS NOT NULL AND inbound_squad_id IS NULL)
      OR (inbound_target_kind = 'squad'
        AND inbound_squad_id IS NOT NULL AND inbound_assistant_id IS NULL)
    );

-- Empty means "no fallback". Anything else is a dialable E.164 address, held to the same
-- shape the registration's own number is, so the ingress never transfers to a string the
-- carrier will reject.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_fallback_destination_chk
    CHECK (fallback_destination = '' OR fallback_destination ~ '^\+[1-9][0-9]{6,14}$');

CREATE INDEX phone_numbers_inbound_assistant_idx
  ON phone_numbers (org_id, inbound_assistant_id)
  WHERE inbound_assistant_id IS NOT NULL;
CREATE INDEX phone_numbers_inbound_squad_idx
  ON phone_numbers (org_id, inbound_squad_id)
  WHERE inbound_squad_id IS NOT NULL;

COMMENT ON COLUMN phone_numbers.inbound_target_kind IS
  'Which arm of the inbound route is in force: none, assistant or squad. Paired with a CHECK so a row can never name two answerers or a kind with nothing attached.';
COMMENT ON COLUMN phone_numbers.fallback_destination IS
  'E.164 address a call transfers to when the routed target cannot take it. Empty means no fallback.';
