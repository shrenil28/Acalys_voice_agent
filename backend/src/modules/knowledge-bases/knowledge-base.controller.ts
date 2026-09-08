import { Body, Controller, HttpCode, Header, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { KnowledgeBaseRetrievalService } from "./knowledge-base-retrieval.service.js";
import { QueryKnowledgeBaseSchema } from "./knowledge-base.schemas.js";

/**
 * Retrieval preview over a Knowledge Base.
 *
 * The Knowledge Base is the request's file set -- the same `fileIds` a Query Tool holds in
 * its configuration -- because that is what a Knowledge Base is in this product. There is
 * no Knowledge Base resource to address, so there is no `/knowledge-bases/{id}` here and no
 * CRUD: creating one means adding a Knowledge Base card to a Query Tool.
 *
 * This endpoint exists so the Tools editor can test a Knowledge Base before an Assistant
 * relies on it, and so ingestion can be verified end to end without a live Call.
 */
@ApiTags("Knowledge Bases")
@Controller("dashboard/v1/knowledge-base")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class KnowledgeBaseController {
  constructor(private readonly retrieval: KnowledgeBaseRetrievalService) {}

  /**
   * POST rather than GET despite being a read: the query text is customer content, and a
   * GET would put it in a URL, where it lands in access logs, proxy logs and browser
   * history. The file set is also too long to be a query string in practice.
   */
  @Post("query")
  @HttpCode(200)
  @RequirePermissions("file:read")
  @Header("Cache-Control", "private, no-store")
  query(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return this.retrieval.query(principal.orgId, parseWith(QueryKnowledgeBaseSchema, body));
  }
}
