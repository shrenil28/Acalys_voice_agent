import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { squadCompositionKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  assistants,
  auditEvents,
  idempotencyKeys,
  squadHandoffDestinations,
  squadHandoffTools,
  squadMembers,
  squads,
} from "../../common/db/schema.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey, type IdempotencyInput } from "../idempotency/idempotency.js";
import type {
  CreateSquadInput,
  PatchSquadInput,
  ReplaceSquadCompositionInput,
  SquadListQuery,
  SquadMemberInput,
} from "./squad.schemas.js";
import { resolveEntryMemberName } from "./squad.schemas.js";
import {
  assertProviderCompliance,
  providerComplianceIssues,
  type ProviderSelections,
} from "../model-catalog/provider-compliance.js";
import { readComplianceModeTx } from "../structured-outputs/compliance-policy.service.js";
import { toInternalSquad, type PublicSquadInput, type PublicSquadListQuery } from "./public-squad.schemas.js";
import type {
  SquadEntity,
  SquadHandoffToolEntity,
  SquadMemberEntity,
  SquadWithRevision,
  WriteContext,
} from "./squad.types.js";

/**
 * Two writers reserved the same Idempotency-Key concurrently.
 *
 * Thrown to unwind the transaction so the winner's row is the only one, then
 * caught outside it -- the loser re-reads and returns the winner's result rather
 * than reporting a conflict for a request that did succeed.
 */
class IdempotencyRaceError extends Error {}

/** How long a reserved key is replayable before the row is collected. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

type SquadEventType =
  | "squad.created"
  | "squad.updated"
  | "squad.composition_replaced"
  | "squad.deleted";

const CursorSchema = z.object({ createdAt: z.string(), id: z.string() }).strict();
type Cursor = z.infer<typeof CursorSchema>;

function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): Cursor | undefined {
  if (!value) return undefined;
  try {
    return CursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    // An unreadable cursor is a client error, not a reason to silently serve
    // page one -- which would look like the list restarting at random.
    throw Errors.validation({ cursor: "Malformed cursor." });
  }
}

function actor(context: WriteContext): { actorType: string; actorId: string } {
  return context.principal.userId
    ? { actorType: "user", actorId: context.principal.userId }
    : { actorType: "api_key", actorId: context.principal.apiKeyId ?? "unknown" };
}

@Injectable()
export class SquadService {
  constructor(private readonly database: Database) {}

  /* ---------------------------------------------------------------------- */
  /* Reads                                                                   */
  /* ---------------------------------------------------------------------- */

  async list(orgId: string, query: SquadListQuery) {
    const cursor = decodeCursor(query.cursor);
    const filters: SQL<unknown>[] = [eq(squads.orgId, orgId), isNull(squads.deletedAt)];
    if (query.search) {
      // Bound parameter, never interpolated: the search term is user input.
      filters.push(sql`${squads.name} ILIKE ${`%${query.search}%`}`);
    }
    if (cursor) {
      // Keyset, not OFFSET: a Squad created while the user pages must not shift
      // every later page by one and hide a row.
      filters.push(
        or(
          lt(squads.createdAt, new Date(cursor.createdAt)),
          and(eq(squads.createdAt, new Date(cursor.createdAt)), lt(squads.id, cursor.id)),
        )!,
      );
    }

    const rows = await this.database.db
      .select()
      .from(squads)
      .where(and(...filters))
      .orderBy(desc(squads.createdAt), desc(squads.id))
      .limit(query.limit + 1);

    const page = rows.slice(0, query.limit);
    const [total] = await this.database.db
      .select({ count: sql<number>`count(*)::int` })
      .from(squads)
      .where(and(eq(squads.orgId, orgId), isNull(squads.deletedAt)));

    const entities = await this.hydrate(orgId, page);
    const last = rows.length > query.limit ? page[page.length - 1] : undefined;
    return {
      items: entities,
      totalCount: total?.count ?? 0,
      nextCursor: last
        ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
        : undefined,
    };
  }

  /** Exact filters exposed by the verified public GET /squad contract. */
  async listPublic(orgId: string, query: PublicSquadListQuery): Promise<SquadEntity[]> {
    if (query.idAny?.length === 0 || query.limit === 0) return [];
    const filters: SQL<unknown>[] = [eq(squads.orgId, orgId), isNull(squads.deletedAt)];
    if (query.idAny) filters.push(inArray(squads.id, query.idAny));
    if (query.createdAtGt) filters.push(gt(squads.createdAt, new Date(query.createdAtGt)));
    if (query.createdAtLt) filters.push(lt(squads.createdAt, new Date(query.createdAtLt)));
    if (query.createdAtGe) filters.push(gte(squads.createdAt, new Date(query.createdAtGe)));
    if (query.createdAtLe) filters.push(lte(squads.createdAt, new Date(query.createdAtLe)));
    if (query.updatedAtGt) filters.push(gt(squads.updatedAt, new Date(query.updatedAtGt)));
    if (query.updatedAtLt) filters.push(lt(squads.updatedAt, new Date(query.updatedAtLt)));
    if (query.updatedAtGe) filters.push(gte(squads.updatedAt, new Date(query.updatedAtGe)));
    if (query.updatedAtLe) filters.push(lte(squads.updatedAt, new Date(query.updatedAtLe)));
    const rows = await this.database.db.select().from(squads)
      .where(and(...filters))
      .orderBy(desc(squads.createdAt), desc(squads.id))
      .limit(query.limit);
    return this.hydrate(orgId, rows);
  }

  async get(orgId: string, id: string): Promise<SquadWithRevision> {
    const [row] = await this.database.db
      .select()
      .from(squads)
      // Org-scoped in the same predicate as the id: a Squad belonging to another
      // organization must be indistinguishable from one that does not exist.
      .where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)))
      .limit(1);
    if (!row) throw Errors.notFound("squad");
    const [entity] = await this.hydrate(orgId, [row]);
    if (!entity) throw Errors.notFound("squad");
    return { entity, revision: row.revision };
  }

  /**
   * Loads the composition for a page of Squads in three queries.
   *
   * Not one query per Squad, and not one per member: a canvas with forty members
   * would otherwise cost eighty round trips to render a list row.
   */
  private async hydrate(
    orgId: string,
    rows: (typeof squads.$inferSelect)[],
  ): Promise<SquadEntity[]> {
    if (rows.length === 0) return [];
    const squadIds = rows.map((row) => row.id);

    const memberRows = await this.database.db
      .select()
      .from(squadMembers)
      .where(and(eq(squadMembers.orgId, orgId), inArray(squadMembers.squadId, squadIds)))
      .orderBy(asc(squadMembers.position), asc(squadMembers.id));

    const memberIds = memberRows.map((row) => row.id);
    const toolRows = memberIds.length
      ? await this.database.db
          .select()
          .from(squadHandoffTools)
          .where(
            and(
              eq(squadHandoffTools.orgId, orgId),
              inArray(squadHandoffTools.squadMemberId, memberIds),
            ),
          )
          .orderBy(asc(squadHandoffTools.position), asc(squadHandoffTools.id))
      : [];

    const toolIds = toolRows.map((row) => row.id);
    const destinationRows = toolIds.length
      ? await this.database.db
          .select()
          .from(squadHandoffDestinations)
          .where(
            and(
              eq(squadHandoffDestinations.orgId, orgId),
              inArray(squadHandoffDestinations.handoffToolId, toolIds),
            ),
          )
          .orderBy(asc(squadHandoffDestinations.position), asc(squadHandoffDestinations.id))
      : [];

    const destinationsByTool = new Map<string, SquadHandoffToolEntity["destinations"]>();
    for (const row of destinationRows) {
      const list = destinationsByTool.get(row.handoffToolId) ?? [];
      list.push({
        id: row.id,
        kind: row.destinationKind,
        toMemberName: row.toMemberName,
        toAssistantId: row.toAssistantId,
        toSquadId: row.toSquadId,
        entryMemberName: row.entryMemberName,
        server: row.server ?? null,
        transientSquad: row.transientSquad ?? null,
        parameters: row.parameters ?? {},
        assistantOverrides: row.assistantOverrides ?? {},
        squadOverrides: row.squadOverrides ?? {},
        // `?? null` rather than `?? {}`: an absent plan inherits the tool's, and an empty one
        // does not. Collapsing them here would erase the distinction the column exists for.
        contextEngineeringPlan: row.contextEngineeringPlan ?? null,
        variableExtractionPlan: row.variableExtractionPlan ?? null,
        condition: row.condition,
        message: row.message,
      });
      destinationsByTool.set(row.handoffToolId, list);
    }

    const toolsByMember = new Map<string, SquadHandoffToolEntity[]>();
    for (const row of toolRows) {
      const list = toolsByMember.get(row.squadMemberId) ?? [];
      list.push({
        id: row.id,
        name: row.name,
        parameters: row.functionParameters ?? { type: "object", properties: {}, additionalProperties: false },
        defaultResultMessage: row.defaultResultMessage,
        messages: row.messages,
        rejectionPlan: row.rejectionPlan,
        contextEngineeringPlan: row.contextEngineeringPlan,
        variableExtractionPlan: row.variableExtractionPlan,
        variableAliases: row.variableAliases ?? [],
        destinations: destinationsByTool.get(row.id) ?? [],
      });
      toolsByMember.set(row.squadMemberId, list);
    }

    const membersBySquad = new Map<string, SquadMemberEntity[]>();
    for (const row of memberRows) {
      const list = membersBySquad.get(row.squadId) ?? [];
      list.push({
        id: row.id,
        assistantId: row.assistantId,
        transientAssistant: row.transientAssistant ?? null,
        memberName: row.memberName,
        assistantOverrides: row.assistantOverrides,
        description: row.description,
        canvasX: row.canvasX,
        canvasY: row.canvasY,
        handoffTools: toolsByMember.get(row.id) ?? [],
      });
      membersBySquad.set(row.squadId, list);
    }

    return rows.map((row) => {
      const members = membersBySquad.get(row.id) ?? [];
      return {
        id: row.id,
        name: row.name,
        // Derived rather than stored twice: `entry_assistant_id` is what the
        // database can enforce a foreign key on, and the name is how the rest of
        // the graph addresses members. Keeping both columns would let them drift.
        entryMemberName:
          members.find((member) => member.assistantId === row.entryAssistantId)?.memberName ?? "",
        overrides: row.overrides,
        variables: row.variables,
        handoffPolicy: row.handoffPolicy ?? {},
        members,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Writes                                                                  */
  /* ---------------------------------------------------------------------- */

  async create(
    orgId: string,
    input: CreateSquadInput,
    context: WriteContext,
    idempotency?: IdempotencyInput,
  ): Promise<SquadWithRevision> {
    const idem = idempotency
      ? {
          key: validateIdempotencyKey(idempotency.key),
          route: idempotency.route,
          hash: requestHash(idempotency.request),
        }
      : undefined;
    if (idem) {
      const replay = await this.findIdempotent(orgId, idem.key, idem.route, idem.hash);
      if (replay) return replay;
    }

    const id = newId("squad");
    try {
      await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);

        if (idem) {
          await tx.delete(idempotencyKeys).where(
            and(
              eq(idempotencyKeys.orgId, orgId),
              eq(idempotencyKeys.route, idem.route),
              eq(idempotencyKeys.key, idem.key),
              sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
            ),
          );
          const reserved = await tx
            .insert(idempotencyKeys)
            .values({
              id: newId("idempotency"),
              orgId,
              key: idem.key,
              route: idem.route,
              requestHash: idem.hash,
              resourceType: "squad",
              resourceId: id,
              expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
            })
            .onConflictDoNothing()
            .returning({ id: idempotencyKeys.id });
          if (reserved.length === 0) throw new IdempotencyRaceError();
        }

        // Resolved once, here, so the stored entry is always a concrete member name. Leaving
        // it null and defaulting at read time would make a later reorder change who answers on
        // a Squad the author already saved.
        const entryMemberName = resolveEntryMemberName(input.entryMemberName, input.members)!;
        const entryAssistantId = await this.resolveEntryAssistantId(entryMemberName, input.members);
        await this.assertCompositionReferencesTx(tx, orgId, input.members);

        await tx.insert(squads).values({
          id,
          orgId,
          name: input.name,
          entryAssistantId,
          overrides: input.overrides,
          variables: input.variables,
          handoffPolicy: input.handoffPolicy,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        });

        await this.writeComposition(tx, orgId, id, input.members, now);
        await this.appendEvent(tx, context, orgId, "squad.created", id, {
          name: input.name,
          memberCount: input.members.length,
        });
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idem) {
        const replay = await this.findIdempotent(orgId, idem.key, idem.route, idem.hash);
        if (replay) return replay;
        throw Errors.conflict(
          "IDEMPOTENCY_IN_PROGRESS",
          "A request with this Idempotency-Key is already in progress.",
        );
      }
      throw error;
    }

    return this.get(orgId, id);
  }

  async patch(
    orgId: string,
    id: string,
    input: PatchSquadInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<SquadWithRevision> {
    await this.database.db.transaction(async (tx) => {
      const current = await this.lockSquad(tx, orgId, id, expectedRevision);

      let entryAssistantId = current.entryAssistantId;
      if (input.entryMemberName !== undefined) {
        const [member] = await tx
          .select({ assistantId: squadMembers.assistantId })
          .from(squadMembers)
          .where(
            and(
              eq(squadMembers.orgId, orgId),
              eq(squadMembers.squadId, id),
              eq(squadMembers.memberName, input.entryMemberName),
            ),
          )
          .limit(1);
        if (!member) {
          throw Errors.validation({
            entryMemberName: `"${input.entryMemberName}" is not a member of this Squad.`,
          });
        }
        if (!member.assistantId) {
          throw Errors.validation({
            entryMemberName: "The entry member must be a saved Assistant, not a transient one.",
          });
        }
        entryAssistantId = member.assistantId;
      }

      const next = {
        name: input.name ?? current.name,
        entryAssistantId,
        overrides: input.overrides ?? current.overrides,
        variables: input.variables ?? current.variables,
        handoffPolicy: input.handoffPolicy ?? current.handoffPolicy,
      };

      /**
       * A no-op must not burn a revision: an editor that saves an unchanged form would otherwise
       * invalidate every other open editor's ETag for nothing.
       *
       * Compared over EVERY key of `next` rather than a hand-listed subset. The hand-listed
       * version omitted `handoffPolicy`, so a PATCH that changed only the handoff policy matched
       * on all four listed fields, took this early return, and was silently DISCARDED -- HTTP
       * 200, no change, no revision bump. A field added to `next` later would have been the next
       * one to go missing.
       *
       * `canonicalJson` rather than `JSON.stringify`: it sorts keys recursively, so a stored
       * object and an equal one built in a different key order compare as unchanged instead of
       * burning a revision for nothing.
       */
      const unchanged = Object.entries(next).every(([key, value]) =>
        canonicalJson(value) === canonicalJson((current as unknown as Record<string, unknown>)[key]));
      if (unchanged) return;

      await tx
        .update(squads)
        .set({ ...next, revision: current.revision + 1, updatedAt: new Date() })
        .where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)));

      await this.appendEvent(tx, context, orgId, "squad.updated", id, {
        fields: Object.keys(input),
      });
    });

    return this.get(orgId, id);
  }

  /**
   * Replaces the whole graph in one transaction.
   *
   * Delete-then-insert rather than a diff: the editor sends the graph it wants,
   * and reconciling it row by row would need stable client-supplied ids for
   * every member, tool and destination, which the canvas has no reason to own.
   * The advisory lock is what keeps two concurrent replaces from interleaving
   * their deletes and inserts into a graph neither client sent.
   */
  async replaceComposition(
    orgId: string,
    id: string,
    input: ReplaceSquadCompositionInput,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<SquadWithRevision> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [squadCompositionKey(orgId, id)]);
      const current = await this.lockSquad(tx, orgId, id, expectedRevision);
      const now = await databaseAuthorityNow(tx);

      const entryMemberName = resolveEntryMemberName(input.entryMemberName, input.members)!;
      const entryAssistantId = await this.resolveEntryAssistantId(entryMemberName, input.members);
      await this.assertCompositionReferencesTx(tx, orgId, input.members);

      // Cascades from the composite foreign keys remove the tools and
      // destinations, so this is one statement rather than three.
      await tx
        .delete(squadMembers)
        .where(and(eq(squadMembers.orgId, orgId), eq(squadMembers.squadId, id)));

      await this.writeComposition(tx, orgId, id, input.members, now);

      await tx
        .update(squads)
        .set({ entryAssistantId, revision: current.revision + 1, updatedAt: now })
        .where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)));

      await this.appendEvent(tx, context, orgId, "squad.composition_replaced", id, {
        memberCount: input.members.length,
        handoffToolCount: input.members.reduce((sum, m) => sum + m.handoffTools.length, 0),
      });
    });

    return this.get(orgId, id);
  }

  /** Public PATCH replaces the verified mutable resource in one transaction. */
  async replacePublic(
    orgId: string,
    id: string,
    input: PublicSquadInput,
    context: WriteContext,
  ): Promise<SquadWithRevision> {
    await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [squadCompositionKey(orgId, id)]);
      const current = await this.lockSquad(tx, orgId, id);
      const now = await databaseAuthorityNow(tx);
      const translated = toInternalSquad(input);
      const entryMemberName = resolveEntryMemberName(translated.entryMemberName, translated.members)!;
      const entryAssistantId = await this.resolveEntryAssistantId(entryMemberName, translated.members);
      await this.assertCompositionReferencesTx(tx, orgId, translated.members);

      await tx.delete(squadMembers)
        .where(and(eq(squadMembers.orgId, orgId), eq(squadMembers.squadId, id)));
      await this.writeComposition(tx, orgId, id, translated.members, now);
      await tx.update(squads).set({
        name: input.name ?? current.name,
        overrides: input.membersOverrides !== undefined || input.memberOverrides !== undefined
          ? translated.overrides
          : current.overrides,
        entryAssistantId,
        revision: current.revision + 1,
        updatedAt: now,
      }).where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)));
      await this.appendEvent(tx, context, orgId, "squad.composition_replaced", id, {
        memberCount: translated.members.length,
        handoffToolCount: 0,
      });
    });
    return this.get(orgId, id);
  }

  async delete(
    orgId: string,
    id: string,
    context: WriteContext,
    expectedRevision?: number,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const current = await this.lockSquad(tx, orgId, id, expectedRevision);
      await tx
        .update(squads)
        .set({ deletedAt: new Date(), revision: current.revision + 1, updatedAt: new Date() })
        .where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)));
      await this.appendEvent(tx, context, orgId, "squad.deleted", id, { name: current.name });
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Internals                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Takes the row lock and checks the caller's expected revision.
   *
   * `SELECT ... FOR UPDATE` before the check, not after: reading the revision
   * without the lock leaves a window where another transaction commits between
   * the read and the update, and the guard passes against a revision that is
   * already stale.
   */
  private async lockSquad(tx: any, orgId: string, id: string, expectedRevision?: number) {
    const [current] = await tx
      .select()
      .from(squads)
      .where(and(eq(squads.id, id), eq(squads.orgId, orgId), isNull(squads.deletedAt)))
      .limit(1)
      .for("update");
    if (!current) throw Errors.notFound("squad");
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw Errors.preconditionFailed({ expectedRevision, currentRevision: current.revision });
    }
    return current as typeof squads.$inferSelect;
  }

  /**
   * The entry member must be a saved Assistant.
   *
   * `squads.entry_assistant_id` is NOT NULL with an org-scoped foreign key, which
   * is what makes "this Squad starts at an Assistant of this organization"
   * enforceable rather than merely intended -- and a transient member has no row
   * for that key to point at. Rejecting it here names the field; letting it reach
   * the database would surface as a null-violation the caller cannot act on.
   */
  private async resolveEntryAssistantId(
    entryMemberName: string,
    members: readonly SquadMemberInput[],
  ): Promise<string> {
    const entry = members.find((member) => member.memberName === entryMemberName);
    if (!entry) {
      throw Errors.validation({
        entryMemberName: `"${entryMemberName}" is not a member of this Squad.`,
      });
    }
    if (!entry.assistantId) {
      throw Errors.validation({
        entryMemberName: "The entry member must be a saved Assistant, not a transient one.",
      });
    }
    return entry.assistantId;
  }

  /**
   * Inserts members, then tools, then destinations -- three statements total.
   *
   * Ordered because the destination trigger resolves `to_member_name` against
   * the members of the same Squad, so every member has to exist before any
   * destination naming one is inserted.
   */
  private async writeComposition(
    tx: any,
    orgId: string,
    squadId: string,
    members: readonly SquadMemberInput[],
    now: Date,
  ): Promise<void> {
    const memberIdByName = new Map<string, string>();
    const assistantIdByName = new Map<string, string | null>();

    const memberValues = members.map((member, index) => {
      const id = newId("squadMember");
      memberIdByName.set(member.memberName, id);
      assistantIdByName.set(member.memberName, member.assistantId ?? null);
      return {
        id,
        orgId,
        squadId,
        assistantId: member.assistantId ?? null,
        transientAssistant: member.transientAssistant ?? null,
        memberName: member.memberName,
        assistantOverrides: member.assistantOverrides,
        description: member.description,
        position: index,
        canvasX: member.canvasX,
        canvasY: member.canvasY,
        createdAt: now,
        updatedAt: now,
      };
    });
    if (memberValues.length > 0) await tx.insert(squadMembers).values(memberValues);

    const toolValues: (typeof squadHandoffTools.$inferInsert)[] = [];
    const destinationValues: (typeof squadHandoffDestinations.$inferInsert)[] = [];

    for (const member of members) {
      const memberId = memberIdByName.get(member.memberName)!;
      member.handoffTools.forEach((tool, toolIndex) => {
        const toolId = newId("squadHandoffTool");
        toolValues.push({
          id: toolId,
          orgId,
          squadMemberId: memberId,
          name: tool.name,
          functionParameters: tool.parameters,
          defaultResultMessage: tool.defaultResultMessage,
          messages: tool.messages as Record<string, unknown>[],
          rejectionPlan: tool.rejectionPlan,
          contextEngineeringPlan: tool.contextEngineeringPlan,
          variableExtractionPlan: tool.variableExtractionPlan,
          variableAliases: tool.variableAliases,
          position: toolIndex,
          createdAt: now,
          updatedAt: now,
        });

        tool.destinations.forEach((destination, destinationIndex) => {
          destinationValues.push({
            id: newId("squadHandoffDestination"),
            orgId,
            handoffToolId: toolId,
            destinationKind: destination.kind,
            toMemberName: destination.kind === "member" ? destination.toMemberName : null,
            // Carried alongside the name for saved members: the name is how a
            // handoff addresses a member, the id is what the org-scoped foreign
            // key can actually enforce.
            toAssistantId:
              destination.kind === "member"
                ? assistantIdByName.get(destination.toMemberName) ?? null
                : null,
            toSquadId: destination.kind === "squad" ? destination.toSquadId : null,
            // Optional for both Squad kinds: omitted, the caller lands on the target Squad's
            // own entry member, which is what that Squad's author already decided.
            entryMemberName:
              destination.kind === "squad" || destination.kind === "transient-squad"
                ? destination.entryMemberName ?? null
                : null,
            server: destination.kind === "dynamic" ? destination.server : null,
            transientSquad: destination.kind === "transient-squad" ? destination.squad : null,
            parameters: destination.kind === "dynamic" ? destination.parameters : {},
            assistantOverrides: destination.assistantOverrides,
            squadOverrides:
              destination.kind === "squad" || destination.kind === "transient-squad"
                ? destination.squadOverrides
                : {},
            // Omitted by the client stays NULL, which is what inherits the tool's plan.
            contextEngineeringPlan: destination.contextEngineeringPlan ?? null,
            variableExtractionPlan: destination.variableExtractionPlan ?? null,
            condition: destination.condition,
            message: destination.message,
            position: destinationIndex,
            createdAt: now,
            updatedAt: now,
          });
        });
      });
    }

    if (toolValues.length > 0) await tx.insert(squadHandoffTools).values(toolValues);
    if (destinationValues.length > 0) {
      await tx.insert(squadHandoffDestinations).values(destinationValues);
    }
  }

  /**
   * Validates every saved edge with an organization-scoped lookup before persistence.
   *
   * The database composite foreign keys remain the final authority. This preflight exists so a
   * foreign id and a never-existing id produce the same bounded client error instead of leaking
   * PostgreSQL diagnostics (or differing according to which constraint happened to fire first).
   */
  private async assertCompositionReferencesTx(
    tx: any,
    orgId: string,
    members: readonly SquadMemberInput[],
  ): Promise<void> {
    /**
     * HIPAA provider enforcement for members defined inline.
     *
     * A transient member's configuration is selected by THIS write, so it is judged here, as the
     * reference platform judges any configuration change. A member naming a saved Assistant is
     * not: that Assistant is judged on its own writes and publishes, and every member is judged
     * again at Call admission.
     */
    const inline = members.filter((member) => member.transientAssistant !== undefined);
    if (inline.length > 0) {
      const mode = await readComplianceModeTx(tx, orgId);
      assertProviderCompliance(mode, inline.flatMap((member) =>
        providerComplianceIssues(mode, (member.transientAssistant ?? {}) as ProviderSelections, member.memberName)));
    }

    const requestedAssistantIds = [...new Set(members.flatMap((member) => member.assistantId ? [member.assistantId] : []))];
    if (requestedAssistantIds.length > 0) {
      const owned = await tx.select({ id: assistants.id }).from(assistants).where(and(
        eq(assistants.orgId, orgId),
        inArray(assistants.id, requestedAssistantIds),
        isNull(assistants.deletedAt),
      )).for("share");
      if (owned.length !== requestedAssistantIds.length) {
        throw Errors.validation({ members: "One or more saved Squad references are unavailable." });
      }
    }

    const requestedSquadIds = [...new Set(members.flatMap((member) =>
      member.handoffTools.flatMap((tool) => tool.destinations.flatMap((destination) =>
        destination.kind === "squad" ? [destination.toSquadId] : [],
      )),
    ))];
    if (requestedSquadIds.length > 0) {
      const owned = await tx.select({ id: squads.id }).from(squads).where(and(
        eq(squads.orgId, orgId),
        inArray(squads.id, requestedSquadIds),
        isNull(squads.deletedAt),
      )).for("share");
      if (owned.length !== requestedSquadIds.length) {
        throw Errors.validation({ members: "One or more saved Squad references are unavailable." });
      }
    }
  }

  private async findIdempotent(
    orgId: string,
    key: string,
    route: string,
    hash: string,
  ): Promise<SquadWithRevision | undefined> {
    const [existing] = await this.database.db
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.orgId, orgId),
          eq(idempotencyKeys.key, key),
          eq(idempotencyKeys.route, route),
          sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
        ),
      )
      .limit(1);
    if (!existing) return undefined;
    if (existing.requestHash !== hash) {
      // Same key, different body: replaying the first response would be a lie
      // about what this request did.
      throw Errors.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used with a different request body.",
      );
    }
    if (!existing.resourceId) return undefined;
    return this.get(orgId, existing.resourceId);
  }

  private async appendEvent(
    tx: any,
    context: WriteContext,
    orgId: string,
    eventType: SquadEventType,
    squadId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const who = actor(context);
    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: who.actorType,
      actorId: who.actorId,
      action: eventType,
      resourceType: "squad",
      resourceId: squadId,
      requestId: context.requestId,
      metadata,
    });
    await emitPlatformEvent(tx, {
      orgId,
      type: eventType,
      aggregateId: squadId,
      payload: { id: squadId, ...metadata },
    });
  }
}
