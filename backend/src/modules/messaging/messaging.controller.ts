import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { ApiError } from "../../common/errors/api-error.js";
import { CurrentPrincipal, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { validateIdempotencyKey } from "../idempotency/idempotency.js";
import type { MessagingPurpose } from "./compliance/messaging-purpose.js";
import { PreviewSmsSchema, SendSmsSchema, SmsListSchema, type SendSms } from "./messaging.schemas.js";
import { MessagingService, type SmsSendContent, type SmsSendFrom } from "./messaging.service.js";

/** A validated request as the service takes it: one sender, one kind of content. */
function sendInput(input: SendSms): SmsSendFrom & SmsSendContent & { to: string; purpose: MessagingPurpose | undefined } {
  const from: SmsSendFrom = input.endpointId !== undefined ? { endpointId: input.endpointId } : { phoneNumberId: input.phoneNumberId! };
  const content: SmsSendContent = input.template !== undefined
    ? { template: { id: input.template.id, variables: input.template.variables } }
    : { body: input.body! };
  return { ...from, ...content, to: input.to, purpose: input.purpose as MessagingPurpose | undefined };
}

/**
 * SMS from the dashboard API. Sending is held to `phone_number:write` (owners and admins): a
 * text goes out under the organization's number and costs money on its carrier account.
 */
@ApiTags("Messages")
@Controller("dashboard/v1/messages")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}

  @Post()
  @HttpCode(201)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  send(@Body() body: unknown, @Headers("idempotency-key") key: string | undefined, @CurrentPrincipal() principal: Principal) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key: a text cannot be unsent.");
    let validated: string;
    try {
      validated = validateIdempotencyKey(key);
    } catch {
      throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must contain between 1 and 255 characters.");
    }
    return this.messaging.send(principal.orgId, sendInput(parseWith(SendSmsSchema, body)), { source: "api" }, validated);
  }

  /**
   * The message as it would be sent -- rendered from its template, its encoding and segments, and
   * every check a send makes -- without sending it or recording anything. `sent` is always false.
   */
  @Post("preview")
  @HttpCode(200)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  preview(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return this.messaging.preview(principal.orgId, sendInput(parseWith(PreviewSmsSchema, body)));
  }

  @Get()
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.messaging.list(principal.orgId, parseWith(SmsListSchema, query));
  }

  @Get(":id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.messaging.get(principal.orgId, id);
  }
}
