import {
  Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Patch, Post, Put, Query, Res, UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { ApiError } from "../../common/errors/api-error.js";
import { revisionEtag } from "../../common/http/etag.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { CreateTextSourceSchema, CreateWebsiteSourceSchema, FileListSchema, InitiateFileUploadSchema, RenameFileSchema } from "./file.schemas.js";
import { FileService } from "./file.service.js";

export function requiredFileRevision(value: string | undefined): number {
  if (!value) throw new ApiError(428, "PRECONDITION_REQUIRED", "Load the file and send its ETag in If-Match.");
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new ApiError(400, "INVALID_IF_MATCH", "If-Match must contain one strong numeric revision ETag.");
  }
  return Number(match[1]);
}

@ApiTags("Files")
@Controller("dashboard/v1/files")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class FileController {
  constructor(private readonly filesService: FileService) {}

  @Get()
  @RequirePermissions("file:read")
  @Header("Cache-Control", "private, no-store")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.filesService.list(principal.orgId, parseWith(FileListSchema, query));
  }

  @Get(":id")
  @RequirePermissions("file:read")
  @Header("Cache-Control", "private, no-store")
  async get(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.filesService.get(principal.orgId, id);
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  /**
   * Reserves a File and returns where to send its content. This is not an upload: the
   * response says a File is `awaiting_upload`, and nothing is stored until the PUT below.
   */
  @Post()
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async initiate(
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key to initiate an upload.");
    const result = await this.filesService.initiateUpload(
      principal.orgId, parseWith(InitiateFileUploadSchema, body), { principal, requestId }, key);
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/files/${result.id}`);
    return result;
  }

  /**
   * Creates a text knowledge source.
   *
   * One step, not two: the content arrives with the request, so there is no reservation to
   * hold open and no upload window to expire. The response is a File in `uploaded` with its
   * ingestion already enqueued.
   */
  @Post("text")
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async createText(
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key to create a text source.");
    const result = await this.filesService.createTextSource(
      principal.orgId, parseWith(CreateTextSourceSchema, body), { principal, requestId }, key);
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/files/${result.id}`);
    return result;
  }

  /**
   * Creates a website knowledge source.
   *
   * The URL's shape is checked here; the page is fetched during ingestion, so an outbound call
   * to a customer-named host never happens on the API's request path.
   */
  @Post("website")
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async createWebsite(
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key to create a website source.");
    const result = await this.filesService.createWebsiteSource(
      principal.orgId, parseWith(CreateWebsiteSourceSchema, body), { principal, requestId }, key);
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/files/${result.id}`);
    return result;
  }

  /**
   * Accepts the content for a reserved File.
   *
   * The raw body arrives as a Buffer through the `application/octet-stream` parser
   * registered in `configureFileUploadBodyParser`, which carries its own byte ceiling --
   * the global Fastify `bodyLimit` is far smaller and must stay that way for JSON routes.
   */
  @Put(":id/content")
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async upload(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!Buffer.isBuffer(body)) {
      throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Upload file content as application/octet-stream.");
    }
    const result = await this.filesService.storeContent(principal.orgId, id, body, { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  @Get(":id/content")
  @RequirePermissions("file:read")
  async download(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { body, row } = await this.filesService.download(principal.orgId, id);
    reply.header("content-type", row.mimeType);
    reply.header("content-length", String(body.byteLength));
    /**
     * `attachment` unconditionally, with the filename quoted out of the header.
     *
     * Uploaded documents are customer-controlled bytes served from an Acalys origin.
     * Rendering one inline would let an HTML-ish upload execute in the dashboard's origin,
     * so the browser is told to save it rather than display it -- and `nosniff` stops the
     * declared type being second-guessed.
     */
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-disposition", `attachment; filename="${row.name.replace(/["\\]/g, "_")}"`);
    reply.header("cache-control", "private, no-store");
    return body;
  }

  @Patch(":id")
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async rename(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") etag: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.filesService.rename(
      principal.orgId, id, parseWith(RenameFileSchema, body), requiredFileRevision(etag), { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  @Post(":id/ingestion/retry")
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async retry(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.filesService.retryIngestion(principal.orgId, id, { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  /**
   * Completes a direct-to-storage upload. Only meaningful when the initiation returned a
   * `direct` target; the proxied path finalizes as part of the PUT itself.
   */
  @Post(":id/content/finalize")
  @HttpCode(200)
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async finalize(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.filesService.finalizeUpload(principal.orgId, id, { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  /**
   * Rebuilds a ready file's chunks and vectors. The file keeps serving its current version
   * throughout, so this is safe to call on a document Assistants are actively using.
   */
  @Post(":id/reindex")
  @HttpCode(200)
  @RequirePermissions("file:write")
  @Header("Cache-Control", "private, no-store")
  async reindex(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.filesService.reindex(principal.orgId, id, { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  /**
   * 204 with no If-Match. Deletion is not an edit racing other edits -- it is the end of
   * the resource, and requiring a revision would make a client that lost a harmless race
   * (a rename, an ingestion status change) re-read the file just to delete it.
   */
  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("file:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.filesService.remove(principal.orgId, id, { principal, requestId });
  }
}
