import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { PatchToolVersionSchema } from "./tool-version.schemas.js";
import { ToolVersionService } from "./tool-version.service.js";
import { ToolService } from "./tool.service.js";

@ApiTags("Tool Versions")
@Controller("dashboard/v1/tools/:toolId/versions")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class ToolVersionController {
  constructor(
    private readonly versions: ToolVersionService,
    private readonly tools: ToolService,
  ) {}

  @Get()
  @RequirePermissions("tool:read")
  list(@Param("toolId") toolId: string, @CurrentPrincipal() principal: Principal) {
    return this.versions.list(principal.orgId, toolId);
  }

  @Get(":versionId")
  @RequirePermissions("tool:read")
  get(
    @Param("toolId") toolId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.versions.get(principal.orgId, toolId, versionId);
  }

  @Get(":versionId/compare")
  @RequirePermissions("tool:read")
  compare(
    @Param("toolId") toolId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.versions.compare(principal.orgId, toolId, versionId);
  }

  /**
   * Canonical JSON of one immutable version, as a download.
   *
   * `no-store` because a version export is tenant configuration that must not sit in a shared
   * cache, and the filename is built from a sanitized label so a version name can never steer
   * the Content-Disposition header.
   */
  @Get(":versionId/export")
  @RequirePermissions("tool:read")
  async exportVersion(
    @Param("toolId") toolId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const exported = await this.versions.exportSnapshot(principal.orgId, toolId, versionId);
    const safeLabel = exported.label.replace(/[^A-Za-z0-9._-]/g, "_");
    const safeTool = toolId.replace(/[^A-Za-z0-9._-]/g, "_");
    reply.header("content-disposition", `attachment; filename="tool-${safeTool}-${safeLabel}.json"`);
    reply.header("cache-control", "private, no-store");
    return exported.snapshot;
  }

  @Patch(":versionId")
  @RequirePermissions("tool:write")
  patchMetadata(
    @Param("toolId") toolId: string,
    @Param("versionId") versionId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.versions.updateMetadata(
      principal.orgId,
      toolId,
      versionId,
      parseWith(PatchToolVersionSchema, body),
      { principal, requestId },
    );
  }

  @Post(":versionId/restore")
  @HttpCode(200)
  @RequirePermissions("tool:write")
  async restore(
    @Param("toolId") toolId: string,
    @Param("versionId") versionId: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.versions.restore(
      principal.orgId,
      toolId,
      versionId,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    const result = await this.tools.get(principal.orgId, toolId, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }
}
