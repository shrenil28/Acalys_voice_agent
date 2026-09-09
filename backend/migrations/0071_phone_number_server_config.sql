-- ---------------------------------------------------------------------------
-- Phase 3B.1 -- where Acalys reports on a call to this number
-- ---------------------------------------------------------------------------
--
-- Routing (0070) says WHO answers. This says where the runtime posts what happened, and how
-- those requests authenticate: a destination, a timeout, a credential and header names.
--
-- Nothing here makes anything deliverable. Acalys has no inbound telephony ingress yet; as in
-- 0030 this establishes configuration truth the ingress will consume, with the integrity rules
-- owned by the database rather than by whoever writes to it next.
--
-- ---------------------------------------------------------------------------
-- Deliberately NARROWER than assistants.runtime_server
-- ---------------------------------------------------------------------------
--
-- That object carries message subscriptions, a retry policy and an encryption policy because
-- an Assistant's Runtime Server is versioned behaviour a Call resolves against a frozen
-- snapshot. A number's server configuration is current config for one destination, so it holds
-- only what it can honour. The remaining knobs would be settings nothing reads.

ALTER TABLE phone_numbers
  ADD COLUMN server jsonb NOT NULL DEFAULT jsonb_build_object(
    'url', '',
    'timeoutSeconds', 20,
    'headerNames', '[]'::jsonb,
    'networkPolicy', jsonb_build_object('staticEgressEnabled', false)
  );

ALTER TABLE phone_numbers
  ADD COLUMN server_credential_id text;

-- A real column rather than a key inside the JSON document, specifically so the database can
-- own its integrity: a credential id buried in jsonb can be left dangling by an ordinary
-- DELETE, and nothing would stop one organization storing another's credential id. Assistants
-- and Tools already model it this way.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_server_credential_fk
    FOREIGN KEY (org_id, server_credential_id)
    REFERENCES organization_credentials (org_id, id)
    ON DELETE RESTRICT;

COMMENT ON COLUMN phone_numbers.server IS
  'Non-secret Server URL configuration for calls on this number. Header VALUES live encrypted in phone_number_server_headers, never here, so they are not copied into diffs or logs.';
COMMENT ON COLUMN phone_numbers.server_credential_id IS
  'Credential authenticating outbound Server URL requests for this number. A real column with a composite FK so the database enforces same-organization ownership and blocks deleting a credential still in use.';

-- ---------------------------------------------------------------------------
-- Store-time floor
-- ---------------------------------------------------------------------------
--
-- The API validates with Zod, but a direct SQL writer, a future migration or a bug must not be
-- able to persist a destination the runtime would later act on. acalys_url_host and
-- acalys_is_forbidden_literal_host are defined in 0030 and reused here: a second copy of the
-- SSRF host rules would be a second thing to keep in step with the application.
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

    -- Static egress is modelled but unsupported; storing it enabled would record an
    -- operational guarantee Acalys is not providing.
    AND jsonb_typeof(config -> 'networkPolicy') = 'object'
    AND (SELECT count(*) FROM jsonb_object_keys(config -> 'networkPolicy')) = 1
    AND jsonb_typeof(config -> 'networkPolicy' -> 'staticEgressEnabled') = 'boolean'
    AND (config -> 'networkPolicy' ->> 'staticEgressEnabled')::boolean = false
$$;

COMMENT ON FUNCTION acalys_phone_number_server_is_valid(jsonb) IS
  'Store-time floor for phone_numbers.server, so a direct SQL writer cannot persist a destination or a shape the runtime would later act on.';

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
-- independently of the carrier credentials stored there, and `position` has no meaning on a
-- single row.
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
-- Configuration changes advance the revision too
-- ---------------------------------------------------------------------------
--
-- `guard_phone_number_registration` (0053) enumerates the mutable columns that must bump
-- `revision`: at the time, that was the label, the SMS flag and the soft-delete marker.
-- Routing and server configuration are mutable columns as well, and leaving them out would
-- not be a cosmetic omission -- it would defeat optimistic concurrency for every field added
-- since. A writer holding revision 3 would still hold revision 3 after someone else repointed
-- the number at a different Assistant, so its If-Match would pass and its save would overwrite
-- a change it never saw.
--
-- Replaced wholesale rather than extended with a second trigger: two triggers on one table
-- raising the same error for overlapping reasons is how the rule stops being readable.
CREATE OR REPLACE FUNCTION guard_phone_number_registration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Phone number identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.revision < OLD.revision OR NEW.revision > OLD.revision + 1 THEN
    RAISE EXCEPTION 'Phone revision cannot regress or skip' USING ERRCODE = '23514';
  END IF;
  IF OLD.registration_status = 'requires_setup' THEN
    IF NEW.provider IS DISTINCT FROM OLD.provider OR NEW.number IS DISTINCT FROM OLD.number
       OR NEW.sip_uri IS DISTINCT FROM OLD.sip_uri OR NEW.registration_status IS DISTINCT FROM OLD.registration_status THEN
      RAISE EXCEPTION 'Registered phone endpoint is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'Deleted phone registration cannot be restored' USING ERRCODE = '23514';
    END IF;
    IF (NEW.name, NEW.sms_enabled, NEW.deleted_at,
        NEW.inbound_assistant_id, NEW.inbound_squad_id, NEW.fallback_destination,
        NEW.server, NEW.server_credential_id)
       IS DISTINCT FROM
       (OLD.name, OLD.sms_enabled, OLD.deleted_at,
        OLD.inbound_assistant_id, OLD.inbound_squad_id, OLD.fallback_destination,
        OLD.server, OLD.server_credential_id)
       AND NEW.revision <> OLD.revision + 1 THEN
      RAISE EXCEPTION 'Phone number update must advance revision' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
