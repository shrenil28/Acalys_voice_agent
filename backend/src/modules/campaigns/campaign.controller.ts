import { Body, Controller, Delete, Get, Headers, Inject, Param, Patch, Post, Query, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { ApiKeyAuthGuard } from "../api-keys/api-key-auth.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { CampaignService } from "./campaign.service.js";
import {
  CampaignContactsQuerySchema,
  CampaignGetQuerySchema,
  CampaignIdSchema,
  CampaignListQuerySchema,
  CreateCampaignSchema,
  UpdateCampaignSchema,
} from "./campaign.schemas.js";

/**
 * The canonical public V2 Campaign surface.
 *
 * Every route here delegates to `CampaignService`, which the dashboard controller below also
 * calls. There is one Campaign implementation; these are two views of it.
 */
@ApiTags("Campaigns")
@Controller("v2/campaign")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicCampaignController {
  constructor(@Inject(CampaignService) private readonly campaigns: CampaignService) {}

  @Get()
  @RequirePermissions("campaign:read")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.list(principal.orgId, parseWith(CampaignListQuerySchema, query));
  }

  @Post()
  @RequirePermissions("campaign:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.campaigns.create(
      principal.orgId,
      parseWith(CreateCampaignSchema, body),
      { principal, requestId },
      idempotencyKey,
      "POST /v2/campaign",
    );
    reply.header("location", `/v2/campaign/${result.id}`);
    return result;
  }

  @Get(":id")
  @RequirePermissions("campaign:read")
  get(@Param("id") id: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const parsed = parseWith(CampaignGetQuerySchema, query);
    return this.campaigns.get(principal.orgId, parseWith(CampaignIdSchema, id), parsed);
  }

  @Get(":id/contacts")
  @RequirePermissions("campaign:read")
  contacts(@Param("id") id: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.listContacts(
      principal.orgId,
      parseWith(CampaignIdSchema, id),
      parseWith(CampaignContactsQuerySchema, query),
    );
  }

  /**
   * Status-only cancellation.
   *
   * The generated SDK still wires this route to a shared legacy DTO that advertises `name`,
   * the target ids, `phoneNumberId`, `dialPlan` and `schedulePlan` as editable. Current V2
   * lifecycle documentation says campaign configuration is immutable after creation and that
   * PATCH cancels, and that is what this implements.
   *
   * The schema is `.strict()`, so a caller who sends a configuration field is told it was
   * refused rather than receiving a 200 for an edit that never happened.
   */
  @Patch(":id")
  @RequirePermissions("campaign:write")
  update(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    // `ended` is the documented V1 alias for cancellation and is translated HERE, at the
    // compatibility edge. The domain has one cancellation verb and never learns about it.
    parseWith(UpdateCampaignSchema, body);
    return this.campaigns.cancel(principal.orgId, parseWith(CampaignIdSchema, id), { principal, requestId });
  }

  /** Soft archive. Nothing is deleted; see `CampaignService.archive`. */
  @Delete(":id")
  @RequirePermissions("campaign:write")
  remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.campaigns.archive(principal.orgId, parseWith(CampaignIdSchema, id), { principal, requestId });
  }
}

/**
 * The dashboard surface.
 *
 * Session-authenticated and origin-guarded rather than API-key authenticated, which is the
 * only difference that matters: the domain calls underneath are identical, so a behaviour
 * only reachable from one of the two surfaces cannot exist.
 */
@ApiTags("Dashboard Campaigns")
@Controller("dashboard/v1/campaigns")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardCampaignController {
  constructor(@Inject(CampaignService) private readonly campaigns: CampaignService) {}

  @Get()
  @RequirePermissions("campaign:read")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.list(principal.orgId, parseWith(CampaignListQuerySchema, query));
  }

  @Post()
  @RequirePermissions("campaign:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.campaigns.create(
      principal.orgId,
      parseWith(CreateCampaignSchema, body),
      { principal, requestId },
      idempotencyKey,
      "POST /dashboard/v1/campaigns",
    );
    reply.header("location", `/dashboard/v1/campaigns/${result.id}`);
    return result;
  }

  @Get(":id")
  @RequirePermissions("campaign:read")
  get(@Param("id") id: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.get(principal.orgId, parseWith(CampaignIdSchema, id), parseWith(CampaignGetQuerySchema, query));
  }

  @Get(":id/contacts")
  @RequirePermissions("campaign:read")
  contacts(@Param("id") id: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.listContacts(
      principal.orgId,
      parseWith(CampaignIdSchema, id),
      parseWith(CampaignContactsQuerySchema, query),
    );
  }

  @Post(":id/cancel")
  @RequirePermissions("campaign:write")
  cancel(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.campaigns.cancel(principal.orgId, parseWith(CampaignIdSchema, id), { principal, requestId });
  }

  @Post(":id/archive")
  @RequirePermissions("campaign:write")
  archive(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.campaigns.archive(principal.orgId, parseWith(CampaignIdSchema, id), { principal, requestId });
  }
}
