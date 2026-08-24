import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { CreateApiKeySchema, PatchApiKeySchema } from "./api-key.schemas.js";
import { ApiKeyService } from "./api-key.service.js";

@ApiTags("API Keys")
@Controller("dashboard/v1/api-keys")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class ApiKeyController {
  constructor(private readonly apiKeys: ApiKeyService) {}

  @Get()
  @RequirePermissions("api_key:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.apiKeys.list(principal.orgId);
  }

  @Post()
  @Header("Cache-Control", "no-store")
  @RequirePermissions("api_key:write")
  create(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(CreateApiKeySchema, body);
    return this.apiKeys.create(principal.orgId, principal.userId, input, requestId);
  }

  @Patch(":id")
  @RequirePermissions("api_key:write")
  patch(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.apiKeys.patch(principal.orgId, id, parseWith(PatchApiKeySchema, body), principal.userId, requestId);
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("api_key:write")
  async revoke(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.apiKeys.revoke(principal.orgId, id, principal.userId, requestId);
  }
}
