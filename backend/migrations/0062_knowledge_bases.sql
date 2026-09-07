-- Knowledge Bases, and their membership of Files.
--
-- Every cross-table reference here is composite on (org_id, ...). That is deliberate: a
-- single-column FK to `files(id)` would accept another organization's file id, leaving
-- tenant isolation to whichever service-layer WHERE clause happened to be correct. With
-- the composite key, a cross-organization membership row is a 23503 and cannot be written
-- at all -- including by a direct SQL statement that never passes through the service.

CREATE TABLE knowledge_bases (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  revision integer NOT NULL DEFAULT 1,
  -- The retrieval identity. Frozen at creation: changing the embedding model of a live
  -- Knowledge Base would silently mix vector spaces, so it is a new Knowledge Base.
  embedding_provider text NOT NULL,
  embedding_model text NOT NULL,
  embedding_dimensions integer NOT NULL,
  model_key text NOT NULL,
  index_status text NOT NULL DEFAULT 'empty',
  indexed_chunk_count integer NOT NULL DEFAULT 0,
  index_version integer NOT NULL DEFAULT 1,
  last_indexed_at timestamptz,
  index_error_code text,
  index_error_message text,
  file_count integer NOT NULL DEFAULT 0,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT knowledge_bases_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT knowledge_bases_status_chk CHECK (status IN ('active', 'deleted')),
  CONSTRAINT knowledge_bases_deleted_at_chk CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  CONSTRAINT knowledge_bases_revision_chk CHECK (revision > 0),
  CONSTRAINT knowledge_bases_name_chk CHECK (char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT knowledge_bases_description_chk CHECK (char_length(description) <= 1000),
  CONSTRAINT knowledge_bases_dimensions_chk CHECK (embedding_dimensions BETWEEN 8 AND 8192),
  CONSTRAINT knowledge_bases_model_key_chk CHECK (
    model_key = embedding_provider || ':' || embedding_model || ':' || embedding_dimensions),
  CONSTRAINT knowledge_bases_index_status_chk CHECK (
    index_status IN ('empty', 'stale', 'indexing', 'ready', 'failed')),
  CONSTRAINT knowledge_bases_indexed_chunk_count_chk CHECK (indexed_chunk_count >= 0),
  CONSTRAINT knowledge_bases_file_count_chk CHECK (file_count >= 0 AND file_count <= 1000),
  CONSTRAINT knowledge_bases_index_version_chk CHECK (index_version > 0),
  CONSTRAINT knowledge_bases_index_failure_chk CHECK (index_status <> 'failed' OR index_error_code IS NOT NULL),
  CONSTRAINT knowledge_bases_index_ready_chk CHECK (index_status <> 'ready' OR last_indexed_at IS NOT NULL),
  CONSTRAINT knowledge_bases_index_error_message_chk CHECK (
    index_error_message IS NULL OR char_length(index_error_message) <= 1000)
);

CREATE INDEX knowledge_bases_org_live_idx ON knowledge_bases (org_id, id DESC) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX knowledge_bases_org_name_uidx ON knowledge_bases (org_id, lower(name)) WHERE deleted_at IS NULL;

CREATE FUNCTION guard_knowledge_base_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Knowledge Base identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF (NEW.embedding_provider, NEW.embedding_model, NEW.embedding_dimensions, NEW.model_key)
     IS DISTINCT FROM (OLD.embedding_provider, OLD.embedding_model, OLD.embedding_dimensions, OLD.model_key) THEN
    RAISE EXCEPTION 'Knowledge Base retrieval identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.revision < OLD.revision OR NEW.revision > OLD.revision + 1 THEN
    RAISE EXCEPTION 'Knowledge Base revision cannot regress or skip' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'deleted' AND NEW.status <> 'deleted' THEN
    RAISE EXCEPTION 'A deleted Knowledge Base cannot be restored' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER knowledge_base_lifecycle_guard BEFORE UPDATE ON knowledge_bases
  FOR EACH ROW EXECUTE FUNCTION guard_knowledge_base_lifecycle();

-- Membership. `file_status_snapshot` is NOT the file's live status -- it records what the
-- membership was admitted against, so a Knowledge Base can report "this member stopped
-- being usable" without a join that silently changes historical meaning.
CREATE TABLE knowledge_base_files (
  org_id text NOT NULL,
  knowledge_base_id text NOT NULL,
  file_id text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  -- The file processing version this membership was indexed against, once it has been.
  indexed_processing_version integer,
  added_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (knowledge_base_id, file_id),
  CONSTRAINT knowledge_base_files_org_kb_fkey FOREIGN KEY (org_id, knowledge_base_id)
    REFERENCES knowledge_bases (org_id, id) ON DELETE CASCADE,
  CONSTRAINT knowledge_base_files_org_file_fkey FOREIGN KEY (org_id, file_id)
    REFERENCES files (org_id, id) ON DELETE CASCADE,

  CONSTRAINT knowledge_base_files_position_chk CHECK (position >= 0 AND position < 1000),
  CONSTRAINT knowledge_base_files_indexed_version_chk CHECK (
    indexed_processing_version IS NULL OR indexed_processing_version > 0)
);

-- Membership lookup from either side, and the reverse lookup that file deletion needs.
CREATE INDEX knowledge_base_files_org_kb_idx ON knowledge_base_files (org_id, knowledge_base_id, position, file_id);
CREATE INDEX knowledge_base_files_org_file_idx ON knowledge_base_files (org_id, file_id);
