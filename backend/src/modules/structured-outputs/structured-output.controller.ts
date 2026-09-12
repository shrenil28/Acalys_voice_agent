import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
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
import {
  CreateStructuredOutputSchema,
  StructuredOutputListQuerySchema,
  UpdateStructuredOutputSchema,
  schemaOverrideRequested,
} from "./structured-output.schemas.js";
import { StructuredOutputService } from "./structured-output.service.js";
import { StructuredOutputRunService } from "./structured-output-run.service.js";
import {
  StructuredOutputRunSchema,
  previewUnavailable,
  type StructuredOutputPreviewResponse,
  type StructuredOutputRerunResponse,
} from "./structured-output-run.schemas.js";
import { inlineToDefinition } from "./structured-output.schemas.js";

/**
 * The public Structured Output API.
 *
 * Route shapes, query parameters and response envelopes match the reference platform exactly,
 * so a client written against its SDK works unchanged. The dashboard controller below serves
 * the same domain service -- there is no second implementation of any rule, and the only
 * differences are ETags and the caller's own draft visibility.
 */

/**
 * `POST /structured-output/run`, for both API surfaces.
 *
 * Shared by the public and dashboard controllers so preview and rerun can never diverge
 * between them -- the dashboard's Test tab and a customer's integration must be running the
 * same extraction or the preview is worthless.
 */
async function runStructuredOutput(
  runs: StructuredOutputRunService,
  principal: Principal,
  body: unknown,
): Promise<StructuredOutputPreviewResponse | StructuredOutputRerunResponse> {
  const input = parseWith(StructuredOutputRunSchema, body);

  const definition = input.structuredOutputId
    ? await runs.currentDefinition(principal.orgId, input.structuredOutputId)
    : inlineToDefinition(input.structuredOutput!);
  const planKey = input.structuredOutputId ?? `inline:${definition.name}`;

  if (input.previewEnabled) {
    const callId = input.callIds[0]!;
    const outcome = await runs.previewOnce(principal.orgId, callId, definition);

    if (outcome.kind === "skipped") {
      return {
        skipped: {
          [planKey]: { name: definition.name, unmetCondition: outcome.unmetCondition },
        },
      };
    }
    if (outcome.kind === "failed") {
      /**
       * A failed preview is a 422 rather than a 200 with an error inside it.
       *
       * The customer is testing a definition; "this did not work, and here is the classified
       * reason" is the answer they came for, and burying it in a success response is how a UI
       * ends up rendering an empty result as if extraction had succeeded.
       */
      previewUnavailable("STRUCTURED_OUTPUT_PREVIEW_FAILED", outcome.failure.description, {
        failureCode: outcome.failure.code,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
      });
    }
    return { [planKey]: { name: definition.name, result: outcome.value ?? null } };
  }

  const scheduled = await runs.scheduleRerun({
    orgId: principal.orgId,
    callIds: input.callIds,
    definition,
    structuredOutputId: input.structuredOutputId ?? null,
  });
  return {
    message: `Re-running ${definition.name} against ${scheduled.scheduledRunCount} call${scheduled.scheduledRunCount === 1 ? "" : "s"}. Results appear on each call's artifact as they complete.`,
    rerunId: scheduled.rerunId,
    scheduledRunCount: scheduled.scheduledRunCount,
  };
}

@ApiTags("Structured Outputs")
@Controller("structured-output")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicStructuredOutputController {
  constructor(
    private readonly structuredOutputs: StructuredOutputService,
    private readonly runs: StructuredOutputRunService,
  ) {}

  @Get()
  @RequirePermissions("structured_output:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.structuredOutputs.list(
      principal.orgId,
      parseWith(StructuredOutputListQuerySchema, query ?? {}),
      principal,
    );
  }

  @Post()
  @HttpCode(201)
  @RequirePermissions("structured_output:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateStructuredOutputSchema, body);
    const result = await this.structuredOutputs.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /structured-output", request: input } : undefined,
    );
    reply.header("location", `/structured-output/${result.entity.id}`);
    return result.entity;
  }

  /**
   * Declared before the `:id` routes so "run" is never read as a structured output id.
   *
   * Requires BOTH scopes: it reads calls and it writes extraction results onto them.
   */
  @Post("run")
  @HttpCode(200)
  @RequirePermissions("structured_output:write", "call:read")
  async run(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return runStructuredOutput(this.runs, principal, body);
  }

  @Get(":id")
  @RequirePermissions("structured_output:read")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    const result = await this.structuredOutputs.get(principal.orgId, id, principal);
    return result.entity;
  }

  @Patch(":id")
  @RequirePermissions("structured_output:write")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @Query("schemaOverride") schemaOverride: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const result = await this.structuredOutputs.update(
      principal.orgId,
      id,
      parseWith(UpdateStructuredOutputSchema, body),
      { principal, requestId },
      // Only the exact string "true" enables a top-level schema type change. See the schema
      // module: a loose truthiness test would defeat the parameter's entire purpose.
      { schemaOverride: schemaOverrideRequested(schemaOverride) },
    );
    return result.entity;
  }

  @Delete(":id")
  @RequirePermissions("structured_output:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    // Returns the deleted resource, as the reference platform does -- not 204.
    return this.structuredOutputs.delete(principal.orgId, id, { principal, requestId });
  }
}

/**
 * The dashboard's Structured Output API.
 *
 * Same service, same rules. What it adds is the editor's two requirements: an ETag, so two
 * people editing one definition conflict rather than silently overwriting each other, and
 * draft-aware attachment so the UI can say "attached, pending publish" truthfully.
 */
@ApiTags("Dashboard Structured Outputs")
@Controller("dashboard/v1/structured-outputs")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardStructuredOutputController {
  constructor(
    private readonly structuredOutputs: StructuredOutputService,
    private readonly runs: StructuredOutputRunService,
  ) {}

  @Get()
  @RequirePermissions("structured_output:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    return this.structuredOutputs.listDashboard(
      principal.orgId,
      parseWith(StructuredOutputListQuerySchema, query ?? {}),
      principal,
    );
  }

  @Post()
  @HttpCode(201)
  @RequirePermissions("structured_output:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateStructuredOutputSchema, body);
    const result = await this.structuredOutputs.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey
        ? { key: idempotencyKey, route: "POST /dashboard/v1/structured-outputs", request: input }
        : undefined,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/structured-outputs/${result.entity.id}`);
    return this.structuredOutputs.getDashboard(principal.orgId, result.entity.id, principal);
  }

  /** The editor's Test tab, and batch reruns from the list. See the public route. */
  @Post("run")
  @HttpCode(200)
  @RequirePermissions("structured_output:write", "call:read")
  async run(@Body() body: unknown, @CurrentPrincipal() principal: Principal) {
    return runStructuredOutput(this.runs, principal, body);
  }

  @Get(":id")
  @RequirePermissions("structured_output:read")
  async get(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const entity = await this.structuredOutputs.getDashboard(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(entity.revision));
    return entity;
  }

  @Patch(":id")
  @RequirePermissions("structured_output:write")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @Query("schemaOverride") schemaOverride: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.structuredOutputs.update(
      principal.orgId,
      id,
      parseWith(UpdateStructuredOutputSchema, body),
      { principal, requestId },
      { schemaOverride: schemaOverrideRequested(schemaOverride), expectedRevision: parseIfMatch(ifMatch) },
    );
    reply.header("etag", revisionEtag(result.revision));
    return this.structuredOutputs.getDashboard(principal.orgId, id, principal);
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("structured_output:write")
  async remove(
    @Param("id") id: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.structuredOutputs.delete(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
  }
}
