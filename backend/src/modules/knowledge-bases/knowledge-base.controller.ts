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
import { KnowledgeBaseRetrievalService } from "./knowledge-base-retrieval.service.js";
import {
  CreateKnowledgeBaseSchema,
  KnowledgeBaseListSchema,
  QueryKnowledgeBaseSchema,
  ReplaceKnowledgeBaseFilesSchema,
  UpdateKnowledgeBaseSchema,
} from "./knowledge-base.schemas.js";
import { KnowledgeBaseService } from "./knowledge-base.service.js";

export function requiredKnowledgeBaseRevision(value: string | undefined): number {
  if (!value) throw new ApiError(428, "PRECONDITION_REQUIRED", "Load the Knowledge Base and send its ETag in If-Match.");
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new ApiError(400, "INVALID_IF_MATCH", "If-Match must contain one strong numeric revision ETag.");
  }
  return Number(match[1]);
}

@ApiTags("Knowledge Bases")
@Controller("dashboard/v1/knowledge-bases")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class KnowledgeBaseController {
  constructor(
    private readonly knowledgeBases: KnowledgeBaseService,
    private readonly retrieval: KnowledgeBaseRetrievalService,
  ) {}

  @Get()
  @RequirePermissions("knowledge_base:read")
  @Header("Cache-Control", "private, no-store")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.knowledgeBases.list(principal.orgId, parseWith(KnowledgeBaseListSchema, query));
  }

  @Get(":id")
  @RequirePermissions("knowledge_base:read")
  @Header("Cache-Control", "private, no-store")
  async get(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.knowledgeBases.get(principal.orgId, id);
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  @Post()
  @RequirePermissions("knowledge_base:write")
  @Header("Cache-Control", "private, no-store")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key to create a Knowledge Base.");
    const result = await this.knowledgeBases.create(
      principal.orgId, parseWith(CreateKnowledgeBaseSchema, body), { principal, requestId }, key);
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/knowledge-bases/${result.id}`);
    return result;
  }

  @Patch(":id")
  @RequirePermissions("knowledge_base:write")
  @Header("Cache-Control", "private, no-store")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") etag: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.knowledgeBases.update(
      principal.orgId, id, parseWith(UpdateKnowledgeBaseSchema, body),
      requiredKnowledgeBaseRevision(etag), { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  /**
   * Exact-set replacement of the membership. PUT, not PATCH, because that is what it is:
   * the body is the complete list the Knowledge Base will contain afterwards.
   */
  @Put(":id/files")
  @RequirePermissions("knowledge_base:write")
  @Header("Cache-Control", "private, no-store")
  async replaceFiles(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") etag: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.knowledgeBases.replaceFiles(
      principal.orgId, id, parseWith(ReplaceKnowledgeBaseFilesSchema, body),
      requiredKnowledgeBaseRevision(etag), { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  @Post(":id/index")
  @RequirePermissions("knowledge_base:write")
  @Header("Cache-Control", "private, no-store")
  async reindex(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.knowledgeBases.requestIndex(principal.orgId, id, { principal, requestId });
  }

  /**
   * Retrieval preview.
   *
   * POST rather than GET despite being a read: the query text is customer content, and a
   * GET would put it in a URL, where it lands in access logs, proxy logs and browser
   * history. It is also explicitly not cacheable.
   */
  @Post(":id/query")
  @HttpCode(200)
  @RequirePermissions("knowledge_base:read")
  @Header("Cache-Control", "private, no-store")
  async query(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return this.retrieval.query(principal.orgId, id, parseWith(QueryKnowledgeBaseSchema, body));
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("knowledge_base:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.knowledgeBases.remove(principal.orgId, id, { principal, requestId });
  }
}
