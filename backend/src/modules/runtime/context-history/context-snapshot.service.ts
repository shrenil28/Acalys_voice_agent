import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import {
  callArtifactContextSnapshotMessages,
  callArtifactContextSnapshots,
  callArtifactMessages,
  callHandoffBoundaries,
  runtimeSessions,
} from "../../../common/db/schema.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import {
  assertLiveExecutionOwner,
  validateExecutionAuthority,
  type RuntimeExecutionAuthority,
} from "../runtime-execution-fence.js";
import { deriveContextSnapshotId, deriveHandoffBoundaryId } from "./context-history-identity.js";

export type PrepareHandoffStructureInput = {
  authority: RuntimeExecutionAuthority;
  orgId: string;
  callId: string;
  handoffNumber: number;
  executionAttempt: number;
  fromMemberName: string | null;
  toMemberName: string | null;
  contextPlanType: string;
  contextPlanSafeParameters: Record<string, unknown>;
  outgoingGenerationLastCommitOrdinal: number | null;
  /** The literal output of projectContext(), in order, as logical message identities. */
  projectedMessageIds: readonly string[];
  /** The exact arrival that authorized this transfer. */
  arrivalId?: string | null;
};

export type CompleteHandoffStructureInput = {
  authority: RuntimeExecutionAuthority;
  orgId: string;
  callId: string;
  handoffNumber: number;
};

type SessionRow = typeof runtimeSessions.$inferSelect;

/**
 * The ONLY `contextEngineeringPlan` fields that may reach a durable column.
 *
 * Named individually against `ContextPlan` (`runtime-context-plan.ts`) rather than derived by
 * subtracting known-bad keys: `selectedVariables` carries variable NAMES and any future plan
 * field is unknown-by-default, so a denylist would leak the next field somebody adds. The
 * values are shape-checked too, not just the keys -- an allowlisted key holding an arbitrary
 * object would turn this jsonb column into exactly the free-form content channel the whole
 * "references, never copies" design exists to avoid.
 */
const SAFE_PARAMETER_VALIDATORS: Readonly<Record<string, (value: unknown) => boolean>> = {
  lastMessageCount: (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1_000,
  variableMode: (value) => value === "all" || value === "none" || value === "selected",
  includePreviousSystemPrompt: (value) => typeof value === "boolean",
};

/**
 * Keep the allowlisted parameters and drop everything else.
 *
 * STRIP rather than REJECT, deliberately. The prepare write is best-effort and non-blocking by
 * spec -- a caller must never be stranded with the wrong Assistant because of an artifact-side
 * fault -- so throwing on an unrecognized key would discard the whole structural record
 * (members, plan type, membership) to protect a provenance field that is never read by the
 * selector. Stripping gives the identical privacy outcome, since the unknown key is equally
 * unpersisted either way, while keeping the structural truth the artifact actually depends on.
 * A value that fails its shape check is dropped for the same reason.
 */
function sanitizeSafeParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.keys(SAFE_PARAMETER_VALIDATORS).sort()) {
    if (!Object.prototype.hasOwnProperty.call(parameters, key)) continue;
    const value = parameters[key];
    if (value === undefined || !SAFE_PARAMETER_VALIDATORS[key]!(value)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

/** Key order is not part of the record's meaning, so compare a canonical rendering of it. */
function canonicalSafeParameters(parameters: Record<string, unknown> | null | undefined): string {
  const source = parameters ?? {};
  const canonical: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) canonical[key] = source[key];
  return JSON.stringify(canonical);
}

/**
 * Durable structural truth for one handoff.
 *
 * Two phases, and the split is the whole point. `prepare` records what the context projection
 * selected, before the in-memory transfer happens. `complete` records that the transfer
 * actually happened. A process that dies in between leaves a `prepared` row, which reads as
 * degraded rather than as a handoff -- because the database genuinely cannot tell, on its own,
 * whether the live session ever switched members.
 *
 * A deterministic id makes a retry IDEMPOTENT. It does not make a later process AUTHORIZED to
 * promote a prepared row, so both entry points fence against the AUTHORITATIVE live lease in
 * the database, inside the writing transaction. Validating the authority's shape alone would
 * accept a well-formed but revoked lease from a worker that no longer owns the Call -- the
 * exact worker whose view of the conversation is stale.
 */
@Injectable()
export class ContextSnapshotService {
  constructor(private readonly database: Database) {}

  async prepare(input: PrepareHandoffStructureInput): Promise<{ boundaryId: string } | null> {
    const boundaryId = deriveHandoffBoundaryId(input);
    const snapshotId = deriveContextSnapshotId(input);
    const safeParameters = sanitizeSafeParameters(input.contextPlanSafeParameters);

    /**
     * The recorded attempt IS the authority's attempt, refused rather than trusted.
     *
     * `complete` uses this column to prove the promoting execution is the one that prepared the
     * row. A caller free to stamp some other attempt here could pre-authorize a future
     * execution to complete a handoff it never performed.
     */
    if (input.executionAttempt !== input.authority.attempt) {
      throw Errors.validation({
        executionAttempt: "A handoff boundary must record the attempt of the execution preparing it.",
      });
    }

    /**
     * A duplicate identity in the projection is a caller bug, not something to quietly absorb.
     * De-duplicating would change what the record claims the destination member was shown, and
     * the alternative -- letting it through -- surfaces as an opaque unique violation instead.
     */
    if (new Set(input.projectedMessageIds).size !== input.projectedMessageIds.length) {
      throw Errors.validation({ projectedMessageIds: "A projected context cannot reference one message twice." });
    }

    return this.database.db.transaction(async (tx) => {
      /**
       * Locking the session both proves authority and serializes this handoff.
       *
       * Two concurrent prepares for the same Call queue on this one row, so the second observes
       * the first's committed boundary and converges onto it. Locking the boundary alone could
       * not do that: the row does not exist yet on the first write, so `FOR UPDATE` has nothing
       * to hold and both transactions would race to insert it.
       */
      await this.authorize(tx, input.authority, input);

      /**
       * A retry must reproduce the SAME record, not extend it.
       *
       * A deterministic id makes the insert idempotent, but idempotent is not the same as
       * immutable: a second call carrying a different projection would skip the conflicting
       * header rows and then happily append extra membership at higher ordinals, quietly
       * rewriting what the destination member was shown. So an existing boundary is compared
       * against this request -- header AND membership -- and a genuine difference is refused
       * rather than merged.
       */
      const [existing] = await tx.select().from(callHandoffBoundaries)
        .where(and(
          eq(callHandoffBoundaries.orgId, input.orgId),
          eq(callHandoffBoundaries.id, boundaryId),
        )).limit(1).for("update");

      const retained = await this.retainedMembership(tx, input);

      if (existing) {
        const headerMatches = existing.orgId === input.orgId
          && existing.callId === input.callId
          && existing.handoffNumber === input.handoffNumber
          && existing.contextPlanType === input.contextPlanType
          && existing.boundaryExecutionAttempt === input.executionAttempt
          && (existing.fromMemberName ?? null) === input.fromMemberName
          && (existing.toMemberName ?? null) === input.toMemberName
          && (existing.outgoingGenerationLastCommitOrdinal ?? null) === input.outgoingGenerationLastCommitOrdinal
          && canonicalSafeParameters(existing.contextPlanSafeParameters) === canonicalSafeParameters(safeParameters);

        const [snapshot] = await tx.select().from(callArtifactContextSnapshots)
          .where(and(
            eq(callArtifactContextSnapshots.orgId, input.orgId),
            eq(callArtifactContextSnapshots.id, snapshotId),
          )).limit(1);
        const snapshotMatches = snapshot?.handoffBoundaryId === boundaryId
          && snapshot?.callId === input.callId
          && snapshot?.handoffGeneration === input.handoffNumber;

        /**
         * Membership is compared as the set that SURVIVED capture policy, in order, because
         * that is the only thing the record holds. The raw projection is deliberately never
         * persisted -- storing a suppressed id would be the very leak this design prevents --
         * so a retry that differs only in ids nobody was allowed to capture produces a
         * byte-identical record and is honestly idempotent.
         */
        const recorded = await tx.select({ id: callArtifactContextSnapshotMessages.artifactMessageId })
          .from(callArtifactContextSnapshotMessages)
          .where(and(
            eq(callArtifactContextSnapshotMessages.orgId, input.orgId),
            eq(callArtifactContextSnapshotMessages.callId, input.callId),
            eq(callArtifactContextSnapshotMessages.snapshotId, snapshotId),
          ))
          .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));
        const membershipMatches = recorded.length === retained.length
          && recorded.every((row, index) => row.id === retained[index]);

        if (!headerMatches || !snapshotMatches || !membershipMatches) {
          throw Errors.conflict(
            "HANDOFF_BOUNDARY_CONFLICT",
            "A different handoff was already recorded for this Call and handoff number.",
          );
        }
        // Already recorded, including its membership. Nothing to add -- and a completed
        // boundary must never gain new membership from a late retry.
        return { boundaryId };
      }

      await tx.insert(callHandoffBoundaries).values({
        id: boundaryId,
        orgId: input.orgId,
        callId: input.callId,
        state: "prepared",
        handoffNumber: input.handoffNumber,
        fromMemberName: input.fromMemberName,
        toMemberName: input.toMemberName,
        contextPlanType: input.contextPlanType,
        contextPlanSafeParameters: safeParameters,
      arrivalId: input.arrivalId ?? null,
        outgoingGenerationLastCommitOrdinal: input.outgoingGenerationLastCommitOrdinal,
        boundaryExecutionAttempt: input.executionAttempt,
      });

      await tx.insert(callArtifactContextSnapshots).values({
        id: snapshotId,
        orgId: input.orgId,
        callId: input.callId,
        handoffBoundaryId: boundaryId,
        handoffGeneration: input.handoffNumber,
      });

      /**
       * Ordinals number the RETAINED references contiguously from 1. This is position among
       * what survived capture policy, which is deliberately not the position in the live
       * projection: a suppressed message leaves no gap here, because a gap would itself
       * disclose that something was removed. Ids and ordinals only -- no text, no tool
       * payloads, no variables -- so there is one durable content substrate and no drift.
       */
      if (retained.length > 0) {
        await tx.insert(callArtifactContextSnapshotMessages).values(retained.map((id, index) => ({
          orgId: input.orgId,
          callId: input.callId,
          snapshotId,
          artifactMessageId: id,
          ordinal: index + 1,
        })));
      }
      return { boundaryId };
    });
  }

  /**
   * Promote to `completed`. Callable ONLY by the execution that prepared it, after its own
   * `applyTransfer` returned -- that live execution is the only thing that actually knows the
   * transition linearized. Nothing reconciles a prepared row later.
   */
  async complete(input: CompleteHandoffStructureInput): Promise<void> {
    const boundaryId = deriveHandoffBoundaryId(input);

    await this.database.db.transaction(async (tx) => {
      await this.authorize(tx, input.authority, input);
      const now = await databaseAuthorityNow(tx);

      const [boundary] = await tx.select().from(callHandoffBoundaries)
        .where(and(
          eq(callHandoffBoundaries.orgId, input.orgId),
          eq(callHandoffBoundaries.id, boundaryId),
        )).limit(1).for("update");
      if (!boundary || boundary.callId !== input.callId) throw Errors.notFound("call_handoff_boundary");

      /**
       * The live lease proves this worker owns the Call NOW; it does not prove this worker is
       * the one that prepared the row. A successor attempt holds a perfectly live lease and
       * would otherwise be able to promote a boundary its predecessor prepared and never
       * performed -- turning a handoff that never happened into one the artifact claims did.
       */
      if (boundary.boundaryExecutionAttempt !== input.authority.attempt) {
        throw new ApiError(
          409,
          "HANDOFF_BOUNDARY_EXECUTION_STALE",
          "Only the execution that prepared a handoff boundary may complete it.",
        );
      }

      // An ambiguous failure leaves the caller unable to tell whether its own update landed.
      // Finding its own boundary already terminal is that answer, not a second write.
      if (boundary.state === "completed") return;

      await tx.update(callHandoffBoundaries)
        .set({ state: "completed", updatedAt: now })
        .where(and(
          eq(callHandoffBoundaries.orgId, input.orgId),
          eq(callHandoffBoundaries.id, boundaryId),
          eq(callHandoffBoundaries.state, "prepared"),
        ));
    });
  }

  // --- fencing ------------------------------------------------------------------------

  /**
   * Prove this caller still owns the Call, against live database state, inside the transaction
   * that writes.
   *
   * Shape validation alone is not a fence: a revoked lease token is still a well-formed one, so
   * a stale worker would pass it while holding a conversation view that has since been taken
   * over. The authoritative answer only exists in `runtime_sessions`, and only under a row lock
   * held for the duration of the write.
   */
  private async authorize(
    tx: any,
    authority: RuntimeExecutionAuthority,
    scope: { orgId: string; callId: string },
  ): Promise<SessionRow> {
    const [session] = await tx.select().from(runtimeSessions).where(and(
      eq(runtimeSessions.orgId, scope.orgId),
      eq(runtimeSessions.callId, scope.callId),
    )).limit(1).for("update");
    if (!session) throw Errors.notFound("runtime_session");

    validateExecutionAuthority(authority);
    if (session.id !== authority.sessionId) {
      throw new ApiError(409, "RUNTIME_EXECUTION_LEASE_STALE", "Runtime execution authority names a different session.");
    }
    assertLiveExecutionOwner(session as SessionRow, authority);
    return session as SessionRow;
  }

  /**
   * THE privacy filter, applied at write time rather than at render time.
   *
   * A projected message that policy never allowed to be captured has no durable row, so it gets
   * no reference here either -- not a placeholder, not a tombstone. A membership row saying
   * "something was here" would disclose the structure the member kept private. The projected
   * order is preserved exactly; only the suppressed entries vanish.
   */
  private async retainedMembership(
    tx: any,
    input: { orgId: string; callId: string; projectedMessageIds: readonly string[] },
  ): Promise<string[]> {
    if (input.projectedMessageIds.length === 0) return [];
    const available = await tx.select({ id: callArtifactMessages.id }).from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
      inArray(callArtifactMessages.id, [...input.projectedMessageIds]),
    ));
    const availableIds = new Set((available as ReadonlyArray<{ id: string }>).map((row) => row.id));
    return input.projectedMessageIds.filter((id) => availableIds.has(id));
  }
}
