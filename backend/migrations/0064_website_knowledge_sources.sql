-- Knowledge Base sources, phase 2: Website.
--
-- Migration 0063 widened `files.source` from one value to two and moved the upload-only columns
-- from unconditionally required to required BY SOURCE. This adds the third value on the same
-- terms: a website source declares what it is, and the database refuses to let it wear an
-- upload's clothes or a text source's.
--
-- ## One row per SOURCE, not per page
--
-- A crawled site produces many pages from one source, which §3.4 of the sources plan called out
-- as the shape the schema could not express. It can, without a `knowledge_documents` table: the
-- parsed-document model already carries PAGES.
--
--   ParsedDocument { parserId, text, pages: [{ pageNumber, startOffset, endOffset }], notices }
--
-- That is how the PDF parser attributes a chunk to page 7, and `file_chunks.page_start` /
-- `page_end` already store it. A crawled page is a page in exactly the same sense, so the
-- existing mechanism carries per-page provenance with nothing new to build. `source_pages`
-- below is the manifest that turns those page numbers back into URLs.
--
-- Phase 2 fetches ONE page. `source_mode` is introduced with a single admitted value, exactly
-- as `files.source` itself was, so crawl and sitemap modes widen a CHECK later rather than
-- reshaping anything.

ALTER TABLE files
  -- Where the content came from, and where a re-sync would go. Null for every other source.
  ADD COLUMN source_url text,
  -- How much of the site this source covers.
  ADD COLUMN source_mode text,
  /*
   * One entry per fetched page: `{ pageNumber, url }`, aligned with `ParsedDocument.pages`.
   *
   * Kept as a bounded manifest ON the row rather than as a `knowledge_documents` table,
   * because the Knowledge Base stays inline by decision (§8A.1) and a table would need its own
   * tenancy, generations and lifecycle to say what one JSON column already says.
   */
  ADD COLUMN source_pages jsonb,
  -- The final URL after redirects, which is what was actually read. Recorded separately from
  -- `source_url` so a source that quietly redirects elsewhere is visible rather than implied.
  ADD COLUMN source_resolved_url text,
  ADD COLUMN source_fetched_at timestamptz;

COMMENT ON COLUMN files.source_url IS
  'The URL a customer asked for. Never rewritten by a redirect: source_resolved_url records where the content actually came from, so a source silently redirecting elsewhere is visible.';
COMMENT ON COLUMN files.source_pages IS
  'Manifest of fetched pages as [{pageNumber, url}], aligned with ParsedDocument.pages so file_chunks.page_start/page_end resolve back to a URL. Bounded by CHECK; never contains page content.';

ALTER TABLE files
  DROP CONSTRAINT files_source_chk;
ALTER TABLE files
  ADD CONSTRAINT files_source_chk CHECK (source IN ('upload', 'text', 'website'));

-- One admitted mode, deliberately. Crawl and sitemap widen this the way `source` was widened.
ALTER TABLE files
  ADD CONSTRAINT files_source_mode_chk CHECK (
    source_mode IS NULL OR source_mode IN ('single_page'));

ALTER TABLE files
  ADD CONSTRAINT files_source_pages_shape_chk CHECK (
    source_pages IS NULL
    OR (jsonb_typeof(source_pages) = 'array' AND jsonb_array_length(source_pages) <= 1000));

ALTER TABLE files
  ADD CONSTRAINT files_source_url_length_chk CHECK (
    (source_url IS NULL OR char_length(source_url) BETWEEN 1 AND 2048)
    AND (source_resolved_url IS NULL OR char_length(source_resolved_url) BETWEEN 1 AND 2048));

-- ---------------------------------------------------------------------------
-- Each source keeps exactly its own columns
-- ---------------------------------------------------------------------------
--
-- Replaces 0063's two-source version. A website source shares `text_content` with a text source
-- -- both hold extracted text and neither has an object -- but only a website carries a URL, a
-- mode and a page manifest, and only an upload carries storage and MIME columns.
ALTER TABLE files
  DROP CONSTRAINT files_source_shape_chk;
ALTER TABLE files
  ADD CONSTRAINT files_source_shape_chk CHECK (
    CASE source
      WHEN 'upload' THEN
        storage_provider IS NOT NULL AND storage_key IS NOT NULL
        AND mime_type IS NOT NULL AND declared_mime_type IS NOT NULL
        AND original_filename IS NOT NULL
        AND text_content IS NULL
        AND source_url IS NULL AND source_mode IS NULL AND source_pages IS NULL
        AND source_resolved_url IS NULL AND source_fetched_at IS NULL
      WHEN 'text' THEN
        -- Nothing about an upload, because there was none. `declared_*` in particular: they
        -- record what a client PROMISED before a transfer, and there is no client and no
        -- transfer here -- the server computed the size and checksum from bytes it already had.
        storage_provider IS NULL AND storage_key IS NULL
        AND mime_type IS NULL AND declared_mime_type IS NULL
        AND original_filename IS NULL
        AND declared_size_bytes IS NULL AND declared_checksum_sha256 IS NULL
        AND upload_expires_at IS NULL
        AND source_url IS NULL AND source_mode IS NULL AND source_pages IS NULL
        AND source_resolved_url IS NULL AND source_fetched_at IS NULL
        AND (text_content IS NOT NULL OR status IN ('deleting', 'deleted'))
      WHEN 'website' THEN
        storage_provider IS NULL AND storage_key IS NULL
        AND mime_type IS NULL AND declared_mime_type IS NULL
        AND original_filename IS NULL
        AND declared_size_bytes IS NULL AND declared_checksum_sha256 IS NULL
        AND upload_expires_at IS NULL
        -- The URL and mode are what the source IS, so they exist from creation. The fetched
        -- text, its resolved URL and its manifest arrive with the first successful sync, which
        -- is why they are not required here.
        AND source_url IS NOT NULL AND source_mode IS NOT NULL
      ELSE false
    END
  );

-- A website source has no transfer to wait for either: the URL arrives with the row and the
-- fetch happens during ingestion, so `awaiting_upload` is as unreachable for it as for text.
ALTER TABLE files
  DROP CONSTRAINT files_text_never_awaits_upload_chk;
ALTER TABLE files
  ADD CONSTRAINT files_non_upload_never_awaits_upload_chk CHECK (
    source = 'upload' OR status <> 'awaiting_upload');

-- ---------------------------------------------------------------------------
-- The upload-evidence rule was about an upload
-- ---------------------------------------------------------------------------
--
-- `files_upload_evidence_chk` demanded size, checksum and uploaded_at for anything past
-- `awaiting_upload`. A text source satisfies it honestly, because its content is present at
-- creation. A WEBSITE source cannot: it is created knowing only a URL, and the size and
-- checksum of its content are not knowable until the page has been fetched during ingestion.
--
-- Requiring them at creation would mean fetching inside the create request -- an outbound call
-- to a customer-named host on the API's request path, which is precisely what the ingestion
-- worker exists to keep out of the API process.
ALTER TABLE files
  DROP CONSTRAINT files_upload_evidence_chk;
ALTER TABLE files
  ADD CONSTRAINT files_upload_evidence_chk CHECK (
    source <> 'upload'
    OR status IN ('awaiting_upload', 'deleting', 'deleted')
    OR (size_bytes IS NOT NULL AND checksum_sha256 IS NOT NULL AND uploaded_at IS NOT NULL));

-- What replaces it for the sources that have no upload: content evidence is required once the
-- source claims to be READY, which is the point at which something has actually been indexed.
ALTER TABLE files
  ADD CONSTRAINT files_generated_content_evidence_chk CHECK (
    source = 'upload' OR status <> 'ready'
    OR (size_bytes IS NOT NULL AND checksum_sha256 IS NOT NULL AND text_content IS NOT NULL));

COMMENT ON CONSTRAINT files_source_shape_chk ON files IS
  'Each source carries exactly its own columns. An upload cannot hold inline text or a URL; a text source cannot hold a storage key or a URL; a website source cannot hold storage columns, and must name the URL and mode it was created for.';
