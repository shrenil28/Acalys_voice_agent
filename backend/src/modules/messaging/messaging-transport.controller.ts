import { Body, Controller, Get, Header, Param, Patch, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { MessagingTransportService } from "./messaging-transport.service.js";

const TransportPatchSchema = z.object({ enabled: z.boolean() }).strict();

/**
 * A sender's delivery transport (SMS phase 4B): diagnostics for its owner, and the switch. The
 * provider comes from the endpoint, never from a request; verification is an Acalys operator's
 * (`messaging-registration transport-verify`), never the customer's to claim.
 */
@ApiTags("Messaging compliance")
@Controller("dashboard/v1/messaging/endpoints/:id/transport")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class MessagingTransportController {
  constructor(private readonly transport: MessagingTransportService) {}

  @Get()
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  diagnostics(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.transport.diagnostics(principal.orgId, id);
  }

  @Patch()
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  setEnabled(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const { enabled } = parseWith(TransportPatchSchema, body);
    return this.transport.setEnabled(principal.orgId, id, enabled, { authType: principal.authType, actorId: principal.actorId, requestId });
  }
}
