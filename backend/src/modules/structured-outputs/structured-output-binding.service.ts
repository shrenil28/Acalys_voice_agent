import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  assistantDraftStructuredOutputBindings,
  assistantDrafts,
  assistantStructuredOutputBindings,
  assistants,
  structuredOutputs,
} from "../../common/db/schema.js";
import { Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";

/**
 * Which Assistants run which Structured Outputs.
 *
 * ONE relationship, two API views:
 *
 *   structuredOutput.assistantIds                  written from the Structured Output resource
 *   assistant.artifactPlan.structuredOutputIds     written from the Assistant resource
 *
 * Both read and write the rows this service owns, so the two views cannot drift. A second
 * relationship table -- one per direction -- is the obvious shortcut and the reason such pairs
 * always end up disagreeing.
 *
 * ## Shared state versus a draft
 *
 * Acalys Assistants have per-user drafts and immutable published versions, which the reference
 * platform does not. The existing reusable-Tool binding rule is applied here unchanged, because
 * it is the same problem:
 *
 *   a dashboard user's edit   lands in THAT user's draft, and takes effect when they publish
 *   an API-key caller's edit  lands on the shared live Assistant, like every other API write
 *
 * That is what stops editing a Structured Output from silently republishing somebody else's
 * Assistant, while keeping `assistantIds` meaningful for a server-side integration.
 */
@Injectable()
export class StructuredOutputBindingService {
  constructor(private readonly database: Database) {}

  /**
   * The Assistants attached to each output, as the CALLER effectively sees them.
   *
   * `actorUserId` is the dashboard user whose draft overlays the shared selection. Absent (an
   * API-key caller) means the shared/live selection alone, which is exactly what that caller's
   * own writes produce.
   */
  async effectiveAssistantIds(
    orgId: string,
    structuredOutputIds: readonly string[],
    actorUserId?: string,
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (structuredOutputIds.length === 0) return result;
    for (const id of structuredOutputIds) result.set(id, []);

    const shared = await this.database.db
      .select({
        structuredOutputId: assistantStructuredOutputBindings.structuredOutputId,
        assistantId: assistantStructuredOutputBindings.assistantId,
      })
      .from(assistantStructuredOutputBindings)
      .innerJoin(assistants, and(
        eq(assistants.id, assistantStructuredOutputBindings.assistantId),
        eq(assistants.orgId, assistantStructuredOutputBindings.orgId),
        // A soft-deleted Assistant is not an attachment anybody can act on.
        isNull(assistants.deletedAt),
      ))
      .where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        inArray(assistantStructuredOutputBindings.structuredOutputId, [...structuredOutputIds]),
      ));

    if (!actorUserId) {
      for (const row of shared) result.get(row.structuredOutputId)?.push(row.assistantId);
      return sortAll(result);
    }

    /**
     * The caller's drafts REPLACE the shared selection for the Assistants they cover.
     *
     * Only drafts that have actually taken ownership of the selection count: an
     * uninitialised draft inherits shared bindings, exactly as `toolBindingsInitialized`
     * works, so treating it as an empty selection would report every output as detached the
     * moment a user opened an unrelated editor tab.
     */
    const drafts = await this.database.db
      .select({ id: assistantDrafts.id, assistantId: assistantDrafts.assistantId })
      .from(assistantDrafts)
      .where(and(
        eq(assistantDrafts.orgId, orgId),
        eq(assistantDrafts.userId, actorUserId),
        eq(assistantDrafts.structuredOutputBindingsInitialized, true),
      ));

    const draftAssistantIds = new Set(drafts.map((draft) => draft.assistantId));
    for (const row of shared) {
      if (draftAssistantIds.has(row.assistantId)) continue;
      result.get(row.structuredOutputId)?.push(row.assistantId);
    }

    if (drafts.length > 0) {
      const draftRows = await this.database.db
        .select({
          structuredOutputId: assistantDraftStructuredOutputBindings.structuredOutputId,
          assistantId: assistantDraftStructuredOutputBindings.assistantId,
        })
        .from(assistantDraftStructuredOutputBindings)
        .where(and(
          eq(assistantDraftStructuredOutputBindings.orgId, orgId),
          inArray(assistantDraftStructuredOutputBindings.draftId, drafts.map((draft) => draft.id)),
          inArray(assistantDraftStructuredOutputBindings.structuredOutputId, [...structuredOutputIds]),
        ));
      for (const row of draftRows) result.get(row.structuredOutputId)?.push(row.assistantId);
    }

    return sortAll(result);
  }

  /** The shared/live selection, which is what a Call and every other client see. */
  async publishedAssistantIds(orgId: string, structuredOutputIds: readonly string[]): Promise<Map<string, string[]>> {
    return this.effectiveAssistantIds(orgId, structuredOutputIds);
  }

  /** The outputs one Assistant runs, in position order. Reads shared state only. */
  async sharedSelectionTx(tx: TransactionLike, orgId: string, assistantId: string): Promise<string[]> {
    const rows = await tx.select({
      structuredOutputId: assistantStructuredOutputBindings.structuredOutputId,
      position: assistantStructuredOutputBindings.position,
    }).from(assistantStructuredOutputBindings)
      .where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        eq(assistantStructuredOutputBindings.assistantId, assistantId),
      ))
      .orderBy(asc(assistantStructuredOutputBindings.position), asc(assistantStructuredOutputBindings.structuredOutputId));
    return rows.map((row: { structuredOutputId: string }) => row.structuredOutputId);
  }

  /**
   * Replace one Assistant's shared selection wholesale.
   *
   * Delete-then-insert rather than a diff: the position column is unique per Assistant, so an
   * incremental update would have to move rows through colliding positions. The whole set
   * arrives in one statement pair inside the caller's transaction.
   */
  async replaceSharedSelectionTx(
    tx: TransactionLike,
    orgId: string,
    assistantId: string,
    structuredOutputIds: readonly string[],
    now: Date,
  ): Promise<void> {
    await tx.delete(assistantStructuredOutputBindings).where(and(
      eq(assistantStructuredOutputBindings.orgId, orgId),
      eq(assistantStructuredOutputBindings.assistantId, assistantId),
    ));
    const unique = [...new Set(structuredOutputIds)];
    if (unique.length === 0) return;
    await tx.insert(assistantStructuredOutputBindings).values(unique.map((structuredOutputId, position) => ({
      orgId,
      assistantId,
      structuredOutputId,
      position,
      createdAt: now,
      updatedAt: now,
    })));
  }

  /** The same, for one user's draft. */
  async replaceDraftSelectionTx(
    tx: TransactionLike,
    orgId: string,
    assistantId: string,
    draftId: string,
    structuredOutputIds: readonly string[],
    now: Date,
  ): Promise<void> {
    await tx.delete(assistantDraftStructuredOutputBindings).where(and(
      eq(assistantDraftStructuredOutputBindings.orgId, orgId),
      eq(assistantDraftStructuredOutputBindings.draftId, draftId),
    ));
    const unique = [...new Set(structuredOutputIds)];
    if (unique.length === 0) return;
    await tx.insert(assistantDraftStructuredOutputBindings).values(unique.map((structuredOutputId, position) => ({
      orgId,
      assistantId,
      draftId,
      structuredOutputId,
      position,
      createdAt: now,
      updatedAt: now,
    })));
  }

  /** Copy the shared selection into a draft that has not yet taken ownership of it. */
  async snapshotSharedIntoDraftTx(
    tx: TransactionLike,
    orgId: string,
    assistantId: string,
    draftId: string,
    now: Date,
  ): Promise<void> {
    const shared = await this.sharedSelectionTx(tx, orgId, assistantId);
    await tx.delete(assistantDraftStructuredOutputBindings).where(and(
      eq(assistantDraftStructuredOutputBindings.orgId, orgId),
      eq(assistantDraftStructuredOutputBindings.draftId, draftId),
    ));
    if (shared.length > 0) {
      await tx.insert(assistantDraftStructuredOutputBindings).values(shared.map((structuredOutputId, position) => ({
        orgId, assistantId, draftId, structuredOutputId, position, createdAt: now, updatedAt: now,
      })));
    }
    await tx.update(assistantDrafts)
      .set({ structuredOutputBindingsInitialized: true, updatedAt: now })
      .where(eq(assistantDrafts.id, draftId));
  }

  /**
   * Attach one output to exactly the Assistants named, detaching it everywhere else.
   *
   * This is `structuredOutput.assistantIds` being written. Only THIS output's membership is
   * touched -- an Assistant's other outputs keep their attachment and their relative order,
   * because writing one output must never reorder or drop another.
   */
  async setAssistantsForOutputTx(
    tx: TransactionLike,
    orgId: string,
    structuredOutputId: string,
    assistantIds: readonly string[],
    now: Date,
    actorUserId?: string,
  ): Promise<{ attached: string[]; detached: string[] }> {
    const requested = [...new Set(assistantIds)];
    if (requested.length > 0) await this.assertAssistantsExistTx(tx, orgId, requested);

    if (!actorUserId) return this.setOnSharedTx(tx, orgId, structuredOutputId, requested, now);
    return this.setOnDraftsTx(tx, orgId, structuredOutputId, requested, now, actorUserId);
  }

  private async setOnSharedTx(
    tx: TransactionLike,
    orgId: string,
    structuredOutputId: string,
    requested: readonly string[],
    now: Date,
  ): Promise<{ attached: string[]; detached: string[] }> {
    const existing = await tx.select({ assistantId: assistantStructuredOutputBindings.assistantId })
      .from(assistantStructuredOutputBindings)
      .where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        eq(assistantStructuredOutputBindings.structuredOutputId, structuredOutputId),
      ));
    const current = new Set<string>(existing.map((row: { assistantId: string }) => row.assistantId));
    const target = new Set<string>(requested);

    const detached = [...current].filter((assistantId) => !target.has(assistantId));
    const attached = [...target].filter((assistantId) => !current.has(assistantId));

    for (const assistantId of detached) {
      await tx.delete(assistantStructuredOutputBindings).where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        eq(assistantStructuredOutputBindings.assistantId, assistantId),
        eq(assistantStructuredOutputBindings.structuredOutputId, structuredOutputId),
      ));
      await this.compactSharedPositionsTx(tx, orgId, assistantId, now);
    }

    for (const assistantId of attached) {
      const selection = await this.sharedSelectionTx(tx, orgId, assistantId);
      await tx.insert(assistantStructuredOutputBindings).values({
        orgId, assistantId, structuredOutputId, position: selection.length, createdAt: now, updatedAt: now,
      });
    }

    return { attached: attached.sort(), detached: detached.sort() };
  }

  private async setOnDraftsTx(
    tx: TransactionLike,
    orgId: string,
    structuredOutputId: string,
    requested: readonly string[],
    now: Date,
    actorUserId: string,
  ): Promise<{ attached: string[]; detached: string[] }> {
    /**
     * Every Assistant this write must touch: the ones being attached, and the ones this output
     * is currently attached to in the caller's own view so it can be detached from them.
     */
    const effective = await this.effectiveAssistantIds(orgId, [structuredOutputId], actorUserId);
    const current = new Set(effective.get(structuredOutputId) ?? []);
    const target = new Set(requested);
    const touched = [...new Set([...current, ...target])];

    const attached: string[] = [];
    const detached: string[] = [];

    for (const assistantId of touched) {
      const shouldHold = target.has(assistantId);
      if (shouldHold === current.has(assistantId)) continue;

      const draft = await this.ensureDraftTx(tx, orgId, assistantId, actorUserId, now);
      const selection = await this.draftSelectionTx(tx, orgId, draft.id);
      const next = shouldHold
        ? [...selection.filter((id) => id !== structuredOutputId), structuredOutputId]
        : selection.filter((id) => id !== structuredOutputId);
      await this.replaceDraftSelectionTx(tx, orgId, assistantId, draft.id, next, now);
      (shouldHold ? attached : detached).push(assistantId);
    }

    return { attached: attached.sort(), detached: detached.sort() };
  }

  private async draftSelectionTx(tx: TransactionLike, orgId: string, draftId: string): Promise<string[]> {
    const rows = await tx.select({
      structuredOutputId: assistantDraftStructuredOutputBindings.structuredOutputId,
      position: assistantDraftStructuredOutputBindings.position,
    }).from(assistantDraftStructuredOutputBindings)
      .where(and(
        eq(assistantDraftStructuredOutputBindings.orgId, orgId),
        eq(assistantDraftStructuredOutputBindings.draftId, draftId),
      ))
      .orderBy(asc(assistantDraftStructuredOutputBindings.position));
    return rows.map((row: { structuredOutputId: string }) => row.structuredOutputId);
  }

  /**
   * The caller's draft for this Assistant, created if they have none.
   *
   * A draft created here carries the Assistant's CURRENT state in every other dimension, so
   * publishing it changes only the structured-output selection the caller actually edited.
   */
  private async ensureDraftTx(
    tx: TransactionLike,
    orgId: string,
    assistantId: string,
    actorUserId: string,
    now: Date,
  ): Promise<{ id: string }> {
    const [existing] = await tx.select().from(assistantDrafts).where(and(
      eq(assistantDrafts.orgId, orgId),
      eq(assistantDrafts.assistantId, assistantId),
      eq(assistantDrafts.userId, actorUserId),
    )).limit(1).for("update");

    if (existing) {
      if (!existing.structuredOutputBindingsInitialized) {
        await this.snapshotSharedIntoDraftTx(tx, orgId, assistantId, existing.id, now);
      }
      return { id: existing.id };
    }

    const [assistant] = await tx.select().from(assistants).where(and(
      eq(assistants.id, assistantId),
      eq(assistants.orgId, orgId),
      isNull(assistants.deletedAt),
    )).limit(1).for("update");
    if (!assistant) throw Errors.notFound("assistant");

    const draftId = newId("assistantDraft");
    await tx.insert(assistantDrafts).values({
      id: draftId,
      orgId,
      assistantId,
      userId: actorUserId,
      actorKey: `user:${actorUserId}`,
      // `created_by` and `base_version_label` are deliberately not supplied: migration 0010
      // makes the database responsible for stamping the authenticated user's email, and
      // supplying anything else is refused. The Tool-binding path omits them for the same
      // reason.
      basedOnVersionId: assistant.publishedVersionId,
      revision: assistant.revision,
      name: assistant.name,
      transcriber: assistant.transcriber,
      model: assistant.model,
      voice: assistant.voice,
      analysis: assistant.analysis,
      advanced: assistant.advanced,
      runtimeServer: assistant.runtimeServer,
      runtimeServerCredentialId: assistant.runtimeServerCredentialId,
      artifactPlanStructuredOutputs: assistant.artifactPlanStructuredOutputs,
      createdAt: now,
      updatedAt: now,
    });
    await this.snapshotSharedIntoDraftTx(tx, orgId, assistantId, draftId, now);
    return { id: draftId };
  }

  private async compactSharedPositionsTx(
    tx: TransactionLike,
    orgId: string,
    assistantId: string,
    now: Date,
  ): Promise<void> {
    const selection = await this.sharedSelectionTx(tx, orgId, assistantId);
    await this.replaceSharedSelectionTx(tx, orgId, assistantId, selection, now);
  }

  /** Every named Assistant must exist in THIS organization. A missing one is a 404, not a skip. */
  private async assertAssistantsExistTx(
    tx: TransactionLike,
    orgId: string,
    assistantIds: readonly string[],
  ): Promise<void> {
    const rows = await tx.select({ id: assistants.id }).from(assistants).where(and(
      eq(assistants.orgId, orgId),
      inArray(assistants.id, [...assistantIds]),
      isNull(assistants.deletedAt),
    ));
    const found = new Set(rows.map((row: { id: string }) => row.id));
    const missing = assistantIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      // Named, because a caller attaching five Assistants needs to know which one is wrong --
      // and every id here was supplied by that same caller, so nothing is disclosed.
      throw Errors.validation({ assistantIds: `Unknown assistant: ${missing.sort().join(", ")}.` });
    }
  }

  /** Refuse to delete an output that Assistants still run, naming them. */
  async assertDetachedTx(tx: TransactionLike, orgId: string, structuredOutputId: string): Promise<void> {
    const shared = await tx.select({ assistantId: assistantStructuredOutputBindings.assistantId })
      .from(assistantStructuredOutputBindings)
      .where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        eq(assistantStructuredOutputBindings.structuredOutputId, structuredOutputId),
      ));
    if (shared.length === 0) return;
    throw Errors.conflict(
      "STRUCTURED_OUTPUT_ATTACHED",
      "This structured output is still attached to assistants. Detach it before deleting.",
      { assistantIds: shared.map((row: { assistantId: string }) => row.assistantId).sort() },
    );
  }

  /** Remove every binding for an output, shared and draft, inside a delete transaction. */
  async detachEverywhereTx(tx: TransactionLike, orgId: string, structuredOutputId: string, now: Date): Promise<string[]> {
    const shared = await tx.select({ assistantId: assistantStructuredOutputBindings.assistantId })
      .from(assistantStructuredOutputBindings)
      .where(and(
        eq(assistantStructuredOutputBindings.orgId, orgId),
        eq(assistantStructuredOutputBindings.structuredOutputId, structuredOutputId),
      ));

    await tx.delete(assistantDraftStructuredOutputBindings).where(and(
      eq(assistantDraftStructuredOutputBindings.orgId, orgId),
      eq(assistantDraftStructuredOutputBindings.structuredOutputId, structuredOutputId),
    ));
    await tx.delete(assistantStructuredOutputBindings).where(and(
      eq(assistantStructuredOutputBindings.orgId, orgId),
      eq(assistantStructuredOutputBindings.structuredOutputId, structuredOutputId),
    ));

    const assistantIds = shared.map((row: { assistantId: string }) => row.assistantId);
    for (const assistantId of assistantIds) await this.compactSharedPositionsTx(tx, orgId, assistantId, now);
    return assistantIds.sort();
  }

  /** Existence and ownership of the outputs an Assistant is being pointed at. */
  async assertOutputsExistTx(
    tx: TransactionLike,
    orgId: string,
    structuredOutputIds: readonly string[],
    field = "structuredOutputIds",
  ): Promise<void> {
    if (structuredOutputIds.length === 0) return;
    const rows = await tx.select({ id: structuredOutputs.id }).from(structuredOutputs).where(and(
      eq(structuredOutputs.orgId, orgId),
      inArray(structuredOutputs.id, [...structuredOutputIds]),
      isNull(structuredOutputs.deletedAt),
    ));
    const found = new Set(rows.map((row: { id: string }) => row.id));
    const missing = [...new Set(structuredOutputIds)].filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw Errors.validation({ [field]: `Unknown structured output: ${missing.sort().join(", ")}.` });
    }
  }
}

/** Drizzle's transaction type is not exported in a usable form; this is the surface used here. */
type TransactionLike = any;

function sortAll(map: Map<string, string[]>): Map<string, string[]> {
  for (const [key, value] of map) map.set(key, [...new Set(value)].sort());
  return map;
}
