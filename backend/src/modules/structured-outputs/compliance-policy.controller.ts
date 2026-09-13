import { Body, Controller, Get, Patch, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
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
import { CompliancePolicyService, UpdateComplianceModeSchema } from "./compliance-policy.service.js";

/**
 * The organization's storage policy.
 *
 * Dashboard-only and `org:write`, deliberately: this is the switch that decides whether
 * extracted call content is retained at all, so it is an organization-administration action
 * rather than something an integration flips as part of configuring an output.
 */
@ApiTags("Organization Compliance")
@Controller("dashboard/v1/organization/compliance")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class CompliancePolicyController {
  constructor(private readonly compliance: CompliancePolicyService) {}

  @Get()
  @RequirePermissions("org:read")
  get(@CurrentPrincipal() principal: Principal) {
    return this.compliance.get(principal.orgId);
  }

  @Patch()
  @RequirePermissions("org:write")
  update(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.compliance.update(
      principal.orgId,
      parseWith(UpdateComplianceModeSchema, body),
      principal,
      requestId,
    );
  }
}
