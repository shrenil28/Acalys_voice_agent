import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Param, Patch, Post, Query, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { ApiError } from "../../common/errors/api-error.js";
import { revisionEtag } from "../../common/http/etag.js";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ImportPhoneNumberSchema, PhoneNumberListSchema, UpdatePhoneNumberSchema } from "./phone-number.schemas.js";
import { PhoneNumberService } from "./phone-number.service.js";

export function requiredPhoneRevision(value: string | undefined): number {
  if (!value) throw new ApiError(428, "PRECONDITION_REQUIRED", "Load the phone number and send its ETag in If-Match.");
  const match = /^"([1-9][0-9]*)"$/.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new ApiError(400, "INVALID_IF_MATCH", "If-Match must contain one strong numeric revision ETag.");
  }
  return Number(match[1]);
}

@ApiTags("Phone Numbers")
@Controller("dashboard/v1/phone-numbers")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class PhoneNumberController {
  constructor(private readonly numbers: PhoneNumberService) {}

  @Get()
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.numbers.list(principal.orgId, parseWith(PhoneNumberListSchema, query));
  }

  @Get(":id")
  @RequirePermissions("phone_number:read")
  @Header("Cache-Control", "private, no-store")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.numbers.get(principal.orgId, id);
    reply.header("etag", revisionEtag(result.revision));
    return result;
  }

  @Post()
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  async register(@Body() body: unknown, @Headers("idempotency-key") key: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply) {
    if (!key) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Provide an Idempotency-Key for registration.");
    const result = await this.numbers.register(principal.orgId, parseWith(ImportPhoneNumberSchema, body), { principal, requestId }, key);
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/phone-numbers/${result.id}`);
    return result;
  }

  @Patch(":id")
  @RequirePermissions("phone_number:write")
  async update(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") etag: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.numbers.update(principal.orgId, id, parseWith(UpdatePhoneNumberSchema, body),
      requiredPhoneRevision(etag), { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    reply.header("cache-control", "private, no-store");
    return result;
  }

  /** Try a stuck release again; accepted only while the number is `release_blocked`. */
  @Post(":id/release-retry")
  @HttpCode(202)
  @RequirePermissions("phone_number:write")
  @Header("Cache-Control", "private, no-store")
  retryRelease(@Param("id") id: string, @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string) {
    return this.numbers.retryRelease(principal.orgId, id, { principal, requestId });
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("phone_number:write")
  async remove(@Param("id") id: string, @Headers("if-match") etag: string | undefined,
    @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.numbers.remove(principal.orgId, id, requiredPhoneRevision(etag), { principal, requestId });
  }
}
