-- Per-user editable Tool drafts.
-- The tools row remains the shared published/materialized state; dashboard editors work
-- against isolated drafts so concurrent users never mutate one another's in-progress work.

CREATE TABLE tool_drafts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  based_on_version_id text REFERENCES tool_versions(id) ON DELETE SET NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  name text NOT NULL CHECK (char_length(name) BETWEEN 0 AND 160),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  async boolean NOT NULL DEFAULT false,
  strict boolean NOT NULL DEFAULT false,
  credential_id text REFERENCES organization_credentials(id) ON DELETE RESTRICT,
  configuration jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_drafts_tool_user_uidx UNIQUE (tool_id, user_id)
);

CREATE INDEX tool_drafts_org_user_updated_idx
  ON tool_drafts(org_id, user_id, updated_at DESC);
CREATE INDEX tool_drafts_org_tool_idx
  ON tool_drafts(org_id, tool_id);
CREATE INDEX tool_drafts_org_credential_idx
  ON tool_drafts(org_id, credential_id)
  WHERE credential_id IS NOT NULL;

CREATE TABLE tool_draft_http_headers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  draft_id text NOT NULL REFERENCES tool_drafts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) <= 512),
  value_ciphertext text NOT NULL CHECK (char_length(value_ciphertext) > 0),
  value_iv text NOT NULL CHECK (char_length(value_iv) > 0),
  value_tag text NOT NULL CHECK (char_length(value_tag) > 0),
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_draft_http_headers_draft_position_uidx UNIQUE (draft_id, position)
);

CREATE INDEX tool_draft_http_headers_org_tool_draft_idx
  ON tool_draft_http_headers(org_id, tool_id, draft_id, position);

-- Tool/user/org/version/credential identity is checked in the database as well as the
-- application layer. This closes cross-tenant draft creation through direct SQL bugs.
CREATE OR REPLACE FUNCTION enforce_tool_draft_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE version_org text;
DECLARE version_tool text;
DECLARE credential_org text;
DECLARE membership_exists boolean;
BEGIN
  SELECT org_id INTO parent_org
  FROM tools
  WHERE id = NEW.tool_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool draft must belong to the active tool organization' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM organization_memberships
    WHERE org_id = NEW.org_id AND user_id = NEW.user_id
  ) INTO membership_exists;
  IF NOT membership_exists THEN
    RAISE EXCEPTION 'tool draft user must be an organization member' USING ERRCODE = '23514';
  END IF;

  IF NEW.based_on_version_id IS NOT NULL THEN
    SELECT org_id, tool_id INTO version_org, version_tool
    FROM tool_versions WHERE id = NEW.based_on_version_id;
    IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.tool_id THEN
      RAISE EXCEPTION 'tool draft base version must belong to the same tool and organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.credential_id IS NOT NULL THEN
    SELECT org_id INTO credential_org
    FROM organization_credentials
    WHERE id = NEW.credential_id AND deleted_at IS NULL;
    IF credential_org IS NULL OR credential_org <> NEW.org_id THEN
      RAISE EXCEPTION 'tool draft credential must be active and belong to the same organization' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER tool_drafts_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, tool_id, user_id, based_on_version_id, credential_id ON tool_drafts
FOR EACH ROW EXECUTE FUNCTION enforce_tool_draft_identity();

CREATE OR REPLACE FUNCTION enforce_tool_draft_header_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE draft_org text;
DECLARE draft_tool text;
BEGIN
  SELECT org_id, tool_id INTO draft_org, draft_tool
  FROM tool_drafts WHERE id = NEW.draft_id;
  IF draft_org IS NULL OR draft_org <> NEW.org_id OR draft_tool <> NEW.tool_id THEN
    RAISE EXCEPTION 'tool draft header must belong to the same draft/tool/organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tool_draft_http_headers_identity_trigger
BEFORE INSERT OR UPDATE OF org_id, tool_id, draft_id ON tool_draft_http_headers
FOR EACH ROW EXECUTE FUNCTION enforce_tool_draft_header_identity();
