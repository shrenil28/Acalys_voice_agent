import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { Errors } from "../../common/errors/api-error.js";
import { CreateCredentialSchema, RotateCredentialSchema } from "./credential.schemas.js";
import { CREDENTIAL_CAPABILITIES, type CredentialCapability } from "./credential-policy.js";
import { CredentialService } from "./credential.service.js";

@ApiTags("Credentials")
@Controller("dashboard/v1/credentials")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class CredentialController {
  constructor(private readonly credentials: CredentialService) {}

  /**
   * List credentials, optionally only those able to satisfy a capability.
   *
   * The filter exists so a picker asks the server "what may authenticate this?" rather than
   * fetching everything and deciding in the browser. Frontend filtering would be advisory:
   * the server is what actually enforces the attachment.
   */
  @Get()
  @RequirePermissions("credential:read")
  list(@CurrentPrincipal() principal: Principal, @Query("capability") capability?: string) {
    if (capability === undefined) return this.credentials.list(principal.orgId);
    if (!(CREDENTIAL_CAPABILITIES as readonly string[]).includes(capability)) {
      // An unknown capability is rejected rather than ignored. Silently returning the full
      // list would hand a caller everything precisely when it asked to be restricted.
      throw Errors.validation({ capability: "Unknown credential capability." });
    }
    return this.credentials.listWithCapability(principal.orgId, capability as CredentialCapability);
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

  /**
   * Replace a credential's secret.
   *
   * `no-store` because the response describes a credential whose secret was just changed;
   * it carries no secret, but a cached copy of credential state is not useful and an
   * intermediary holding it is pure downside.
   */
  @Post(":id/rotate")
  // 200, not the POST default of 201: rotation creates no resource. A 201 would tell a
  // client a new credential exists, and there is no Location to point it at -- the whole
  // point of rotation is that the identity is unchanged.
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequirePermissions("credential:write")
  rotate(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.credentials.rotate(
      principal.orgId,
      id,
      parseWith(RotateCredentialSchema, body),
      principal.userId,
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
