import { Injectable } from "@nestjs/common";
import { and, desc, eq, isNull, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  fileChunks,
  files,
  idempotencyKeys,
} from "../../common/db/schema.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { sanitizeDiagnosticMessage } from "../../common/security/diagnostics.js";
import { env } from "../../config/env.js";
import { DurableJobService } from "../durable-jobs/durable-job.service.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { detectFormat, unsupportedFormatMessage } from "./file-content.js";
import type { CreateTextSource, CreateWebsiteSource, FileListQuery, InitiateFileUpload, RenameFile } from "./file.schemas.js";
import { isPublicWebUrl, type OutboundSchemePolicy } from "../../common/security/outbound-http.js";
import { MalwareScanUnavailableError, MalwareScanner } from "./scanning/malware-scanner.js";
import { ObjectStorage, buildStorageKey, sha256Buffer } from "./storage/object-storage.js";

export const FILE_INGESTION_JOB_KIND = "file.ingestion";
export const FILE_PURGE_JOB_KIND = "file.purge";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type FileRow = typeof files.$inferSelect;

/**
 * A row whose content is a transferred object.
 *
 * Migration 0063 made the upload-only columns conditional on `source`, so every path that
 * reaches for a storage key or an original filename now has to say which sources it serves.
 * Narrowing here rather than asserting non-null at each site is what turns "this is an upload"
 * from an assumption into a checked statement -- and gives a text source an honest refusal
 * instead of a null dereference.
 */
type UploadFileRow = FileRow & {
  storageProvider: string;
  storageKey: string;
  mimeType: string;
  declaredMimeType: string;
  originalFilename: string;
};

function asUpload(row: FileRow): UploadFileRow {
  if (
    row.source !== "upload"
    || row.storageProvider === null || row.storageKey === null
    || row.mimeType === null || row.declaredMimeType === null || row.originalFilename === null
  ) {
    throw Errors.conflict(
      "FILE_NOT_AN_UPLOAD",
      "This operation is only available for uploaded files. A text source has no stored object.",
    );
  }
  return row as UploadFileRow;
}
type Context = { principal: Principal; requestId?: string };

/**
 * The customer-visible shape of a File.
 *
 * `storageKey` is absent deliberately, and not merely unused: it is the object's address,
 * and in any backend where key knowledge is a step towards access, returning it converts
 * "can read this row" into "can name this object". Nothing outside the service and the
 * storage adapters ever sees it.
 */
export function presentFile(row: FileRow) {
  return {
    id: row.id,
    name: row.name,
    /**
     * Where this source's content came from.
     *
     * Exposed because a client cannot otherwise tell a text source from an uploaded file, and
     * the two behave differently: only an upload has an original filename, a MIME type or
     * something to download.
     */
    source: row.source,
    /** Website provenance. Null for every other source. */
    sourceUrl: row.sourceUrl,
    sourceMode: row.sourceMode,
    sourceResolvedUrl: row.sourceResolvedUrl,
    sourcePages: row.sourcePages,
    sourceFetchedAt: row.sourceFetchedAt?.toISOString() ?? null,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    checksumSha256: row.checksumSha256,
    status: row.status,
    revision: row.revision,
    chunkCount: row.chunkCount,
    textCharCount: row.textCharCount,
    processingVersion: row.processingVersion,
    parserId: row.parserId,
    /** The embedding identity behind this file's vectors; null until first indexed. */
    embeddingModel: row.embeddingModelKey,
    /** True while a rebuild is in flight. The file keeps serving its current version. */
    reindexing: row.targetProcessingVersion !== null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    uploadedAt: row.uploadedAt?.toISOString() ?? null,
    readyAt: row.readyAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class FileService {
  constructor(
    private readonly database: Database,
    private readonly storage: ObjectStorage,
    private readonly jobs: DurableJobService,
    private readonly scanner: MalwareScanner,
  ) {}

  async list(orgId: string, query: FileListQuery) {
    const filters: SQL[] = [eq(files.orgId, orgId), isNull(files.deletedAt)];
    if (query.after) filters.push(lt(files.id, query.after));
    // `status` is a Zod enum, so this can only ever be one of the seven lifecycle values.
    if (query.status) filters.push(eq(files.status, query.status));
    if (query.search) {
      // Escaped for LIKE, and parameterized -- the pattern never reaches SQL as text.
      const pattern = `%${query.search.replace(/[\\%_]/g, "\\$&")}%`;
      filters.push(sql`(${files.name} ILIKE ${pattern} OR ${files.originalFilename} ILIKE ${pattern})`);
    }
    const rows = await this.database.db.select().from(files).where(and(...filters))
      .orderBy(desc(files.id)).limit(query.limit + 1);
    return {
      items: rows.slice(0, query.limit).map(presentFile),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null,
    };
  }

  async get(orgId: string, id: string) {
    return presentFile(await this.requireLive(orgId, id));
  }

  /**
   * Step one of two: reserve the resource, do not accept content.
   *
   * Split from the upload itself so the durable record exists before any bytes move --
   * which is what makes an abandoned upload reapable, a retry idempotent, and a partial
   * transfer detectable. A File in `awaiting_upload` is a reservation, and the response
   * says where to send the content; issuing it is explicitly not a claim that anything was
   * received.
   */
  /**
   * Create a text knowledge source.
   *
   * Unlike an upload this is a SINGLE step: the content arrives with the request, so there is
   * no reservation to hold open, no transfer to wait for and no window to expire. The row is
   * created directly in `uploaded` -- which the lifecycle already means "content is present and
   * verified" -- and ingestion is enqueued in the same transaction.
   *
   * Idempotent on the same key, matching the upload path: a client retrying after a dropped
   * response must not end up with the same note twice in its Knowledge Base.
   */
  async createTextSource(orgId: string, input: CreateTextSource, context: Context, rawKey: string) {
    let key: string;
    try {
      key = validateIdempotencyKey(rawKey);
    } catch {
      throw Errors.validation({ idempotencyKey: "Use 1-255 visible ASCII characters." });
    }

    const hash = requestHash(input);
    const route = `POST /dashboard/v1/files/text:${context.principal.actorId}`;
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
      await tx.delete(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key),
        sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
      const [prior] = await tx.select().from(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
      if (prior) {
        if (prior.requestHash !== hash) {
          throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different text source.");
        }
        return prior.responseBody as ReturnType<typeof presentFile>;
      }

      const id = newId("file");
      const bytes = Buffer.byteLength(input.content, "utf8");
      const [row] = await tx.insert(files).values({
        id,
        orgId,
        name: input.name,
        source: "text",
        status: "uploaded",
        textContent: input.content,
        // True statements about content the server already holds, not claims about a transfer.
        // The `declared_*` columns stay null precisely because nobody promised anything.
        sizeBytes: bytes,
        checksumSha256: sha256Buffer(Buffer.from(input.content, "utf8")),
        uploadedAt: sql`clock_timestamp()`,
        createdByUserId: context.principal.userId ?? null,
      }).returning();
      if (!row) throw new Error("Text source insert returned no row.");

      await this.audit(tx, context, orgId, id, "file.created", { source: "text", characterCount: input.content.length });
      await emitPlatformEvent(tx, {
        orgId,
        type: "file.created",
        aggregateId: id,
        // Never the content. A Knowledge Base source's text is customer data, and an outbox
        // row is delivered to a customer-configured URL.
        payload: { id, name: row.name, source: "text" },
      });
      await this.enqueueIngestion(tx, orgId, id);

      const [enqueued] = await tx.select().from(files).where(and(eq(files.orgId, orgId), eq(files.id, id)));
      const response = presentFile(enqueued ?? row);
      await tx.insert(idempotencyKeys).values({
        id: newId("idempotency"), orgId, route, key, requestHash: hash,
        resourceType: "file", resourceId: id, responseStatus: 201, responseBody: response,
        expiresAt: sql`clock_timestamp() + interval '24 hours'`,
      });
      return response;
    });
  }

  /**
   * The schemes a crawl may use on THIS deployment.
   *
   * HTTPS-only in production. `http` is permitted elsewhere so the deterministic fixture server
   * the tests crawl can be plain HTTP without a local certificate authority -- and without
   * loosening anything a customer's traffic passes through.
   */
  private schemePolicy(): OutboundSchemePolicy {
    return env().NODE_ENV === "production" ? "https-only" : "https-or-http";
  }

  /**
   * Create a website knowledge source.
   *
   * The URL's SHAPE is checked here; its reachability is not. Fetching during the create
   * request would put an outbound call to a customer-named host on the API's request path,
   * which is what the ingestion worker exists to keep out of the API process -- so the row is
   * created knowing only where to look, and the first sync discovers whether anything is there.
   */
  async createWebsiteSource(orgId: string, input: CreateWebsiteSource, context: Context, rawKey: string) {
    let key: string;
    try {
      key = validateIdempotencyKey(rawKey);
    } catch {
      throw Errors.validation({ idempotencyKey: "Use 1-255 visible ASCII characters." });
    }

    const policy = this.schemePolicy();
    if (!isPublicWebUrl(input.url, policy)) {
      throw Errors.validation({
        url: policy === "https-only"
          ? "Provide a public HTTPS URL without embedded credentials or a fragment."
          : "Provide a public HTTP or HTTPS URL without embedded credentials or a fragment.",
      });
    }
    const parsed = new URL(input.url);

    const hash = requestHash(input);
    const route = `POST /dashboard/v1/files/website:${context.principal.actorId}`;
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
      await tx.delete(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key),
        sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
      const [prior] = await tx.select().from(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
      if (prior) {
        if (prior.requestHash !== hash) {
          throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different website source.");
        }
        return prior.responseBody as ReturnType<typeof presentFile>;
      }

      const id = newId("file");
      const [row] = await tx.insert(files).values({
        id,
        orgId,
        name: input.name ?? `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 255),
        source: "website",
        status: "uploaded",
        // Stored normalized, so the same page asked for two ways is one URL in the record.
        sourceUrl: parsed.toString(),
        sourceMode: input.mode,
        createdByUserId: context.principal.userId ?? null,
      }).returning();
      if (!row) throw new Error("Website source insert returned no row.");

      await this.audit(tx, context, orgId, id, "file.created", { source: "website", mode: input.mode });
      await emitPlatformEvent(tx, {
        orgId,
        type: "file.created",
        aggregateId: id,
        // The URL is the customer's own configuration and is not secret, but the fetched
        // CONTENT never appears here.
        payload: { id, name: row.name, source: "website", url: row.sourceUrl },
      });
      await this.enqueueIngestion(tx, orgId, id);

      const [enqueued] = await tx.select().from(files).where(and(eq(files.orgId, orgId), eq(files.id, id)));
      const response = presentFile(enqueued ?? row);
      await tx.insert(idempotencyKeys).values({
        id: newId("idempotency"), orgId, route, key, requestHash: hash,
        resourceType: "file", resourceId: id, responseStatus: 201, responseBody: response,
        expiresAt: sql`clock_timestamp() + interval '24 hours'`,
      });
      return response;
    });
  }

  async initiateUpload(orgId: string, input: InitiateFileUpload, context: Context, rawKey: string) {
    let key: string;
    try {
      key = validateIdempotencyKey(rawKey);
    } catch {
      throw Errors.validation({ idempotencyKey: "Use 1-255 visible ASCII characters." });
    }
    const config = env();
    if (input.sizeBytes > config.FILE_MAX_UPLOAD_BYTES) {
      throw new ApiError(413, "FILE_TOO_LARGE",
        `Uploads are limited to ${config.FILE_MAX_UPLOAD_BYTES} bytes.`, { maxBytes: config.FILE_MAX_UPLOAD_BYTES });
    }

    const hash = requestHash(input);
    const route = `POST /dashboard/v1/files:${context.principal.actorId}`;
    return this.database.db.transaction(async (tx) => {
      // Serializes concurrent retries of the same key before either can insert.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([orgId, route, key])}, 0))`);
      await tx.delete(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key),
        sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`));
      const [prior] = await tx.select().from(idempotencyKeys).where(and(
        eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key)));
      if (prior) {
        if (prior.requestHash !== hash) {
          throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This key was used for a different upload.");
        }
        return prior.responseBody as Awaited<ReturnType<FileService["uploadTarget"]>>;
      }

      const id = newId("file");
      const [row] = await tx.insert(files).values({
        id,
        orgId,
        name: input.name ?? input.filename,
        originalFilename: input.filename,
        storageProvider: this.storage.provider,
        // Derived here and nowhere else; the database CHECK re-derives the prefix.
        storageKey: buildStorageKey(orgId, id),
        // A placeholder until the bytes are sniffed. It is never trusted for parsing.
        mimeType: "application/octet-stream",
        declaredMimeType: input.contentType,
        status: "awaiting_upload",
        uploadExpiresAt: sql`clock_timestamp() + make_interval(secs => ${config.FILE_UPLOAD_WINDOW_SECONDS})`,
        declaredSizeBytes: input.sizeBytes,
        declaredChecksumSha256: input.checksumSha256 ?? null,
        createdByUserId: context.principal.authType === "session" ? context.principal.actorId : null,
      }).returning();

      const result = await this.uploadTarget(row!);
      await this.audit(tx, context, orgId, id, "file.created", { originalFilename: row!.originalFilename });
      await emitPlatformEvent(tx, { orgId, type: "file.created", aggregateId: id, payload: { id } });
      await tx.insert(idempotencyKeys).values({
        id: newId("idempotency"), orgId, route, key, requestHash: hash,
        resourceType: "file", resourceId: id, responseStatus: 201, responseBody: result,
        expiresAt: sql`clock_timestamp() + interval '24 hours'`,
      });
      return result;
    });
  }

  /**
   * Where to send the content: either straight to storage, or through this API.
   *
   * Proxying is the default and the only universally available path. It keeps storage
   * credentials server-side and makes the filesystem and S3 backends behave identically,
   * at the cost of every uploaded byte transiting the API.
   *
   * Presigning removes that cost for large files, and is offered only when the backend can
   * express a signed URL AND the deployment has enabled it. What it does NOT change is who
   * decides the upload succeeded: the client never tells us it worked. `finalize` reads the
   * stored object back and verifies its length, checksum, media type and malware verdict
   * before the File leaves `awaiting_upload`, exactly as the proxied path does.
   */
  private async uploadTarget(row: FileRow) {
    // Only an upload has a transfer to target. A text source never reaches `awaiting_upload`,
    // which the database also enforces, so this is the application saying the same thing.
    const upload = asUpload(row);
    const config = env();
    const presigned = config.FILE_PRESIGNED_UPLOAD_ENABLED
      ? await this.storage.presignUpload({
          key: upload.storageKey,
          contentType: upload.declaredMimeType,
          maxBytes: config.FILE_MAX_UPLOAD_BYTES,
          expiresInSeconds: config.FILE_PRESIGNED_UPLOAD_TTL_SECONDS,
        })
      : null;

    if (presigned) {
      return {
        ...presentFile(row),
        upload: {
          mode: "direct" as const,
          method: presigned.method,
          url: presigned.url,
          headers: presigned.headers,
          expiresAt: presigned.expiresAt,
          /** The client MUST call this once the PUT succeeds; nothing happens until it does. */
          finalizeUrl: `/dashboard/v1/files/${row.id}/content/finalize`,
        },
      };
    }

    return {
      ...presentFile(row),
      upload: {
        mode: "proxied" as const,
        method: "PUT" as const,
        url: `/dashboard/v1/files/${row.id}/content`,
        headers: { "content-type": "application/octet-stream" },
        expiresAt: row.uploadExpiresAt?.toISOString() ?? null,
        finalizeUrl: null,
      },
    };
  }

  /**
   * Completes a direct-to-storage upload.
   *
   * The client's claim that it uploaded is not evidence, so this reads the object back and
   * puts it through exactly the same gate the proxied path uses: declared length, declared
   * checksum, sniffed media type, malware scan. A file that fails any of them is deleted
   * from storage rather than left as an orphan somebody later has to explain.
   */
  async finalizeUpload(orgId: string, id: string, context: Context) {
    const live = await this.requireLive(orgId, id);
    if (live.status !== "awaiting_upload") {
      if (live.checksumSha256) return presentFile(live);
      throw Errors.conflict("FILE_ALREADY_UPLOADED", "This file already has stored content.");
    }
    // A text source can never be `awaiting_upload` -- the database refuses it -- so narrowing
    // here asserts an invariant rather than handling a case that can occur.
    const reservation = asUpload(live);

    let body: Buffer;
    try {
      body = await this.storage.get(reservation.storageKey);
    } catch {
      throw new ApiError(409, "FILE_CONTENT_MISSING",
        "No uploaded content was found for this file. Complete the upload before finalizing.");
    }
    return this.acceptContent(orgId, id, body, context, reservation);
  }

  /**
   * Step two: accept, verify and store the content.
   *
   * Verification order matters. Size and checksum are checked against what the reservation
   * declared BEFORE anything is written, so a truncated or substituted transfer never
   * reaches storage. The content type is then sniffed from the bytes -- the declared one is
   * recorded and ignored -- and an unsupported format fails here rather than after an
   * ingestion job has been queued, leased and parsed.
   */
  async storeContent(orgId: string, id: string, body: Buffer, context: Context) {
    const config = env();
    if (body.byteLength > config.FILE_MAX_UPLOAD_BYTES) {
      throw new ApiError(413, "FILE_TOO_LARGE",
        `Uploads are limited to ${config.FILE_MAX_UPLOAD_BYTES} bytes.`, { maxBytes: config.FILE_MAX_UPLOAD_BYTES });
    }

    const reservation = await this.requireLive(orgId, id);
    if (reservation.status !== "awaiting_upload") {
      // A retry of an upload that already landed, byte-identical, is the same request
      // arriving twice -- answer it the same way rather than making the client reason
      // about whether their first attempt actually succeeded.
      if (reservation.checksumSha256 && reservation.checksumSha256 === sha256Buffer(body)) {
        return presentFile(reservation);
      }
      throw Errors.conflict("FILE_ALREADY_UPLOADED", "This file already has stored content.");
    }
    return this.acceptContent(orgId, id, body, context, asUpload(reservation));
  }

  /**
   * The single acceptance gate both upload paths pass through.
   *
   * Shared rather than duplicated so the two paths cannot drift: a presigned upload that
   * skipped one of these checks would be a hole reachable only in the configuration that
   * enables it, which is the hardest kind to notice.
   */
  private async acceptContent(orgId: string, id: string, body: Buffer, context: Context, reservation: UploadFileRow) {

    if (reservation.declaredSizeBytes !== null && reservation.declaredSizeBytes !== body.byteLength) {
      throw Errors.validation({
        sizeBytes: `Uploaded ${body.byteLength} bytes but the upload was initiated for ${reservation.declaredSizeBytes}.`,
      });
    }
    const checksum = sha256Buffer(body);
    if (reservation.declaredChecksumSha256 && reservation.declaredChecksumSha256 !== checksum) {
      throw Errors.validation({ checksumSha256: "The uploaded content does not match the declared checksum." });
    }

    const format = detectFormat(body, reservation.originalFilename);
    if (!format.supported) {
      /**
       * The reservation is discarded, not marked failed.
       *
       * "failed" is a statement about a File whose content was accepted and could not be
       * ingested; nothing was stored here, so a failed row would be a durable record of
       * content that never existed -- and `awaiting_upload -> failed` is not a legal
       * transition precisely because that state is unreachable. Hard-deleting the row is
       * safe: it is `awaiting_upload`, so no object, chunk, membership or binding can
       * reference it, and `file.created` is an internal event with no customer contract.
       */
      await this.discardReservation(orgId, id, format.code, context);
      throw new ApiError(415, "UNSUPPORTED_FILE_FORMAT", unsupportedFormatMessage(format.code), { reason: format.code });
    }

    await this.scanOrReject(orgId, id, body, context);

    await this.storage.put({ key: reservation.storageKey, body, contentType: format.mimeType });

    // Re-read what the store actually holds. Verifying our own in-memory buffer would
    // prove nothing about what a later read will return, which is the thing ingestion and
    // download both depend on.
    const stored = await this.storage.head(reservation.storageKey);
    if (stored.sizeBytes !== body.byteLength || stored.checksumSha256 !== checksum) {
      await this.storage.delete(reservation.storageKey).catch(() => {});
      throw new ApiError(502, "FILE_STORAGE_VERIFICATION_FAILED",
        "Stored content did not match what was uploaded.", {}, true);
    }

    try {
      return await this.database.db.transaction(async (tx) => {
        const row = await this.lockLive(tx, orgId, id);
        if (row.status !== "awaiting_upload") {
          if (row.checksumSha256 === checksum) return presentFile(row);
          throw Errors.conflict("FILE_ALREADY_UPLOADED", "This file already has stored content.");
        }
        const [updated] = await tx.update(files).set({
          status: "uploaded",
          sizeBytes: body.byteLength,
          checksumSha256: checksum,
          mimeType: format.mimeType,
          uploadedAt: sql`clock_timestamp()`,
          uploadExpiresAt: null,
          revision: row.revision + 1,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(files.orgId, orgId), eq(files.id, id))).returning();

        await this.audit(tx, context, orgId, id, "file.uploaded", { sizeBytes: body.byteLength });
        await emitPlatformEvent(tx, {
          orgId, type: "file.uploaded", aggregateId: id,
          payload: { id, sizeBytes: body.byteLength, mimeType: format.mimeType },
        });
        await this.enqueueIngestion(tx, orgId, id);
        return presentFile(updated!);
      });
    } catch (error) {
      // The object is written but the row never left `awaiting_upload`, so nothing
      // references it. The reaper would eventually collect it; deleting now keeps a
      // failed commit from leaving a durable orphan in the first place.
      await this.storage.delete(reservation.storageKey).catch(() => {});
      throw error;
    }
  }

  /**
   * Enqueues ingestion and records the job id on the File in the same transaction.
   *
   * Both halves commit together or neither does: a job that exists without the File
   * knowing its id cannot be correlated, and a File claiming a job that was never enqueued
   * would sit in `uploaded` forever with nothing to move it.
   */
  private async enqueueIngestion(tx: Transaction, orgId: string, id: string): Promise<void> {
    const config = env();
    const jobId = newId("durableJob");
    // Written through the durable-jobs table directly *inside the caller's transaction*;
    // DurableJobService.enqueue opens its own, which would let the job commit while the
    // File update rolls back.
    await tx.execute(sql`
      INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
      VALUES (${jobId}, ${orgId}, ${FILE_INGESTION_JOB_KIND},
              ${JSON.stringify({ fileId: id })}::jsonb, ${config.FILE_INGESTION_MAX_ATTEMPTS})
    `);
    await tx.update(files).set({ ingestionJobId: jobId }).where(and(eq(files.orgId, orgId), eq(files.id, id)));
  }

  async download(orgId: string, id: string): Promise<{ body: Buffer; row: FileRow }> {
    const live = await this.requireLive(orgId, id);
    // Download returns the ORIGINAL object. A text source has none: its content is the text,
    // which the read endpoints already return, and inventing a .txt download here would be the
    // fake-file shape migration 0063 exists to prevent.
    const row = asUpload(live);
    if (!row.checksumSha256) throw Errors.conflict("FILE_NOT_UPLOADED", "This file has no stored content yet.");
    const body = await this.storage.get(row.storageKey);
    // The stored bytes are re-verified on the way out. A silently corrupted or swapped
    // object is exactly the failure a checksum column exists to catch, and serving it
    // would make the corruption the customer's problem instead of ours.
    if (sha256Buffer(body) !== row.checksumSha256) {
      throw new ApiError(502, "FILE_CONTENT_CORRUPT", "Stored content failed its integrity check.", {}, true);
    }
    return { body, row };
  }

  async rename(orgId: string, id: string, input: RenameFile, revision: number, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.revision !== revision) throw Errors.preconditionFailed({ currentRevision: row.revision });
      const [updated] = await tx.update(files).set({
        name: input.name, revision: row.revision + 1, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, id))).returning();
      await this.audit(tx, context, orgId, id, "file.renamed", {});
      return presentFile(updated!);
    });
  }

  /**
   * Re-runs ingestion for a File that failed.
   *
   * Only from `failed`. Retrying a File that is `processing` would put two workers on the
   * same document, and retrying one that is `ready` would be a re-index -- a different
   * operation with different consequences for the Knowledge Bases that already contain it.
   * The processing version advances, so the new attempt's chunks cannot collide with the
   * partial output of the attempt that failed.
   */
  async retryIngestion(orgId: string, id: string, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.status !== "failed") {
        throw Errors.conflict("FILE_NOT_RETRYABLE",
          `Only a failed file can be retried; this file is ${row.status}.`, { status: row.status });
      }
      const [updated] = await tx.update(files).set({
        status: "processing",
        processingVersion: (row.processingVersion ?? 0) + 1,
        errorCode: null,
        errorMessage: null,
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, id))).returning();
      await this.enqueueIngestion(tx, orgId, id);
      await this.audit(tx, context, orgId, id, "file.ingestion.retried", { processingVersion: updated!.processingVersion });
      await emitPlatformEvent(tx, {
        orgId, type: "file.processing.started", aggregateId: id,
        payload: { id, processingVersion: updated!.processingVersion },
      });
      return presentFile(updated!);
    });
  }

  /**
   * Rebuilds a ready File's chunks and vectors without taking it out of service.
   *
   * Distinct from `retryIngestion`, which recovers a FAILED file. This one applies to a file
   * that is working: the parser improved, the chunk configuration changed, the embedding
   * model moved. The file stays `ready` and keeps answering from its current version while
   * the new one is built alongside; `processing_version` advances in the single transaction
   * that commits the new chunks.
   *
   * Idempotent: asking again while a rebuild is already targeted returns the same state
   * rather than queueing a second one, because two concurrent rebuilds of one file would
   * race to claim the same target version.
   */
  async reindex(orgId: string, id: string, context: Context) {
    return this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.status !== "ready") {
        throw Errors.conflict("FILE_NOT_REINDEXABLE",
          `Only a ready file can be re-indexed; this file is ${row.status}.`
          + (row.status === "failed" ? " Use the ingestion retry instead." : ""),
          { status: row.status });
      }
      if (row.targetProcessingVersion !== null) return presentFile(row);

      const [updated] = await tx.update(files).set({
        targetProcessingVersion: (row.processingVersion ?? 1) + 1,
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, id))).returning();

      await this.enqueueIngestion(tx, orgId, id);
      await this.audit(tx, context, orgId, id, "file.reindex.requested",
        { targetProcessingVersion: updated!.targetProcessingVersion });
      await emitPlatformEvent(tx, {
        orgId, type: "file.processing.started", aggregateId: id,
        payload: { id, processingVersion: updated!.targetProcessingVersion, reindex: true },
      });
      return presentFile(updated!);
    });
  }

  /**
   * Soft-deletes the File, drops it from every Knowledge Base, discards its chunks, and
   * queues the storage purge.
   *
   * The database and the object store cannot commit together, so the order is chosen to
   * make every crash point recoverable: the row reaches `deleting` first, which removes it
   * from every read path immediately, and the object is purged by a durable job that can
   * be retried. A File stuck in `deleting` is visible to operators through
   * `files_pending_purge_idx`; a File whose object was deleted before the row committed
   * would be a row promising content that no longer exists.
   */
  async remove(orgId: string, id: string, context: Context) {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);

      /**
       * Nothing needs to be detached from a Knowledge Base.
       *
       * A Knowledge Base is a set of file ids inside a Query Tool's configuration, not a
       * row that can hold a dangling reference. Deleting the chunks is what makes this file
       * stop being retrievable: every retrieval joins `files` on the current processing
       * version and `status = 'ready'`, so a Query Tool still naming this id simply
       * contributes nothing rather than surfacing deleted content.
       */
      // Embeddings cascade from the chunks they belong to.
      await tx.delete(fileChunks).where(and(eq(fileChunks.orgId, orgId), eq(fileChunks.fileId, id)));

      await tx.update(files).set({
        status: "deleting",
        deletedAt: sql`clock_timestamp()`,
        chunkCount: null,
        textCharCount: null,
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, id)));

      await this.audit(tx, context, orgId, id, "file.deleted", {});
      await emitPlatformEvent(tx, { orgId, type: "file.deleted", aggregateId: id, payload: { id } });

      const jobId = newId("durableJob");
      await tx.execute(sql`
        INSERT INTO durable_jobs (id, org_id, kind, payload, max_attempts)
        VALUES (${jobId}, ${orgId}, ${FILE_PURGE_JOB_KIND}, ${JSON.stringify({ fileId: id })}::jsonb, 10)
      `);
    });
  }

  /**
   * Scans the content, and refuses the upload unless the verdict is clean.
   *
   * Runs BEFORE `storage.put`, so an infected object never exists to be served, indexed or
   * downloaded. The two failure modes are kept apart deliberately:
   *
   *  - **Infected** is a permanent property of these bytes. The reservation is discarded and
   *    the upload is rejected for good.
   *  - **Scanner unavailable** says nothing about the file, so it must NOT be recorded as a
   *    verdict. It fails as retryable and the reservation survives, because accepting
   *    unscanned content during a scanner outage is precisely the failure a scanner exists
   *    to prevent -- an outage is exactly when an attacker would retry.
   */
  private async scanOrReject(orgId: string, id: string, body: Buffer, context: Context): Promise<void> {
    let verdict: Awaited<ReturnType<MalwareScanner["scan"]>>;
    try {
      verdict = await this.scanner.scan(body);
    } catch (error) {
      if (error instanceof MalwareScanUnavailableError) {
        throw new ApiError(503, "FILE_SCAN_UNAVAILABLE",
          "Uploaded content could not be scanned for malware. Try again shortly.", {}, true);
      }
      throw error;
    }
    if (verdict.clean) return;

    await this.discardReservation(orgId, id, `malware_detected:${verdict.signature}`, context);
    // The signature is scanner vocabulary, never file content, so it is safe to return and
    // genuinely useful to whoever has to explain the rejection.
    throw new ApiError(422, "FILE_MALWARE_DETECTED",
      "This file was rejected because it matched a malware signature.",
      { signature: verdict.signature });
  }

  /** Removes an `awaiting_upload` row whose content was refused before anything was stored. */
  private async discardReservation(orgId: string, id: string, code: string, context: Context): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.status !== "awaiting_upload") return;
      await this.audit(tx, context, orgId, id, "file.upload_rejected", { reason: code });
      await tx.delete(files).where(and(eq(files.orgId, orgId), eq(files.id, id)));
    });
  }

  /** Ingestion failure. Only reachable from a state where content was actually accepted. */
  async markFailed(orgId: string, id: string, code: string, message: string, context: Context): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const row = await this.lockLive(tx, orgId, id);
      if (row.status !== "uploaded" && row.status !== "processing") return;
      await tx.update(files).set({
        status: "failed",
        errorCode: code,
        errorMessage: sanitizeDiagnosticMessage(message, { fallback: "ingestion failed", limit: 1000 }),
        revision: row.revision + 1,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(files.orgId, orgId), eq(files.id, id)));
      await this.audit(tx, context, orgId, id, "file.failed", { errorCode: code });
      await emitPlatformEvent(tx, { orgId, type: "file.failed", aggregateId: id, payload: { id, errorCode: code } });
    });
  }

  private async requireLive(orgId: string, id: string): Promise<FileRow> {
    const [row] = await this.database.db.select().from(files)
      .where(and(eq(files.orgId, orgId), eq(files.id, id), isNull(files.deletedAt)));
    // A foreign organization's file id and a nonexistent one both land here, producing the
    // same 404. Nothing distinguishes them, so the endpoint is not an existence oracle.
    if (!row) throw Errors.notFound("file");
    return row;
  }

  private async lockLive(tx: Transaction, orgId: string, id: string): Promise<FileRow> {
    const [row] = await tx.select().from(files)
      .where(and(eq(files.orgId, orgId), eq(files.id, id), isNull(files.deletedAt))).for("update");
    if (!row) throw Errors.notFound("file");
    return row;
  }

  private async audit(
    tx: Transaction, context: Context, orgId: string, id: string,
    action: string, metadata: Record<string, unknown>,
  ): Promise<void> {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId,
      actorType: context.principal.authType === "session" ? "user" : "api_key",
      actorId: context.principal.actorId,
      action, resourceType: "file", resourceId: id,
      requestId: context.requestId,
      // Identifiers and counts only. Never document text, never a storage key.
      metadata,
    });
  }
}
