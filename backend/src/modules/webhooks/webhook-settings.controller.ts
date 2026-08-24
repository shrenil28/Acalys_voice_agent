import { Body, Controller, Get, Header, HttpCode, Patch, Post, Query, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ListWebhookDeliveriesQuerySchema, UpdateWebhookSettingsSchema } from "./webhook-settings.schemas.js";
import { WebhookSettingsService } from "./webhook-settings.service.js";

@ApiTags("Organization Webhook Settings")
@Controller("dashboard/v1/organization/webhook-settings")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class WebhookSettingsController {
  constructor(private readonly settings: WebhookSettingsService) {}

  @Get()
  @RequirePermissions("org:read")
  get(@CurrentPrincipal() principal: Principal) {
    return this.settings.getSettings(principal.orgId);
  }

  @Patch()
  @RequirePermissions("org:write")
  update(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(UpdateWebhookSettingsSchema, body);
    return this.settings.updateDefaultServerUrl(principal.orgId, principal.userId, input.defaultServerUrl, requestId);
  }

  @Post("rotate-secret")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequirePermissions("org:write")
  async rotateSecret(@CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.settings.rotateSigningSecret(principal.orgId, principal.userId, requestId);
  }
}

@ApiTags("Organization Webhook Settings")
@Controller("dashboard/v1/organization/webhook-deliveries")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class WebhookDeliveryController {
  constructor(private readonly settings: WebhookSettingsService) {}

  @Get()
  @RequirePermissions("org:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const parsed = parseWith(ListWebhookDeliveriesQuerySchema, query);
    const result = await this.settings.listDeliveries(principal.orgId, parsed);
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.nextCursor ? "true" : "false");
    reply.header("x-total-count", String(result.totalCount));
    return result.items;
  }
}
