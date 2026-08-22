CREATE TABLE assistant_versions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assistant_id text NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 32),
  name text NOT NULL DEFAULT 'Untitled version' CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  source_revision integer NOT NULL CHECK (source_revision >= 1),
  snapshot_schema_version integer NOT NULL DEFAULT 1 CHECK (snapshot_schema_version >= 1),
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  published_at timestamptz,
  published_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT assistant_versions_assistant_number_uidx UNIQUE (assistant_id, version_number),
  CONSTRAINT assistant_versions_assistant_label_uidx UNIQUE (assistant_id, label),
  CONSTRAINT assistant_versions_publication_pair_chk CHECK ((published_at IS NULL) = (published_by_user_id IS NULL))
);

CREATE INDEX assistant_versions_org_assistant_number_idx
  ON assistant_versions(org_id, assistant_id, version_number DESC);
CREATE INDEX assistant_versions_org_published_idx
  ON assistant_versions(org_id, published_at DESC)
  WHERE published_at IS NOT NULL;

ALTER TABLE assistants
  ADD COLUMN published_version_id text,
  ADD COLUMN published_at timestamptz;

ALTER TABLE assistants
  ADD CONSTRAINT assistants_published_version_fk
  FOREIGN KEY (published_version_id) REFERENCES assistant_versions(id) ON DELETE SET NULL;

CREATE INDEX assistants_org_published_version_idx
  ON assistants(org_id, published_version_id)
  WHERE published_version_id IS NOT NULL;

-- A version snapshot is an immutable record. Only human-readable metadata and first-publish
-- metadata may change after capture. This prevents an API bug from silently rewriting history.
CREATE OR REPLACE FUNCTION enforce_assistant_version_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
    OR NEW.version_number IS DISTINCT FROM OLD.version_number
    OR NEW.label IS DISTINCT FROM OLD.label
    OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
    OR NEW.snapshot_schema_version IS DISTINCT FROM OLD.snapshot_schema_version
    OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
    OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
    OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'assistant version snapshot fields are immutable' USING ERRCODE = '23514';
  END IF;

  -- Publication is a historical fact. It may be stamped exactly once, but never
  -- cleared, reassigned to another actor, or moved to a different timestamp.
  IF OLD.published_at IS NOT NULL AND (
    NEW.published_at IS DISTINCT FROM OLD.published_at
    OR NEW.published_by_user_id IS DISTINCT FROM OLD.published_by_user_id
  ) THEN
    RAISE EXCEPTION 'assistant version publication metadata is immutable after first publish' USING ERRCODE = '23514';
  END IF;
  IF (NEW.published_at IS NULL) <> (NEW.published_by_user_id IS NULL) THEN
    RAISE EXCEPTION 'assistant version publication timestamp and actor must be set together' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistant_versions_immutable_trigger
BEFORE UPDATE ON assistant_versions
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_version_immutable();

-- Version rows and their parent assistant must always live in the same tenant.
CREATE OR REPLACE FUNCTION enforce_assistant_version_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
BEGIN
  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant version must belong to the assistant organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistant_versions_org_trigger
BEFORE INSERT OR UPDATE OF assistant_id, org_id ON assistant_versions
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_version_org();

-- A current published pointer must reference a version belonging to exactly this assistant/org.
CREATE OR REPLACE FUNCTION enforce_assistant_published_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE version_org text;
DECLARE version_assistant text;
BEGIN
  IF NEW.published_version_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT org_id, assistant_id INTO version_org, version_assistant
  FROM assistant_versions
  WHERE id = NEW.published_version_id;

  IF version_org IS NULL OR version_org <> NEW.org_id OR version_assistant <> NEW.id THEN
    RAISE EXCEPTION 'published version must belong to the same assistant and organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER assistants_published_version_guard
BEFORE INSERT OR UPDATE OF published_version_id, org_id, id ON assistants
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_published_version();
