import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { z } from "zod";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../../../common/security/permission.guard.js";
import { parseWith } from "../../../../common/validation/zod.js";
import { SessionAuthGuard } from "../../../auth/session-auth.guard.js";
import { databaseAuthorityNow } from "../../../../common/db/authority-time.js";
import { Database } from "../../../../common/db/database.js";
import { SmsProviderRegistry } from "../../sms-provider-registry.js";
import { JurisdictionPolicyRegistry } from "../jurisdiction-policy.js";
import { MESSAGING_POLICY_REGISTRY } from "../messaging-compliance.engine.js";
import { INDIA_POLICY_ID } from "../policies/india-messaging-policy.js";
import { INDIA_MESSAGING_POLICY_SOURCES } from "../policies/india-policy-sources.js";
import {
  AllowedResourceSchema, ConsentTemplatePatchSchema, ConsentTemplateSchema, ContentTemplatePatchSchema, ContentTemplateSchema,
  HeaderDeliverySchema, HeaderPatchSchema, HeaderSchema, PrincipalEntityPatchSchema, PrincipalEntitySchema, RoutePatchSchema, RouteSchema,
  SubmitSchema, TelemarketerChainSchema, TemplatePreviewSchema, TemplateStructureSchema,
} from "./india-messaging.schemas.js";
import { IndiaMessagingService, type IndiaActor } from "./india-messaging.service.js";

function actorOf(principal: Principal, requestId: string): IndiaActor {
  return { authType: principal.authType, actorId: principal.actorId, requestId };
}

const TemplateListSchema = z.object({ headerId: z.string().trim().regex(/^inhd_[a-z0-9]{1,60}$/).optional() }).strict();

/**
 * India messaging setup (SMS phase 4A): the business's DLT records -- Principal Entities, Headers,
 * Content and Consent Templates, whitelisted resources, Telemarketer chains and routes -- and each
 * Header's readiness. Nothing here talks to a DLT platform or a provider, and no regulatory id is
 * generated: the business copies them from its DLT portal, and only Acalys records approval.
 * Reading is `phone_number:read`; writing is `phone_number:write` (owners and admins).
 */
@ApiTags("Messaging compliance")
@Controller("dashboard/v1/messaging/india")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class IndiaMessagingController {
  constructor(
    private readonly india: IndiaMessagingService,
    private readonly database: Database,
    private readonly providers: SmsProviderRegistry,
    @Inject(MESSAGING_POLICY_REGISTRY) private readonly policies: JurisdictionPolicyRegistry,
  ) {}

  /** What the India policy requires, the dated sources it rests on, and what is not offered yet. */
  @Get("requirements")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  async requirements() {
    // The version in effect by the database's clock: dated versions start on their own (SMS phase 4B).
    const policy = this.policies.resolve("IN", await databaseAuthorityNow(this.database.db));
    // Every provider with an implemented India DLT Header transport, as its capabilities state it.
    const deliveryProviders = this.providers.list().flatMap((adapter) => {
      const capabilities = adapter.getCapabilities({ provider: adapter.provider, country: "IN", senderClass: "dlt_header" });
      return capabilities.implemented ? [{
        provider: adapter.provider, outbound: capabilities.outbound, inbound: capabilities.inbound, twoWay: capabilities.twoWay,
        deliveryReceipts: capabilities.deliveryReceipts, certification: capabilities.certification,
      }] : [];
    });
    return {
      policy: { id: policy?.metadata.id ?? INDIA_POLICY_ID, version: policy?.metadata.version ?? null, enforcement: policy?.metadata.enforcement ?? "enforced" },
      route: { domestic: ["india_principal_entity", "india_header", "india_content_template", "india_telemarketer_chain", "india_route", "delivery_provider"] },
      // A Header on any other provider's account still stops at INDIA_DELIVERY_PROVIDER_REQUIRED.
      deliveryProviders,
      inbound: "not_supported",
      sources: INDIA_MESSAGING_POLICY_SOURCES.map((source) => ({
        id: source.id, authority: source.authority, title: source.title, sourceUrl: source.sourceUrl, status: source.status,
        applicability: source.applicability, publishedAt: source.publicationDate?.toISOString() ?? null,
        effectiveFrom: source.effectiveFrom?.toISOString() ?? null, gazetteDate: source.gazetteDate?.toISOString() ?? null, requirementIds: source.requirementIds,
      })),
    };
  }

  @Get("readiness")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  readiness(@CurrentPrincipal() principal: Principal) {
    return this.india.readiness(principal.orgId);
  }

  // Principal Entities ---------------------------------------------------------------------------

  @Get("principal-entities")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  principalEntities(@CurrentPrincipal() principal: Principal) {
    return this.india.listPrincipalEntities(principal.orgId);
  }

  @Post("principal-entities")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createPrincipalEntity(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createPrincipalEntity(principal.orgId, parseWith(PrincipalEntitySchema, body), actorOf(principal, requestId));
  }

  @Get("principal-entities/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  principalEntity(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.india.getPrincipalEntity(principal.orgId, id);
  }

  @Patch("principal-entities/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updatePrincipalEntity(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.updatePrincipalEntity(principal.orgId, id, parseWith(PrincipalEntityPatchSchema, body), actorOf(principal, requestId));
  }

  @Post("principal-entities/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitPrincipalEntity(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.submit(principal.orgId, "principal_entity", id, parseWith(SubmitSchema, body ?? {}), actorOf(principal, requestId));
  }

  @Get("principal-entities/:id/resources")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  resources(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.india.listResources(principal.orgId, id);
  }

  /** Declare a whitelisted URL, domain, OTT/APK link or callback number. Checked against only once Acalys verifies it. */
  @Post("principal-entities/:id/resources")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  addResource(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.addResource(principal.orgId, id, parseWith(AllowedResourceSchema, body), actorOf(principal, requestId));
  }

  @Delete("resources/:id")
  @HttpCode(204)
  @RequirePermissions("phone_number:write")
  async removeResource(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.india.removeResource(principal.orgId, id, actorOf(principal, requestId));
  }

  // Headers --------------------------------------------------------------------------------------

  @Get("headers")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  headers(@CurrentPrincipal() principal: Principal) {
    return this.india.listHeaders(principal.orgId);
  }

  @Post("headers")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createHeader(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createHeader(principal.orgId, parseWith(HeaderSchema, body), actorOf(principal, requestId));
  }

  @Get("headers/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  header(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.india.getHeader(principal.orgId, id);
  }

  @Patch("headers/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateHeader(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.updateHeader(principal.orgId, id, parseWith(HeaderPatchSchema, body), actorOf(principal, requestId));
  }

  @Post("headers/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitHeader(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.submit(principal.orgId, "header", id, parseWith(SubmitSchema, body ?? {}), actorOf(principal, requestId));
  }

  /** Make the Header a sender on one of the organization's provider accounts. Outbound only. */
  @Post("headers/:id/delivery")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  setDelivery(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.setHeaderDelivery(principal.orgId, id, parseWith(HeaderDeliverySchema, body), actorOf(principal, requestId));
  }

  // Consent Templates ----------------------------------------------------------------------------

  @Get("consent-templates")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  consentTemplates(@CurrentPrincipal() principal: Principal) {
    return this.india.listConsentTemplates(principal.orgId);
  }

  @Post("consent-templates")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createConsentTemplate(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createConsentTemplate(principal.orgId, parseWith(ConsentTemplateSchema, body), actorOf(principal, requestId));
  }

  @Patch("consent-templates/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateConsentTemplate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.updateConsentTemplate(principal.orgId, id, parseWith(ConsentTemplatePatchSchema, body), actorOf(principal, requestId));
  }

  @Post("consent-templates/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitConsentTemplate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.submit(principal.orgId, "consent_template", id, parseWith(SubmitSchema, body ?? {}), actorOf(principal, requestId));
  }

  // Content Templates ----------------------------------------------------------------------------

  /** Whether a structure can be registered under the rules in force, and how it measures. Writes nothing. */
  @Post("templates/validate")
  @HttpCode(200)
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  validateTemplate(@Body() body: unknown) {
    return this.india.validateStructure(parseWith(TemplateStructureSchema, body));
  }

  @Get("templates")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  templates(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.india.listTemplates(principal.orgId, parseWith(TemplateListSchema, query));
  }

  @Post("templates")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createTemplate(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createTemplate(principal.orgId, parseWith(ContentTemplateSchema, body), actorOf(principal, requestId));
  }

  @Get("templates/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  template(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.india.getTemplate(principal.orgId, id);
  }

  @Patch("templates/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateTemplate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.updateTemplate(principal.orgId, id, parseWith(ContentTemplatePatchSchema, body), actorOf(principal, requestId));
  }

  /** A new draft version, copied from this one: how a submitted template's content changes. */
  @Post("templates/:id/versions")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  newVersion(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.newTemplateVersion(principal.orgId, id, actorOf(principal, requestId));
  }

  /** Filed on the DLT portal: submitted, and the content frozen from now on. */
  @Post("templates/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitTemplate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.submit(principal.orgId, "template", id, parseWith(SubmitSchema, body ?? {}), actorOf(principal, requestId));
  }

  /** The template rendered with these values, exactly as a send would render it. Nothing is sent. */
  @Post("templates/:id/preview")
  @HttpCode(200)
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  previewTemplate(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return this.india.previewTemplate(principal.orgId, id, parseWith(TemplatePreviewSchema, body ?? {}).variables);
  }

  // Telemarketer chains and routes ---------------------------------------------------------------

  @Get("telemarketer-chains")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  chains(@CurrentPrincipal() principal: Principal) {
    return this.india.listChains(principal.orgId);
  }

  @Post("telemarketer-chains")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createChain(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createChain(principal.orgId, parseWith(TelemarketerChainSchema, body), actorOf(principal, requestId));
  }

  @Post("telemarketer-chains/:id/submit")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  submitChain(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.submit(principal.orgId, "chain", id, parseWith(SubmitSchema, body ?? {}), actorOf(principal, requestId));
  }

  @Get("routes")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  routes(@CurrentPrincipal() principal: Principal) {
    return this.india.listRoutes(principal.orgId);
  }

  @Post("routes")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createRoute(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.createRoute(principal.orgId, parseWith(RouteSchema, body), actorOf(principal, requestId));
  }

  @Patch("routes/:id")
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  updateRoute(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    return this.india.updateRoute(principal.orgId, id, parseWith(RoutePatchSchema, body), actorOf(principal, requestId));
  }
}
