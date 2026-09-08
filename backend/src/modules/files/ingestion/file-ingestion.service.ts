import { Injectable, Logger } from "@nestjs/common";
import { and, eq, gte, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { fileChunkEmbeddings, fileChunks, files } from "../../../common/db/schema.js";
import { emitPlatformEvent } from "../../../common/events/outbox-emitter.js";
import { sanitizeDiagnosticMessage } from "../../../common/security/diagnostics.js";
import { env } from "../../../config/env.js";
import { detectFormat, unsupportedFormatMessage } from "../file-content.js";
import { ObjectNotFoundError, ObjectStorage, sha256Buffer } from "../storage/object-storage.js";
import { extractHtmlTitle, htmlToText } from "./website/html-text.js";
import { WebsiteFetcher } from "./website/website-fetcher.js";
import { EmbeddingError, EmbeddingProvider, encodeEmbedding } from "../../knowledge-bases/embeddings/embedding-provider.js";
import { EmbeddingCredentialService } from "../../knowledge-bases/embeddings/embedding-credential.service.js";
import { ProviderUsageService, usageAccountOf } from "../../usage/provider-usage.service.js";
import { ProviderQuotaService } from "../../usage/provider-quota.service.js";
import { VectorIndex } from "../../knowledge-bases/index/vector-index.js";
import { chunkDocument, normalizeChunkConfig, type ChunkConfig } from "./chunker.js";
import { DocumentParseError, type ParsedDocument } from "./parsers/document-parser.js";
import { parserForFormat } from "./parsers/parser-registry.js";

/** A fetched page, as the document the rest of the pipeline already understands. */
function websiteDocument(text: string): ParsedDocument {
  return {
    parserId: "website-source",
    text,
    // One page, numbered as a reader would count it, spanning the whole text. `source_pages`
    // maps that number back to the URL it came from.
    pages: text.length > 0 ? [{ pageNumber: 1, startOffset: 0, endOffset: text.length }] : [],
    notices: [],
  };
}

/**
 * A customer-facing reason for a fetch that did not produce a page.
 *
 * Written here rather than taken from the response, because an upstream body is third-party
 * text that reaches a customer through the File's error message.
 */
function websiteFailureMessage(code: string): string {
  switch (code) {
    case "website_destination_rejected":
      return "That URL is not a public destination this deployment may fetch.";
    case "website_forbidden":
      return "The site refused the request. A page behind a login cannot be indexed.";
    case "website_not_found":
      return "The page could not be found.";
    case "website_rate_limited":
      return "The site is rate-limiting requests. This will be retried.";
    case "website_server_error":
      return "The site returned an error. This will be retried.";
    case "website_unsupported_content_type":
      return "That URL returns something other than a web page.";
    case "website_page_too_large":
      return "The page is larger than this deployment will fetch.";
    case "website_too_many_redirects":
    case "website_redirect_loop":
      return "The URL redirects in a loop or too many times.";
    case "website_redirect_without_target":
    case "website_redirect_unparseable":
      return "The site sent a redirect this crawler could not follow.";
    case "website_unreachable":
    case "website_read_failed":
      return "The site could not be reached. This will be retried.";
    default:
      return "The page could not be fetched.";
  }
}

/**
 * A text source, as the document the rest of the pipeline already understands.
 *
 * `chunkDocument` takes a `ParsedDocument` and has never heard of files, so a text source
 * converges with an upload here and nothing downstream needs to know which it was. `parserId`
 * names the producer honestly rather than borrowing a real parser's identity -- a retrieval hit
 * should say where its text came from.
 */
function textSourceDocument(text: string): ParsedDocument {
  return { parserId: "text-source", text, pages: [], notices: [] };
}

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/** What the consumer needs back: whether to retry, and what to record. */
export type IngestionOutcome =
  | { readonly kind: "ingested"; readonly chunkCount: number; readonly processingVersion: number }
  | { readonly kind: "obsolete"; readonly reason: string }
  | { readonly kind: "failed"; readonly code: string; readonly retryable: boolean };

/**
 * Turns stored File content into persisted chunks, or into a classified failure.
 *
 * The whole design question here is what happens when a worker dies mid-pipeline, and the
 * answer is that every step is either idempotent or keyed by the processing version:
 *
 *  - Claiming a File advances it to `processing` and fixes a processing version. A retry of
 *    the SAME attempt reuses that version, so it rewrites its own partial output instead of
 *    accumulating a second copy alongside it.
 *  - Chunk rows are write-once and keyed `(file, version, ordinal)`. Re-inserting after a
 *    crash is `ON CONFLICT DO NOTHING`; the trailing delete then removes any ordinal beyond
 *    the new chunk count, so a shorter second parse cannot leave the tail of a longer first
 *    one behind.
 *  - `ready` is only written in the same transaction that writes the chunk count, and the
 *    database refuses `ready` without it.
 *
 * Nothing important is held in process memory: kill the worker at any line and the next
 * lease holder reaches the same end state.
 */
@Injectable()
export class FileIngestionService {
  private readonly logger = new Logger(FileIngestionService.name);

  constructor(
    private readonly database: Database,
    private readonly storage: ObjectStorage,
    private readonly embeddings: EmbeddingProvider,
    private readonly credentials: EmbeddingCredentialService,
    private readonly usage: ProviderUsageService,
    private readonly quotas: ProviderQuotaService,
    private readonly index: VectorIndex,
    private readonly website: WebsiteFetcher,
  ) {}

  async ingest(orgId: string, fileId: string): Promise<IngestionOutcome> {
    const claimed = await this.claim(orgId, fileId);
    if (claimed.kind !== "claimed") return claimed;
    const { row, processingVersion } = claimed;

    const startedAt = Date.now();
    const config = env();

    /**
     * Producing the document is where the sources differ, and the only place they differ.
     *
     * An upload has to be fetched, checksum-verified, format-sniffed and parsed. A text source
     * has none of those: the content arrived with the row and is already text. Everything after
     * this point -- chunking, embedding, indexing, the generation switch -- is identical, which
     * is the whole reason text lives in `files` rather than in a parallel model.
     */
    let document: ParsedDocument;
    let bytesProcessed: number;
    /** Set by the website branch, committed with the row so provenance survives the sync. */
    let websiteProvenance: { resolvedUrl: string; pages: Array<{ pageNumber: number; url: string }> } | undefined;
    if (row.source === "website") {
      if (row.sourceUrl === null) {
        return this.fail(orgId, fileId, "website_url_missing", "This website source has no URL.", false);
      }
      const fetched = await this.website.fetch(row.sourceUrl);
      if (fetched.kind === "failed") {
        return this.fail(orgId, fileId, fetched.code, websiteFailureMessage(fetched.code), fetched.retryable);
      }
      const isHtml = fetched.contentType === "text/html"
        || fetched.contentType === "application/xhtml+xml";
      const extracted = isHtml ? htmlToText(fetched.body) : fetched.body.trim();
      // Only from HTML. In a text/plain or Markdown body a literal `<title>` is content the
      // author wrote, not the page's name, and promoting it would put a stray line at the top
      // of the document and into every chunk that starts there.
      const title = isHtml ? extractHtmlTitle(fetched.body) : undefined;
      // The title leads the text so a retrieval hit carries the page's own name, which is
      // usually the most answer-shaped line on the page.
      const text = title ? `${title}\n\n${extracted}` : extracted;
      document = websiteDocument(text);
      bytesProcessed = Buffer.byteLength(fetched.body, "utf8");
      websiteProvenance = {
        resolvedUrl: fetched.finalUrl,
        // One page today. The manifest is an array because crawl and sitemap modes append to
        // it, and `ParsedDocument.pages` already carries the offsets that index into it.
        pages: [{ pageNumber: 1, url: fetched.finalUrl }],
      };
    } else if (row.source === "text") {
      if (row.textContent === null) {
        // The database refuses a live text row with no content, so this is a broken row rather
        // than a customer problem. Not retryable: nothing about waiting makes text appear.
        return this.fail(orgId, fileId, "text_content_missing",
          "This text source has no stored content.", false);
      }
      document = textSourceDocument(row.textContent);
      bytesProcessed = Buffer.byteLength(row.textContent, "utf8");
    } else {
      let body: Buffer;
      try {
        body = await this.storage.get(row.storageKey!);
      } catch (error) {
        if (error instanceof ObjectNotFoundError) {
          // The row promises content the store does not have. No number of retries fixes
          // that, and retrying would burn the whole attempt budget rediscovering it.
          return this.fail(orgId, fileId, "storage_object_missing",
            "The stored content for this file could not be found.", false);
        }
        return this.fail(orgId, fileId, "storage_unavailable", "Stored content could not be read.", true);
      }

      // The bytes must still be the bytes the row was accepted for. A mismatch means the
      // object was replaced or corrupted underneath us, and indexing it would put content
      // into a Knowledge Base that no longer matches the file the customer uploaded.
      if (row.checksumSha256 && sha256Buffer(body) !== row.checksumSha256) {
        return this.fail(orgId, fileId, "content_integrity_failed",
          "Stored content no longer matches its verified checksum.", false);
      }

      const format = detectFormat(body, row.originalFilename ?? "");
      if (!format.supported) {
        return this.fail(orgId, fileId, format.code, unsupportedFormatMessage(format.code), false);
      }

      try {
        document = await parserForFormat(format.format).parse(body, {
          maxCharacters: config.FILE_MAX_EXTRACTED_CHARACTERS,
          maxPdfPages: config.FILE_MAX_PDF_PAGES,
        });
      } catch (error) {
        if (error instanceof DocumentParseError) {
          return this.fail(orgId, fileId, error.code, error.message, error.retryable);
        }
        // An unexpected parser fault is retryable: it may be an allocation failure rather
        // than a property of the document. The attempt budget stops it looping forever.
        return this.fail(orgId, fileId, "parse_failed", "The document could not be parsed.", true);
      }
      bytesProcessed = body.byteLength;
    }

    let chunkConfig: ChunkConfig;
    try {
      chunkConfig = normalizeChunkConfig(
        row.chunkConfig as Partial<ChunkConfig>,
        config.FILE_MAX_CHUNKS_PER_FILE,
      );
    } catch (error) {
      return this.fail(orgId, fileId, "invalid_chunk_configuration",
        sanitizeDiagnosticMessage(error instanceof Error ? error.message : error,
          { fallback: "invalid chunk configuration", limit: 200 }), false);
    }

    const chunked = chunkDocument(document, chunkConfig);
    if (chunked.chunks.length === 0) {
      return this.fail(orgId, fileId, "no_extractable_text", "No text could be extracted from this file.", false);
    }

    /**
     * Embedding is part of ingestion, not a separate index step.
     *
     * A Knowledge Base is a set of Files declared inside a Query Tool -- there is no
     * Knowledge Base row to carry an index status, so "is this searchable?" has to be
     * answerable from the File alone. Folding embedding in makes `ready` mean parsed,
     * chunked AND embedded, and the whole pipeline stays one job with one attempt budget
     * and one retry story.
     *
     * The cost is honest: a provider outage fails a file whose text extracted perfectly.
     * The attempt budget absorbs a transient one, and an exhausted file lands in `failed`
     * with the provider's classified code, which the dashboard offers to retry.
     */
    let vectors: readonly Float32Array[];
    try {
      vectors = await this.embedChunks(orgId, fileId, chunked.chunks.map((chunk) => chunk.content));
    } catch (error) {
      if (error instanceof EmbeddingError) {
        return this.fail(orgId, fileId, error.code, error.message, error.retryable);
      }
      return this.fail(orgId, fileId, "embedding_failed", "Chunks could not be embedded.", true);
    }

    await this.persist(
      orgId, fileId, processingVersion, document, chunked.chunks, vectors, chunkConfig,
      chunked.truncated, websiteProvenance,
    );

    this.logger.log({
      event: "file_ingested",
      component: "file_ingestion",
      // Identifiers, counts and durations. No filename, no content, no storage key.
      orgId,
      fileId,
      processingVersion,
      parserId: document.parserId,
      chunkCount: chunked.chunks.length,
      textCharCount: document.text.length,
      bytesProcessed,
      embeddingModel: this.embeddings.modelKey,
      durationMs: Date.now() - startedAt,
    });

    return { kind: "ingested", chunkCount: chunked.chunks.length, processingVersion };
  }

  /**
   * Moves the File into `processing` and fixes the version this attempt writes under.
   *
   * A File already in `processing` is a resumed attempt -- its lease expired and the job
   * came back -- so it keeps its version rather than getting a new one. That is what makes
   * the chunk writes below converge instead of layering a second copy over the first.
   */
  private async claim(orgId: string, fileId: string): Promise<
    { kind: "claimed"; row: typeof files.$inferSelect; processingVersion: number } | IngestionOutcome
  > {
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(files)
        .where(and(eq(files.orgId, orgId), eq(files.id, fileId))).for("update");
      if (!row) return { kind: "obsolete" as const, reason: "file_absent" };
      if (row.status === "deleting" || row.status === "deleted") {
        return { kind: "obsolete" as const, reason: "file_deleted" };
      }
      /**
       * A `ready` file with a rebuild target is a re-index, not a finished job.
       *
       * It keeps serving `processing_version` and stays `ready` throughout; this attempt
       * builds the target version alongside. Moving it to `processing` instead would take
       * the document out of retrieval for the whole rebuild -- minutes, during live calls.
       */
      if (row.status === "ready") {
        if (row.targetProcessingVersion === null) return { kind: "obsolete" as const, reason: "already_ready" };
        await tx.update(files).set({
          ingestionAttempts: row.ingestionAttempts + 1, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
        return {
          kind: "claimed" as const,
          row: { ...row, processingVersion: row.targetProcessingVersion },
          processingVersion: row.targetProcessingVersion,
        };
      }
      if (row.status === "awaiting_upload") return { kind: "obsolete" as const, reason: "awaiting_upload" };
      if (row.status === "failed") return { kind: "obsolete" as const, reason: "failed" };

      const processingVersion = row.status === "processing"
        ? (row.processingVersion ?? 1)
        : (row.processingVersion ?? 0) + 1;

      if (row.status !== "processing") {
        await tx.update(files).set({
          status: "processing", processingVersion,
          ingestionAttempts: row.ingestionAttempts + 1,
          errorCode: null, errorMessage: null,
          revision: row.revision + 1, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
        await emitPlatformEvent(tx, {
          orgId, type: "file.processing.started", aggregateId: fileId,
          payload: { id: fileId, processingVersion },
        });
      } else {
        await tx.update(files).set({
          ingestionAttempts: row.ingestionAttempts + 1, updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
      }
      return { kind: "claimed" as const, row: { ...row, processingVersion }, processingVersion };
    });
  }

  private async persist(
    orgId: string,
    fileId: string,
    processingVersion: number,
    document: ParsedDocument,
    chunks: ReturnType<typeof chunkDocument>["chunks"],
    vectors: readonly Float32Array[],
    chunkConfig: ChunkConfig,
    truncated: boolean,
    /** Where a website source's content actually came from. Absent for every other source. */
    websiteProvenance?: { resolvedUrl: string; pages: Array<{ pageNumber: number; url: string }> },
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(files)
        .where(and(eq(files.orgId, orgId), eq(files.id, fileId))).for("update");
      // Deletion or a competing retry may have moved the File while this attempt parsed.
      // Committing chunks for a version that is no longer current would resurrect content
      // the customer deleted, so the whole transaction is abandoned instead.
      const rebuilding = row?.status === "ready" && row.targetProcessingVersion === processingVersion;
      const firstIngestion = row?.status === "processing" && row.processingVersion === processingVersion;
      // Deletion or a competing attempt may have moved the File while this one parsed.
      // Committing chunks for a version nobody is waiting for would resurrect content the
      // customer deleted, so the whole transaction is abandoned instead.
      if (!row || (!rebuilding && !firstIngestion)) return;

      // Batched: one statement per 500 chunks keeps a large document off a single enormous
      // parameter list without giving up the single-transaction guarantee.
      for (let start = 0; start < chunks.length; start += 500) {
        await tx.insert(fileChunks).values(chunks.slice(start, start + 500).map((chunk) => ({
          orgId, fileId, processingVersion,
          chunkIndex: chunk.index,
          content: chunk.content,
          charCount: chunk.charCount,
          tokenEstimate: chunk.tokenEstimate,
          checksumSha256: chunk.checksumSha256,
          startOffset: chunk.startOffset,
          endOffset: chunk.endOffset,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
        }))).onConflictDoNothing();
      }

      // Embeddings, in the same transaction as the chunks they belong to. Keyed by
      // (file, version, ordinal, model), so a second file set over the same document and
      // model reuses them and a re-run writes the same rows rather than duplicates.
      for (let start = 0; start < chunks.length; start += 500) {
        await tx.insert(fileChunkEmbeddings).values(chunks.slice(start, start + 500).map((chunk, offset) => ({
          orgId, fileId, processingVersion,
          chunkIndex: chunk.index,
          modelKey: this.embeddings.modelKey,
          provider: this.embeddings.provider,
          model: this.embeddings.model,
          dimensions: this.embeddings.dimensions,
          embedding: encodeEmbedding(vectors[start + offset]!),
        }))).onConflictDoNothing();
      }

      // A resumed attempt whose second parse is shorter than its first would otherwise
      // leave the tail of the first behind, attributed to the same version.
      await tx.delete(fileChunks).where(and(
        eq(fileChunks.orgId, orgId), eq(fileChunks.fileId, fileId),
        eq(fileChunks.processingVersion, processingVersion),
        gte(fileChunks.chunkIndex, chunks.length),
      ));
      // Superseded versions from earlier attempts are no longer reachable by anything.
      await tx.delete(fileChunks).where(and(
        eq(fileChunks.orgId, orgId), eq(fileChunks.fileId, fileId),
        sql`${fileChunks.processingVersion} <> ${processingVersion}`,
      ));

      const notices = truncated
        ? [...document.notices, "Chunk budget reached; the document was only partly chunked."]
        : document.notices;

      /**
       * The switch, and it is a single statement on purpose.
       *
       * On a rebuild this advances `processing_version` to the version just written and
       * clears the target in the same update that the chunk writes committed with. There is
       * no instant at which retrieval can see the new chunks without the new version, or
       * the new version without its chunks.
       */
      await tx.update(files).set({
        status: "ready",
        processingVersion,
        targetProcessingVersion: null,
        parserId: document.parserId,
        chunkCount: chunks.length,
        textCharCount: document.text.length,
        embeddingModelKey: this.embeddings.modelKey,
        // `ready` means searchable, and the database constraint requires this to equal
        // `chunk_count` -- so a half-embedded file cannot reach `ready` at all.
        embeddedChunkCount: chunks.length,
        chunkConfig: { ...chunkConfig, notices: notices.slice(0, 10) },
        /*
         * A non-upload source's content evidence is written HERE, with the chunks it produced,
         * because until the page was fetched there was nothing to measure. The database
         * requires all three once a row claims `ready`.
         */
        ...(row.source === "upload" ? {} : {
          textContent: document.text,
          sizeBytes: Buffer.byteLength(document.text, "utf8"),
          checksumSha256: sha256Buffer(Buffer.from(document.text, "utf8")),
        }),
        ...(websiteProvenance ? {
          sourceResolvedUrl: websiteProvenance.resolvedUrl,
          sourcePages: websiteProvenance.pages,
          sourceFetchedAt: sql`clock_timestamp()`,
        } : {}),
        readyAt: sql`clock_timestamp()`,
        errorCode: null,
        errorMessage: null,
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));

      await emitPlatformEvent(tx, {
        orgId, type: "file.ready", aggregateId: fileId,
        payload: { id: fileId, chunkCount: chunks.length, processingVersion },
      });
    });

    /**
     * Bring a self-maintaining index into step, AFTER the transaction commits.
     *
     * Inside it, the index would be updated for chunks a rollback could still discard. This
     * ordering can instead leave the index briefly behind on a crash, which is the right way
     * round: the exact backend has nothing to do, and the pgvector backend re-syncs the same
     * rows idempotently on the next attempt. A stale-behind index under-returns; a
     * stale-ahead one would return chunks that no longer exist.
     */
    await this.index.synchronize(orgId, fileId, processingVersion, this.embeddings.modelKey);
  }

  private async fail(
    orgId: string, fileId: string, code: string, message: string, retryable: boolean,
  ): Promise<IngestionOutcome> {
    // A retryable failure leaves the File in `processing`: the job will come back, and
    // flipping to `failed` in between would show the customer a terminal state for an
    // attempt that is still going to happen. Only a permanent failure is recorded now.
    if (!retryable) {
      await this.database.db.transaction(async (tx) => {
        const [row] = await tx.select().from(files)
          .where(and(eq(files.orgId, orgId), eq(files.id, fileId))).for("update");
        if (!row || (row.status !== "processing" && row.status !== "uploaded")) return;
        await tx.update(files).set({
          status: "failed",
          errorCode: code,
          errorMessage: sanitizeDiagnosticMessage(message, { fallback: "ingestion failed", limit: 1000 }),
          revision: row.revision + 1,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
        await emitPlatformEvent(tx, {
          orgId, type: "file.failed", aggregateId: fileId, payload: { id: fileId, errorCode: code },
        });
      });
    }
    this.logger.warn({
      event: "file_ingestion_failed", component: "file_ingestion",
      orgId, fileId, errorCode: code, retryable,
    });
    return { kind: "failed", code, retryable };
  }

  /**
   * Embeds every chunk, in provider-sized batches, billing the ORGANIZATION's account.
   *
   * Batched because a provider rejects an oversized request outright. A failure discards
   * this attempt's vectors but nothing already committed: the chunks and embeddings are
   * written together at the end, so a retry recomputes rather than half-writing.
   */
  private async embedChunks(
    orgId: string,
    fileId: string,
    contents: readonly string[],
  ): Promise<readonly Float32Array[]> {
    const batchSize = Math.max(1, Math.min(this.embeddings.maxBatch, env().EMBEDDING_MAX_BATCH));
    // Resolved once for the file, not per batch: every batch of one document bills the same
    // account, and re-reading the credential between batches would let a rotation land
    // half-way through a single file's embeddings.
    const providerKey = this.embeddings.billingProviderKey ?? this.embeddings.provider;
    // Checked BEFORE the work. Recording first and refusing the next one would let a single
    // large document overshoot by its whole size, which is the case a limit exists to prevent.
    await this.quotas.assertWithinQuota(orgId, providerKey);
    const credential = await this.credentials.forProvider(this.embeddings, orgId);
    const vectors: Float32Array[] = [];
    // Accumulated across batches and recorded ONCE, keyed on the file. A file is one unit of
    // work however many requests it takes, and a job that fails after embedding and retries
    // must not bill twice -- the database enforces that, and this keeps the key honest.
    let tokens = 0;
    let reportedTokens = false;
    let requests = 0;
    for (let start = 0; start < contents.length; start += batchSize) {
      const result = await this.embeddings.embed(contents.slice(start, start + batchSize), credential);
      vectors.push(...result.vectors);
      requests += 1;
      if (result.billedTokens !== null) {
        tokens += result.billedTokens;
        reportedTokens = true;
      }
    }

    const account = usageAccountOf(credential);
    // Tokens when the provider reports them, requests when it does not. Recording zero tokens
    // for a provider that simply does not report would make real work look free, and every
    // quota and reconciliation reading that total would be wrong in the same direction.
    await this.usage.record({
      orgId,
      providerKey,
      unit: reportedTokens ? "tokens" : "requests",
      quantity: reportedTokens ? tokens : requests,
      account,
      resourceKind: "file_ingestion",
      resourceId: fileId,
    });
    return vectors;
  }

  /**
   * Terminal failure handling for a job that exhausted its attempts.
   *
   * Without this a File whose every attempt failed retryably stays in `processing`
   * forever -- the queue has given up but the resource still claims to be working.
   */
  async markExhausted(orgId: string, fileId: string, code: string): Promise<void> {
    await this.fail(orgId, fileId, code, "Ingestion did not succeed within its attempt budget.", false);
  }

  /** Removes the stored object, then closes the File out. Idempotent at every step. */
  async purge(orgId: string, fileId: string): Promise<void> {
    const [row] = await this.database.db.select().from(files)
      .where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
    if (!row || row.status === "deleted") return;
    if (row.status !== "deleting") {
      // Purging anything that is not on its way out would destroy live content.
      throw new Error(`Refusing to purge a file in status ${row.status}.`);
    }

    // Storage first, then the row. The reverse order would mark the File `deleted` while
    // its object survived, and nothing would ever look for it again -- a permanent orphan.
    // This way a crash between the two leaves the File in `deleting`, which the purge job
    // retries and `files_pending_purge_idx` surfaces to operators.
    // The index first: a vector pointing at content that is about to disappear would keep
    // returning a chunk whose file no longer exists.
    await this.index.forget(orgId, fileId);
    // A text source has no object to remove; its content lives in the row and goes with it.
    if (row.storageKey !== null) await this.storage.delete(row.storageKey);

    await this.database.db.transaction(async (tx) => {
      const [current] = await tx.select().from(files)
        .where(and(eq(files.orgId, orgId), eq(files.id, fileId))).for("update");
      if (!current || current.status !== "deleting") return;
      await tx.update(files).set({
        status: "deleted", revision: current.revision + 1, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, fileId)));
    });
  }

  /**
   * Reclaims upload reservations whose window closed.
   *
   * An abandoned `awaiting_upload` row has no object and no references, so it is removed
   * outright. Content that arrived but never finalized is not reachable here: `storeContent`
   * deletes its own object on any failure to commit.
   */
  async reapAbandonedUploads(limit = 100): Promise<{ reaped: number }> {
    const result = await this.database.db.execute(sql`
      DELETE FROM files
       WHERE id IN (
         SELECT id FROM files
          WHERE status = 'awaiting_upload' AND upload_expires_at <= clock_timestamp()
          ORDER BY upload_expires_at ASC
          LIMIT ${Math.max(1, Math.min(1000, limit))}
          FOR UPDATE SKIP LOCKED)
    `);
    return { reaped: (result as unknown as { count?: number }).count ?? 0 };
  }
}
