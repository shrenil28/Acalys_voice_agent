import { Controller, Get, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { RequirePermissions } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { RUNTIME_VARIABLE_CATALOG } from "./runtime-variable-catalog.js";

@ApiTags("Runtime Variables")
@Controller("dashboard/v1/variables/catalog")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class RuntimeVariableCatalogController {
  @Get()
  @RequirePermissions("assistant:read")
  list() { return RUNTIME_VARIABLE_CATALOG; }
}
