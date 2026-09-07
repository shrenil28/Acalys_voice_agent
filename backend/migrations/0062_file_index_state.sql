-- Per-file index state, and a re-index that does not take the file out of service.
--
-- Two things this makes possible that the previous shape could not:
--
--  1. "Is this file searchable?" becomes a column check rather than an inference. Before,
--     it meant joining chunks to embeddings and comparing the model key -- so nothing could
--     cheaply answer it, and a Knowledge Base could not report readiness at all.
--
--  2. Re-indexing a ready file no longer blanks it out of retrieval. The rebuild happens
--     under a NEW processing version while the file keeps serving the old one, and the
--     switch is a single atomic column update. A re-index that moved the file to
--     `processing` would have made every Assistant using it answer from nothing for the
--     duration -- which for a large document is minutes, during live calls.

ALTER TABLE files
  -- Which embedding identity the stored vectors belong to. NULL until first indexed.
  ADD COLUMN embedding_model_key text,
  ADD COLUMN embedded_chunk_count integer,
  /**
   * The version currently being built by a re-index, if one is in flight.
   *
   * Deliberately NOT a status. The file stays `ready` and keeps serving
   * `processing_version` while this is set; only the commit that finishes the rebuild
   * advances `processing_version` to this value and clears it.
   */
  ADD COLUMN target_processing_version integer,

  ADD CONSTRAINT files_embedded_chunk_count_chk CHECK (
    embedded_chunk_count IS NULL OR (embedded_chunk_count >= 0 AND embedded_chunk_count <= 100000)),
  ADD CONSTRAINT files_embedding_model_key_chk CHECK (
    embedding_model_key IS NULL
    OR embedding_model_key ~ '^[a-z0-9][a-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,95}:[0-9]{1,5}$'),
  -- A rebuild always targets a LATER version than the one being served, so the two chunk
  -- sets cannot collide and the switch is strictly forward.
  ADD CONSTRAINT files_target_processing_version_chk CHECK (
    target_processing_version IS NULL
    OR (processing_version IS NOT NULL AND target_processing_version > processing_version)),
  -- Only a file that is actually serving something can be rebuilt in the background.
  ADD CONSTRAINT files_target_requires_ready_chk CHECK (
    target_processing_version IS NULL OR status IN ('ready', 'deleting', 'deleted'));

/**
 * Backfill BEFORE constraining, because this table is populated in every environment that
 * has ever accepted an upload.
 *
 * The evidence columns above describe embeddings that already exist, so they can be derived
 * rather than invented: this counts the vectors actually stored for each ready file's
 * current processing version. Adding the constraint first would have aborted the migration
 * on any deployment with a single ready file -- which the test suites could not reveal,
 * because they recreate the schema and meet an empty table.
 */
UPDATE files f
   SET embedding_model_key = e.model_key,
       embedded_chunk_count = e.vector_count
  FROM (
    SELECT file_id, processing_version, model_key, count(*)::int AS vector_count
      FROM file_chunk_embeddings
     GROUP BY file_id, processing_version, model_key
  ) e
 WHERE e.file_id = f.id
   AND e.processing_version = f.processing_version
   AND f.embedding_model_key IS NULL;

/**
 * Ready files with no vectors at all were ingested before embedding was part of ingestion.
 * They are not searchable and nothing here can make them so -- re-embedding needs the
 * provider. So they are queued for the background rebuild instead, which the worker picks
 * up and which leaves them serving their existing chunks throughout.
 */
UPDATE files
   SET target_processing_version = COALESCE(processing_version, 1) + 1,
       updated_at = clock_timestamp()
 WHERE status = 'ready'
   AND deleted_at IS NULL
   AND embedding_model_key IS NULL;

/**
 * `NOT VALID`, deliberately.
 *
 * New and updated rows are checked from this moment, which is what actually protects the
 * invariant going forward. Existing rows are grandfathered rather than blocking the deploy,
 * and the rebuild queued above drains them. Run
 *
 *   ALTER TABLE files VALIDATE CONSTRAINT files_ready_index_evidence_chk;
 *
 * once that queue is empty, to prove no legacy row survives. Until then a grandfathered row
 * cannot be updated without satisfying the constraint -- which is the correct pressure, and
 * the reason the rebuild is queued in the same transaction rather than left to an operator.
 */
ALTER TABLE files
  ADD CONSTRAINT files_ready_index_evidence_chk CHECK (
    status <> 'ready'
    OR (embedding_model_key IS NOT NULL
        AND embedded_chunk_count IS NOT NULL
        AND embedded_chunk_count = chunk_count))
  NOT VALID;

-- The worker's sweep for rebuilds that were requested but never completed.
CREATE INDEX files_pending_reindex_idx ON files (updated_at)
  WHERE target_processing_version IS NOT NULL AND deleted_at IS NULL;
-- "Which of these files can be searched under this model?" -- the retrieval admission query.
CREATE INDEX files_searchable_idx ON files (org_id, embedding_model_key, id)
  WHERE status = 'ready' AND deleted_at IS NULL;

CREATE OR REPLACE FUNCTION guard_file_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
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
    -- `ready` still never becomes `processing`. A re-index rebuilds underneath a serving
    -- file via target_processing_version; taking it out of service was the thing worth
    -- preventing, and this keeps preventing it.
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
