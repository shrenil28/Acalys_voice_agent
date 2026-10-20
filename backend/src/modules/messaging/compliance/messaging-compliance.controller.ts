import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { ApiError } from "../../../common/errors/api-error.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../../common/security/permission.guard.js";
import { parseWith } from "../../../common/validation/zod.js";
import { SessionAuthGuard } from "../../auth/session-auth.guard.js";
import { validateIdempotencyKey } from "../../idempotency/idempotency.js";
import { MessagingComplianceService } from "./messaging-compliance.service.js";
import {
  ConsentHistoryQuerySchema, ConsentStateQuerySchema, CreateRegistrationSchema, EndpointListQuerySchema, LinkRegistrationSchema,
  RecipientParamSchema, RecordConsentEventSchema, RegistrationListQuerySchema, RegistrationTransitionSchema,
} from "./messaging-compliance.schemas.js";
import { MessagingConsentService, presentConsentState } from "./messaging-consent.service.js";
import type { ConsentPurpose, MessagingPurpose } from "./messaging-purpose.js";
import type { RegistrationStatus, RegistrationType } from "./registration-domain.js";
import { MessagingRegistrationService } from "./messaging-registration.service.js";

function principalActor(principal: Principal, requestId: string) {
  return { kind: "principal" as const, authType: principal.authType, actorId: principal.actorId, requestId };
}

/**
 * Consent, registrations and sender readiness (SMS phase 2). Reading is `phone_number:read`;
 * recording consent facts and registrations is `phone_number:write` (owners and admins), the same
 * authority that sends texts. Nothing here can claim a regulator's decision: a customer records
 * registrations made elsewhere and may submit, reopen or cancel them, and Acalys says what it
 * verified. Nothing here submits anything to a provider or regulator.
 */
@ApiTags("Messaging compliance")
@Controller("dashboard/v1/messaging")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class MessagingComplianceController {
  constructor(
    private readonly compliance: MessagingComplianceService,
    private readonly consent: MessagingConsentService,
    private readonly registrations: MessagingRegistrationService,
  ) {}

  @Get("recipients/:recipient/consent")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  async consentState(@Param("recipient") recipient: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const to = parseWith(RecipientParamSchema, recipient);
    const { purpose } = parseWith(ConsentStateQuerySchema, query);
    const state = await this.consent.currentState(principal.orgId, to, purpose as MessagingPurpose);
    return presentConsentState(to, purpose as MessagingPurpose, state);
  }

  @Get("recipients/:recipient/consent/events")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  consentHistory(@Param("recipient") recipient: string, @Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.consent.history(principal.orgId, parseWith(RecipientParamSchema, recipient), parseWith(ConsentHistoryQuerySchema, query));
  }

  @Post("recipients/:recipient/consent/events")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  recordConsent(
    @Param("recipient") recipient: string,
    @Body() body: unknown,
    @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    let idempotencyKey: string | null = null;
    if (key !== undefined) {
      try {
        idempotencyKey = validateIdempotencyKey(key);
      } catch {
        throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must contain between 1 and 255 characters.");
      }
    }
    const input = parseWith(RecordConsentEventSchema, body);
    return this.consent.recordFromOrganization(principal.orgId, parseWith(RecipientParamSchema, recipient), {
      ...input,
      event: input.event,
      purpose: input.purpose as ConsentPurpose | null,
      source: input.source as Parameters<MessagingConsentService["recordFromOrganization"]>[2]["source"],
    }, { principal, requestId, idempotencyKey });
  }

  @Get("registrations")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  listRegistrations(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const parsed = parseWith(RegistrationListQuerySchema, query);
    return this.registrations.list(principal.orgId, {
      ...parsed, type: parsed.type as RegistrationType | undefined, status: parsed.status as RegistrationStatus | undefined,
    });
  }

  @Post("registrations")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  createRegistration(@Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(CreateRegistrationSchema, body);
    return this.registrations.create(principal.orgId, { ...input, type: input.type as RegistrationType }, principalActor(principal, requestId));
  }

  @Get("registrations/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  getRegistration(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.registrations.get(principal.orgId, id);
  }

  @Post("registrations/:id/transitions")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  transitionRegistration(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const input = parseWith(RegistrationTransitionSchema, body);
    // Always the customer's authority here: an operator's or provider's never comes through this API.
    return this.registrations.transition(principal.orgId, id, { ...input, to: input.to as RegistrationStatus }, "customer", principalActor(principal, requestId));
  }

  @Get("endpoints")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  listEndpoints(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.compliance.listEndpoints(principal.orgId, parseWith(EndpointListQuerySchema, query));
  }

  @Get("endpoints/:id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  getEndpoint(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.compliance.getEndpoint(principal.orgId, id);
  }

  @Post("endpoints/:id/registrations")
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  linkRegistration(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    const { registrationId } = parseWith(LinkRegistrationSchema, body);
    return this.registrations.linkEndpoint(principal.orgId, id, registrationId, principalActor(principal, requestId));
  }

  @Delete("endpoints/:id/registrations/:registrationId")
  @HttpCode(204)
  @RequirePermissions("phone_number:write")
  async unlinkRegistration(
    @Param("id") id: string,
    @Param("registrationId") registrationId: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.registrations.unlinkEndpoint(principal.orgId, id, registrationId, principalActor(principal, requestId));
  }
}
