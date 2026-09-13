import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ModelCatalogQuerySchema } from "./model-catalog.schemas.js";
import { ModelCatalogService } from "./model-catalog.service.js";

@ApiTags("Provider Catalogue")
@Controller("dashboard/v1/catalog/models")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class ModelCatalogController {
  constructor(private readonly catalog: ModelCatalogService) {}

  @Get()
  @RequirePermissions("catalog:read")
  list(@Query() query: unknown, @CurrentPrincipal() _principal: Principal) {
    return this.catalog.list(parseWith(ModelCatalogQuerySchema, query));
  }
}
