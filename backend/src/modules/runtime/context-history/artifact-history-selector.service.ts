import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  callArtifactContextSnapshotMessages,
  callArtifactContextSnapshots,
  callArtifactMessages,
  callHandoffBoundaries,
} from "../../../common/db/schema.js";

/**
 * Why a Call's structural record cannot be trusted to produce a final context.
 *
 * Separate reasons rather than one "corrupt" value: they distinguish a worker that died mid
 * handoff from a boundary that never got written from a row somebody edited, which are three
 * different operational stories. None of them names a member or carries any conversation
 * content, so a reason is safe to surface and to put in a metric label.
 */
export type HistoryIntegrityFailure =
  | "prepared_boundary"
  | "boundary_gap"
  | "missing_snapshot"
  | "snapshot_mismatch"
  | "generation_overrun";

export type HistoryIntegrityResult =
  | { valid: true }
  | { valid: false; reason: HistoryIntegrityFailure };

/**
 * Raised instead of returning a plausible-looking answer.
 *
 * The tempting failure mode is to treat a missing structural record as "no handoff happened"
 * and fall back to the whole Call. That is silently the WRONG direction: it turns a customer's
 * `fullMessageHistoryEnabled=false` into full history, which is the one thing the false mode
 * exists to prevent, and nothing in the response would say so.
 */
export class HistoryDegradedError extends Error {
  constructor(readonly reason: HistoryIntegrityFailure) {
    super("The Call's structural handoff record is incomplete; a final-context artifact cannot be produced.");
    this.name = "HistoryDegradedError";
  }
}

export type ArtifactMessageRow = typeof callArtifactMessages.$inferSelect;

/**
 * Reads a Call's artifact message history in one of its two modes.
 *
 * Both are reads over `call_artifact_messages`, which is the single durable content substrate.
 * Neither copies anything, and neither can surface a message the capture policy suppressed --
 * there is no row for one to surface.
 */
@Injectable()
export class ArtifactHistorySelectorService {
  constructor(private readonly database: Database) {}

  /**
   * Whether the structural record is complete enough to derive a final context from.
   *
   * Every relationship is checked, not just the cheap one. The database already makes most of
   * these unrepresentable through composite keys and triggers, so a violation means either a
   * crash in the one window that is not atomic or a direct edit -- and in both cases the honest
   * answer is that this Call's final context is unknown, not that it is the whole conversation.
   */
  async checkIntegrity(input: { orgId: string; callId: string }): Promise<HistoryIntegrityResult> {
    const boundaries = await this.database.db.select().from(callHandoffBoundaries).where(and(
      eq(callHandoffBoundaries.orgId, input.orgId),
      eq(callHandoffBoundaries.callId, input.callId),
    )).orderBy(asc(callHandoffBoundaries.handoffNumber));

    /**
     * A `prepared` row means the durable write landed but the in-memory transfer was never
     * proven to follow it. Nothing may promote it afterwards -- only the execution that made
     * the swap ever knew it happened -- so its presence makes the record permanently ambiguous.
     */
    if (boundaries.some((boundary) => boundary.state === "prepared")) {
      return { valid: false, reason: "prepared_boundary" };
    }

    /**
     * Contiguity, not endpoints.
     *
     * Comparing only the highest numbers passes when an EARLIER boundary is missing entirely:
     * with handoff 1 unwritten and handoff 2 completed, the maximum completed number and the
     * maximum message generation both still say 2.
     */
    const completed = boundaries.filter((boundary) => boundary.state === "completed");
    if (!completed.every((boundary, index) => boundary.handoffNumber === index + 1)) {
      return { valid: false, reason: "boundary_gap" };
    }

    const snapshots = await this.database.db.select().from(callArtifactContextSnapshots).where(and(
      eq(callArtifactContextSnapshots.orgId, input.orgId),
      eq(callArtifactContextSnapshots.callId, input.callId),
    ));
    const byBoundary = new Map(snapshots.map((snapshot) => [snapshot.handoffBoundaryId, snapshot]));

    for (const boundary of completed) {
      const snapshot = byBoundary.get(boundary.id);
      // Written in the same transaction as the boundary, so absence is not a race -- it is a
      // deletion. Without this check the selector finds no snapshot and quietly returns the
      // whole Call for a conversation that demonstrably had handoffs.
      if (!snapshot) return { valid: false, reason: "missing_snapshot" };
      // The generation the selector will filter the suffix on. A snapshot naming a different
      // one would select somebody else's segment while looking entirely well formed.
      if (snapshot.handoffGeneration !== boundary.handoffNumber) {
        return { valid: false, reason: "snapshot_mismatch" };
      }
    }

    /**
     * A snapshot with no boundary of this Call's own is equally disqualifying.
     *
     * The composite foreign keys make a foreign or absent parent unrepresentable, so this is
     * checking for damage rather than for a legal state -- but a selector that read past it
     * would be trusting a row whose provenance it cannot establish.
     */
    const boundaryIds = new Set(boundaries.map((boundary) => boundary.id));
    if (snapshots.some((snapshot) => !boundaryIds.has(snapshot.handoffBoundaryId))) {
      return { valid: false, reason: "snapshot_mismatch" };
    }
    if (snapshots.length !== completed.length) return { valid: false, reason: "snapshot_mismatch" };

    /**
     * Messages cannot have been committed under a segment the structure never recorded.
     *
     * This is the residue of the one window that is not atomic: the structural write failing
     * while `applyTransfer` proceeds anyway. The generation stamp on the content rows is then
     * ahead of the boundaries, and the final context would be computed against a segment
     * nothing describes.
     */
    const [highest] = await this.database.db
      .select({ generation: callArtifactMessages.handoffGeneration })
      .from(callArtifactMessages).where(and(
        eq(callArtifactMessages.orgId, input.orgId),
        eq(callArtifactMessages.callId, input.callId),
      )).orderBy(desc(callArtifactMessages.handoffGeneration)).limit(1);
    if ((highest?.generation ?? 0) > completed.length) {
      return { valid: false, reason: "generation_overrun" };
    }

    return { valid: true };
  }

  /**
   * Everything the capture policy permitted, in Call order.
   *
   * No membership filter, no generation filter, and deliberately no execution-attempt filter:
   * the logical Call is `calls.id`, and an attempt is an internal ownership detail that must
   * never become a customer-visible conversation boundary.
   */
  async selectFullHistory(input: { orgId: string; callId: string }): Promise<ArtifactMessageRow[]> {
    return this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
    )).orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));
  }

  /**
   * The context the final member actually held, minus anything policy forbade retaining.
   *
   * Two components that stay separate: the carried prefix is READ from what the projection
   * selected, and the suffix is everything committed under the segment that projection fed
   * into. Recomputing the prefix by replaying the history mode over the durable rows would
   * reach further back whenever a selected message was suppressed, and surface a message the
   * model was never shown.
   */
  async selectFinalContext(input: { orgId: string; callId: string }): Promise<ArtifactMessageRow[]> {
    const integrity = await this.checkIntegrity(input);
    if (!integrity.valid) throw new HistoryDegradedError(integrity.reason);

    const [boundary] = await this.database.db.select().from(callHandoffBoundaries).where(and(
      eq(callHandoffBoundaries.orgId, input.orgId),
      eq(callHandoffBoundaries.callId, input.callId),
      eq(callHandoffBoundaries.state, "completed"),
    )).orderBy(desc(callHandoffBoundaries.handoffNumber)).limit(1);

    // No completed handoff at all: the single member's whole conversation IS its final context,
    // and this is the ordinary single-Assistant Call rather than a degraded state.
    if (!boundary) return this.selectFullHistory(input);

    const [snapshot] = await this.database.db.select().from(callArtifactContextSnapshots).where(and(
      eq(callArtifactContextSnapshots.orgId, input.orgId),
      eq(callArtifactContextSnapshots.handoffBoundaryId, boundary.id),
    )).limit(1);
    // `checkIntegrity` already proved this exists; the guard keeps the impossible case from
    // degrading into a silent full-history answer if that ever stops being true.
    if (!snapshot) throw new HistoryDegradedError("missing_snapshot");

    const membership = await this.database.db
      .select({ messageId: callArtifactContextSnapshotMessages.artifactMessageId })
      .from(callArtifactContextSnapshotMessages)
      .where(eq(callArtifactContextSnapshotMessages.snapshotId, snapshot.id))
      .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));

    const prefix = await this.readInProjectionOrder(input.orgId, membership.map((row) => row.messageId));

    /**
     * The SNAPSHOT's generation, never the last durable row's.
     *
     * They differ exactly when the arriving member's own conversation was entirely suppressed:
     * that segment then has zero rows, and inferring the generation from content would resolve
     * to the PREVIOUS one and drag its whole segment into the answer.
     */
    const suffix = await this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
      eq(callArtifactMessages.handoffGeneration, snapshot.handoffGeneration),
    )).orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));

    return [...prefix, ...suffix];
  }

  /**
   * Resolves membership ids to rows in the order the PROJECTION recorded, not the order the
   * database happened to return them.
   *
   * `IN (...)` has no defined ordering, so reading it directly would let the storage engine
   * decide what the model was shown -- stable enough in testing to look correct and free to
   * change under a different plan or page layout.
   */
  private async readInProjectionOrder(orgId: string, messageIds: readonly string[]): Promise<ArtifactMessageRow[]> {
    if (messageIds.length === 0) return [];
    const rows = await this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, orgId),
      inArray(callArtifactMessages.id, [...messageIds]),
    ));
    const byId = new Map(rows.map((row) => [row.id, row]));
    return messageIds
      .map((id) => byId.get(id))
      .filter((row): row is ArtifactMessageRow => row !== undefined);
  }
}
