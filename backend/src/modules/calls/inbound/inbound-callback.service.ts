import { Injectable } from "@nestjs/common";
import { and, asc, eq, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { calls, inboundCallAdmissions } from "../../../common/db/schema.js";
import { releaseInboundCapacityForAdmissionsTx } from "./inbound-capacity.js";
import { CallLifecycleService } from "../call-lifecycle.service.js";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../../common/db/advisory-lock.js";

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
  return observationFromTwilioStatus(status, callDurationSeconds).settlement;
}

export type CarrierLifecycleObservation = {
  readonly settlement: AnswerSettlement;
  readonly terminal?: {
    readonly connected: boolean;
    readonly endedReason: string;
  };
};

/** Normalize Twilio status into answer evidence plus optional terminal Call evidence. */
export function observationFromTwilioStatus(
  status: string,
  callDurationSeconds: number | null,
): CarrierLifecycleObservation {
  switch (status) {
    case "in-progress":
      return { settlement: { kind: "answered" } };
    case "completed":
      return (callDurationSeconds ?? 0) > 0
        ? {
            settlement: { kind: "answered" },
            terminal: { connected: true, endedReason: "carrier_completed" },
          }
        : {
            settlement: { kind: "not_answered", code: "carrier_completed_without_connecting" },
            terminal: { connected: false, endedReason: "carrier_completed_without_connecting" },
          };
    case "busy":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_busy" },
        terminal: { connected: false, endedReason: "carrier_reported_busy" },
      };
    case "no-answer":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_no_answer" },
        terminal: { connected: false, endedReason: "carrier_reported_no_answer" },
      };
    case "canceled":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_canceled" },
        terminal: { connected: false, endedReason: "carrier_reported_canceled" },
      };
    case "failed":
      return {
        settlement: { kind: "not_answered", code: "carrier_reported_failed" },
        terminal: { connected: false, endedReason: "carrier_reported_failed" },
      };
    default:
      // `queued`, `ringing`, and anything Twilio adds later. Silence is the correct response to
      // a status that does not answer the question -- guessing would settle a call on evidence
      // that does not exist.
      return { settlement: { kind: "inconclusive" } };
  }
}

export type ReconciliationOutcome = "settled_answered" | "settled_not_answered" | "settled_terminal" | "ignored";

@Injectable()
export class InboundCallbackService {
  constructor(
    private readonly database: Database,
    private readonly lifecycle: CallLifecycleService,
  ) {}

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
    terminal?: CarrierLifecycleObservation["terminal"];
  }): Promise<ReconciliationOutcome> {
    const settlement = input.settlement;
    if (settlement.kind === "inconclusive" && !input.terminal) return "ignored";

    const [identity] = await this.database.db.select({
      id: inboundCallAdmissions.id,
      orgId: inboundCallAdmissions.orgId,
      callId: inboundCallAdmissions.callId,
    }).from(inboundCallAdmissions).where(and(
      eq(inboundCallAdmissions.provider, input.provider),
      eq(inboundCallAdmissions.providerCallId, input.providerCallId),
    )).limit(1);
    if (!identity) return "ignored";

    return this.database.db.transaction(async (tx) => {
      if (identity.orgId && identity.callId) {
        await lockTextKeys(tx, [runtimeSessionAdmissionKey(identity.orgId, identity.callId)]);
      }
      const [admission] = await tx.select().from(inboundCallAdmissions)
        .where(eq(inboundCallAdmissions.id, identity.id)).limit(1).for("update");
      if (!admission) return "ignored" as const;

      let outcome: ReconciliationOutcome = "ignored";
      let admissionNow = admission.state;
      if (admission.state === "answer_requested" && settlement.kind !== "inconclusive") {
        if (settlement.kind === "answered") {
          await tx.update(inboundCallAdmissions).set({
            state: "answered",
            answeredAt: sql`clock_timestamp()`,
            updatedAt: sql`clock_timestamp()`,
          }).where(eq(inboundCallAdmissions.id, admission.id));
          admissionNow = "answered";
          outcome = "settled_answered";
        } else {
          await tx.update(inboundCallAdmissions).set({
            state: "answer_failed",
            failureCode: settlement.code,
            failureMessage: "The carrier reported this call was never connected.",
            updatedAt: sql`clock_timestamp()`,
          }).where(eq(inboundCallAdmissions.id, admission.id));
          admissionNow = "answer_failed";
          outcome = "settled_not_answered";
          await releaseInboundCapacityForAdmissionsTx(tx, [admission.id], "answer_failed");
        }
      }

      if (!admission.orgId || !admission.callId) return outcome;

      const [call] = await tx.select({ status: calls.status }).from(calls).where(and(
        eq(calls.orgId, admission.orgId),
        eq(calls.id, admission.callId),
      )).limit(1).for("update");
      if (!call) return outcome;

      // Connected evidence moves the public Call into progress even when a prior callback was
      // lost. The lifecycle service makes duplicate evidence a no-op and writes the history.
      if (settlement.kind === "answered" && (call.status === "queued" || call.status === "ringing")) {
        await this.lifecycle.transitionTx(tx, admission.orgId, admission.callId, "in-progress", {
          actorType: "system",
          reason: "call.inbound.carrier_answered",
        });
      }

      if (input.terminal) {
        // A late busy/no-answer callback must not contradict an admission already proven
        // answered. Non-connected terminal evidence is authoritative only while answer_failed.
        const mayEnd = input.terminal.connected || admissionNow === "answer_failed";
        if (mayEnd) {
          await this.lifecycle.transitionTx(tx, admission.orgId, admission.callId, "ended", {
            actorType: "system",
            reason: "call.inbound.carrier_terminal",
            endedReason: input.terminal.endedReason,
          });
          if (outcome === "ignored") outcome = "settled_terminal";
        }
      }

      return outcome;
    });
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
    const candidates = await this.database.db.select({
      id: inboundCallAdmissions.id,
      orgId: inboundCallAdmissions.orgId,
      callId: inboundCallAdmissions.callId,
    }).from(inboundCallAdmissions).where(and(
      eq(inboundCallAdmissions.state, "answer_requested"),
      sql`${inboundCallAdmissions.answerRequestedAt} < ${olderThan.toISOString()}`,
    )).orderBy(asc(inboundCallAdmissions.answerRequestedAt), asc(inboundCallAdmissions.id)).limit(limit);

    let expired = 0;
    for (const candidate of candidates) {
      const changed = await this.database.db.transaction(async (tx) => {
        if (candidate.orgId && candidate.callId) {
          await lockTextKeys(tx, [runtimeSessionAdmissionKey(candidate.orgId, candidate.callId)]);
        }
        const rows = await tx.update(inboundCallAdmissions).set({
          state: "answer_failed",
          failureCode: "answer_never_confirmed",
          failureMessage: "The carrier never confirmed this call connected.",
          updatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(inboundCallAdmissions.id, candidate.id),
          eq(inboundCallAdmissions.state, "answer_requested"),
          sql`${inboundCallAdmissions.answerRequestedAt} < ${olderThan.toISOString()}`,
        )).returning({
          id: inboundCallAdmissions.id,
          orgId: inboundCallAdmissions.orgId,
          callId: inboundCallAdmissions.callId,
        });
        if (rows.length === 0) return false;
        await releaseInboundCapacityForAdmissionsTx(tx, rows.map((row) => row.id), "answer_never_confirmed");
        const row = rows[0]!;
        if (row.orgId && row.callId) {
          const [call] = await tx.select({ id: calls.id }).from(calls).where(and(
            eq(calls.orgId, row.orgId),
            eq(calls.id, row.callId),
          )).limit(1).for("update");
          // Admissions deliberately are not foreign-keyed to Calls so historical recovery and
          // imports can be settled. An orphan must not roll back the admission cleanup or make
          // every later candidate in the maintenance tick wait behind it forever.
          if (call) {
            await this.lifecycle.transitionTx(tx, row.orgId, row.callId, "ended", {
              actorType: "system",
              reason: "call.inbound.answer_settlement_expired",
              endedReason: "answer_never_confirmed",
            });
          }
        }
        return true;
      });
      if (changed) expired += 1;
    }
    return expired;
  }
}
