CREATE TABLE tools (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  deleted_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  name text NOT NULL CHECK (char_length(name) <= 120),
  api_type text NOT NULL CHECK (char_length(api_type) BETWEEN 1 AND 160),
  version text NOT NULL DEFAULT 'v1' CHECK (char_length(version) BETWEEN 1 AND 32),
  draft boolean NOT NULL DEFAULT false,
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  async boolean NOT NULL DEFAULT false,
  strict boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  credential_id text REFERENCES organization_credentials(id) ON DELETE RESTRICT,
  configuration jsonb NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX tools_org_created_idx ON tools(org_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX tools_org_api_type_idx ON tools(org_id, api_type, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX tools_org_credential_idx ON tools(org_id, credential_id) WHERE deleted_at IS NULL AND credential_id IS NOT NULL;

-- A tool can reference only an active credential owned by the same organization.
CREATE OR REPLACE FUNCTION enforce_tool_credential_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE credential_org text;
BEGIN
  IF NEW.credential_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT org_id INTO credential_org
  FROM organization_credentials
  WHERE id = NEW.credential_id AND deleted_at IS NULL;
  IF credential_org IS NULL OR credential_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool credential must be active and belong to the same organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tools_credential_org_trigger
BEFORE INSERT OR UPDATE OF credential_id, org_id ON tools
FOR EACH ROW EXECUTE FUNCTION enforce_tool_credential_org();

CREATE TABLE tool_http_headers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) <= 512),
  value_ciphertext text NOT NULL CHECK (char_length(value_ciphertext) > 0),
  value_iv text NOT NULL CHECK (char_length(value_iv) > 0),
  value_tag text NOT NULL CHECK (char_length(value_tag) > 0),
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_http_headers_tool_position_uidx UNIQUE (tool_id, position)
);

CREATE INDEX tool_http_headers_org_tool_idx ON tool_http_headers(org_id, tool_id, position);

CREATE OR REPLACE FUNCTION enforce_tool_http_header_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org FROM tools WHERE id = NEW.tool_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool HTTP header must belong to the tool organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tool_http_headers_org_trigger
BEFORE INSERT OR UPDATE OF tool_id, org_id ON tool_http_headers
FOR EACH ROW EXECUTE FUNCTION enforce_tool_http_header_org();
