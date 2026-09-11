import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, gt, gte, isNull, lt, lte, sql, type SQL } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  idempotencyKeys,
  structuredOutputRevisions,
  structuredOutputs,
} from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey, type IdempotencyInput } from "../idempotency/idempotency.js";
import { StructuredOutputBindingService } from "./structured-output-binding.service.js";
import {
  assertDefinitionExecutable,
  refuseWorkflowIds,
  type CreateStructuredOutputInput,
  type ExtractionModel,
  type StructuredOutputDefinition,
  type UpdateStructuredOutputInput,
} from "./structured-output.schemas.js";
import { rootSchemaType } from "./structured-output-schema.js";
import type {
  DashboardStructuredOutputEntity,
  StructuredOutputEntity,
  StructuredOutputPage,
  StructuredOutputWithRevision,
} from "./structured-output.types.js";
import type { StructuredOutputListQuery } from "./structured-output.schemas.js";

type StructuredOutputRow = typeof structuredOutputs.$inferSelect;

type WriteContext = {
  principal: Principal;
  requestId?: string;
};

class IdempotencyRaceError extends Error {}

/**
 * The Structured Output domain.
 *
 * Everything a definition can have done to it happens here, and both API surfaces -- the public
 * `/structured-output` routes and the dashboard's own -- call these methods rather than
 * reimplementing the rules. The dashboard differs only in what it is allowed to SEE (its own
 * draft state) and in carrying an ETag; never in what a write means.
 *
 * ## The two invariants this service exists to keep
 *
 * 1. Every stored definition is one the worker can actually execute. Validation happens on the
 *    MERGED definition, so a partial update cannot assemble something no single request would
 *    have been allowed to create.
 * 2. Every executable definition ever stored is recoverable. A write that changes execution
 *    mints an immutable revision, and a Call pins the revision it ran, so a historical result
 *    can always be explained even after the definition is edited or deleted.
 */
@Injectable()
export class StructuredOutputService {
  constructor(
    private readonly database: Database,
    private readonly bindings: StructuredOutputBindingService,
  ) {}

  async create(
    orgId: string,
    input: CreateStructuredOutputInput,
    context: WriteContext,
    idempotency?: IdempotencyInput,
  ): Promise<StructuredOutputWithRevision> {
    refuseWorkflowIds(input.workflowIds);

    const idem = idempotency ? this.prepareIdempotency(idempotency) : undefined;
    if (idem) {
      const replay = await this.findIdempotent(orgId, idem.key, idem.route, idem.hash, context.principal);
      if (replay) return replay;
    }

    const definition = this.toDefinition({
      name: input.name,
      description: input.description ?? "",
      type: input.type,
      schema: input.schema,
      regex: input.regex ?? null,
      model: input.model ?? null,
      compliancePlan: input.compliancePlan ?? {},
      // `null` and `[]` are the same instruction -- no user-defined gate -- and the column is
      // NOT NULL so nothing downstream has to decide what a null gate would have meant.
      conditions: input.conditions ?? [],
    });
    assertDefinitionExecutable(definition);

    const id = newId("structuredOutput");
    try {
      await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);
        if (idem) await this.reserveIdempotency(tx, orgId, idem, id, now);

        await tx.insert(structuredOutputs).values({
          id,
          orgId,
          createdByUserId: context.principal.userId ?? null,
          name: definition.name,
          description: definition.description,
          type: definition.type,
          schema: definition.schema,
          regex: definition.regex,
          model: definition.model,
          compliancePlan: definition.compliancePlan,
          conditions: definition.conditions,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        });

        const revisionId = await this.mintRevisionTx(tx, orgId, id, definition, now);
        await tx.update(structuredOutputs)
          .set({ currentRevisionId: revisionId })
          .where(and(eq(structuredOutputs.orgId, orgId), eq(structuredOutputs.id, id)));

        const attachment = input.assistantIds
          ? await this.bindings.setAssistantsForOutputTx(
            tx, orgId, id, input.assistantIds, now, context.principal.userId ?? undefined,
          )
          : { attached: [], detached: [] };

        await this.appendEvents(tx, context, orgId, "structured_output.created", id, {
          name: definition.name,
          type: definition.type,
          revisionId,
          attachedAssistantCount: attachment.attached.length,
        });
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idem) {
        const replay = await this.findIdempotent(orgId, idem.key, idem.route, idem.hash, context.principal);
        if (replay) return replay;
        throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
      }
      throw error;
    }

    return this.get(orgId, id, context.principal);
  }

  async get(orgId: string, id: string, principal?: Principal): Promise<StructuredOutputWithRevision> {
    const row = await this.requireRow(orgId, id);
    const entity = await this.present(orgId, [row], principal);
    return { entity: entity[0]!, revision: row.revision };
  }

  async getDashboard(orgId: string, id: string, principal: Principal): Promise<DashboardStructuredOutputEntity> {
    const row = await this.requireRow(orgId, id);
    const [entity] = await this.presentDashboard(orgId, [row], principal);
    return entity!;
  }

  /**
   * List, with the reference platform's filter set.
   *
   * Page/limit rather than a cursor, because that is the contract a client written against the
   * reference SDK sends. It is bounded (1000) and every ordering column is indexed, so the
   * OFFSET stays over an index rather than becoming a scan of the organization's history.
   */
  async list(
    orgId: string,
    query: StructuredOutputListQuery,
    principal?: Principal,
  ): Promise<StructuredOutputPage<StructuredOutputEntity>> {
    const { rows, totalItems } = await this.queryPage(orgId, query);
    const results = await this.present(orgId, rows, principal);
    return { results, metadata: this.pageMetadata(query, totalItems) };
  }

  async listDashboard(
    orgId: string,
    query: StructuredOutputListQuery,
    principal: Principal,
  ): Promise<StructuredOutputPage<DashboardStructuredOutputEntity>> {
    const { rows, totalItems } = await this.queryPage(orgId, query);
    const results = await this.presentDashboard(orgId, rows, principal);
    return { results, metadata: this.pageMetadata(query, totalItems) };
  }

  /**
   * Update a definition.
   *
   * `schemaOverride` gates ONE thing: changing the schema's top-level type. That is the change
   * which silently invalidates every historical result's shape -- a `boolean` output becoming
   * an `object` makes every stored `true` meaningless to a consumer reading the field -- so it
   * requires the caller to say so explicitly. Nested schema edits do not require it, matching
   * the reference platform, whose parameter description is specifically about the top level.
   */
  async update(
    orgId: string,
    id: string,
    input: UpdateStructuredOutputInput,
    context: WriteContext,
    options: { schemaOverride: boolean; expectedRevision?: number },
  ): Promise<StructuredOutputWithRevision> {
    refuseWorkflowIds(input.workflowIds);

    await this.database.db.transaction(async (tx) => {
      const [current] = await tx.select().from(structuredOutputs).where(and(
        eq(structuredOutputs.orgId, orgId),
        eq(structuredOutputs.id, id),
        isNull(structuredOutputs.deletedAt),
      )).limit(1).for("update");
      if (!current) throw Errors.notFound("structured_output");
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision: options.expectedRevision, currentRevision: current.revision });
      }

      const now = await databaseAuthorityNow(tx);
      const nextType = input.type ?? current.type;

      /**
       * A type change rewrites which of `regex` and `model` are legal.
       *
       * Switching to `regex` while a model configuration is stored would leave configuration
       * the worker ignores, and switching to `ai` while a pattern is stored would do the same.
       * Both are cleared HERE rather than refused, because the caller has stated the new type
       * and clearing is the only coherent reading of that instruction -- but only when the type
       * actually changed, so an ordinary rename never silently drops configuration.
       */
      const typeChanged = nextType !== current.type;
      const merged = this.toDefinition({
        name: input.name ?? current.name,
        description: input.description ?? current.description,
        type: nextType,
        schema: input.schema ?? current.schema,
        regex: input.regex ?? (typeChanged && nextType === "ai" ? null : current.regex),
        model: input.model === null
          ? null
          : (input.model ?? (typeChanged && nextType === "regex" ? null : (current.model as ExtractionModel | null))),
        compliancePlan: input.compliancePlan ?? current.compliancePlan,
        conditions: input.conditions === undefined ? current.conditions : (input.conditions ?? []),
      });
      assertDefinitionExecutable(merged);

      if (input.schema !== undefined) {
        const currentType = rootSchemaType(current.schema);
        const nextSchemaType = rootSchemaType(merged.schema);
        if (currentType !== nextSchemaType && !options.schemaOverride) {
          throw Errors.conflict(
            "STRUCTURED_OUTPUT_SCHEMA_TYPE_CHANGE_REFUSED",
            "Changing the schema's top-level type would invalidate the shape of every result already extracted for this output. Retry with ?schemaOverride=true to confirm.",
            { currentType, requestedType: nextSchemaType },
          );
        }
      }

      const revisionId = await this.mintRevisionTx(tx, orgId, id, merged, now);
      const updated = await tx.update(structuredOutputs).set({
        name: merged.name,
        description: merged.description,
        type: merged.type,
        schema: merged.schema,
        regex: merged.regex,
        model: merged.model,
        compliancePlan: merged.compliancePlan,
        conditions: merged.conditions,
        currentRevisionId: revisionId,
        revision: current.revision + 1,
        updatedAt: now,
      }).where(and(
        eq(structuredOutputs.orgId, orgId),
        eq(structuredOutputs.id, id),
        eq(structuredOutputs.revision, current.revision),
        isNull(structuredOutputs.deletedAt),
      )).returning({ revision: structuredOutputs.revision });
      if (updated.length !== 1) throw Errors.preconditionFailed({ expectedRevision: current.revision });

      const attachment = input.assistantIds !== undefined
        ? await this.bindings.setAssistantsForOutputTx(
          tx, orgId, id, input.assistantIds, now, context.principal.userId ?? undefined,
        )
        : { attached: [], detached: [] };

      await this.appendEvents(tx, context, orgId, "structured_output.updated", id, {
        changedFields: Object.keys(input).filter((key) => key !== "workflowIds").sort(),
        revisionId,
        revision: current.revision + 1,
        attachedAssistantCount: attachment.attached.length,
        detachedAssistantCount: attachment.detached.length,
      });
    });

    return this.get(orgId, id, context.principal);
  }

  /**
   * Delete a definition, returning it as the reference platform does.
   *
   * Soft, and deliberately so. Historical Calls keep results that name this output, and those
   * results resolve their name and their meaning through the immutable revision they pinned --
   * which a hard delete would take with it. The row stays, every read path filters it, and the
   * id can never be reused because ids are minted, not chosen.
   *
   * Attachments are removed in the same transaction rather than blocking the delete: the
   * customer has said to delete it, and leaving an Assistant pointing at a deleted definition
   * would be a dangling reference that the next publish would have to resolve somehow.
   */
  async delete(
    orgId: string,
    id: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<StructuredOutputEntity> {
    const existing = await this.get(orgId, id, context.principal);

    await this.database.db.transaction(async (tx) => {
      const [current] = await tx.select().from(structuredOutputs).where(and(
        eq(structuredOutputs.orgId, orgId),
        eq(structuredOutputs.id, id),
        isNull(structuredOutputs.deletedAt),
      )).limit(1).for("update");
      if (!current) throw Errors.notFound("structured_output");
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
      }

      const now = await databaseAuthorityNow(tx);
      const detachedFrom = await this.bindings.detachEverywhereTx(tx, orgId, id, now);

      await tx.update(structuredOutputs).set({
        deletedAt: now,
        deletedByUserId: context.principal.userId ?? null,
        revision: current.revision + 1,
        updatedAt: now,
      }).where(and(eq(structuredOutputs.orgId, orgId), eq(structuredOutputs.id, id)));

      await this.appendEvents(tx, context, orgId, "structured_output.deleted", id, {
        name: current.name,
        detachedAssistantCount: detachedFrom.length,
      });
    });

    return existing.entity;
  }

  /* --------------------------------------------------------------------------------- */

  /**
   * Record what this definition means, immutably, if it is not already recorded.
   *
   * Deduplicated by content hash: renaming an output and renaming it back reuses the first
   * revision rather than minting a third identical one, so revision history stays a record of
   * distinct MEANINGS rather than of keystrokes.
   */
  private async mintRevisionTx(
    tx: TransactionLike,
    orgId: string,
    structuredOutputId: string | null,
    definition: StructuredOutputDefinition,
    now: Date,
  ): Promise<string> {
    const canonical = canonicalDefinition(definition);
    const definitionHash = sha256Hex(canonicalJson(canonical));

    const existing = await tx.select({ id: structuredOutputRevisions.id })
      .from(structuredOutputRevisions)
      .where(and(
        eq(structuredOutputRevisions.orgId, orgId),
        eq(structuredOutputRevisions.definitionHash, definitionHash),
        structuredOutputId === null
          ? isNull(structuredOutputRevisions.structuredOutputId)
          : eq(structuredOutputRevisions.structuredOutputId, structuredOutputId),
      )).limit(1);
    if (existing[0]) return existing[0].id;

    const id = newId("structuredOutputRevision");
    const [inserted] = await tx.insert(structuredOutputRevisions).values({
      id,
      orgId,
      structuredOutputId,
      definition: canonical,
      definitionHash,
      name: definition.name,
      type: definition.type,
      createdAt: now,
    }).onConflictDoNothing().returning({ id: structuredOutputRevisions.id });
    if (inserted) return inserted.id;

    // Lost a race against a concurrent writer of the identical definition. Its row is as good
    // as the one this transaction would have written, which is the point of hashing content.
    const [raced] = await tx.select({ id: structuredOutputRevisions.id })
      .from(structuredOutputRevisions)
      .where(and(
        eq(structuredOutputRevisions.orgId, orgId),
        eq(structuredOutputRevisions.definitionHash, definitionHash),
        structuredOutputId === null
          ? isNull(structuredOutputRevisions.structuredOutputId)
          : eq(structuredOutputRevisions.structuredOutputId, structuredOutputId),
      )).limit(1);
    if (!raced) throw new ApiError(500, "STRUCTURED_OUTPUT_REVISION_UNRESOLVED", "A structured output revision could not be established.");
    return raced.id;
  }

  /**
   * Mint an immutable revision for an INLINE definition.
   *
   * Exposed for the artifact plan and for transient runs: an inline definition gets the same
   * durable identity a saved one has, without becoming a saved resource.
   */
  async mintInlineRevisionTx(
    tx: TransactionLike,
    orgId: string,
    definition: StructuredOutputDefinition,
    now: Date,
  ): Promise<string> {
    assertDefinitionExecutable(definition);
    return this.mintRevisionTx(tx, orgId, null, definition, now);
  }

  private toDefinition(input: {
    name: string;
    description: string;
    type: "ai" | "regex";
    schema: Record<string, unknown>;
    regex: string | null;
    model: StructuredOutputDefinition["model"];
    compliancePlan: StructuredOutputDefinition["compliancePlan"];
    conditions: StructuredOutputDefinition["conditions"];
  }): StructuredOutputDefinition {
    return {
      name: input.name,
      description: input.description,
      type: input.type,
      schema: input.schema,
      regex: input.regex,
      model: input.model,
      compliancePlan: input.compliancePlan,
      conditions: input.conditions,
    };
  }

  private async requireRow(orgId: string, id: string): Promise<StructuredOutputRow> {
    const [row] = await this.database.db.select().from(structuredOutputs).where(and(
      eq(structuredOutputs.orgId, orgId),
      eq(structuredOutputs.id, id),
      isNull(structuredOutputs.deletedAt),
    )).limit(1);
    if (!row) throw Errors.notFound("structured_output");
    return row;
  }

  private async queryPage(
    orgId: string,
    query: StructuredOutputListQuery,
  ): Promise<{ rows: StructuredOutputRow[]; totalItems: number }> {
    const conditions: SQL<unknown>[] = [
      eq(structuredOutputs.orgId, orgId),
      isNull(structuredOutputs.deletedAt),
    ];
    if (query.id) conditions.push(eq(structuredOutputs.id, query.id));
    if (query.name) conditions.push(eq(structuredOutputs.name, query.name));
    if (query.createdAtGt) conditions.push(gt(structuredOutputs.createdAt, new Date(query.createdAtGt)));
    if (query.createdAtLt) conditions.push(lt(structuredOutputs.createdAt, new Date(query.createdAtLt)));
    if (query.createdAtGe) conditions.push(gte(structuredOutputs.createdAt, new Date(query.createdAtGe)));
    if (query.createdAtLe) conditions.push(lte(structuredOutputs.createdAt, new Date(query.createdAtLe)));
    if (query.updatedAtGt) conditions.push(gt(structuredOutputs.updatedAt, new Date(query.updatedAtGt)));
    if (query.updatedAtLt) conditions.push(lt(structuredOutputs.updatedAt, new Date(query.updatedAtLt)));
    if (query.updatedAtGe) conditions.push(gte(structuredOutputs.updatedAt, new Date(query.updatedAtGe)));
    if (query.updatedAtLe) conditions.push(lte(structuredOutputs.updatedAt, new Date(query.updatedAtLe)));

    const where = and(...conditions)!;
    const [{ count = 0 } = { count: 0 }] = await this.database.db
      .select({ count: sql<number>`count(*)::int` })
      .from(structuredOutputs)
      .where(where);

    if (query.limit === 0) return { rows: [], totalItems: count };

    /**
     * `id` is the tiebreaker on every ordering.
     *
     * Two definitions created in the same transaction share a timestamp, and without a
     * deterministic second key the same row could appear on two pages while another appeared
     * on none. Ids are ULID-based, so ordering by id also orders by creation.
     */
    const direction = query.sortOrder === "ASC" ? asc : desc;
    const rows = await this.database.db.select().from(structuredOutputs)
      .where(where)
      .orderBy(direction(structuredOutputs.createdAt), direction(structuredOutputs.id))
      .limit(query.limit)
      .offset((query.page - 1) * query.limit);

    return { rows, totalItems: count };
  }

  private pageMetadata(query: StructuredOutputListQuery, totalItems: number): StructuredOutputPage<never>["metadata"] {
    const itemsPerPage = query.limit;
    const totalPages = itemsPerPage === 0 ? 0 : Math.ceil(totalItems / itemsPerPage);
    return {
      itemsPerPage,
      totalItems,
      currentPage: query.page,
      totalPages,
      hasNextPage: query.page < totalPages,
      sortOrder: query.sortOrder,
    };
  }

  /**
   * Serialize rows, resolving attachments in ONE query for the whole page.
   *
   * Per-row lookups here would be the classic N+1: a hundred definitions would mean a hundred
   * round trips, on an endpoint whose default page size is a hundred.
   */
  private async present(
    orgId: string,
    rows: readonly StructuredOutputRow[],
    principal?: Principal,
  ): Promise<StructuredOutputEntity[]> {
    if (rows.length === 0) return [];
    const assistantIds = await this.bindings.effectiveAssistantIds(
      orgId,
      rows.map((row) => row.id),
      principal?.userId ?? undefined,
    );
    return rows.map((row) => serializeStructuredOutput(row, assistantIds.get(row.id) ?? []));
  }

  private async presentDashboard(
    orgId: string,
    rows: readonly StructuredOutputRow[],
    principal: Principal,
  ): Promise<DashboardStructuredOutputEntity[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const [effective, published] = await Promise.all([
      this.bindings.effectiveAssistantIds(orgId, ids, principal.userId ?? undefined),
      this.bindings.publishedAssistantIds(orgId, ids),
    ]);
    return rows.map((row) => {
      const mine = effective.get(row.id) ?? [];
      const shared = published.get(row.id) ?? [];
      return {
        ...serializeStructuredOutput(row, mine),
        publishedAssistantIds: shared,
        hasUnpublishedAssistantChanges: canonicalJson(mine) !== canonicalJson(shared),
        revision: row.revision,
      };
    });
  }

  private prepareIdempotency(input: IdempotencyInput) {
    let key: string;
    try {
      key = validateIdempotencyKey(input.key);
    } catch (error) {
      throw new ApiError(400, "INVALID_IDEMPOTENCY_KEY", error instanceof Error ? error.message : "Invalid Idempotency-Key.");
    }
    return { key, route: input.route, hash: requestHash(input.request) };
  }

  private async reserveIdempotency(
    tx: TransactionLike,
    orgId: string,
    idem: { key: string; route: string; hash: string },
    resourceId: string,
    now: Date,
  ): Promise<void> {
    await tx.delete(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, idem.route),
      eq(idempotencyKeys.key, idem.key),
      sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
    ));
    const reserved = await tx.insert(idempotencyKeys).values({
      id: newId("idempotency"),
      orgId,
      key: idem.key,
      route: idem.route,
      requestHash: idem.hash,
      resourceType: "structured_output",
      resourceId,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
    }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
    if (!reserved.length) throw new IdempotencyRaceError();
  }

  private async findIdempotent(
    orgId: string,
    key: string,
    route: string,
    hash: string,
    principal: Principal,
  ): Promise<StructuredOutputWithRevision | undefined> {
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, route),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) {
      throw Errors.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used with a different request.",
        { route },
      );
    }
    if (row.resourceType === "structured_output" && row.resourceId) {
      try {
        return await this.get(orgId, row.resourceId, principal);
      } catch (error) {
        if (error instanceof ApiError && error.statusCode === 404) {
          throw Errors.conflict("IDEMPOTENT_RESOURCE_GONE", "The resource created by this idempotent request no longer exists.");
        }
        throw error;
      }
    }
    throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
  }

  /**
   * Audit row and outbox event, in the caller's transaction.
   *
   * Metadata carries identifiers, names and counts only. A schema, a prompt or a regex pattern
   * is customer configuration that has no business in an event payload that is replayed and
   * retained.
   */
  private async appendEvents(
    tx: TransactionLike,
    context: WriteContext,
    orgId: string,
    eventType: "structured_output.created" | "structured_output.updated" | "structured_output.deleted",
    structuredOutputId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: context.principal.authType === "session" ? "user" : "api_key",
      actorId: context.principal.actorId,
      action: eventType,
      resourceType: "structured_output",
      resourceId: structuredOutputId,
      requestId: context.requestId,
      metadata,
    });
    await emitPlatformEvent(tx, {
      orgId,
      type: eventType,
      aggregateId: structuredOutputId,
      payload: { id: structuredOutputId, ...metadata },
    });
  }
}

type TransactionLike = any;

/**
 * The bytes a revision hashes.
 *
 * Exactly the fields that change what an extraction DOES: the name and description because
 * custom prompts can interpolate them, the schema and regex because they decide the result, the
 * model because it decides who produces it, the conditions because they decide whether it runs
 * at all, and the compliance plan because it decides whether the result may be stored.
 *
 * Attachment is deliberately absent: which Assistants run an output is not part of what the
 * output MEANS, and including it would mint a revision every time an Assistant was attached.
 */
function canonicalDefinition(definition: StructuredOutputDefinition): Record<string, unknown> {
  return {
    name: definition.name,
    description: definition.description,
    type: definition.type,
    schema: definition.schema,
    regex: definition.regex,
    model: definition.model,
    compliancePlan: definition.compliancePlan,
    conditions: definition.conditions,
  };
}

export function serializeStructuredOutput(
  row: StructuredOutputRow,
  assistantIds: readonly string[],
): StructuredOutputEntity {
  return {
    id: row.id,
    orgId: row.orgId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    type: row.type,
    schema: row.schema,
    ...(row.regex ? { regex: row.regex } : {}),
    ...(row.model ? { model: row.model as StructuredOutputEntity["model"] } : {}),
    ...(Object.keys(row.compliancePlan ?? {}).length ? { compliancePlan: row.compliancePlan } : {}),
    conditions: row.conditions,
    assistantIds: [...assistantIds],
  };
}
