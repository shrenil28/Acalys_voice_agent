import { Body, Controller, Headers, HttpCode, Post, Res, UseGuards } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { Errors } from "../../common/errors/api-error.js";
import { revisionEtag } from "../../common/http/etag.js";
import {
  CurrentPrincipal,
  CurrentRequestId,
  RequirePermissions,
  type Principal,
} from "../../common/http/request-context.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { parseWith } from "../../common/validation/zod.js";
import { ApiKeyAuthGuard } from "../api-keys/api-key-auth.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { VapiImportApplySchema, VapiImportPreviewSchema } from "./assistant-import.schemas.js";
import { AssistantImportService } from "./assistant-import.service.js";

/**
 * Importing a Vapi Assistant from the dashboard: preview the conversion, then apply it.
 *
 * Both routes write-scoped, preview included: it reads the organization's compliance mode and
 * exists only to lead to an apply.
 */
@ApiTags("Dashboard Assistants")
@Controller("dashboard/v1/assistants/import/vapi")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardAssistantImportController {
  constructor(private readonly imports: AssistantImportService) {}

  @Post("preview")
  @HttpCode(200)
  @RequirePermissions("assistant:write")
  async preview(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return this.imports.previewVapi(principal.orgId, parseWith(VapiImportPreviewSchema, body).source);
  }

  @Post()
  @RequirePermissions("assistant:write")
  async apply(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const applied = await this.imports.applyVapi(
      principal.orgId,
      parseWith(VapiImportApplySchema, body),
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /dashboard/v1/assistants/import/vapi" } : undefined,
    );
    reply.header("etag", revisionEtag(applied.revision));
    reply.header("location", `/dashboard/v1/assistants/${applied.assistantId}`);
    return applied;
  }
}

/** The same import on the public API, for scripted migrations. */
@ApiTags("Public Assistants")
@Controller("assistant/import/vapi")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicAssistantImportController {
  constructor(private readonly imports: AssistantImportService) {}

  @Post("preview")
  @HttpCode(200)
  @RequirePermissions("assistant:write")
  async preview(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    assertMayCreate(principal);
    return this.imports.previewVapi(principal.orgId, parseWith(VapiImportPreviewSchema, body).source);
  }

  @Post()
  @RequirePermissions("assistant:write")
  async apply(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertMayCreate(principal);
    const applied = await this.imports.applyVapi(
      principal.orgId,
      parseWith(VapiImportApplySchema, body),
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /assistant/import/vapi" } : undefined,
    );
    reply.header("etag", revisionEtag(applied.revision));
    reply.header("location", `/assistant/${applied.assistantId}`);
    return applied;
  }
}

/** A key restricted to named Assistants cannot create a new one, exactly as on Assistant create. */
function assertMayCreate(principal: Principal): void {
  if ((principal.allowedAssistants?.length ?? 0) > 0) {
    throw Errors.forbidden("Assistant-restricted API keys cannot import Assistants because the new resource is outside their allowlist.");
  }
}
