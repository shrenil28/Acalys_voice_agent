import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  assistantDraftToolBindings,
  assistantToolBindings,
  assistants,
  auditEvents,
  idempotencyKeys,
  organizationCredentials,
  toolDraftHttpHeaders,
  toolDrafts,
  toolHttpHeaders,
  tools,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { newId } from "../../common/security/ids.js";
import { isPublicHttpsUrl, isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { requestHash, validateIdempotencyKey, type IdempotencyInput } from "../idempotency/idempotency.js";
import { defaultToolDocument, TOOL_SEEDED_DESCRIPTIONS } from "./tool.defaults.js";
import { isBoundedPattern, toParameterJsonSchema } from "./parameter-schema.js";
import { conditionLeaves } from "../conditions/condition.schemas.js";
import { validateTemplate } from "../runtime/runtime-template.js";
import { aliasExpressionIssue } from "../runtime/response-alias.js";
import {
  ToolDocumentSchema,
  type CreateToolInput,
  type HttpHeaderInput,
  type PatchToolInput,
  type SchemaPropertyInput,
  type ToolDocument,
} from "./tool.schemas.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import type { OrganizationScopedEventType } from "../../common/events/event-catalog.js";

type WriteContext = { principal: Principal; requestId?: string };
type ToolRow = typeof tools.$inferSelect;
type HeaderRow = typeof toolHttpHeaders.$inferSelect;
type DraftRow = typeof toolDrafts.$inferSelect;
type DraftHeaderRow = typeof toolDraftHttpHeaders.$inferSelect;

type ToolWithRevision = { entity: Record<string, unknown>; revision: number };

type IdSets = {
  destinations: Set<string>;
  schemaProperties: Set<string>;
  handoffDestinations: Set<string>;
  knowledgeBases: Set<string>;
  headers: Set<string>;
  staticBodyFields: Set<string>;
  responseVariables: Set<string>;
  aliases: Set<string>;
  messages: Set<string>;
  conditions: Set<string>;
};

function emptyIdSets(): IdSets {
  return {
    destinations: new Set(), schemaProperties: new Set(), handoffDestinations: new Set(),
    knowledgeBases: new Set(), headers: new Set(), staticBodyFields: new Set(),
    responseVariables: new Set(), aliases: new Set(), messages: new Set(), conditions: new Set(),
  };
}

function collectIds(document: ToolDocument): IdSets {
  const ids = emptyIdSets();
  const add = (set: Set<string>, value: string | undefined) => { if (value) set.add(value); };
  for (const item of document.destinations) add(ids.destinations, item.id);
  // Nested parameter rows are server-owned ids too, at every level and on array items.
  const addProperty = (item: SchemaPropertyInput) => {
    add(ids.schemaProperties, item.id);
    for (const child of item.properties ?? []) addProperty(child);
    if (item.items) addProperty(item.items);
  };
  for (const block of [document.parameters, document.sip.headers, document.sip.body]) {
    for (const item of block.properties) addProperty(item);
  }
  for (const item of document.handoff.destinations) add(ids.handoffDestinations, item.id);
  for (const item of document.query.knowledgeBases) add(ids.knowledgeBases, item.id);
  for (const item of document.fn.headers) add(ids.headers, item.id);
  for (const item of document.fn.staticBodyFields) add(ids.staticBodyFields, item.id);
  for (const item of document.fn.responseVariables) add(ids.responseVariables, item.id);
  for (const item of document.fn.aliases) add(ids.aliases, item.id);
  for (const message of document.messages) {
    add(ids.messages, message.id);
    for (const condition of message.conditions) add(ids.conditions, condition.id);
  }
  return ids;
}

function stabilizeArrayIds<T extends { id?: string }>(items: T[], allowed: Set<string>): (T & { id: string })[] {
  const used = new Set<string>();
  return items.map((item) => {
    const candidate = item.id;
    const id = candidate && allowed.has(candidate) && !used.has(candidate) ? candidate : newId("toolPart");
    used.add(id);
    return { ...item, id };
  });
}

export function stabilizeDocumentIds(document: ToolDocument, current?: ToolDocument): ToolDocument {
  const allowed = current ? collectIds(current) : emptyIdSets();
  const next = structuredClone(document) as ToolDocument;
  // One `used` set per document, so an id copied onto two nested rows is never kept twice.
  const usedPropertyIds = new Set<string>();
  const stabilizeProperties = (items: SchemaPropertyInput[]): SchemaPropertyInput[] => items.map((item) => stabilizeProperty(item));
  const stabilizeProperty = (item: SchemaPropertyInput): SchemaPropertyInput => {
    const candidate = item.id;
    const id = candidate && allowed.schemaProperties.has(candidate) && !usedPropertyIds.has(candidate) ? candidate : newId("toolPart");
    usedPropertyIds.add(id);
    return {
      ...item,
      id,
      ...(item.properties ? { properties: stabilizeProperties(item.properties) } : {}),
      ...(item.items ? { items: stabilizeProperty(item.items) } : {}),
    };
  };
  next.destinations = stabilizeArrayIds(next.destinations, allowed.destinations);
  next.parameters.properties = stabilizeProperties(next.parameters.properties) as ToolDocument["parameters"]["properties"];
  next.sip.headers.properties = stabilizeProperties(next.sip.headers.properties) as ToolDocument["sip"]["headers"]["properties"];
  next.sip.body.properties = stabilizeProperties(next.sip.body.properties) as ToolDocument["sip"]["body"]["properties"];
  next.handoff.destinations = stabilizeArrayIds(next.handoff.destinations, allowed.handoffDestinations);
  next.query.knowledgeBases = stabilizeArrayIds(next.query.knowledgeBases, allowed.knowledgeBases);
  next.fn.headers = stabilizeArrayIds(next.fn.headers, allowed.headers);
  next.fn.staticBodyFields = stabilizeArrayIds(next.fn.staticBodyFields, allowed.staticBodyFields);
  next.fn.responseVariables = stabilizeArrayIds(next.fn.responseVariables, allowed.responseVariables);
  next.fn.aliases = stabilizeArrayIds(next.fn.aliases, allowed.aliases);
  next.messages = stabilizeArrayIds(next.messages, allowed.messages).map((message) => ({
    ...message,
    conditions: stabilizeArrayIds(message.conditions, allowed.conditions),
  }));
  return ToolDocumentSchema.parse(next);
}

function mergeDocument(current: ToolDocument, patch: PatchToolInput): ToolDocument {
  // A plan is replaced whole, and null removes it so the document carries no plan at all.
  const { rejectionPlan: _currentPlan, ...withoutPlan } = current;
  const rejectionPlan = patch.rejectionPlan === undefined ? current.rejectionPlan : patch.rejectionPlan ?? undefined;
  return ToolDocumentSchema.parse({
    ...withoutPlan,
    ...(rejectionPlan ? { rejectionPlan } : {}),
    ...(patch.destinations !== undefined ? { destinations: patch.destinations } : {}),
    ...(patch.parameters !== undefined ? { parameters: patch.parameters } : {}),
    voicemail: patch.voicemail ? { ...current.voicemail, ...patch.voicemail } : current.voicemail,
    dtmf: patch.dtmf ? { ...current.dtmf, ...patch.dtmf } : current.dtmf,
    sms: patch.sms ? { ...current.sms, ...patch.sms } : current.sms,
    sip: patch.sip ? { ...current.sip, ...patch.sip } : current.sip,
    handoff: patch.handoff ? { ...current.handoff, ...patch.handoff } : current.handoff,
    query: patch.query ? { ...current.query, ...patch.query } : current.query,
    fn: patch.fn ? { ...current.fn, ...patch.fn } : current.fn,
    integration: patch.integration ? { ...current.integration, ...patch.integration } : current.integration,
    ...(patch.messages !== undefined ? { messages: patch.messages } : {}),
  });
}

export function storedConfiguration(document: ToolDocument): ToolDocument {
  return {
    ...document,
    fn: { ...document.fn, credential: "none", headers: [] },
  };
}

export function toolHeaderAad(orgId: string, toolId: string, headerId: string): string {
  return `acalys:tool-header:${orgId}:${toolId}:${headerId}:value`;
}

export function toolDraftHeaderAad(orgId: string, toolId: string, draftId: string, headerId: string): string {
  return `acalys:tool-draft-header:${orgId}:${toolId}:${draftId}:${headerId}:value`;
}

/** The reusable Tool types whose runtime honours a rejection plan. */
const REJECTION_PLAN_API_TYPES = new Set(["function", "apiRequest", "voicemail"]);
const MAX_CONDITION_PATTERN_LENGTH = 1000;

export function publishValidation(entity: any): Record<string, string> {
  const issues: Record<string, string> = {};
  if (!entity.name.trim()) issues.name = "Tool name is required before publishing.";
  if (entity.strict) {
    if (!entity.parameters.locked) issues.parameters = "Strict tools require a locked parameter schema.";
    if (entity.parameters.properties.some((property: any) => !property.required)) {
      issues.strict = "Strict tools require every parameter property to be marked required.";
    }
  }
  if (entity.apiType === "apiRequest") {
    if (!entity.fn.requestUrl) issues["fn.requestUrl"] = "Request URL is required for API Request tools.";
    else if (!isPublicHttpsUrl(entity.fn.requestUrl)) issues["fn.requestUrl"] = "Request URL must be a public HTTPS URL without embedded credentials or fragments.";
  }
  if (entity.fn.serverUrl && !isPublicHttpsUrl(entity.fn.serverUrl)) {
    issues["fn.serverUrl"] = "Server URL must be a public HTTPS URL without embedded credentials or fragments.";
  }
  // A caller waits in silence for a synchronous Tool, so it is capped at 60 seconds; only an async
  // Tool, which does not hold the conversation, may wait longer (owner decision).
  // Nested parameters, bounded patterns and supported formats (P4), judged by the same builder the
  // runtime publishes to the model, so a schema that publishes is one the runtime can enforce.
  if ((entity.apiType === "function" || entity.apiType === "apiRequest") && toParameterJsonSchema(entity.parameters, entity.strict) === null) {
    issues.parameters = "These parameters cannot be published: names must be unique identifiers, nesting at most 5 levels, patterns only on strings and without backreferences or nested repetition, and formats from the supported list.";
  }
  if (entity.apiType === "function" || entity.apiType === "apiRequest") {
    const extractedNames = entity.fn.responseVariables.map((variable: any) => String(variable.name).trim());
    for (const [index, alias] of entity.fn.aliases.entries()) {
      if (!alias.expression?.trim()) continue;
      if (alias.from?.trim()) {
        issues[`fn.aliases.${index}.expression`] = "An alias uses either a response path or an expression, not both.";
        continue;
      }
      const problem = aliasExpressionIssue(alias.expression, extractedNames);
      if (problem) {
        issues[`fn.aliases.${index}.expression`] = problem === "alias_expression_unknown_variable"
          ? "An alias expression may only use variables extracted from this response."
          : "The alias expression is not valid Liquid.";
      }
    }
  }
  // SIP headers are flat name/value pairs: nesting there would describe something no header can carry.
  if (entity.sip?.headers?.properties?.some((property: any) => property.properties?.length || property.items)) {
    issues["sip.headers"] = "SIP headers cannot have nested properties.";
  }
  // An async Tool's result never enters the conversation, so nothing may be extracted from it:
  // variables changed after the model has moved on would be read by prompts at an arbitrary moment.
  if ((entity.apiType === "function" || entity.apiType === "apiRequest") && entity.async) {
    if (entity.fn.responseVariables.length > 0) {
      issues["fn.responseVariables"] = "An async Tool cannot extract response variables: its result is not returned to the conversation.";
    }
    if (entity.fn.aliases.length > 0) {
      issues["fn.aliases"] = "An async Tool cannot define response aliases: its result is not returned to the conversation.";
    }
  }
  if ((entity.apiType === "function" || entity.apiType === "apiRequest") && !entity.async && entity.fn.timeoutSec > 60) {
    issues["fn.timeoutSec"] = "A synchronous Tool can wait at most 60 seconds, because the caller waits in silence. Make the Tool async to allow up to 300 seconds.";
  }
  const protocol = entity.fn.protocol ?? "direct";
  if (protocol !== "direct") {
    // No Server URL is not a publish error: the envelope then goes to the Assistant Runtime Server
    // or the Call's phone number server, whichever subscribed to tool calls, and a Call where
    // neither did refuses the Tool at admission.
    if (entity.apiType !== "function") {
      issues["fn.protocol"] = "Only Function Tools use a tool-call envelope.";
    }
    if (protocol === "compatible-tool-call-envelope" && entity.fn.sharedContext?.variables) {
      issues["fn.sharedContext.variables"] = "The compatible tool-call envelope has no field for call variables; use the native envelope to share them.";
    }
  }
  entity.fn.headers.forEach((header: any, index: number) => {
    if (!isSafeHttpFieldName(header.name)) issues[`fn.headers.${index}.name`] = "Header name must be a valid HTTP field-name token.";
    if (!isSafeHttpFieldValue(header.value)) issues[`fn.headers.${index}.value`] = "Header value cannot contain CR, LF, or NUL characters.";
  });
  for (const [index, property] of entity.sip.headers.properties.entries()) {
    if (property.name && !isSafeHttpFieldName(property.name)) {
      issues[`sip.headers.properties.${index}.name`] = "SIP header name must be a valid HTTP/SIP token.";
    }
  }
  // A rejection plan is policy the runtime must be able to enforce (P5): only on Tools that honour it, with
  // patterns that stay bounded on a live turn and Liquid that parses.
  const rejectionPlan = entity.rejectionPlan;
  if (rejectionPlan?.mode === "on-condition") {
    if (!REJECTION_PLAN_API_TYPES.has(entity.apiType)) {
      issues.rejectionPlan = "Rejection plans run on Function, API Request and Voicemail Tools only.";
    }
    for (const { condition, path } of conditionLeaves(rejectionPlan.conditions ?? [])) {
      const key = `rejectionPlan.conditions.${path.join(".")}`;
      if (condition.kind === "regex" && !isBoundedPattern(condition.pattern, MAX_CONDITION_PATTERN_LENGTH)) {
        issues[`${key}.pattern`] = "Pattern must be a valid regular expression without backreferences, lookbehind or nested repetition.";
      }
      if (condition.kind === "template" && !validateTemplate(condition.expression).valid) {
        issues[`${key}.expression`] = "Expression is not valid Liquid.";
      }
    }
    if (!validateTemplate(rejectionPlan.message ?? "").valid) issues["rejectionPlan.message"] = "Message is not valid Liquid.";
  }
  if (entity.apiType === "query") {
    entity.query.knowledgeBases.forEach((base: any, index: number) => {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(base.name)) issues[`query.knowledgeBases.${index}.name`] = "Knowledge base name must start with a letter and contain only letters, numbers, and underscores.";
      if (!base.description.trim()) issues[`query.knowledgeBases.${index}.description`] = "Knowledge base description is required.";
      // A Knowledge Base needs at least one SOURCE, of any kind. Requiring a file specifically
      // would make a Knowledge Base built entirely from pasted text impossible to save.
      const sourceCount = base.fileIds.length
        + (base.textIds?.length ?? 0)
        + (base.websiteIds?.length ?? 0);
      if (sourceCount === 0) {
        issues[`query.knowledgeBases.${index}.fileIds`] = "At least one file or text source is required.";
      }
    });
  }
  return issues;
}

@Injectable()
export class ToolService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  async list(orgId: string, principal?: Principal): Promise<Record<string, unknown>[]> {
    const rows = await this.database.db.select().from(tools)
      .where(and(eq(tools.orgId, orgId), isNull(tools.deletedAt)))
      .orderBy(desc(tools.createdAt), desc(tools.id));
    if (rows.length === 0) return [];

    const ids = rows.map((row) => row.id);
    const parentHeaderRows = await this.database.db.select().from(toolHttpHeaders)
      .where(and(eq(toolHttpHeaders.orgId, orgId), inArray(toolHttpHeaders.toolId, ids)))
      .orderBy(asc(toolHttpHeaders.toolId), asc(toolHttpHeaders.position));
    const parentHeaders = this.groupByTool(parentHeaderRows);

    if (!principal?.userId) {
      return rows.map((row) => this.serializeParent(row, parentHeaders.get(row.id) ?? []));
    }

    const drafts = await this.database.db.select().from(toolDrafts)
      .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.userId, principal.userId), inArray(toolDrafts.toolId, ids)));
    const draftByTool = new Map(drafts.map((draft) => [draft.toolId, draft]));
    const draftHeaders = drafts.length
      ? await this.database.db.select().from(toolDraftHttpHeaders)
        .where(and(eq(toolDraftHttpHeaders.orgId, orgId), inArray(toolDraftHttpHeaders.draftId, drafts.map((draft) => draft.id))))
        .orderBy(asc(toolDraftHttpHeaders.toolId), asc(toolDraftHttpHeaders.position))
      : [];
    const draftHeaderByDraft = this.groupByDraft(draftHeaders);

    return rows.map((row) => {
      const draft = draftByTool.get(row.id);
      if (!draft) return this.serializeParent(row, parentHeaders.get(row.id) ?? []);
      return this.serializeDraft(row, draft, draftHeaderByDraft.get(draft.id) ?? []);
    });
  }

  async get(orgId: string, id: string, principal?: Principal): Promise<ToolWithRevision> {
    const [row] = await this.database.db.select().from(tools)
      .where(and(eq(tools.id, id), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("tool");

    if (principal?.userId) {
      const [draft] = await this.database.db.select().from(toolDrafts)
        .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.toolId, id), eq(toolDrafts.userId, principal.userId)))
        .limit(1);
      if (draft) {
        const headers = await this.database.db.select().from(toolDraftHttpHeaders)
          .where(and(eq(toolDraftHttpHeaders.orgId, orgId), eq(toolDraftHttpHeaders.draftId, draft.id)))
          .orderBy(asc(toolDraftHttpHeaders.position));
        return { entity: this.serializeDraft(row, draft, headers), revision: draft.revision };
      }
    }

    const headers = await this.database.db.select().from(toolHttpHeaders)
      .where(and(eq(toolHttpHeaders.orgId, orgId), eq(toolHttpHeaders.toolId, id)))
      .orderBy(asc(toolHttpHeaders.position));
    return { entity: this.serializeParent(row, headers), revision: row.revision };
  }

  async create(orgId: string, input: CreateToolInput, context: WriteContext, idempotency?: IdempotencyInput): Promise<ToolWithRevision> {
    const idem = idempotency ? this.prepareIdempotency(idempotency) : undefined;
    if (idem) {
      const replay = await this.findIdempotentTool(orgId, idem.key, idem.route, idem.hash, context.principal);
      if (replay) return replay;
    }

    const id = newId("tool");
    const document = stabilizeDocumentIds(defaultToolDocument());
    try {
      await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);
        if (idem) {
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idem.route),
            eq(idempotencyKeys.key, idem.key),
            sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"), orgId, key: idem.key, route: idem.route, requestHash: idem.hash,
            resourceType: "tool", resourceId: id, responseStatus: 201,
            lockedUntil: new Date(now.getTime() + 60_000), expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) throw new ApiError(409, "IDEMPOTENCY_RACE", "Another request is using this Idempotency-Key.");
        }
        await tx.insert(tools).values({
          id,
          orgId,
          createdByUserId: context.principal.userId ?? null,
          name: input.name,
          apiType: input.apiType,
          version: "v1",
          draft: false,
          description: TOOL_SEEDED_DESCRIPTIONS[input.apiType] ?? "",
          async: false,
          strict: false,
          revision: 1,
          credentialId: null,
          configuration: storedConfiguration(document) as unknown as Record<string, unknown>,
          createdAt: now,
          updatedAt: now,
        });
        await this.appendEvents(tx, context, orgId, "tool.created", id, { name: input.name, apiType: input.apiType });
      });
    } catch (error) {
      if (idem && error instanceof ApiError && error.code === "IDEMPOTENCY_RACE") {
        const replay = await this.findIdempotentTool(orgId, idem.key, idem.route, idem.hash, context.principal);
        if (replay) return replay;
        throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
      }
      throw error;
    }
    return this.get(orgId, id, context.principal);
  }

  async patch(orgId: string, id: string, patch: PatchToolInput, context: WriteContext, expectedRevision?: number): Promise<ToolWithRevision> {
    if (context.principal.userId) {
      await this.patchUserDraft(orgId, id, patch, context, expectedRevision);
      return this.get(orgId, id, context.principal);
    }
    await this.patchSharedLegacy(orgId, id, patch, context, expectedRevision);
    return this.get(orgId, id);
  }

  async remove(orgId: string, id: string, context: WriteContext, expectedRevision?: number): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(tools)
        .where(and(eq(tools.id, id), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
        .limit(1).for("update");
      if (!row) throw Errors.notFound("tool");

      let effectiveRevision = row.revision;
      if (context.principal.userId) {
        const [draft] = await tx.select({ revision: toolDrafts.revision }).from(toolDrafts)
          .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.toolId, id), eq(toolDrafts.userId, context.principal.userId)))
          .limit(1).for("update");
        if (draft) effectiveRevision = draft.revision;
      }
      if (expectedRevision !== undefined && effectiveRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: effectiveRevision });
      }

      // The Tool row is held FOR UPDATE before checking attachments. Binding writes validate and
      // take a shared lock on the Tool first, giving the two operations a race-safe protocol:
      // either the binding commits first and deletion sees it, or deletion commits first and the
      // later binding validation observes a deleted Tool and fails.
      const [[publishedBinding], [draftBinding]] = await Promise.all([
        tx.select({ assistantId: assistantToolBindings.assistantId }).from(assistantToolBindings)
          .where(and(eq(assistantToolBindings.orgId, orgId), eq(assistantToolBindings.toolId, id)))
          .orderBy(asc(assistantToolBindings.assistantId))
          .limit(1),
        tx.select({ assistantId: assistantDraftToolBindings.assistantId, draftId: assistantDraftToolBindings.draftId })
          .from(assistantDraftToolBindings)
          .where(and(eq(assistantDraftToolBindings.orgId, orgId), eq(assistantDraftToolBindings.toolId, id)))
          .orderBy(asc(assistantDraftToolBindings.assistantId), asc(assistantDraftToolBindings.draftId))
          .limit(1),
      ]);
      if (publishedBinding) {
        throw Errors.conflict("TOOL_IN_USE", "Tool is attached to a published Assistant configuration.", {
          toolId: id, assistantId: publishedBinding.assistantId, usage: "assistant_binding",
        });
      }
      if (draftBinding) {
        throw Errors.conflict("TOOL_IN_USE", "Tool is attached to an unpublished Assistant draft.", {
          toolId: id, assistantId: draftBinding.assistantId, draftId: draftBinding.draftId, usage: "assistant_draft_binding",
        });
      }

      const now = new Date();
      await tx.update(tools).set({ deletedAt: now, deletedByUserId: context.principal.userId ?? null, updatedAt: now })
        .where(eq(tools.id, id));
      await this.appendEvents(tx, context, orgId, "tool.deleted", id, { name: row.name, apiType: row.apiType });
    });
  }

  private async patchUserDraft(
    orgId: string,
    id: string,
    patch: PatchToolInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    const userId = context.principal.userId;
    if (!userId) throw Errors.unauthorized();

    await this.database.db.transaction(async (tx) => {
      const [tool] = await tx.select().from(tools)
        .where(and(eq(tools.id, id), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
        .limit(1).for("share");
      if (!tool) throw Errors.notFound("tool");

      const [draft] = await tx.select().from(toolDrafts)
        .where(and(eq(toolDrafts.orgId, orgId), eq(toolDrafts.toolId, id), eq(toolDrafts.userId, userId)))
        .limit(1).for("update");

      const currentRevision = draft?.revision ?? tool.revision;
      if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision });
      }

      const currentDocument = draft
        ? await this.documentFromDraft(tx, draft)
        : await this.documentFromParent(tx, tool);
      const merged = mergeDocument(currentDocument, patch);
      const nextDocument = stabilizeDocumentIds(merged, currentDocument);
      await this.assertAssistantReferences(tx, orgId, nextDocument);
      const credentialId = await this.resolveCredentialId(tx, orgId, nextDocument.fn.credential);

      const currentComparable = {
        name: draft?.name ?? tool.name,
        description: draft?.description ?? tool.description,
        async: draft?.async ?? tool.async,
        strict: draft?.strict ?? tool.strict,
        credentialId: draft?.credentialId ?? tool.credentialId,
        document: currentDocument,
      };
      const nextComparable = {
        name: patch.name ?? currentComparable.name,
        description: patch.description ?? currentComparable.description,
        async: patch.async ?? currentComparable.async,
        strict: patch.strict ?? currentComparable.strict,
        credentialId,
        document: nextDocument,
      };
      if (canonicalJson(currentComparable) === canonicalJson(nextComparable)) return;

      const now = new Date();
      const nextRevision = currentRevision + 1;
      let draftId: string;
      if (draft) {
        draftId = draft.id;
        const updated = await tx.update(toolDrafts).set({
          name: nextComparable.name,
          description: nextComparable.description,
          async: nextComparable.async,
          strict: nextComparable.strict,
          credentialId,
          configuration: storedConfiguration(nextDocument) as unknown as Record<string, unknown>,
          revision: nextRevision,
          updatedAt: now,
        }).where(and(eq(toolDrafts.id, draft.id), eq(toolDrafts.revision, draft.revision)))
          .returning({ id: toolDrafts.id });
        if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: draft.revision });
      } else {
        draftId = newId("toolDraft");
        await tx.insert(toolDrafts).values({
          id: draftId,
          orgId,
          toolId: id,
          userId,
          basedOnVersionId: tool.publishedVersionId,
          revision: nextRevision,
          name: nextComparable.name,
          description: nextComparable.description,
          async: nextComparable.async,
          strict: nextComparable.strict,
          credentialId,
          configuration: storedConfiguration(nextDocument) as unknown as Record<string, unknown>,
          createdAt: now,
          updatedAt: now,
        });
      }
      await this.replaceDraftHeaders(tx, orgId, id, draftId, nextDocument.fn.headers, now);
      await this.appendEvents(tx, context, orgId, "tool.draft.updated", id, {
        changedFields: Object.keys(patch),
        draftId,
        draftRevision: nextRevision,
        basedOnVersionId: draft?.basedOnVersionId ?? tool.publishedVersionId,
      });
    });
  }

  /** Compatibility path for future server/API-key writes that do not have a user draft identity. */
  private async patchSharedLegacy(
    orgId: string,
    id: string,
    patch: PatchToolInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(tools)
        .where(and(eq(tools.id, id), eq(tools.orgId, orgId), isNull(tools.deletedAt)))
        .limit(1).for("update");
      if (!row) throw Errors.notFound("tool");
      if (expectedRevision !== undefined && row.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: row.revision });
      }
      const currentDocument = await this.documentFromParent(tx, row);
      const merged = mergeDocument(currentDocument, patch);
      const nextDocument = stabilizeDocumentIds(merged, currentDocument);
      await this.assertAssistantReferences(tx, orgId, nextDocument);
      const credentialId = await this.resolveCredentialId(tx, orgId, nextDocument.fn.credential);
      const currentComparable = {
        name: row.name, description: row.description, async: row.async, strict: row.strict,
        credentialId: row.credentialId, document: currentDocument,
      };
      const nextComparable = {
        name: patch.name ?? row.name,
        description: patch.description ?? row.description,
        async: patch.async ?? row.async,
        strict: patch.strict ?? row.strict,
        credentialId,
        document: nextDocument,
      };
      if (canonicalJson(currentComparable) === canonicalJson(nextComparable)) return;

      const now = new Date();
      const nextRevision = row.revision + 1;
      const updated = await tx.update(tools).set({
        name: nextComparable.name,
        description: nextComparable.description,
        async: nextComparable.async,
        strict: nextComparable.strict,
        draft: true,
        revision: nextRevision,
        credentialId,
        configuration: storedConfiguration(nextDocument) as unknown as Record<string, unknown>,
        updatedAt: now,
      }).where(and(eq(tools.id, id), eq(tools.revision, row.revision)))
        .returning({ id: tools.id });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: row.revision });
      await this.replaceParentHeaders(tx, orgId, id, nextDocument.fn.headers, now);
      await this.appendEvents(tx, context, orgId, "tool.updated", id, { changedFields: Object.keys(patch), revision: nextRevision });
    });
  }

  private serializeParent(row: ToolRow, headerRows: HeaderRow[]) {
    const document = ToolDocumentSchema.parse(row.configuration);
    const headers = headerRows.map((header) => this.decryptParentHeader(header));
    return this.serializeEffective(row, {
      name: row.name,
      description: row.description,
      async: row.async,
      strict: row.strict,
      credentialId: row.credentialId,
      document: ToolDocumentSchema.parse({ ...document, fn: { ...document.fn, credential: row.credentialId ?? "none", headers } }),
      draft: row.draft,
    });
  }

  private serializeDraft(row: ToolRow, draft: DraftRow, headerRows: DraftHeaderRow[]) {
    const document = ToolDocumentSchema.parse(draft.configuration);
    const headers = headerRows.map((header) => this.decryptDraftHeader(header));
    return this.serializeEffective(row, {
      name: draft.name,
      description: draft.description,
      async: draft.async,
      strict: draft.strict,
      credentialId: draft.credentialId,
      document: ToolDocumentSchema.parse({ ...document, fn: { ...document.fn, credential: draft.credentialId ?? "none", headers } }),
      draft: true,
    });
  }

  private serializeEffective(row: ToolRow, state: {
    name: string;
    description: string;
    async: boolean;
    strict: boolean;
    credentialId: string | null;
    document: ToolDocument;
    draft: boolean;
  }) {
    return {
      id: row.id,
      name: state.name,
      apiType: row.apiType,
      version: row.version,
      latestVersion: row.publishedVersionId ? row.version : null,
      draft: state.draft,
      description: state.description,
      destinations: state.document.destinations,
      async: state.async,
      strict: state.strict,
      parameters: state.document.parameters,
      voicemail: state.document.voicemail,
      dtmf: state.document.dtmf,
      sms: state.document.sms,
      sip: state.document.sip,
      handoff: state.document.handoff,
      query: state.document.query,
      fn: state.document.fn,
      integration: state.document.integration,
      messages: state.document.messages,
      // Present only when the Tool has one, so a Tool without a plan reads exactly as before.
      ...(state.document.rejectionPlan ? { rejectionPlan: state.document.rejectionPlan } : {}),
      createdAt: row.createdAt.toISOString(),
    };
  }

  private async documentFromParent(tx: any, row: ToolRow): Promise<ToolDocument> {
    const headers = await tx.select().from(toolHttpHeaders)
      .where(and(eq(toolHttpHeaders.orgId, row.orgId), eq(toolHttpHeaders.toolId, row.id)))
      .orderBy(asc(toolHttpHeaders.position));
    const base = ToolDocumentSchema.parse(row.configuration);
    return ToolDocumentSchema.parse({
      ...base,
      fn: { ...base.fn, credential: row.credentialId ?? "none", headers: headers.map((header: HeaderRow) => this.decryptParentHeader(header)) },
    });
  }

  private async documentFromDraft(tx: any, draft: DraftRow): Promise<ToolDocument> {
    const headers = await tx.select().from(toolDraftHttpHeaders)
      .where(and(eq(toolDraftHttpHeaders.orgId, draft.orgId), eq(toolDraftHttpHeaders.draftId, draft.id)))
      .orderBy(asc(toolDraftHttpHeaders.position));
    const base = ToolDocumentSchema.parse(draft.configuration);
    return ToolDocumentSchema.parse({
      ...base,
      fn: { ...base.fn, credential: draft.credentialId ?? "none", headers: headers.map((header: DraftHeaderRow) => this.decryptDraftHeader(header)) },
    });
  }

  private decryptParentHeader(row: HeaderRow): HttpHeaderInput & { id: string } {
    // No `keyVersion !== 1` guard.
    //
    // `EncryptionKeyring.keyFor` already raises for a version this deployment does not hold and
    // never falls back to another key, so the guard only ever rejected a legitimately rotated
    // row that this deployment CAN decrypt -- which is exactly the state the rotation tooling
    // produces. Removed with the envelope-hash gate that made rotation impossible in the first
    // place; keeping it would have left rotation broken by a second mechanism.
    try {
      return {
        id: row.id,
        name: row.name,
        value: this.encryption.decrypt({
          ciphertext: row.valueCiphertext, iv: row.valueIv, tag: row.valueTag, keyVersion: row.keyVersion,
        }, toolHeaderAad(row.orgId, row.toolId, row.id)),
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, "TOOL_HEADER_DECRYPTION_FAILED", "A tool header could not be decrypted.");
    }
  }

  private decryptDraftHeader(row: DraftHeaderRow): HttpHeaderInput & { id: string } {
    // No `keyVersion !== 1` guard.
    //
    // `EncryptionKeyring.keyFor` already raises for a version this deployment does not hold and
    // never falls back to another key, so the guard only ever rejected a legitimately rotated
    // row that this deployment CAN decrypt -- which is exactly the state the rotation tooling
    // produces. Removed with the envelope-hash gate that made rotation impossible in the first
    // place; keeping it would have left rotation broken by a second mechanism.
    try {
      return {
        id: row.id,
        name: row.name,
        value: this.encryption.decrypt({
          ciphertext: row.valueCiphertext, iv: row.valueIv, tag: row.valueTag, keyVersion: row.keyVersion,
        }, toolDraftHeaderAad(row.orgId, row.toolId, row.draftId, row.id)),
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, "TOOL_DRAFT_HEADER_DECRYPTION_FAILED", "A tool draft header could not be decrypted.");
    }
  }

  private async replaceParentHeaders(tx: any, orgId: string, toolId: string, headers: HttpHeaderInput[], now: Date): Promise<void> {
    await tx.delete(toolHttpHeaders).where(and(eq(toolHttpHeaders.orgId, orgId), eq(toolHttpHeaders.toolId, toolId)));
    if (!headers.length) return;
    await tx.insert(toolHttpHeaders).values(headers.map((header, position) => {
      const id = header.id ?? newId("toolPart");
      const encrypted = this.encryption.encrypt(header.value, toolHeaderAad(orgId, toolId, id));
      return {
        id, orgId, toolId, name: header.name,
        valueCiphertext: encrypted.ciphertext, valueIv: encrypted.iv, valueTag: encrypted.tag,
        keyVersion: encrypted.keyVersion, position, createdAt: now, updatedAt: now,
      };
    }));
  }

  private async replaceDraftHeaders(
    tx: any,
    orgId: string,
    toolId: string,
    draftId: string,
    headers: HttpHeaderInput[],
    now: Date,
  ): Promise<void> {
    await tx.delete(toolDraftHttpHeaders).where(and(eq(toolDraftHttpHeaders.orgId, orgId), eq(toolDraftHttpHeaders.draftId, draftId)));
    if (!headers.length) return;
    await tx.insert(toolDraftHttpHeaders).values(headers.map((header, position) => {
      const id = header.id ?? newId("toolDraftHeader");
      const encrypted = this.encryption.encrypt(header.value, toolDraftHeaderAad(orgId, toolId, draftId, id));
      return {
        id, orgId, toolId, draftId, name: header.name,
        valueCiphertext: encrypted.ciphertext, valueIv: encrypted.iv, valueTag: encrypted.tag,
        keyVersion: encrypted.keyVersion, position, createdAt: now, updatedAt: now,
      };
    }));
  }

  private groupByTool<T extends { toolId: string }>(rows: T[]): Map<string, T[]> {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
      const list = grouped.get(row.toolId) ?? [];
      list.push(row);
      grouped.set(row.toolId, list);
    }
    return grouped;
  }

  private groupByDraft<T extends { draftId: string }>(rows: T[]): Map<string, T[]> {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
      const list = grouped.get(row.draftId) ?? [];
      list.push(row);
      grouped.set(row.draftId, list);
    }
    return grouped;
  }

  private async resolveCredentialId(tx: any, orgId: string, value: string): Promise<string | null> {
    if (value === "none") return null;
    const [credential] = await tx.select({ id: organizationCredentials.id }).from(organizationCredentials)
      .where(and(eq(organizationCredentials.id, value), eq(organizationCredentials.orgId, orgId), isNull(organizationCredentials.deletedAt)))
      .limit(1).for("share");
    if (!credential) throw Errors.notFound("credential");
    return credential.id;
  }

  private async assertAssistantReferences(tx: any, orgId: string, document: ToolDocument): Promise<void> {
    const ids = [...new Set(document.handoff.destinations
      .filter((destination) => destination.type === "assistant" && destination.assistantId.length > 0)
      .map((destination) => destination.assistantId))];
    if (!ids.length) return;
    const owned = await tx.select({ id: assistants.id }).from(assistants)
      .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt), inArray(assistants.id, ids)))
      .for("share");
    const found = new Set(owned.map((row: { id: string }) => row.id));
    const missing = ids.filter((assistantId) => !found.has(assistantId));
    if (missing.length) throw Errors.notFound("assistant");
  }

  private prepareIdempotency(input: IdempotencyInput) {
    let key: string;
    try { key = validateIdempotencyKey(input.key); }
    catch (error) { throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", error instanceof Error ? error.message : "Invalid Idempotency-Key."); }
    return { key, route: input.route, hash: requestHash(input.request) };
  }

  private async findIdempotentTool(
    orgId: string,
    key: string,
    route: string,
    hash: string,
    principal?: Principal,
  ): Promise<ToolWithRevision | undefined> {
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key), sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request.", { route });
    if (row.resourceType === "tool" && row.resourceId) {
      try { return await this.get(orgId, row.resourceId, principal); }
      catch (error) {
        if (error instanceof ApiError && error.statusCode === 404) throw Errors.conflict("IDEMPOTENT_RESOURCE_GONE", "The tool created by this idempotent request no longer exists.");
        throw error;
      }
    }
    throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
  }


  private async appendEvents(tx: any, context: WriteContext, orgId: string, eventType: OrganizationScopedEventType, toolId: string, metadata: Record<string, unknown>) {
    const actorType = context.principal.authType === "apiKey" ? "api_key" : "user";
    const actorId = context.principal.userId ?? context.principal.apiKeyId ?? context.principal.actorId;
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, actorType, actorId, action: eventType,
      resourceType: "tool", resourceId: toolId, requestId: context.requestId, metadata,
    });
    await emitPlatformEvent(tx, {
      orgId, type: eventType, aggregateId: toolId,
      payload: { id: toolId, ...metadata },
    });
  }
}
