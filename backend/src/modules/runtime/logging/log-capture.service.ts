import { Injectable } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import { lockTextKeys } from "../../../common/db/advisory-lock.js";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { callArtifactLogEvents, callArtifacts } from "../../../common/db/schema.js";
import { Errors } from "../../../common/errors/api-error.js";
import { deriveArtifactId } from "../artifacts/derived-identity.js";
import { deriveCallArtifactId } from "../recording/recording-identity.js";
import {
  CALL_ARTIFACT_LOG_SCHEMA_VERSION,
  DETACHED_LOG_EXECUTION_ATTEMPT,
  sanitizeLogPayload,
  type CallArtifactLogEvent,
} from "./call-artifact-log-events.js";
import type { CallArtifactLogger } from "./call-artifact-logger.js";
import type { EffectiveLoggingPlan } from "./log-plan.js";

export type LogCaptureContext = {
  readonly orgId: string;
  readonly callId: string;
  readonly artifactId: string;
  readonly executionAttempt: number;
};

/**
 * The durable customer Call log producer.
 *
 * Policy is evaluated at the EVENT boundary, per event, from the member that was active when
 * it happened -- never by inspecting the current member once the Call is over. That is what
 * makes an A(on) -> B(off) -> C(on) Call produce a timeline with a real hole in it rather than
 * an all-or-nothing artifact decided by whoever happened to be talking last.
 */
@Injectable()
export class LogCaptureService {
  constructor(private readonly database: Database) {}

  /**
   * Create the durable log artifact for a Call, once, from the ADMITTED entry policy.
   *
   * `desiredCapture` records what the ENTRY member was admitted with. Per-member decisions are
   * made per event and recorded on the event, because in a Squad the answer legitimately
   * changes mid-Call.
   */
  async ensureArtifact(input: {
    orgId: string;
    callId: string;
    plan: EffectiveLoggingPlan;
  }): Promise<{ artifactId: string; desiredCapture: boolean; created: boolean }> {
    const artifactId = deriveCallArtifactId({ orgId: input.orgId, callId: input.callId, kind: "log" });
    const inserted = await this.database.db.insert(callArtifacts).values({
      id: artifactId,
      orgId: input.orgId,
      callId: input.callId,
      kind: "log",
      desiredCapture: input.plan.enabled,
      admittedPlan: { loggingEnabled: input.plan.enabled, evidence: input.plan.evidence },
    }).onConflictDoNothing({ target: callArtifacts.id }).returning({ id: callArtifacts.id });

    if (inserted.length > 0) {
      return { artifactId, desiredCapture: input.plan.enabled, created: true };
    }
    const [existing] = await this.database.db.select().from(callArtifacts)
      .where(and(eq(callArtifacts.orgId, input.orgId), eq(callArtifacts.id, artifactId))).limit(1);
    if (!existing) throw Errors.conflict("CALL_ARTIFACT_CONFLICT", "The log artifact could not be established.");
    return { artifactId, desiredCapture: existing.desiredCapture, created: false };
  }

  /**
   * Bind a logger to one execution attempt of one Call.
   *
   * `isEnabled` is read at APPEND time rather than captured now, so the session's current
   * member governs each event. The session owns that state; the producer only asks.
   */
  createLogger(context: LogCaptureContext, isEnabled: () => boolean): CallArtifactLogger {
    let sequence = 0;
    return {
      append: async (event) => {
        // THE privacy gate. Nothing is written -- no row, no marker, not even the fact that an
        // event occurred, which would itself disclose the shape of a private segment.
        if (!isEnabled()) return;
        // Assigned synchronously, before any await, so concurrent appends cannot interleave
        // into the wrong order. This -- not the clock -- is the ordering authority.
        sequence += 1;
        await this.append(context, event, sequence);
      },
    };
  }

  private async append(
    context: LogCaptureContext,
    event: CallArtifactLogEvent,
    sequence: number,
  ): Promise<void> {
    try {
      await this.database.db.insert(callArtifactLogEvents).values({
        // Derived from the LOGICAL operation identity, so a retried append conflicts instead
        // of recording the same tool call or message commit twice. Deliberately not derived
        // from the payload: two legitimate tool calls in one turn can be byte-identical.
        id: deriveArtifactId("clog", "acalys.artifact.log.v1", [
          context.orgId,
          context.callId,
          String(context.executionAttempt),
          event.logicalKey,
        ]),
        orgId: context.orgId,
        callId: context.callId,
        artifactId: context.artifactId,
        executionAttempt: context.executionAttempt,
        sequence,
        logicalEventKey: event.logicalKey,
        eventType: event.type,
        eventSchemaVersion: CALL_ARTIFACT_LOG_SCHEMA_VERSION,
        memberName: event.memberName ?? null,
        assistantVersionId: event.assistantVersionId ?? null,
        msFromStart: event.msFromStart,
        ...(typeof event.durationMs === "number" && event.durationMs >= 0
          ? { durationMs: Math.round(event.durationMs) }
          : {}),
        ...(event.outcome ? { outcome: event.outcome } : {}),
        ...(event.errorCode ? { errorCode: event.errorCode } : {}),
        // Reduced to the event type's allowlist. Anything the runtime proposed that is not
        // named there never reaches the database.
        payload: sanitizeLogPayload(event.type, event.payload),
      }).onConflictDoNothing({ target: callArtifactLogEvents.id });
    } catch (error) {
      // A live conversation outranks its log. The artifact records that it is incomplete; the
      // caller is not dropped because an append failed.
      await this.markDegraded(context).catch(() => undefined);
      void error;
    }
  }

  /**
   * Record that this artifact is known-incomplete.
   *
   * Carries no content, no count and no timing. An operator needs to know the log cannot be
   * trusted as complete; anything more precise starts describing what it failed to record.
   */
  private async markDegraded(context: LogCaptureContext): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [artifact] = await tx.select().from(callArtifacts)
        .where(eq(callArtifacts.id, context.artifactId)).limit(1).for("update");
      if (!artifact || artifact.failureCode) return;
      await tx.update(callArtifacts).set({
        failureCode: "log_capture_failed",
        failureMessage: "One or more runtime events could not be recorded.",
        updatedAt: now,
      }).where(eq(callArtifacts.id, context.artifactId));
    });
  }

  /**
   * Record an event that happens OUTSIDE any live execution of the Call -- an async Tool finishing
   * after the caller hung up -- inside the caller's transaction.
   *
   * Written under the reserved `DETACHED_LOG_EXECUTION_ATTEMPT`, which no live execution uses, so
   * its sequence can never collide with a session's in-memory counter; the sequence is allocated
   * under a per-Call advisory lock. The same logical-key identity as a live append makes a retried
   * write a no-op. `enabled` is the decision made when the work was accepted: the member active
   * then governs, never whoever is active later. A Call with no log artifact records nothing.
   */
  async appendDetachedTx(
    tx: any,
    input: { orgId: string; callId: string; enabled: boolean; event: CallArtifactLogEvent },
  ): Promise<void> {
    if (!input.enabled) return;
    const artifactId = deriveCallArtifactId({ orgId: input.orgId, callId: input.callId, kind: "log" });
    const [artifact] = await tx.select({ id: callArtifacts.id }).from(callArtifacts)
      .where(and(eq(callArtifacts.orgId, input.orgId), eq(callArtifacts.id, artifactId))).limit(1);
    if (!artifact) return;
    await lockTextKeys(tx, [`acalys:call-log-detached:${input.orgId}:${input.callId}`]);
    const [position] = await tx.select({
      next: sql<number>`coalesce(max(${callArtifactLogEvents.sequence}), 0) + 1`,
    }).from(callArtifactLogEvents).where(and(
      eq(callArtifactLogEvents.callId, input.callId),
      eq(callArtifactLogEvents.executionAttempt, DETACHED_LOG_EXECUTION_ATTEMPT),
    ));
    const { event } = input;
    await tx.insert(callArtifactLogEvents).values({
      id: deriveArtifactId("clog", "acalys.artifact.log.v1", [
        input.orgId,
        input.callId,
        String(DETACHED_LOG_EXECUTION_ATTEMPT),
        event.logicalKey,
      ]),
      orgId: input.orgId,
      callId: input.callId,
      artifactId,
      executionAttempt: DETACHED_LOG_EXECUTION_ATTEMPT,
      sequence: Number(position?.next ?? 1),
      logicalEventKey: event.logicalKey,
      eventType: event.type,
      eventSchemaVersion: CALL_ARTIFACT_LOG_SCHEMA_VERSION,
      memberName: event.memberName ?? null,
      assistantVersionId: event.assistantVersionId ?? null,
      msFromStart: event.msFromStart,
      ...(typeof event.durationMs === "number" && event.durationMs >= 0 ? { durationMs: Math.round(event.durationMs) } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      payload: sanitizeLogPayload(event.type, event.payload),
    }).onConflictDoNothing({ target: callArtifactLogEvents.id });
  }

  /** Close the log artifact when the Call ends. Incomplete means `failed`, not `finalized`. */
  async finalize(input: { orgId: string; callId: string }): Promise<{ state: "finalized" | "failed" } | null> {
    return this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [artifact] = await tx.select().from(callArtifacts).where(and(
        eq(callArtifacts.orgId, input.orgId),
        eq(callArtifacts.callId, input.callId),
        eq(callArtifacts.kind, "log"),
      )).limit(1).for("update");
      if (!artifact) return null;
      if (artifact.state === "finalized" || artifact.state === "failed") {
        return { state: artifact.state as "finalized" | "failed" };
      }
      const state = artifact.failureCode ? "failed" as const : "finalized" as const;
      await tx.update(callArtifacts).set({ state, finalizedAt: now, updatedAt: now })
        .where(eq(callArtifacts.id, artifact.id));
      return { state };
    });
  }

  /** Read-only view of the durable truth. Ordered by PostgreSQL, never by the reader. */
  async readEvents(input: { orgId: string; callId: string }) {
    return this.database.db.select().from(callArtifactLogEvents).where(and(
      eq(callArtifactLogEvents.orgId, input.orgId),
      eq(callArtifactLogEvents.callId, input.callId),
    )).orderBy(asc(callArtifactLogEvents.executionAttempt), asc(callArtifactLogEvents.sequence));
  }
}
