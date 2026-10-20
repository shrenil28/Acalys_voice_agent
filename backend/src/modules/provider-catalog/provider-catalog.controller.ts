import { Controller, Get, Header, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ProviderCatalogQuerySchema } from "./provider-catalog.schemas.js";
import { ProviderCatalogService } from "./provider-catalog.service.js";

@ApiTags("Provider Catalogue")
@Controller("dashboard/v1/catalog/providers")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class ProviderCatalogController {
  constructor(private readonly catalog: ProviderCatalogService) {}

  @Get()
  @RequirePermissions("catalog:read")
  @Header("Cache-Control", "private, no-store")
  list(@Query() query: unknown, @CurrentPrincipal() _principal: Principal) {
    const input = parseWith(ProviderCatalogQuerySchema, query);
    return this.catalog.list(input.kind);
  }
}
