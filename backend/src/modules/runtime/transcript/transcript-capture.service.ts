import { Injectable } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import { callArtifactMessages, callArtifacts } from "../../../common/db/schema.js";
import { Errors } from "../../../common/errors/api-error.js";
import { deriveCallArtifactId } from "../recording/recording-identity.js";
import { deriveArtifactMessageId } from "./transcript-identity.js";
import type { CommittedRuntimeMessage, RuntimeMessageSink } from "./runtime-message-sink.js";
import { resolveSpeakerLabel, type EffectiveTranscriptPlan } from "./transcript-plan.js";

/** Matches the database CHECK. Bounded because this is a durable column, not a log line. */
const MAX_CONTENT_LENGTH = 262_144;

export type TranscriptCaptureContext = {
  readonly orgId: string;
  readonly callId: string;
  readonly artifactId: string;
  readonly executionAttempt: number;
};

/**
 * The durable transcript producer.
 *
 * It consumes committed runtime messages one at a time and writes the ones policy permits.
 * Capture is SYNCHRONOUS at the commit boundary rather than queued, because the invariant worth
 * having is the strong one: once Acalys treats a message as captured, that survives worker
 * failure. Messages live only in session memory, so a queue would create a window in which a
 * message is "captured" and permanently unrecoverable -- durability nobody could honour.
 */
@Injectable()
export class TranscriptCaptureService {
  constructor(private readonly database: Database) {}

  /**
   * Create the durable transcript artifact for a Call, once, from the ADMITTED entry policy.
   *
   * Derived id, so a restarted worker finds this row instead of creating a rival one. The
   * frozen `desiredCapture` records what the ENTRY member was admitted with; per-member
   * decisions are made at each message and recorded on the message itself, because in a Squad
   * the answer legitimately changes mid-Call.
   */
  async ensureArtifact(input: {
    orgId: string;
    callId: string;
    plan: EffectiveTranscriptPlan;
  }): Promise<{ artifactId: string; desiredCapture: boolean; created: boolean }> {
    const artifactId = deriveCallArtifactId({ orgId: input.orgId, callId: input.callId, kind: "transcript" });
    const inserted = await this.database.db.insert(callArtifacts).values({
      id: artifactId,
      orgId: input.orgId,
      callId: input.callId,
      kind: "transcript",
      desiredCapture: input.plan.enabled,
      admittedPlan: {
        transcriptEnabled: input.plan.enabled,
        assistantName: input.plan.assistantName,
        userName: input.plan.userName,
        evidence: input.plan.evidence,
      },
    }).onConflictDoNothing({ target: callArtifacts.id }).returning({ id: callArtifacts.id });

    if (inserted.length > 0) {
      return { artifactId, desiredCapture: input.plan.enabled, created: true };
    }
    const [existing] = await this.database.db.select().from(callArtifacts)
      .where(and(eq(callArtifacts.orgId, input.orgId), eq(callArtifacts.id, artifactId))).limit(1);
    if (!existing) throw Errors.conflict("CALL_ARTIFACT_CONFLICT", "The transcript artifact could not be established.");
    return { artifactId, desiredCapture: existing.desiredCapture, created: false };
  }

  /** Bind a sink to one execution attempt of one Call. */
  createSink(context: TranscriptCaptureContext): RuntimeMessageSink {
    return {
      capture: (message) => this.capture(context, message),
    };
  }

  /**
   * Write one committed message, if policy permits.
   *
   * THE privacy gate. When the effective plan is disabled, nothing is written -- no row, no
   * placeholder, no length, no timestamp. A row recording that "something was said here" would
   * itself disclose conversational structure the member was configured to keep private. The
   * ordinal is still consumed, so the gap it leaves is the only trace, and the admitted plan
   * on the artifact explains it.
   */
  private async capture(context: TranscriptCaptureContext, message: CommittedRuntimeMessage): Promise<void> {
    if (!message.plan.enabled) return;

    const content = message.content;
    if (content.length > MAX_CONTENT_LENGTH) {
      // Refused rather than truncated. Silently storing a clipped version of what somebody
      // said would make the artifact quietly wrong, which is worse than visibly incomplete.
      await this.markDegraded(context, "transcript_message_too_large");
      return;
    }

    try {
      await this.database.db.insert(callArtifactMessages).values({
        // Derived before the write, so a retry after an ambiguous failure recomputes the same
        // identity and conflicts instead of appending the utterance a second time.
        id: deriveArtifactMessageId({
          orgId: context.orgId,
          callId: context.callId,
          executionAttempt: context.executionAttempt,
          ordinal: message.ordinal,
        }),
        orgId: context.orgId,
        callId: context.callId,
        artifactId: context.artifactId,
        executionAttempt: context.executionAttempt,
        sequence: message.ordinal,
        role: message.role,
        content,
        ...(message.toolCalls?.length
          ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) }
          : {}),
        ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
        isError: message.isError === true,
        memberName: message.memberName,
        assistantVersionId: message.assistantVersionId,
        // Carried from the commit boundary rather than computed here. The producer sees one
        // message at a time and has no view of the handoff that reshaped the conversation
        // around it, so deriving the segment on this side could only ever guess.
        handoffGeneration: message.handoffGeneration,
        // Resolved now and stored, so renaming an Assistant later cannot relabel history.
        speakerLabel: resolveSpeakerLabel(message.plan, message.role),
        msFromStart: message.msFromStart,
      }).onConflictDoNothing({ target: callArtifactMessages.id });
    } catch (error) {
      // A live conversation outranks its transcript. The artifact records that it is
      // incomplete; the caller is not dropped because a database write failed.
      await this.markDegraded(context, "transcript_capture_failed").catch(() => undefined);
      void error;
    }
  }

  /**
   * Record that this artifact is known-incomplete.
   *
   * Deliberately carries no content, no count and no timing: an operator needs to know the
   * transcript cannot be trusted as complete, and anything more precise starts describing the
   * conversation it failed to capture.
   */
  private async markDegraded(context: TranscriptCaptureContext, code: string): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [artifact] = await tx.select().from(callArtifacts)
        .where(eq(callArtifacts.id, context.artifactId)).limit(1).for("update");
      if (!artifact || artifact.failureCode) return;
      await tx.update(callArtifacts).set({
        failureCode: code,
        failureMessage: "One or more committed messages could not be captured.",
        updatedAt: now,
      }).where(eq(callArtifacts.id, context.artifactId));
    });
  }

  /**
   * Close the transcript artifact when the Call ends.
   *
   * An artifact that failed to capture something is `failed`, not `finalized`: reporting a
   * complete transcript that is missing turns would be worse than reporting a broken one.
   */
  async finalize(input: { orgId: string; callId: string }): Promise<{ state: "finalized" | "failed" } | null> {
    return this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [artifact] = await tx.select().from(callArtifacts).where(and(
        eq(callArtifacts.orgId, input.orgId),
        eq(callArtifacts.callId, input.callId),
        eq(callArtifacts.kind, "transcript"),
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
  async readMessages(input: { orgId: string; callId: string }) {
    return this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
    )).orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));
  }
}
