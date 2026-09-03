import {
  Body,
  Controller,
  Put,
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
import { z } from "zod";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { parseIfMatch, revisionEtag } from "../../common/http/etag.js";
import {
  CurrentPrincipal,
  CurrentRequestId,
  RequirePermissions,
  type Principal,
} from "../../common/http/request-context.js";
import { PermissionGuard } from "../../common/security/permission.guard.js";
import { DashboardOriginGuard } from "../../common/security/dashboard-origin.guard.js";
import { parseWith, patchPartial } from "../../common/validation/zod.js";
import { ApiKeyAuthGuard } from "../api-keys/api-key-auth.guard.js";
import { SessionAuthGuard } from "../auth/session-auth.guard.js";
import {
  AdvancedConfigSchema,
  AnalysisConfigSchema,
  AssistantListQuerySchema,
  CreateAssistantSchema,
  ModelConfigSchema,
  PatchAssistantSchema,
  ReorderAssistantsSchema,
  TranscriberConfigSchema,
  VoiceConfigSchema,
  type PatchAssistantInput,
} from "./assistant.schemas.js";
import { AssistantService } from "./assistant.service.js";
import { AssistantVersionService } from "./assistant-version.service.js";
import { PublishAssistantDraftSchema } from "./assistant-version.schemas.js";
import { AssistantToolBindingService } from "./assistant-tool-binding.service.js";
import { CreatePublicAssistantDraftSchema } from "./assistant-draft.schemas.js";
import { AssistantDraftService } from "./assistant-draft.service.js";
import {
  PublicCreateAssistantSchema,
  PublicPatchAssistantSchema,
  splitPublicAssistantInput,
} from "./public-assistant.schemas.js";
import type { AssistantEntity } from "./assistant.types.js";
import type { PublicAssistantEntity } from "./public-assistant.types.js";

const MoveSchema = z.object({
  folderId: z.string().trim().min(1).max(100).nullable(),
  beforeAssistantId: z.string().trim().min(1).max(100).nullable().default(null),
}).strict();

/**
 * A PATCH section body: only the fields the caller actually sent, and at least one of them.
 *
 * Built on `patchPartial` rather than `.partial()` because a defaulted field survives
 * `.partial()` and would be injected into the patch, overwriting the stored value with the
 * schema default on every unrelated update. See `common/validation/zod.ts`.
 */
function nonEmptyPartial<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  return patchPartial(schema).refine((value) => Object.keys(value).length > 0, { message: "At least one field must be provided." });
}

function assertApiKeyAssistantAccess(principal: Principal, assistantId: string): void {
  if (principal.authType !== "apiKey") return;
  const allowed = principal.allowedAssistants ?? [];
  if (allowed.length > 0 && !allowed.includes(assistantId)) throw Errors.notFound("assistant");
}

@ApiTags("Dashboard Assistants")
@Controller("dashboard/v1/assistants")
@UseGuards(DashboardOriginGuard, SessionAuthGuard, PermissionGuard)
export class DashboardAssistantController {
  constructor(
    private readonly assistantsService: AssistantService,
    private readonly assistantVersions: AssistantVersionService,
  ) {}

  @Get()
  @RequirePermissions("assistant:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.assistantsService.list(principal.orgId, parseWith(AssistantListQuerySchema, query), undefined, principal);
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-has-more", result.nextCursor ? "true" : "false");
    reply.header("x-total-count", String(result.totalCount));
    return result.items;
  }

  @Post()
  @RequirePermissions("assistant:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = parseWith(CreateAssistantSchema, body);
    const result = await this.assistantsService.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /dashboard/v1/assistants", request: input } : undefined,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/assistants/${result.entity.id}`);
    return result.entity;
  }

  @Get(":id")
  @RequirePermissions("assistant:read")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.assistantsService.get(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Patch(":id")
  @RequirePermissions("assistant:write")
  async patch(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.assistantsService.patch(
      principal.orgId,
      id,
      parseWith(PatchAssistantSchema, body),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Patch(":id/model")
  @RequirePermissions("assistant:write")
  patchModel(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.patchSection(id, "model", parseWith(nonEmptyPartial(ModelConfigSchema), body), ifMatch, principal, requestId, reply);
  }

  @Patch(":id/voice")
  @RequirePermissions("assistant:write")
  patchVoice(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.patchSection(id, "voice", parseWith(nonEmptyPartial(VoiceConfigSchema), body), ifMatch, principal, requestId, reply);
  }

  @Patch(":id/transcriber")
  @RequirePermissions("assistant:write")
  patchTranscriber(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.patchSection(id, "transcriber", parseWith(nonEmptyPartial(TranscriberConfigSchema), body), ifMatch, principal, requestId, reply);
  }

  @Patch(":id/analysis")
  @RequirePermissions("assistant:write")
  patchAnalysis(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.patchSection(id, "analysis", parseWith(nonEmptyPartial(AnalysisConfigSchema), body), ifMatch, principal, requestId, reply);
  }

  @Patch(":id/advanced")
  @RequirePermissions("assistant:write")
  patchAdvanced(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    return this.patchSection(id, "advanced", parseWith(nonEmptyPartial(AdvancedConfigSchema), body), ifMatch, principal, requestId, reply);
  }

  @Delete(":id/advanced/server-url-secret")
  @RequirePermissions("assistant:write")
  async clearSecret(@Param("id") id: string, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const result = await this.assistantsService.clearServerUrlSecret(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Post(":id/publish")
  @HttpCode(200)
  @RequirePermissions("assistant:write")
  async publishCurrentDraft(
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.assistantVersions.publishCurrentDraft(
      principal.orgId,
      id,
      parseWith(PublishAssistantDraftSchema, body ?? {}),
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.assistant.revision));
    return {
      version: result.version,
      assistant: result.assistant.entity,
      createdVersion: result.createdVersion,
    };
  }

  @Get(":id/draft/diff")
  @RequirePermissions("assistant:read")
  async diffCurrentDraft(
    @Param("id") id: string,
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const diff = await this.assistantVersions.diffCurrentDraft(principal.orgId, id, principal);
    reply.header("etag", revisionEtag(diff.effectiveRevision));
    reply.header("cache-control", "private, no-store");
    return diff;
  }

  @Delete(":id/draft")
  @RequirePermissions("assistant:write")
  async discardCurrentDraft(
    @Param("id") id: string,
    @Headers("if-match") ifMatch: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.assistantVersions.discardCurrentDraft(
      principal.orgId,
      id,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  /**
   * Reorder every Assistant in one folder.
   *
   * A PUT of the complete ordering rather than a sequence of single moves: the new order
   * lands in one transaction, so a dropped request cannot leave the list half-reordered.
   * Declared before the `:id` routes so "order" is never read as an Assistant id.
   */
  @Put("order")
  @RequirePermissions("assistant:write")
  async reorder(
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
  ) {
    const input = parseWith(ReorderAssistantsSchema, body);
    await this.assistantsService.reorder(
      principal.orgId,
      input.folderId,
      input.assistantIds,
      { principal, requestId },
    );
    return { ok: true };
  }

  @Post(":id/duplicate")
  @RequirePermissions("assistant:write")
  async duplicate(
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const result = await this.assistantsService.duplicate(
      principal.orgId,
      id,
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: `POST /dashboard/v1/assistants/${id}/duplicate`, request: { assistantId: id } } : undefined,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/dashboard/v1/assistants/${result.entity.id}`);
    return result.entity;
  }

  @Post(":id/move")
  @HttpCode(200)
  @RequirePermissions("assistant:write", "folder:write")
  async move(@Param("id") id: string, @Body() body: unknown, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parseWith(MoveSchema, body);
    const result = await this.assistantsService.move(principal.orgId, id, input.folderId, input.beforeAssistantId, { principal, requestId });
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("assistant:write")
  async remove(@Param("id") id: string, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    await this.assistantsService.delete(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
  }

  private async patchSection(
    id: string,
    section: "model" | "voice" | "transcriber" | "analysis" | "advanced",
    body: Record<string, unknown>,
    ifMatch: string | undefined,
    principal: Principal,
    requestId: string,
    reply: FastifyReply,
  ) {
    const result = await this.assistantsService.patch(
      principal.orgId,
      id,
      { [section]: body } as PatchAssistantInput,
      { principal, requestId },
      parseIfMatch(ifMatch),
    );
    reply.header("etag", revisionEtag(result.revision));
    return result.entity;
  }
}

@ApiTags("Public Assistants")
@Controller("assistant")
@UseGuards(ApiKeyAuthGuard, PermissionGuard)
export class PublicAssistantController {
  constructor(
    private readonly assistantsService: AssistantService,
    private readonly assistantToolBindings: AssistantToolBindingService,
    private readonly assistantVersions: AssistantVersionService,
    private readonly assistantDrafts: AssistantDraftService,
  ) {}

  private async present(orgId: string, entities: readonly AssistantEntity[]): Promise<PublicAssistantEntity[]> {
    const ids = entities.map((entity) => entity.id);
    const [selections, latestVersions] = await Promise.all([
      this.assistantToolBindings.publicSelectionsForAssistants(orgId, ids),
      this.assistantVersions.latestLabelsForAssistants(orgId, ids),
    ]);
    return entities.map((entity) => {
      const selection = selections.get(entity.id) ?? { toolIds: [], toolRefs: [] };
      return {
        ...entity,
        latestVersion: latestVersions.get(entity.id) ?? null,
        model: {
          ...entity.model,
          toolIds: selection.toolIds,
          toolRefs: selection.toolRefs,
        },
      };
    });
  }

  @Get()
  @RequirePermissions("assistant:read")
  async list(@Query() query: unknown, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    const parsed = parseWith(AssistantListQuerySchema, query);
    const allowed = principal.allowedAssistants ?? [];
    const result = await this.assistantsService.list(principal.orgId, parsed, allowed.length ? allowed : undefined);
    if (result.nextCursor) reply.header("x-next-cursor", result.nextCursor);
    reply.header("x-total-count", String(result.totalCount));
    return this.present(principal.orgId, result.items);
  }

  @Post()
  @RequirePermissions("assistant:write")
  async create(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if ((principal.allowedAssistants?.length ?? 0) > 0) {
      throw Errors.forbidden("Assistant-restricted API keys cannot create new assistants because the new resource is outside their allowlist.");
    }
    const publicInput = parseWith(PublicCreateAssistantSchema, body);
    const split = splitPublicAssistantInput(publicInput);
    const input = parseWith(CreateAssistantSchema, split.assistant);
    const result = await this.assistantsService.create(
      principal.orgId,
      input,
      { principal, requestId },
      idempotencyKey ? { key: idempotencyKey, route: "POST /assistant", request: publicInput } : undefined,
      split.reusableTools,
    );
    reply.header("etag", revisionEtag(result.revision));
    reply.header("location", `/assistant/${result.entity.id}`);
    return (await this.present(principal.orgId, [result.entity]))[0];
  }

  @Post(":id/draft")
  @RequirePermissions("assistant:write")
  async createDraft(
    @Param("id") id: string,
    @Body() body: unknown,
    @CurrentPrincipal() principal: Principal,
    @CurrentRequestId() requestId: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertApiKeyAssistantAccess(principal, id);
    try {
      const result = await this.assistantDrafts.createPublic(
        principal.orgId,
        id,
        parseWith(CreatePublicAssistantDraftSchema, body),
        { principal, requestId },
      );
      reply.header("etag", revisionEtag(result.revision));
      return result.entity;
    } catch (error) {
      if (error instanceof ApiError && error.code === "ASSISTANT_DRAFT_CONFLICT") {
        reply.status(409);
        return {
          existingDraftId: typeof error.details.existingDraftId === "string" ? error.details.existingDraftId : null,
          error: error.code,
          message: error.message,
        };
      }
      throw error;
    }
  }

  @Get(":id")
  @RequirePermissions("assistant:read")
  async get(@Param("id") id: string, @CurrentPrincipal() principal: Principal, @Res({ passthrough: true }) reply: FastifyReply) {
    assertApiKeyAssistantAccess(principal, id);
    const result = await this.assistantsService.get(principal.orgId, id);
    reply.header("etag", revisionEtag(result.revision));
    return (await this.present(principal.orgId, [result.entity]))[0];
  }

  @Patch(":id")
  @RequirePermissions("assistant:write")
  async patch(@Param("id") id: string, @Body() body: unknown, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    assertApiKeyAssistantAccess(principal, id);
    const publicInput = parseWith(PublicPatchAssistantSchema, body);
    const split = splitPublicAssistantInput(publicInput);
    const assistantInput = Object.keys(split.assistant).length
      ? parseWith(PatchAssistantSchema, split.assistant)
      : ({} as PatchAssistantInput);
    const result = await this.assistantsService.patch(
      principal.orgId,
      id,
      assistantInput,
      { principal, requestId },
      parseIfMatch(ifMatch),
      split.reusableTools,
    );
    reply.header("etag", revisionEtag(result.revision));
    return (await this.present(principal.orgId, [result.entity]))[0];
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermissions("assistant:write")
  async remove(@Param("id") id: string, @Headers("if-match") ifMatch: string | undefined, @CurrentPrincipal() principal: Principal, @CurrentRequestId() requestId: string) {
    assertApiKeyAssistantAccess(principal, id);
    await this.assistantsService.delete(principal.orgId, id, { principal, requestId }, parseIfMatch(ifMatch));
  }
}
