-- Per-user editable Assistant drafts.
-- The assistants row remains the shared materialized/current state. Dashboard users edit
-- isolated drafts so concurrent editors never overwrite one another before publication.
-- Folder placement/order remain shared workspace metadata and are deliberately not drafted.

CREATE TABLE assistant_drafts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  based_on_version_id text REFERENCES assistant_versions(id) ON DELETE SET NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  transcriber jsonb NOT NULL,
  model jsonb NOT NULL,
  voice jsonb NOT NULL,
  analysis jsonb NOT NULL,
  advanced jsonb NOT NULL,
  server_url_secret_mode text NOT NULL DEFAULT 'inherit'
    CHECK (server_url_secret_mode IN ('inherit', 'replace', 'clear')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_drafts_assistant_user_uidx UNIQUE (assistant_id, user_id)
);


-- Defense-in-depth: operational secrets are forbidden from JSON configuration/history so
-- ciphertext tables remain the only persistence surface for serverUrlSecret material.
ALTER TABLE assistants
  ADD CONSTRAINT assistants_advanced_no_server_secret_chk
  CHECK (NOT (advanced ? 'serverUrlSecret'));

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_advanced_no_server_secret_chk
  CHECK (NOT (advanced ? 'serverUrlSecret'));

ALTER TABLE assistant_versions
  ADD CONSTRAINT assistant_versions_snapshot_no_server_secret_chk
  CHECK (NOT (COALESCE(snapshot->'advanced', '{}'::jsonb) ? 'serverUrlSecret'));

CREATE INDEX assistant_drafts_org_user_updated_idx
  ON assistant_drafts(org_id, user_id, updated_at DESC);
CREATE INDEX assistant_drafts_org_assistant_idx
  ON assistant_drafts(org_id, assistant_id);

CREATE TABLE assistant_draft_inline_tools (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  draft_id text NOT NULL REFERENCES assistant_drafts(id) ON DELETE CASCADE,
  type text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  function_name text,
  dest_number text,
  parameters jsonb,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_draft_inline_tools_draft_position_uidx UNIQUE (draft_id, position)
);

CREATE INDEX assistant_draft_inline_tools_org_assistant_draft_idx
  ON assistant_draft_inline_tools(org_id, assistant_id, draft_id, position);

CREATE TABLE assistant_draft_file_bindings (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  draft_id text NOT NULL REFERENCES assistant_drafts(id) ON DELETE CASCADE,
  file_id text NOT NULL,
  name_snapshot text NOT NULL,
  size_snapshot text NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_draft_file_bindings_pk PRIMARY KEY (draft_id, file_id),
  CONSTRAINT assistant_draft_file_bindings_draft_position_uidx UNIQUE (draft_id, position)
);

CREATE INDEX assistant_draft_file_bindings_org_assistant_draft_idx
  ON assistant_draft_file_bindings(org_id, assistant_id, draft_id, position);

-- A draft secret exists only for mode='replace'. 'inherit' references no plaintext/ciphertext
-- copy and 'clear' is represented by intent only. This avoids duplicating a production secret
-- merely because somebody changed an unrelated Assistant field.
CREATE TABLE assistant_draft_secrets (
  draft_id text PRIMARY KEY REFERENCES assistant_drafts(id) ON DELETE CASCADE,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  server_url_secret_ciphertext text NOT NULL CHECK (char_length(server_url_secret_ciphertext) > 0),
  server_url_secret_iv text NOT NULL CHECK (char_length(server_url_secret_iv) > 0),
  server_url_secret_tag text NOT NULL CHECK (char_length(server_url_secret_tag) > 0),
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX assistant_draft_secrets_org_assistant_idx
  ON assistant_draft_secrets(org_id, assistant_id);

CREATE OR REPLACE FUNCTION enforce_assistant_draft_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE version_org text;
DECLARE version_assistant text;
DECLARE membership_exists boolean;
BEGIN
  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant draft must belong to the active assistant organization' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM organization_memberships
    WHERE org_id = NEW.org_id AND user_id = NEW.user_id
  ) INTO membership_exists;
  IF NOT membership_exists THEN
    RAISE EXCEPTION 'assistant draft user must be an organization member' USING ERRCODE = '23514';
  END IF;

  IF NEW.based_on_version_id IS NOT NULL THEN
    SELECT org_id, assistant_id INTO version_org, version_assistant
    FROM assistant_versions WHERE id = NEW.based_on_version_id;
    IF version_org IS NULL OR version_org <> NEW.org_id OR version_assistant <> NEW.assistant_id THEN
      RAISE EXCEPTION 'assistant draft base version must belong to the same assistant and organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER assistant_drafts_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, user_id, based_on_version_id ON assistant_drafts
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_identity();

CREATE OR REPLACE FUNCTION enforce_assistant_draft_child_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE draft_org text;
DECLARE draft_assistant text;
DECLARE secret_mode text;
BEGIN
  SELECT org_id, assistant_id, server_url_secret_mode
    INTO draft_org, draft_assistant, secret_mode
  FROM assistant_drafts WHERE id = NEW.draft_id;
  IF draft_org IS NULL OR draft_org <> NEW.org_id OR draft_assistant <> NEW.assistant_id THEN
    RAISE EXCEPTION 'assistant draft child must belong to the same draft/assistant/organization' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'assistant_draft_secrets' AND secret_mode <> 'replace' THEN
    RAISE EXCEPTION 'assistant draft ciphertext requires replace secret mode' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistant_draft_inline_tools_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, draft_id ON assistant_draft_inline_tools
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_child_identity();

CREATE TRIGGER assistant_draft_file_bindings_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, draft_id ON assistant_draft_file_bindings
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_child_identity();

CREATE TRIGGER assistant_draft_secrets_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, assistant_id, draft_id ON assistant_draft_secrets
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_child_identity();

-- The inverse invariant is also database-owned: mode='replace' may not exist without its
-- ciphertext after the transaction reaches a deferred constraint check. A deferred trigger
-- permits application code to update mode and secret rows in either order within one tx.
CREATE OR REPLACE FUNCTION enforce_assistant_draft_secret_mode_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE draft_key text;
DECLARE mode text;
DECLARE secret_exists boolean;
BEGIN
  IF TG_TABLE_NAME = 'assistant_draft_secrets' THEN
    IF TG_OP = 'DELETE' THEN draft_key := OLD.draft_id; ELSE draft_key := NEW.draft_id; END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN draft_key := OLD.id; ELSE draft_key := NEW.id; END IF;
  END IF;

  SELECT server_url_secret_mode INTO mode FROM assistant_drafts WHERE id = draft_key;
  IF mode IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT EXISTS (SELECT 1 FROM assistant_draft_secrets WHERE draft_id = draft_key) INTO secret_exists;
  IF (mode = 'replace') <> secret_exists THEN
    RAISE EXCEPTION 'assistant draft replace mode and draft secret ciphertext must agree' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER assistant_drafts_secret_mode_complete_trigger
AFTER INSERT OR UPDATE OF server_url_secret_mode ON assistant_drafts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_secret_mode_complete();

CREATE CONSTRAINT TRIGGER assistant_draft_secrets_mode_complete_trigger
AFTER INSERT OR UPDATE OR DELETE ON assistant_draft_secrets
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_secret_mode_complete();
