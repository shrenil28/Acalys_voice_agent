import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import {
  CreateTelephonyProviderAccountSchema,
  RotateTelephonyProviderAccountSchema,
} from "./telephony-provider-account.schemas.js";
import { TelephonyProviderAccountService } from "./telephony-provider-account.service.js";

@ApiTags("Telephony Provider Accounts")
@Controller("dashboard/v1/telephony/provider-accounts")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class TelephonyProviderAccountController {
  constructor(private readonly accounts: TelephonyProviderAccountService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:read")
  list(@CurrentPrincipal() principal: Principal) {
    return this.accounts.list(principal.orgId);
  }

  /** Declared before `:id` so "health" is never read as an account id. */
  @Get("health")
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:read")
  async health(@CurrentPrincipal() principal: Principal) {
    return { items: await this.accounts.health(principal.orgId) };
  }

  @Get(":id")
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:read")
  get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.accounts.get(principal.orgId, id);
  }

  @Post()
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:write")
  async create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.accounts.create(
      principal.orgId,
      parseWith(CreateTelephonyProviderAccountSchema, body),
      principal.userId,
      requestId,
    );
    reply.header("location", `/dashboard/v1/telephony/provider-accounts/${result.id}`);
    return result;
  }

  @Post(":id/rotate")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:write")
  rotate(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.accounts.rotate(
      principal.orgId,
      id,
      parseWith(RotateTelephonyProviderAccountSchema, body),
      principal.userId,
      requestId,
    );
  }

  @Post(":id/verify")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @RequirePermissions("phone_number:write")
  verify(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.accounts.verify(principal.orgId, id, principal.userId, requestId);
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("phone_number:write")
  remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.accounts.remove(principal.orgId, id, principal.userId, requestId);
  }
}
