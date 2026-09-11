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
import { parseDashboardCreateCampaign } from "./campaign-dashboard.schemas.js";
import {
  CampaignContactsQuerySchema,
  CampaignGetQuerySchema,
  CampaignIdSchema,
  CampaignListQuerySchema,
  CreateCampaignSchema,
  LegacyCampaignListQuerySchema,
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
    // The contract returns the full `Campaign` from create -- audience, `calls`, and the Call
    // counters -- not the `CampaignSummary` reads return. Presented by id after the commit, so
    // an idempotent replay returns the same campaign as it stands now, and the replay record
    // stays the small summary rather than a ten-thousand-contact body.
    return this.campaigns.getFull(principal.orgId, result.id);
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
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    // `ended` is the documented V1 alias for cancellation and is translated HERE, at the
    // compatibility edge. The domain has one cancellation verb and never learns about it.
    parseWith(UpdateCampaignSchema, body);
    const campaignId = parseWith(CampaignIdSchema, id);
    await this.campaigns.cancel(principal.orgId, campaignId, { principal, requestId });
    return this.campaigns.getFull(principal.orgId, campaignId);
  }

  /** Soft archive. Nothing is deleted; see `CampaignService.archive`. Returns the full shape. */
  @Delete(":id")
  @RequirePermissions("campaign:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const campaignId = parseWith(CampaignIdSchema, id);
    await this.campaigns.archive(principal.orgId, campaignId, { principal, requestId });
    return this.campaigns.getFull(principal.orgId, campaignId);
  }
}

/**
 * The legacy `/campaign` surface, which the current contract still publishes.
 *
 * A compatibility EDGE, not a second Campaign: every route translates onto the same
 * `CampaignService` the V2 controller calls, and presents the result in the legacy shape --
 * the full `Campaign` everywhere, including list and read, where V2 serves `CampaignSummary`.
 *
 * Canonical V2 lifecycle is not weakened to fit it. Legacy PATCH takes the same
 * `UpdateCampaignDto` V2 does and means the same thing: cancellation, with every configuration
 * field refused, because campaign configuration is locked at creation in both.
 */
@ApiTags("Campaigns")
@Controller("campaign")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class LegacyCampaignController {
  constructor(@Inject(CampaignService) private readonly campaigns: CampaignService) {}

  @Get()
  @RequirePermissions("campaign:read")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.listFull(principal.orgId, parseWith(LegacyCampaignListQuerySchema, query));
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
      // Its own idempotency namespace: a key reused across the two routes is two requests.
      "POST /campaign",
    );
    reply.header("location", `/campaign/${result.id}`);
    return this.campaigns.getFull(principal.orgId, result.id);
  }

  @Get(":id")
  @RequirePermissions("campaign:read")
  get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.campaigns.getFull(principal.orgId, parseWith(CampaignIdSchema, id));
  }

  @Patch(":id")
  @RequirePermissions("campaign:write")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    parseWith(UpdateCampaignSchema, body);
    const campaignId = parseWith(CampaignIdSchema, id);
    await this.campaigns.cancel(principal.orgId, campaignId, { principal, requestId });
    return this.campaigns.getFull(principal.orgId, campaignId);
  }

  @Delete(":id")
  @RequirePermissions("campaign:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const campaignId = parseWith(CampaignIdSchema, id);
    await this.campaigns.archive(principal.orgId, campaignId, { principal, requestId });
    return this.campaigns.getFull(principal.orgId, campaignId);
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
    const { input, duplicatedFromCampaignId } = parseDashboardCreateCampaign(body);
    const result = await this.campaigns.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey,
      "POST /dashboard/v1/campaigns",
      duplicatedFromCampaignId ? { lineageFromCampaignId: duplicatedFromCampaignId } : {},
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
      // The dashboard alone gets per-contact variables, because the wizard has to rebuild a
      // real audience when duplicating. The public route above deliberately does not pass
      // this, so the V2 contact shape stays exactly what it advertises.
      { includeVariables: true },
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
