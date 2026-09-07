-- Ingestion output: normalized chunks, and the embeddings computed over them.
--
-- Chunk identity is (file, processing_version, ordinal) -- deterministic, not generated.
-- A worker that crashes after writing half the chunks and is retried under the same
-- processing_version re-inserts the same rows; ON CONFLICT DO NOTHING makes that a no-op
-- instead of a duplicate. The UPDATE guard below is what keeps that true: a chunk row is
-- write-once, so no retry can leave a half-rewritten chunk behind.

-- Every composite foreign key below is NAMED explicitly. PostgreSQL would otherwise
-- generate a name from the column list, which is both unstable across column reordering
-- and different from the name the Drizzle schema declares -- so error handling written as
-- isPostgresConstraint(error, '23503', ['..._fkey']) would silently never match, and a
-- constraint violation meant to become a clear 409 would escape as an internal error.
CREATE TABLE file_chunks (
  org_id text NOT NULL,
  file_id text NOT NULL,
  processing_version integer NOT NULL,
  chunk_index integer NOT NULL,
  content text NOT NULL,
  char_count integer NOT NULL,
  token_estimate integer NOT NULL,
  checksum_sha256 text NOT NULL,
  -- Offsets into the normalized document text, so a retrieval hit can be located again.
  start_offset integer NOT NULL,
  end_offset integer NOT NULL,
  -- Page provenance where the parser can supply it (PDF); NULL for flat text formats.
  page_start integer,
  page_end integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (file_id, processing_version, chunk_index),
  CONSTRAINT file_chunks_org_id_file_id_fkey FOREIGN KEY (org_id, file_id)
    REFERENCES files (org_id, id) ON DELETE CASCADE,

  CONSTRAINT file_chunks_index_chk CHECK (chunk_index >= 0 AND chunk_index < 100000),
  CONSTRAINT file_chunks_processing_version_chk CHECK (processing_version > 0),
  CONSTRAINT file_chunks_content_chk CHECK (char_length(content) BETWEEN 1 AND 32768),
  -- The stored count is the count of the stored text, always. Nothing else can be true.
  CONSTRAINT file_chunks_char_count_chk CHECK (char_count = char_length(content)),
  CONSTRAINT file_chunks_token_estimate_chk CHECK (token_estimate > 0 AND token_estimate <= 32768),
  CONSTRAINT file_chunks_checksum_chk CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT file_chunks_offsets_chk CHECK (start_offset >= 0 AND end_offset > start_offset),
  CONSTRAINT file_chunks_pages_chk CHECK (
    (page_start IS NULL) = (page_end IS NULL)
    AND (page_start IS NULL OR (page_start >= 1 AND page_end >= page_start)))
);

-- Retrieval and deletion both scan a file's chunks in ordinal order for one version.
CREATE INDEX file_chunks_org_file_version_idx ON file_chunks (org_id, file_id, processing_version, chunk_index);

CREATE FUNCTION guard_file_chunk_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'File chunks are write-once; supersede them with a new processing version'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER file_chunk_immutability_guard BEFORE UPDATE ON file_chunks
  FOR EACH ROW EXECUTE FUNCTION guard_file_chunk_immutability();

-- Embeddings hang off the chunk, not off a Knowledge Base: the same file in two Knowledge
-- Bases configured for the same model is embedded once. `model_key` is the full provider/
-- model/dimension identity, so switching model produces a parallel row set rather than
-- silently reinterpreting vectors that were computed by something else.
CREATE TABLE file_chunk_embeddings (
  org_id text NOT NULL,
  file_id text NOT NULL,
  processing_version integer NOT NULL,
  chunk_index integer NOT NULL,
  model_key text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  dimensions integer NOT NULL,
  -- Float32 little-endian. Portable to a pgvector column without re-embedding when an ANN
  -- backend is introduced; see docs/FILES_KB_OBJECT_STORAGE_AND_INDEX_CONTRACT.md.
  embedding bytea NOT NULL,
  index_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),

  PRIMARY KEY (file_id, processing_version, chunk_index, model_key),
  CONSTRAINT file_chunk_embeddings_chunk_fkey FOREIGN KEY (file_id, processing_version, chunk_index)
    REFERENCES file_chunks (file_id, processing_version, chunk_index) ON DELETE CASCADE,
  CONSTRAINT file_chunk_embeddings_org_id_file_id_fkey FOREIGN KEY (org_id, file_id)
    REFERENCES files (org_id, id) ON DELETE CASCADE,

  CONSTRAINT file_chunk_embeddings_dimensions_chk CHECK (dimensions BETWEEN 8 AND 8192),
  CONSTRAINT file_chunk_embeddings_model_key_chk CHECK (model_key ~ '^[a-z0-9][a-z0-9._-]{0,63}:[A-Za-z0-9][A-Za-z0-9._-]{0,95}:[0-9]{1,5}$'),
  -- The vector's byte length and its declared dimensionality can never disagree.
  CONSTRAINT file_chunk_embeddings_width_chk CHECK (octet_length(embedding) = dimensions * 4),
  CONSTRAINT file_chunk_embeddings_index_version_chk CHECK (index_version > 0)
);

CREATE INDEX file_chunk_embeddings_org_model_idx
  ON file_chunk_embeddings (org_id, model_key, file_id, processing_version, chunk_index);

CREATE FUNCTION guard_file_chunk_embedding_immutability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.embedding, NEW.dimensions, NEW.model_key, NEW.provider, NEW.model)
     IS DISTINCT FROM (OLD.embedding, OLD.dimensions, OLD.model_key, OLD.provider, OLD.model) THEN
    RAISE EXCEPTION 'A stored embedding is immutable for its model key' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER file_chunk_embedding_immutability_guard BEFORE UPDATE ON file_chunk_embeddings
  FOR EACH ROW EXECUTE FUNCTION guard_file_chunk_embedding_immutability();
