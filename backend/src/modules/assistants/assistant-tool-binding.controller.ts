import { Body, Controller, Get, Headers, Param, Put, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ReplaceAssistantToolBindingsSchema } from "./assistant-tool-binding.schemas.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";

@ApiTags("Assistant Tool Bindings")
@Controller("dashboard/v1/assistants/:assistantId/tool-bindings")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class AssistantToolBindingController {
  constructor(private readonly bindings: AssistantToolBindingService) {}

  @Get()
  @RequirePermissions("assistant:read", "tool:read")
  async list(
    @Param("assistantId") assistantId: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.bindings.list(principal.orgId, assistantId, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.items;
  }

  @Put()
  @RequirePermissions("assistant:write", "tool:read")
  async replace(
    @Param("assistantId") assistantId: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(ReplaceAssistantToolBindingsSchema, body);
    const result = await this.bindings.replace(
      principal.orgId,
      assistantId,
      input.bindings,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.items;
  }
}
