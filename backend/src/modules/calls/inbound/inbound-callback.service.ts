import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { inboundCallAdmissions } from "../../../common/db/schema.js";
import { releaseInboundCapacityForAdmissionsTx } from "./inbound-capacity.js";

/**
 * Settling whether the carrier actually answered.
 *
 * `answer_requested` says we asked. Only the carrier can say what happened next, because the
 * commit and the delivery of our answering response are not atomic -- we may have crashed
 * before the bytes left, or they may have arrived and the call connected. This is where that
 * ambiguity is resolved, and it is the ONLY place `answered` is ever written.
 *
 * ## Why reconciliation is monotonic rather than a state assignment
 *
 * Carrier callbacks arrive out of order, twice, and late. A `completed` can reach us before the
 * `in-progress` that preceded it. So a callback never SETS a state -- it proposes a settlement,
 * and only a settlement that moves forward from `answer_requested` is applied. Everything else
 * is a no-op, which makes duplicates and reordering harmless by construction rather than by a
 * sequence number nobody can guarantee.
 */

/** What a carrier's status means for the question we are actually asking. */
export type AnswerSettlement =
  /** The carrier connected the call. */
  | { readonly kind: "answered" }
  /** The carrier proved it never connected. */
  | { readonly kind: "not_answered"; readonly code: string }
  /** Not authoritative either way -- `queued`, `ringing`, or something unrecognised. */
  | { readonly kind: "inconclusive" };

/**
 * Twilio's call status, read as evidence about connection.
 *
 * `completed` is deliberately conditional on duration. A call that Twilio reports as completed
 * with zero seconds never connected -- treating it as `answered` would record a connected call
 * that nobody was ever on, and on a per-minute product that is a charge for silence.
 */
export function settlementFromTwilioStatus(
  status: string,
  callDurationSeconds: number | null,
): AnswerSettlement {
  switch (status) {
    case "in-progress":
      return { kind: "answered" };
    case "completed":
      return (callDurationSeconds ?? 0) > 0
        ? { kind: "answered" }
        : { kind: "not_answered", code: "carrier_completed_without_connecting" };
    case "busy":
      return { kind: "not_answered", code: "carrier_reported_busy" };
    case "no-answer":
      return { kind: "not_answered", code: "carrier_reported_no_answer" };
    case "canceled":
      return { kind: "not_answered", code: "carrier_reported_canceled" };
    case "failed":
      return { kind: "not_answered", code: "carrier_reported_failed" };
    default:
      // `queued`, `ringing`, and anything Twilio adds later. Silence is the correct response to
      // a status that does not answer the question -- guessing would settle a call on evidence
      // that does not exist.
      return { kind: "inconclusive" };
  }
}

export type ReconciliationOutcome = "settled_answered" | "settled_not_answered" | "ignored";

@Injectable()
export class InboundCallbackService {
  constructor(private readonly database: Database) {}

  /**
   * Apply a settlement, if and only if it moves this admission forward.
   *
   * The update is scoped to `state = 'answer_requested'` rather than read-then-written: two
   * callbacks arriving at two processes would otherwise both see `answer_requested` and both
   * believe they settled it. Here at most one row is touched, and the loser reports `ignored`.
   *
   * A late callback for a call already `answered`, `provisioning` or `active` is ignored on the
   * same rule -- it proposes a state the admission has already moved past, and applying it would
   * be the backwards move the transition graph exists to refuse.
   */
  async reconcile(input: {
    provider: string;
    providerCallId: string;
    settlement: AnswerSettlement;
  }): Promise<ReconciliationOutcome> {
    const settlement = input.settlement;
    if (settlement.kind === "inconclusive") return "ignored";

    // Narrowed before the update is built, so the failure code cannot be read on a branch that
    // does not carry one -- the compiler enforcing what the two settlements actually mean.
    const answered = settlement.kind === "answered";
    const changed = await this.database.db.transaction(async (tx) => {
      const rows = await tx.update(inboundCallAdmissions).set(
        answered
          ? {
              state: "answered",
              answeredAt: sql`clock_timestamp()`,
              updatedAt: sql`clock_timestamp()`,
            }
          : {
              state: "answer_failed",
              failureCode: settlement.code,
              failureMessage: "The carrier reported this call was never connected.",
              updatedAt: sql`clock_timestamp()`,
            },
      ).where(and(
        eq(inboundCallAdmissions.provider, input.provider),
        eq(inboundCallAdmissions.providerCallId, input.providerCallId),
        // The whole guard. Only a call we asked to answer can be settled, and only once.
        eq(inboundCallAdmissions.state, "answer_requested"),
      )).returning({ id: inboundCallAdmissions.id });
      if (!answered) {
        await releaseInboundCapacityForAdmissionsTx(tx, rows.map((row) => row.id), "answer_failed");
      }
      return rows;
    });

    if (changed.length === 0) return "ignored";
    return answered ? "settled_answered" : "settled_not_answered";
  }

  /**
   * Settle admissions the carrier never came back about.
   *
   * A crash between committing `answer_requested` and the response leaving means the carrier
   * may never have been asked at all -- and if it was never asked, no callback is coming. Left
   * alone those rows sit in `answer_requested` forever, which is indistinguishable from a call
   * still connecting.
   *
   * Settled as NOT answered on purpose. The alternative -- assuming a call connected because we
   * asked for it -- would record connected calls that never happened, which on a per-minute
   * product means charging for them. Being wrong in the direction of "we did not connect" costs
   * an under-count that a carrier invoice reconciliation will surface; being wrong the other
   * way costs a customer money and nothing catches it.
   */
  async expireUnsettled(olderThan: Date, limit = 100): Promise<number> {
    const expired = await this.database.db.transaction(async (tx) => {
      const rows = await tx.update(inboundCallAdmissions).set({
        state: "answer_failed",
        failureCode: "answer_never_confirmed",
        failureMessage: "The carrier never confirmed this call connected.",
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(inboundCallAdmissions.state, "answer_requested"),
        sql`${inboundCallAdmissions.answerRequestedAt} < ${olderThan.toISOString()}`,
        sql`${inboundCallAdmissions.id} IN (
          SELECT id FROM inbound_call_admissions
           WHERE state = 'answer_requested'
             AND answer_requested_at < ${olderThan.toISOString()}
           ORDER BY answer_requested_at
           LIMIT ${limit}
        )`,
      )).returning({ id: inboundCallAdmissions.id });
      await releaseInboundCapacityForAdmissionsTx(tx, rows.map((row) => row.id), "answer_never_confirmed");
      return rows;
    });

    return expired.length;
  }
}
