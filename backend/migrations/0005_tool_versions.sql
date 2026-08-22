ALTER TABLE tools
  ADD COLUMN published_version_id text,
  ADD COLUMN published_at timestamptz;

CREATE TABLE tool_versions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 32),
  name text NOT NULL DEFAULT 'Untitled version' CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  source_revision integer NOT NULL CHECK (source_revision >= 1),
  snapshot_schema_version integer NOT NULL DEFAULT 1 CHECK (snapshot_schema_version = 1),
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  published_by_actor_type text NOT NULL CHECK (published_by_actor_type IN ('user', 'api_key', 'system')),
  published_by_actor_id text NOT NULL CHECK (char_length(published_by_actor_id) BETWEEN 1 AND 160),
  published_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_versions_tool_number_uidx UNIQUE (tool_id, version_number),
  CONSTRAINT tool_versions_tool_label_uidx UNIQUE (tool_id, label)
);

CREATE INDEX tool_versions_org_tool_number_idx
  ON tool_versions(org_id, tool_id, version_number DESC);
CREATE INDEX tool_versions_org_published_idx
  ON tool_versions(org_id, published_at DESC);

CREATE TABLE tool_version_http_headers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tool_id text NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  version_id text NOT NULL REFERENCES tool_versions(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) <= 512),
  value_ciphertext text NOT NULL,
  value_iv text NOT NULL,
  value_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  encrypted_value_hash text NOT NULL CHECK (encrypted_value_hash ~ '^[0-9a-f]{64}$'),
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_version_http_headers_version_position_uidx UNIQUE (version_id, position)
);

CREATE INDEX tool_version_http_headers_org_tool_version_idx
  ON tool_version_http_headers(org_id, tool_id, version_id, position);

ALTER TABLE tools
  ADD CONSTRAINT tools_published_version_fk
  FOREIGN KEY (published_version_id) REFERENCES tool_versions(id) ON DELETE SET NULL;

CREATE INDEX tools_org_published_version_idx
  ON tools(org_id, published_version_id)
  WHERE published_version_id IS NOT NULL;

-- Version content and publication facts are immutable. Human-readable name/description
-- may be edited so teams can improve history annotations without rewriting history.
CREATE OR REPLACE FUNCTION enforce_tool_version_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.tool_id IS DISTINCT FROM OLD.tool_id
    OR NEW.version_number IS DISTINCT FROM OLD.version_number
    OR NEW.label IS DISTINCT FROM OLD.label
    OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
    OR NEW.snapshot_schema_version IS DISTINCT FROM OLD.snapshot_schema_version
    OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
    OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
    OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
    OR NEW.published_by_actor_type IS DISTINCT FROM OLD.published_by_actor_type
    OR NEW.published_by_actor_id IS DISTINCT FROM OLD.published_by_actor_id
    OR NEW.published_at IS DISTINCT FROM OLD.published_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'tool version snapshot/publication fields are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tool_versions_immutable_trigger
BEFORE UPDATE ON tool_versions
FOR EACH ROW EXECUTE FUNCTION enforce_tool_version_immutable();

-- Secret-bearing historical header rows are append-only. Even an application bug cannot
-- rewrite a published secret envelope in place.
CREATE OR REPLACE FUNCTION enforce_tool_version_header_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'tool version header rows are immutable' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER tool_version_http_headers_immutable_update_trigger
BEFORE UPDATE ON tool_version_http_headers
FOR EACH ROW EXECUTE FUNCTION enforce_tool_version_header_immutable();

-- Tenant/resource identity must agree across tool version rows.
CREATE OR REPLACE FUNCTION enforce_tool_version_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org FROM tools WHERE id = NEW.tool_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'tool version must belong to the tool organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tool_versions_org_trigger
BEFORE INSERT OR UPDATE OF tool_id, org_id ON tool_versions
FOR EACH ROW EXECUTE FUNCTION enforce_tool_version_org();

CREATE OR REPLACE FUNCTION enforce_tool_version_header_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE version_org text;
DECLARE version_tool text;
BEGIN
  SELECT org_id, tool_id INTO version_org, version_tool
  FROM tool_versions WHERE id = NEW.version_id;

  IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.tool_id THEN
    RAISE EXCEPTION 'tool version header must belong to the same version/tool/organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tool_version_http_headers_identity_trigger
BEFORE INSERT OR UPDATE OF version_id, tool_id, org_id ON tool_version_http_headers
FOR EACH ROW EXECUTE FUNCTION enforce_tool_version_header_identity();

-- A published pointer can only reference a version belonging to this exact tool and tenant.
CREATE OR REPLACE FUNCTION enforce_tool_published_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE version_org text;
DECLARE version_tool text;
BEGIN
  IF NEW.published_version_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT org_id, tool_id INTO version_org, version_tool
  FROM tool_versions WHERE id = NEW.published_version_id;

  IF version_org IS NULL OR version_org <> NEW.org_id OR version_tool <> NEW.id THEN
    RAISE EXCEPTION 'published version must belong to the same tool and organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tools_published_version_guard
BEFORE INSERT OR UPDATE OF published_version_id, org_id, id ON tools
FOR EACH ROW EXECUTE FUNCTION enforce_tool_published_version();
