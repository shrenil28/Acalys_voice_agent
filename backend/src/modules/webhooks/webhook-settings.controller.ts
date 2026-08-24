import { Body, Controller, Get, Header, Headers, HttpCode, Param, Patch, Post, Query, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import {
  CreateWebhookReplaySchema,
  ListWebhookDeliveriesQuerySchema,
  ListWebhookReplaysQuerySchema,
  UpdateWebhookSettingsSchema,
} from "./webhook-settings.schemas.js";
import { WebhookReplayService } from "./webhook-replay.service.js";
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
    return this.settings.updateSettings(principal.orgId, principal.userId, input, requestId);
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

/**
 * Replay is modelled as a resource on the event, not a mutation of a delivery, because a
 * replay is a new delivery execution of the same immutable event. The canonical target is
 * `outboxEventId`; a `sourceDeliveryId` may be supplied instead and resolves to the event
 * it belongs to, which is what the delivery-log UI sends.
 *
 * Gated on `org:write`, the same permission that already governs the webhook destination
 * and signing-secret rotation -- replay sends organization data to a configured endpoint,
 * so it belongs to that integration-write boundary rather than a read role.
 */
@ApiTags("Organization Webhook Settings")
@Controller("dashboard/v1/organization/webhook-replays")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class WebhookReplayController {
  constructor(private readonly replays: WebhookReplayService) {}

  @Post()
  // 202: the replay is durably accepted here and executed by the publisher. Returning 200
  // would falsely imply the webhook has already been delivered.
  @HttpCode(202)
  @RequirePermissions("org:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(CreateWebhookReplaySchema, body);
    return this.replays.requestReplay(principal.orgId, principal.userId, input, { idempotencyKey, requestId });
  }

  @Get()
  @RequirePermissions("org:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const parsed = parseWith(ListWebhookReplaysQuerySchema, query);
    const result = await this.replays.listReplays(principal.orgId, parsed);
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.hasMore ? "true" : "false");
    return result.items;
  }

  @Get(":replayId")
  @RequirePermissions("org:read")
  async get(@Param("replayId") replayId: string, @CurrentPrincipal() principal: Principal) {
    return this.replays.getReplay(principal.orgId, replayId);
  }
}
