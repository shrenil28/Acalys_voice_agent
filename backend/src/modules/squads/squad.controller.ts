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
  Put,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { Errors } from "../../common/errors/api-error.js";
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
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import { ApiKeyAuthGuard } from "../api-keys/api-key-auth.guard.js";
import {
  CreateSquadSchema,
  PatchSquadSchema,
  ReplaceSquadCompositionSchema,
  SquadListQuerySchema,
} from "./squad.schemas.js";
import { SquadService } from "./squad.service.js";
import {
  PublicCreateSquadSchema,
  PublicSquadListQuerySchema,
  PublicUpdateSquadSchema,
  toInternalSquad,
} from "./public-squad.schemas.js";
import { presentPublicSquad } from "./public-squad.presenter.js";
import type { SquadEntity } from "./squad.types.js";

function apiKeyCanAccessSquad(principal: Principal, squad: SquadEntity): boolean {
  if (principal.authType !== "apiKey" || !principal.allowedAssistants?.length) return true;
  const allowed = new Set(principal.allowedAssistants);
  return squad.members.every((member) => !member.assistantId || allowed.has(member.assistantId));
}

function assertApiKeySquadAccess(principal: Principal, squad: SquadEntity): void {
  if (!apiKeyCanAccessSquad(principal, squad)) {
    // A disallowed Squad is hidden exactly like a missing one; otherwise the allowlist becomes
    // a membership oracle for Assistants the key is not permitted to know about.
    throw Errors.notFound("squad");
  }
}

function assertApiKeySquadMemberIds(principal: Principal, assistantIds: readonly string[]): void {
  if (principal.authType !== "apiKey" || !principal.allowedAssistants?.length) return;
  const allowed = new Set(principal.allowedAssistants);
  if (assistantIds.some((assistantId) => !allowed.has(assistantId))) {
    throw Errors.notFound("squad");
  }
}

/**
 * Squads.
 *
 * The organization always comes from the authenticated principal and never from
 * the body or a path segment, so a caller cannot address another organization's
 * Squad by guessing an id -- the lookup simply will not match.
 */
@ApiTags("Dashboard Squads")
@Controller("dashboard/v1/squads")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardSquadController {
  constructor(private readonly squads: SquadService) {}

  @Get()
  @RequirePermissions("squad:read")
  async list(
    @Query() query: unknown,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.squads.list(principal.orgId, parseWith(SquadListQuerySchema, query));
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.nextCursor ? "true" : "false");
    reply.header("x-total-count", String(result.totalCount));
    return result.items;
  }

  @Post()
  @RequirePermissions("squad:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateSquadSchema, body);
    const result = await this.squads.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey
        ? { key: idempotencyKey, route: "POST /dashboard/v1/squads", request: input }
        : undefined,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/squads/${result.entity.id}`);
    return result.entity;
  }

  @Get(":id")
  @RequirePermissions("squad:read")
  async get(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.squads.get(principal.orgId, id);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Patch(":id")
  @RequirePermissions("squad:write")
  async patch(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.squads.patch(
      principal.orgId,
      id,
      parseWith(PatchSquadSchema, body),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  /**
   * The canvas save.
   *
   * PUT rather than PATCH because the editor genuinely holds the whole graph and
   * replaces it: a member absent from the body is a member the user deleted, and
   * PATCH semantics would make that indistinguishable from one they did not
   * mention.
   */
  @Put(":id/composition")
  @RequirePermissions("squad:write")
  async replaceComposition(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.squads.replaceComposition(
      principal.orgId,
      id,
      parseWith(ReplaceSquadCompositionSchema, body),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("squad:write")
  async remove(
    @Param("id") id: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    await this.squads.delete(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
  }
}

@ApiTags("Public Squads")
@Controller("squad")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicSquadController {
  constructor(private readonly squads: SquadService) {}

  @Get()
  @RequirePermissions("squad:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal) {
    const items = await this.squads.listPublic(principal.orgId, parseWith(PublicSquadListQuerySchema, query));
    return items.filter((entity) => apiKeyCanAccessSquad(principal, entity))
      .map((entity) => presentPublicSquad(entity, principal.orgId));
  }

  @Post()
  @RequirePermissions("squad:write")
  async create(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(PublicCreateSquadSchema, body);
    assertApiKeySquadMemberIds(principal, input.members.map((member) => member.assistantId));
    const internal = parseWith(CreateSquadSchema, toInternalSquad(input));
    const result = await this.squads.create(
      principal.orgId,
      internal,
      { principal, requestId },
    );
    reply.header("location", `/squad/${result.entity.id}`);
    return presentPublicSquad(result.entity, principal.orgId);
  }

  @Get(":id")
  @RequirePermissions("squad:read")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal) {
    const result = await this.squads.get(principal.orgId, id);
    assertApiKeySquadAccess(principal, result.entity);
    return presentPublicSquad(result.entity, principal.orgId);
  }

  @Patch(":id")
  @RequirePermissions("squad:write")
  async update(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(PublicUpdateSquadSchema, body);
    assertApiKeySquadMemberIds(principal, input.members.map((member) => member.assistantId));
    const current = await this.squads.get(principal.orgId, id);
    assertApiKeySquadAccess(principal, current.entity);
    const result = await this.squads.replacePublic(
      principal.orgId,
      id,
      input,
      { principal, requestId },
    );
    return presentPublicSquad(result.entity, principal.orgId);
  }

  @Delete(":id")
  @RequirePermissions("squad:write")
  async remove(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const current = await this.squads.get(principal.orgId, id);
    assertApiKeySquadAccess(principal, current.entity);
    await this.squads.delete(principal.orgId, id, { principal, requestId });
    return presentPublicSquad(current.entity, principal.orgId);
  }
}
