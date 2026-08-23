import { Controller, Get, Inject, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { DashboardCallSelectedFilterOptionsQuerySchema } from "./call-filter-option-hydration.schemas.js";
import { CallFilterOptionHydrationService } from "./call-filter-option-hydration.service.js";

@ApiTags("Dashboard Calls")
@Controller("dashboard/v1/logs/calls/filter-options")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardCallFilterOptionHydrationController {
  constructor(
    @Inject(CallFilterOptionHydrationService)
    private readonly hydration: CallFilterOptionHydrationService,
  ) {}

  @Get("selected")
  @RequirePermissions("call:read")
  hydrateSelected(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.hydration.hydrate(
      principal.orgId,
      parseWith(DashboardCallSelectedFilterOptionsQuerySchema, query),
    );
  }
}
