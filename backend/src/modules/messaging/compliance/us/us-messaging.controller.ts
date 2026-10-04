import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { ApiError } from "../../../../common/errors/api-error.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../../../common/security/permission.guard.js";
import { parseWith } from "../../../../common/validation/zod.js";
import { env } from "../../../../config/env.js";
import { SessionAuthGuard } from "../../../auth/session-auth.guard.js";
import { validateIdempotencyKey } from "../../../idempotency/idempotency.js";
import { MessagingComplianceProviderRegistry } from "../compliance-provider-registry.js";
import { MessagingComplianceService } from "../messaging-compliance.service.js";
import { US_POLICY_ID, US_POLICY_VERSION } from "../policies/us-messaging-policy.js";
import { US_MESSAGING_POLICY_SOURCES } from "../policies/us-policy-sources.js";
import {
  CampaignDraftPatchSchema, CampaignDraftSchema, SenderSchema, SubmitCampaignSchema, SubmitTollFreeSchema, TOLL_FREE_ENUMS,
  TollFreeDraftPatchSchema, TollFreeDraftSchema,
} from "./us-messaging.schemas.js";
import { UsMessagingOnboardingService, type UsActor } from "./us-onboarding.service.js";
import { UsMessagingReconciliationService } from "./us-reconciliation.service.js";

function actorOf(principal: Principal, requestId: string): UsActor {
  return { authType: principal.authType, actorId: principal.actorId, requestId };
}

/** Every provider-changing action needs an Idempotency-Key: a retry must never submit or attach twice. */
function requiredKey(key: string | undefined): string {
  if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key: this action changes your provider account.");
  try {
    return validateIdempotencyKey(key);
  } catch {
    throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must contain between 1 and 255 characters.");
  }
}

/**
 * US messaging registration (SMS phase 3A): business profiles and brands discovered from the
 * business's provider account, A2P campaigns and toll-free verifications drafted here and submitted
 * only on request, senders attached to campaigns, and readiness. Reading is `phone_number:read`;
 * anything that writes -- locally or on the provider -- is `phone_number:write` (owners and admins).
 * Acalys concepts, never the provider's REST paths.
 */
@ApiTags("Messaging compliance")
@Controller("dashboard/v1/messaging/us")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class UsMessagingController {
  constructor(
    private readonly onboarding: UsMessagingOnboardingService,
    private readonly reconciliation: UsMessagingReconciliationService,
    private readonly compliance: MessagingComplianceService,
    private readonly providers: MessagingComplianceProviderRegistry,
  ) {}

  /** What the US policy requires, the sources it rests on, and what Acalys can do with each provider. */
  @Get("requirements")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  requirements() {
    return {
      policy: { id: US_POLICY_ID, version: US_POLICY_VERSION, enforcement: "enforced" },
      routes: {
        "10dlc": ["us_a2p_brand", "us_a2p_campaign", "endpoint_assignment"],
        toll_free: ["us_toll_free"],
        short_code: "not_supported",
      },
      // Senders that existed before enforcement may send until this date; null: until an operator sets one.
      existingSenderGraceUntil: env().SMS_US_REGISTRATION_GRACE_UNTIL?.toISOString() ?? null,
      accountModel: {
        model: "customer_owned_provider_account",
        // The ISV API path needs the platform's primary business profile to be assignable from the
        // customer's account, which an independent account is not; brands are registered in the
        // provider's console and discovered here.
        isvBrandRegistration: "unavailable_independent_accounts",
      },
      // What Acalys can do with each provider that has a compliance integration.
      providerCapabilities: Object.fromEntries(this.providers.list().map((provider) => [provider.provider, provider.capabilities])),
      enumerations: TOLL_FREE_ENUMS,
      sources: US_MESSAGING_POLICY_SOURCES.map((source) => ({
        id: source.id, authority: source.authority, title: source.title, sourceUrl: source.sourceUrl, status: source.status,
        publishedAt: source.publishedAt?.toISOString() ?? null, effectiveFrom: source.effectiveFrom?.toISOString() ?? null,
        requirementIds: source.requirementIds,
      })),
    };
  }

  @Post("accounts/:providerAccountId/sync")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  sync(@Param("providerAccountId") accountId: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.onboarding.syncAccount(principal.orgId, accountId, actorOf(principal, requestId));
  }

  @Get("business-profiles")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  businessProfiles(@CurrentPrincipal() principal: Principal) {
    return this.onboarding.listBusinessProfiles(principal.orgId);
  }

  @Get("brands")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  brands(@CurrentPrincipal() principal: Principal) {
    return this.onboarding.listBrands(principal.orgId);
  }

  @Get("brands/:id/use-cases")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  useCases(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.onboarding.listUseCases(principal.orgId, id);
  }

  @Get("campaigns")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  campaigns(@CurrentPrincipal() principal: Principal) {
    return this.onboarding.listCampaigns(principal.orgId);
  }

  @Post("campaigns")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createCampaign(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.onboarding.createCampaignDraft(principal.orgId, parseWith(CampaignDraftSchema, body), actorOf(principal, requestId));
  }

  @Get("campaigns/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  campaign(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.onboarding.getCampaign(principal.orgId, id);
  }

  @Patch("campaigns/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateCampaign(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.onboarding.updateCampaignDraft(principal.orgId, id, parseWith(CampaignDraftPatchSchema, body), actorOf(principal, requestId));
  }

  @Post("campaigns/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitCampaign(
    @Param("id") id: string, @Body() body: unknown, @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
  ) {
    const { acknowledgeFees } = parseWith(SubmitCampaignSchema, body);
    return this.onboarding.submitCampaign(principal.orgId, id, { idempotencyKey: requiredKey(key), acknowledgeFees }, actorOf(principal, requestId));
  }

  @Post("campaigns/:id/senders")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  attachSender(
    @Param("id") id: string, @Body() body: unknown, @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
  ) {
    const { endpointId } = parseWith(SenderSchema, body);
    return this.onboarding.attachSender(principal.orgId, id, { endpointId, idempotencyKey: requiredKey(key) }, actorOf(principal, requestId));
  }

  @Delete("campaigns/:id/senders/:endpointId")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  detachSender(
    @Param("id") id: string, @Param("endpointId") endpointId: string, @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
  ) {
    return this.onboarding.detachSender(principal.orgId, id, { endpointId, idempotencyKey: requiredKey(key) }, actorOf(principal, requestId));
  }

  @Get("toll-free-verifications")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  tollFreeVerifications(@CurrentPrincipal() principal: Principal) {
    return this.onboarding.listTollFree(principal.orgId);
  }

  @Post("toll-free-verifications")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createTollFree(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.onboarding.createTollFreeDraft(principal.orgId, parseWith(TollFreeDraftSchema, body), actorOf(principal, requestId));
  }

  @Get("toll-free-verifications/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  tollFree(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.onboarding.getTollFree(principal.orgId, id);
  }

  @Patch("toll-free-verifications/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateTollFree(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.onboarding.updateTollFreeDraft(principal.orgId, id, parseWith(TollFreeDraftPatchSchema, body), actorOf(principal, requestId));
  }

  @Post("toll-free-verifications/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitTollFree(
    @Param("id") id: string, @Body() body: unknown, @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
  ) {
    parseWith(SubmitTollFreeSchema, body ?? {});
    return this.onboarding.submitTollFree(principal.orgId, id, { idempotencyKey: requiredKey(key) }, actorOf(principal, requestId));
  }

  /** Read one registration's state from the provider now (at most once a minute per registration). */
  @Post("registrations/:id/reconcile")
  @HttpCode(204)
  @RequirePermissions("phone_number:write")
  async reconcile(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    await this.reconciliation.reconcileNow(principal.orgId, id);
  }

  /** Every US sender of the organization, with what it still needs. Read-only; changes nothing anywhere. */
  @Get("endpoint-report")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  async endpointReport(@CurrentPrincipal() principal: Principal) {
    const { items } = await this.compliance.listEndpoints(principal.orgId, {});
    return {
      items: items.filter((endpoint) => endpoint.messagingCompliance.jurisdiction === "US" && endpoint.active).map((endpoint) => ({
        endpointId: endpoint.id, address: endpoint.address, provider: endpoint.provider, senderClass: endpoint.senderClass,
        status: endpoint.messagingCompliance.status, grace: endpoint.messagingCompliance.grace,
        route: endpoint.messagingCompliance.route, requirements: endpoint.messagingCompliance.requirements,
      })),
    };
  }
}
