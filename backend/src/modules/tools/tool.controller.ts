import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { CreateToolSchema, PatchToolSchema } from "./tool.schemas.js";
import { PublishToolVersionSchema } from "./tool-version.schemas.js";
import { ToolVersionService } from "./tool-version.service.js";
import { ToolService } from "./tool.service.js";

@ApiTags("Tools")
@Controller("dashboard/v1/tools")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class ToolController {
  constructor(
    private readonly tools: ToolService,
    private readonly versions: ToolVersionService,
  ) {}

  @Get()
  @RequirePermissions("tool:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.tools.list(principal.orgId, principal);
  }

  @Post()
  @RequirePermissions("tool:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateToolSchema, body);
    const result = await this.tools.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /dashboard/v1/tools", request: input } : undefined,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/tools/${String(result.entity.id)}`);
    return result.entity;
  }

  @Get(":id")
  @RequirePermissions("tool:read")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.tools.get(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Patch(":id")
  @RequirePermissions("tool:write")
  async patch(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.tools.patch(
      principal.orgId,
      id,
      parseWith(PatchToolSchema, body),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  /**
   * Review the caller's own draft against the current published version before publishing.
   *
   * The ETag is the caller's effective revision, which moves on any draft edit AND on any
   * publication, so sending it back as `If-Match` to Publish is what proves the commit matches
   * the review the user actually saw.
   */
  @Get(":id/draft/diff")
  @RequirePermissions("tool:read")
  async draftDiff(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const diff = await this.versions.diffCurrentDraft(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(diff.effectiveRevision));
    reply.header("cache-control", "private, no-store");
    return diff;
  }

  /** Discard only the signed-in user's unpublished draft. Teammate drafts are untouched. */
  @Delete(":id/draft")
  @HttpCode(200)
  @RequirePermissions("tool:write")
  async discardDraft(
    @Param("id") id: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.versions.discardDraft(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
    const result = await this.tools.get(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Post(":id/publish")
  @HttpCode(200)
  @RequirePermissions("tool:write")
  async publish(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.versions.publishCurrentDraft(
      principal.orgId,
      id,
      parseWith(PublishToolVersionSchema, body ?? {}),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    const result = await this.tools.get(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("tool:write")
  async remove(
    @Param("id") id: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.tools.remove(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
  }
}
