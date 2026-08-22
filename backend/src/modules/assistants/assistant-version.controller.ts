import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
import {
  CurrentPrincipal,
  CurrentRequestId,
  RequirePermissions,
  type Principal,
} from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import {
  CreateAssistantVersionSchema,
  PatchAssistantVersionSchema,
} from "./assistant-version.schemas.js";
import { AssistantVersionService } from "./assistant-version.service.js";

@ApiTags("Assistant Versions")
@Controller("dashboard/v1/assistants/:assistantId/versions")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class AssistantVersionController {
  constructor(private readonly versions: AssistantVersionService) {}

  @Get()
  @RequirePermissions("assistant:read")
  list(
    @Param("assistantId") assistantId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.versions.list(principal.orgId, assistantId);
  }

  @Post()
  @RequirePermissions("assistant:write")
  async capture(
    @Param("assistantId") assistantId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const version = await this.versions.capture(
      principal.orgId,
      assistantId,
      parseWith(CreateAssistantVersionSchema, body),
      { principal, requestId },
    );
    reply.header("location", `/dashboard/v1/assistants/${assistantId}/versions/${version.id}`);
    return version;
  }

  @Get(":versionId/diff")
  @RequirePermissions("assistant:read")
  diff(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.versions.diff(principal.orgId, assistantId, versionId);
  }

  @Get(":versionId/export")
  @RequirePermissions("assistant:read")
  async exportVersion(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const exported = await this.versions.exportSnapshot(principal.orgId, assistantId, versionId);
    const safeAssistantId = assistantId.replace(/[^A-Za-z0-9._-]/g, "_");
    const safeLabel = exported.label.replace(/[^A-Za-z0-9._-]/g, "_");
    reply.header("content-disposition", `attachment; filename="assistant-${safeAssistantId}-${safeLabel}.json"`);
    reply.header("cache-control", "private, no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.type("application/json; charset=utf-8");
    return exported.snapshot;
  }

  @Get(":versionId")
  @RequirePermissions("assistant:read")
  get(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @CurrentPrincipal() principal: Principal,
  ) {
    return this.versions.get(principal.orgId, assistantId, versionId);
  }

  @Patch(":versionId")
  @RequirePermissions("assistant:write")
  patchMetadata(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.versions.updateMetadata(
      principal.orgId,
      assistantId,
      versionId,
      parseWith(PatchAssistantVersionSchema, body),
      { principal, requestId },
    );
  }

  @Post(":versionId/publish")
  @HttpCode(200)
  @RequirePermissions("assistant:write")
  async publish(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.versions.publish(
      principal.orgId,
      assistantId,
      versionId,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.assistant.revision));
    return { version: result.version, assistant: result.assistant.entity };
  }

  @Post(":versionId/restore")
  @HttpCode(200)
  @RequirePermissions("assistant:write")
  async restore(
    @Param("assistantId") assistantId: string,
    @Param("versionId") versionId: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const assistant = await this.versions.restore(
      principal.orgId,
      assistantId,
      versionId,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(assistant.revision));
    return assistant.entity;
  }
}
