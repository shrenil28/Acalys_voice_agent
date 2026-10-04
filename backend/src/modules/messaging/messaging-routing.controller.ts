import { Controller, Get, Header, HttpCode, Param, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { MessagingProviderBindingService } from "./messaging-provider-binding.service.js";

/**
 * Where senders' inbound texts reach Acalys, for providers that route them through a binding Acalys
 * owns in the provider account (SMS phase 3B; a provider's messaging profile): the bindings' state, and
 * reading one sender's route back now. Read is `phone_number:read`; a read-back that may correct the
 * provider's configuration is `phone_number:write`.
 */
@ApiTags("Messaging compliance")
@Controller("dashboard/v1/messaging")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class MessagingRoutingController {
  constructor(private readonly bindings: MessagingProviderBindingService) {}

  @Get("provider-bindings")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  list(@CurrentPrincipal() principal: Principal) {
    return this.bindings.listForOrg(principal.orgId);
  }

  /** Assign the sender to its account's binding if it is not, and read it back. */
  @Post("endpoints/:id/inbound-route/reconcile")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  async reconcile(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return { outcome: await this.bindings.reconcileEndpointNow(principal.orgId, id) };
  }
}
