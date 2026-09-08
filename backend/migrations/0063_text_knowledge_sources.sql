-- Knowledge Base sources, phase 1: direct Text.
--
-- A Knowledge Base is a named set of sources inside a Query Tool's configuration. Until now the
-- only source a customer could add was an uploaded File, and `files.source` recorded that with a
-- CHECK admitting exactly one value:
--
--   source text NOT NULL DEFAULT 'upload',
--   CONSTRAINT files_source_chk CHECK (source IN ('upload')),
--
-- One admitted value, with a discriminator column that exists for no other reason than to admit
-- more later. This widens it rather than building a parallel model beside it.
--
-- ## Why text lives in `files` and not in a new table
--
-- Everything downstream of "here is some text" is already built and has nothing to do with a
-- file having been uploaded: the chunker takes a ParsedDocument and has never heard of files,
-- and embedding, the vector index, the generation model (`processing_version` /
-- `target_processing_version`), tenancy and retrieval are all keyed off the same row. A separate
-- `text_sources` table would need every one of them again, and retrieval would have to union two
-- shapes forever.
--
-- ## Why this is not the fake-uploaded-.txt anti-pattern
--
-- A text source does not PRETEND to have been uploaded -- it declares that it was not, and the
-- database enforces the difference. The upload-only columns become required BY SOURCE rather
-- than unconditionally, so a text row cannot carry a storage key, a MIME type or a filename at
-- all, and an upload cannot carry inline content. That is the same move migration 0031 made for
-- `organization_credentials`, where "this credential has a token endpoint" moved from the column
-- to the kind.

ALTER TABLE files
  -- The text itself. Bounded by CHECK below rather than only by the application: a row is the
  -- thing that has to stay sane, and the ingestion worker reads this column directly.
  ADD COLUMN text_content text;

COMMENT ON COLUMN files.text_content IS
  'The source text for source=text rows, and NULL for every other source. This is the ONE place the content lives: the Query Tool config entry carries the row id and display fields only, so "which copy is authoritative after an edit" cannot arise.';

-- ---------------------------------------------------------------------------
-- The upload-only columns become conditional
-- ---------------------------------------------------------------------------
--
-- They were NOT NULL because upload was the only source. A pasted text has no object, no
-- transfer to verify, no declared MIME type and no original filename -- inventing values for
-- them is exactly what makes a synthetic file indistinguishable from a real one afterwards.
ALTER TABLE files
  ALTER COLUMN storage_provider DROP NOT NULL,
  ALTER COLUMN storage_key DROP NOT NULL,
  ALTER COLUMN mime_type DROP NOT NULL,
  ALTER COLUMN declared_mime_type DROP NOT NULL,
  ALTER COLUMN original_filename DROP NOT NULL;

ALTER TABLE files
  DROP CONSTRAINT files_source_chk;
ALTER TABLE files
  ADD CONSTRAINT files_source_chk CHECK (source IN ('upload', 'text'));

-- The pre-existing storage-key CHECK assumed NOT NULL. With the column nullable,
-- `starts_with(NULL, ...)` evaluates to NULL, which a CHECK treats as satisfied -- so it happens
-- not to reject a text row. It is restated explicitly rather than left depending on three-valued
-- logic a later reader would have to re-derive.
--
-- Replaced UNDER ITS OWN NAME. The name is part of the contract: `isPostgresConstraint` matches
-- on it and an integration test asserts which constraint refuses a cross-tenant storage key.
-- Adding a differently-named check beside it would leave two, and the new one would answer
-- first -- so the tenancy violation would start reporting a constraint nobody had heard of.
ALTER TABLE files
  DROP CONSTRAINT files_storage_key_tenant_chk;
ALTER TABLE files
  ADD CONSTRAINT files_storage_key_tenant_chk CHECK (
    storage_key IS NULL
    OR (starts_with(storage_key, 'org/' || org_id || '/files/' || id || '/')
        AND char_length(storage_key) <= 512));

ALTER TABLE files
  DROP CONSTRAINT IF EXISTS files_storage_provider_chk;
ALTER TABLE files
  ADD CONSTRAINT files_storage_provider_chk CHECK (
    storage_provider IS NULL OR storage_provider IN ('filesystem', 's3'));

-- The shape of each source, enforced so neither can wear the other's clothes.
ALTER TABLE files
  ADD CONSTRAINT files_source_shape_chk CHECK (
    CASE source
      WHEN 'upload' THEN
        storage_provider IS NOT NULL AND storage_key IS NOT NULL
        AND mime_type IS NOT NULL AND declared_mime_type IS NOT NULL
        AND original_filename IS NOT NULL
        AND text_content IS NULL
      WHEN 'text' THEN
        -- Nothing about an upload, because there was none. `declared_*` in particular: they
        -- record what a client PROMISED before a transfer, and there is no client and no
        -- transfer here -- the server computed the size and checksum from bytes it already had.
        storage_provider IS NULL AND storage_key IS NULL
        AND mime_type IS NULL AND declared_mime_type IS NULL
        AND original_filename IS NULL
        AND declared_size_bytes IS NULL AND declared_checksum_sha256 IS NULL
        AND upload_expires_at IS NULL
        -- Content is present from creation. A deleted row has had it erased, which is the
        -- point of erasing it.
        AND (text_content IS NOT NULL OR status IN ('deleting', 'deleted'))
      ELSE false
    END
  );

-- Bounded, so one row cannot become an unbounded write channel. The limit is deliberately far
-- below `FILE_MAX_EXTRACTED_CHARACTERS` (4,000,000 by default): that governs how much text may
-- be pulled out of a 25MB PDF, whereas this is text a human pasted into a form.
ALTER TABLE files
  ADD CONSTRAINT files_text_content_length_chk CHECK (
    text_content IS NULL OR char_length(text_content) BETWEEN 1 AND 1000000);

-- ---------------------------------------------------------------------------
-- A text source never waits for an upload
-- ---------------------------------------------------------------------------
--
-- `awaiting_upload` means "the row exists and the bytes have not arrived". For a text source the
-- content arrives with the row, so that state is not merely unnecessary, it is unreachable and
-- must stay so -- a text row sitting in `awaiting_upload` would be collected by
-- `files_abandoned_upload_idx` as an abandoned transfer that never existed.
ALTER TABLE files
  ADD CONSTRAINT files_text_never_awaits_upload_chk CHECK (
    source <> 'text' OR status <> 'awaiting_upload');

COMMENT ON COLUMN files.uploaded_at IS
  'When this row''s content became present and verified. For an upload that is when the transfer landed and its checksum matched; for a text source it is creation, because the content arrived with the row. Not renamed: the column already means "content is present", and renaming it would rewrite the meaning of every historical row to say something it was never asked.';

COMMENT ON CONSTRAINT files_source_shape_chk ON files IS
  'Each source carries exactly its own columns. An upload cannot hold inline text and a text source cannot hold a storage key, a MIME type or a filename -- which is what keeps a pasted text from being indistinguishable from an uploaded .txt after the fact.';
