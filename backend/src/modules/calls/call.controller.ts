import { Body, Controller, Get, Headers, Param, Post, Query, Res, UseGuards, Inject } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { CurrentPrincipal, CurrentRequestId, RequirePermissions, type Principal } from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { ApiKeyAuthGuard } from "../api-keys/api-key-auth.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import {
  CreateCallSchema,
  CallIdSchema,
  DashboardCallFilterOptionsQuerySchema,
  DashboardCallListQuerySchema,
  PublicCallListQuerySchema,
} from "./call.schemas.js";
import { CallQueryService } from "./call-query.service.js";
import { CallService } from "./call.service.js";
import { WebRuntimeAdmissionService } from "../runtime/web-runtime-admission.service.js";

@ApiTags("Calls")
@Controller("call")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicCallController {
  constructor(
    @Inject(CallService) private readonly calls: CallService,
    @Inject(CallQueryService) private readonly queryService: CallQueryService,
    @Inject(WebRuntimeAdmissionService) private readonly webRuntime: WebRuntimeAdmissionService,
  ) {}

  @Get()
  @RequirePermissions("call:read")
  list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.queryService.listPublic(principal.orgId, parseWith(PublicCallListQuerySchema, query), principal);
  }

  @Post()
  @RequirePermissions("call:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.calls.create(
      principal.orgId,
      parseWith(CreateCallSchema, body),
      { principal, requestId },
      idempotencyKey,
      "POST /call",
    );
    if (!Array.isArray(result)) reply.header("location", `/call/${result.id}`);
    return result;
  }

  @Get(":id")
  @RequirePermissions("call:read")
  get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.calls.get(principal.orgId, id, principal);
  }

  @Post(":id/web-session")
  @RequirePermissions("call:write")
  createWebSession(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.webRuntime.admit(principal.orgId, parseWith(CallIdSchema, id), principal, requestId);
  }
}

@ApiTags("Dashboard Calls")
@Controller("dashboard/v1/calls")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardCallController {
  constructor(
    @Inject(CallService) private readonly calls: CallService,
    @Inject(CallQueryService) private readonly queryService: CallQueryService,
    @Inject(WebRuntimeAdmissionService) private readonly webRuntime: WebRuntimeAdmissionService,
  ) {}

  @Get()
  @RequirePermissions("call:read")
  async list(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.queryService.listDashboard(principal.orgId, parseWith(DashboardCallListQuerySchema, query));
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.nextCursor ? "true" : "false");
    reply.header("x-total-count", String(result.totalCount));
    return result.items;
  }

  @Post()
  @RequirePermissions("call:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.calls.create(
      principal.orgId,
      parseWith(CreateCallSchema, body),
      { principal, requestId },
      idempotencyKey,
      "POST /dashboard/v1/calls",
    );
    if (!Array.isArray(result)) reply.header("location", `/dashboard/v1/calls/${result.id}`);
    return result;
  }

  @Get(":id")
  @RequirePermissions("call:read")
  get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    return this.queryService.getDashboard(principal.orgId, id);
  }

  @Post(":id/web-session")
  @RequirePermissions("call:write")
  createWebSession(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    return this.webRuntime.admit(principal.orgId, parseWith(CallIdSchema, id), principal, requestId);
  }
}

@ApiTags("Dashboard Call Logs")
@Controller("dashboard/v1/logs/calls")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardCallLogsController {
  constructor(@Inject(CallQueryService) private readonly queryService: CallQueryService) {}

  @Get("filter-options")
  @RequirePermissions("call:read")
  async filterOptions(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.queryService.filterOptions(
      principal.orgId,
      parseWith(DashboardCallFilterOptionsQuerySchema, query),
    );
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.nextCursor ? "true" : "false");
    return result.items;
  }
}
