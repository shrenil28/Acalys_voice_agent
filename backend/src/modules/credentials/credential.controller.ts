import { Body, Controller, Delete, Get, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { CreateCredentialSchema } from "./credential.schemas.js";
import { CredentialService } from "./credential.service.js";

@ApiTags("Credentials")
@Controller("dashboard/v1/credentials")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class CredentialController {
  constructor(private readonly credentials: CredentialService) {}

  @Get()
  @RequirePermissions("credential:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.credentials.list(principal.orgId);
  }

  @Post()
  @RequirePermissions("credential:write")
  create(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.credentials.create(
      principal.orgId,
      principal.userId,
      parseWith(CreateCredentialSchema, body),
      requestId,
    );
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("credential:write")
  async remove(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.credentials.remove(principal.orgId, id, principal.userId, requestId);
  }
}
