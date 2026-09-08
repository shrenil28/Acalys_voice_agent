-- Files: the durable control-plane resource behind Resources -> Files.
--
-- Two things are deliberately NOT in this table: the uploaded bytes (they live behind the
-- object-storage port, addressed by `storage_key`) and any client-supplied storage path.
-- The key is derived server-side and the CHECK below makes a key that does not belong to
-- this organization AND this file structurally impossible to store, so a compromised or
-- buggy service layer still cannot point one tenant's row at another tenant's object.

CREATE TABLE files (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  original_filename text NOT NULL,
  storage_provider text NOT NULL,
  storage_key text NOT NULL,
  -- What the parser selection is allowed to trust: sniffed server-side at finalize.
  mime_type text NOT NULL,
  -- What the client claimed. Retained for diagnostics; never drives parser selection.
  declared_mime_type text NOT NULL,
  size_bytes bigint,
  checksum_sha256 text,
  -- What the upload reservation PROMISED, kept separate from what was verified. Finalize
  -- compares them; storing both is what makes a truncated or substituted transfer visible
  -- rather than simply recorded as whatever arrived.
  declared_size_bytes bigint,
  declared_checksum_sha256 text,
  source text NOT NULL DEFAULT 'upload',
  status text NOT NULL DEFAULT 'awaiting_upload',
  revision integer NOT NULL DEFAULT 1,
  parser_id text,
  -- Bumped on every (re)ingestion. Chunk identity is keyed by it, which is what makes a
  -- retry converge instead of colliding with the previous attempt's partial output.
  processing_version integer,
  chunk_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  chunk_count integer,
  text_char_count integer,
  ingestion_job_id text,
  ingestion_attempts integer NOT NULL DEFAULT 0,
  error_code text,
  error_message text,
  upload_expires_at timestamptz,
  uploaded_at timestamptz,
  ready_at timestamptz,
  deleted_at timestamptz,
  created_by_user_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  -- Membership and binding tables reference (org_id, id) so cross-organization rows are a
  -- foreign-key violation rather than a service-layer oversight.
  CONSTRAINT files_org_id_uidx UNIQUE (org_id, id),

  CONSTRAINT files_status_chk CHECK (status IN (
    'awaiting_upload', 'uploaded', 'processing', 'ready', 'failed', 'deleting', 'deleted')),
  CONSTRAINT files_source_chk CHECK (source IN ('upload')),
  CONSTRAINT files_revision_chk CHECK (revision > 0),
  CONSTRAINT files_name_chk CHECK (char_length(name) BETWEEN 1 AND 255),
  CONSTRAINT files_original_filename_chk CHECK (char_length(original_filename) BETWEEN 1 AND 255),
  CONSTRAINT files_checksum_chk CHECK (checksum_sha256 IS NULL OR checksum_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT files_declared_checksum_chk CHECK (declared_checksum_sha256 IS NULL OR declared_checksum_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT files_declared_size_chk CHECK (declared_size_bytes IS NULL OR (declared_size_bytes >= 0 AND declared_size_bytes <= 104857600)),
  -- Verified content must be what was promised. A row can never record a size or digest
  -- that contradicts the reservation it was accepted under.
  CONSTRAINT files_declared_size_agreement_chk CHECK (
    size_bytes IS NULL OR declared_size_bytes IS NULL OR size_bytes = declared_size_bytes),
  CONSTRAINT files_declared_checksum_agreement_chk CHECK (
    checksum_sha256 IS NULL OR declared_checksum_sha256 IS NULL OR checksum_sha256 = declared_checksum_sha256),
  -- 100 MiB. A per-organization policy limit can only ever be lower than this ceiling.
  CONSTRAINT files_size_chk CHECK (size_bytes IS NULL OR (size_bytes >= 0 AND size_bytes <= 104857600)),
  CONSTRAINT files_chunk_count_chk CHECK (chunk_count IS NULL OR (chunk_count >= 0 AND chunk_count <= 100000)),
  CONSTRAINT files_text_char_count_chk CHECK (text_char_count IS NULL OR text_char_count >= 0),
  CONSTRAINT files_processing_version_chk CHECK (processing_version IS NULL OR processing_version > 0),
  CONSTRAINT files_ingestion_attempts_chk CHECK (ingestion_attempts >= 0 AND ingestion_attempts <= 1000),
  CONSTRAINT files_error_message_chk CHECK (error_message IS NULL OR char_length(error_message) <= 1000),
  CONSTRAINT files_chunk_config_object_chk CHECK (jsonb_typeof(chunk_config) = 'object'),

  -- Tenant-safe, non-guessable and server-derived. The trailing segment is random entropy
  -- added by the service; the prefix is what the database refuses to let anyone forge.
  CONSTRAINT files_storage_key_tenant_chk CHECK (
    starts_with(storage_key, 'org/' || org_id || '/files/' || id || '/')
    AND char_length(storage_key) <= 512),
  CONSTRAINT files_storage_provider_chk CHECK (storage_provider IN ('filesystem', 's3')),

  -- Anything past awaiting_upload has verified object evidence. A file deleted before its
  -- upload ever landed is the one case with neither.
  CONSTRAINT files_upload_evidence_chk CHECK (
    status IN ('awaiting_upload', 'deleting', 'deleted')
    OR (size_bytes IS NOT NULL AND checksum_sha256 IS NOT NULL AND uploaded_at IS NOT NULL)),

  -- "ready" is a claim about completed ingestion, so the evidence for it is a column
  -- constraint. Marking a file ready before parsing and chunking finished cannot commit.
  CONSTRAINT files_ready_evidence_chk CHECK (
    status <> 'ready'
    OR (chunk_count IS NOT NULL AND text_char_count IS NOT NULL
        AND processing_version IS NOT NULL AND parser_id IS NOT NULL AND ready_at IS NOT NULL)),
  CONSTRAINT files_failed_evidence_chk CHECK (status <> 'failed' OR error_code IS NOT NULL),
  CONSTRAINT files_deleted_at_chk CHECK ((status IN ('deleting', 'deleted')) = (deleted_at IS NOT NULL)),
  CONSTRAINT files_awaiting_upload_deadline_chk CHECK (status <> 'awaiting_upload' OR upload_expires_at IS NOT NULL)
);

CREATE UNIQUE INDEX files_storage_key_uidx ON files (storage_key);
-- Organization listing, newest first. ULID ids sort by creation, so id DESC is the ordering.
CREATE INDEX files_org_live_idx ON files (org_id, id DESC) WHERE deleted_at IS NULL;
-- The status filter the dashboard offers, and the operator query for stuck ingestion.
CREATE INDEX files_org_status_idx ON files (org_id, status, id DESC) WHERE deleted_at IS NULL;
-- Reaper sweeps: abandoned uploads, and deletions whose storage purge has not converged.
CREATE INDEX files_abandoned_upload_idx ON files (upload_expires_at) WHERE status = 'awaiting_upload';
CREATE INDEX files_pending_purge_idx ON files (updated_at) WHERE status = 'deleting';

CREATE FUNCTION guard_file_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  allowed boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.storage_provider IS DISTINCT FROM OLD.storage_provider
     OR NEW.original_filename IS DISTINCT FROM OLD.original_filename
     OR NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'File identity and stored object are immutable' USING ERRCODE = '23514';
  END IF;

  -- Verified object facts are written once, at finalize. Letting them drift afterwards
  -- would mean the checksum no longer describes the bytes any consumer reads back.
  IF OLD.checksum_sha256 IS NOT NULL AND NEW.checksum_sha256 IS DISTINCT FROM OLD.checksum_sha256 THEN
    RAISE EXCEPTION 'Verified file checksum is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.size_bytes IS NOT NULL AND NEW.size_bytes IS DISTINCT FROM OLD.size_bytes THEN
    RAISE EXCEPTION 'Verified file size is immutable' USING ERRCODE = '23514';
  END IF;

  IF NEW.revision < OLD.revision OR NEW.revision > OLD.revision + 1 THEN
    RAISE EXCEPTION 'File revision cannot regress or skip' USING ERRCODE = '23514';
  END IF;
  IF NEW.processing_version IS NOT NULL AND OLD.processing_version IS NOT NULL
     AND NEW.processing_version < OLD.processing_version THEN
    RAISE EXCEPTION 'File processing version cannot regress' USING ERRCODE = '23514';
  END IF;
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'A deleted file cannot be restored' USING ERRCODE = '23514';
  END IF;

  allowed := CASE
    WHEN NEW.status = OLD.status THEN true
    WHEN OLD.status = 'awaiting_upload' THEN NEW.status IN ('uploaded', 'deleting')
    WHEN OLD.status = 'uploaded'        THEN NEW.status IN ('processing', 'failed', 'deleting')
    WHEN OLD.status = 'processing'      THEN NEW.status IN ('ready', 'failed', 'deleting')
    WHEN OLD.status = 'ready'           THEN NEW.status IN ('deleting')
    WHEN OLD.status = 'failed'          THEN NEW.status IN ('processing', 'deleting')
    WHEN OLD.status = 'deleting'        THEN NEW.status IN ('deleted')
    ELSE false
  END;
  IF NOT allowed THEN
    RAISE EXCEPTION 'Illegal file lifecycle transition % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER file_lifecycle_guard BEFORE UPDATE ON files
  FOR EACH ROW EXECUTE FUNCTION guard_file_lifecycle();
