import { Body, Controller, Get, Header, Param, Put, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { QueryToolKnowledgeBaseService } from "./query-tool-knowledge-base.service.js";

export const ReplaceQueryToolKnowledgeBasesSchema = z.object({
  knowledgeBaseIds: z.array(z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/)).max(50),
}).strict();

@ApiTags("Knowledge Bases")
@Controller("dashboard/v1/tools/:toolId/knowledge-bases")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class QueryToolKnowledgeBaseController {
  constructor(private readonly bindings: QueryToolKnowledgeBaseService) {}

  @Get()
  // Reading which Knowledge Bases a Tool consumes is a Tool read; it exposes no document
  // content, only names and index state.
  @RequirePermissions("tool:read")
  @Header("Cache-Control", "private, no-store")
  list(@Param("toolId") toolId: string, @CurrentPrincipal() principal: Principal) {
    return this.bindings.list(principal.orgId, toolId);
  }

  @Put()
  // Both scopes: this changes Tool configuration AND requires the caller to be entitled to
  // the Knowledge Bases they are pointing it at.
  @RequirePermissions("tool:write", "knowledge_base:read")
  @Header("Cache-Control", "private, no-store")
  replace(
    @Param("toolId") toolId: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(ReplaceQueryToolKnowledgeBasesSchema, body);
    return this.bindings.replace(principal.orgId, toolId, input.knowledgeBaseIds, { principal, requestId });
  }
}
