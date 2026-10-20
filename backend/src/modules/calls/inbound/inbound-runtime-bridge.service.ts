import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  callTransfers, calls, inboundCallAdmissions, livekitSipIpTrunks, runtimeSessions, sipTrunkFirstArrivals,
} from "../../../common/db/schema.js";
import { newId } from "../../../common/security/ids.js";
import { trustedAdmission } from "../../telephony/livekit-sip-ip-trunk.service.js";
import { releaseInboundCapacityForAdmissionsTx } from "./inbound-capacity.js";
import { CallLifecycleService } from "../call-lifecycle.service.js";
import { SipRoomHandedOffError } from "./sip-room-refusal.js";
import { runtimeSessionAdmissionKey, lockTextKeys } from "../../../common/db/advisory-lock.js";

/**
 * What happened after the carrier connected the call.
 *
 * `answered` is where the carrier's authority ends: it can prove a call connected and nothing
 * more. Everything past it is about OUR side of the bridge -- did the caller's SIP leg reach
 * the room Acalys named, and did the runtime worker reach the same room -- and only the worker
 * that is actually in that room can say.
 *
 * ## `active` means both, not either
 *
 * A room existing proves nothing: LiveKit creates one the moment a SIP participant arrives,
 * whether or not an agent ever joins, and an agent can be dispatched into a room the caller
 * never reached. Either alone is a caller listening to silence, so `active` is written only
 * where both have been observed together, in the room the Call froze.
 *
 * ## Monotonic, like every other transition here
 *
 * Each method is a state-scoped UPDATE rather than a read followed by a write. Two workers, a
 * retry and a sweep can all propose the same move; at most one row is touched and the losers
 * are no-ops. That makes duplicate and reordered evidence harmless by construction rather than
 * by a sequence number nobody can guarantee.
 */

export type BridgeOutcome = "advanced" | "ignored";

/** Every trunk-first room LiveKit's rule can make; the same shape the database requires. */
const TRUNK_FIRST_ROOM = /^acalys-tf-[A-Za-z0-9+._-]{1,120}$/;

export type TrunkFirstArrivalView =
  | { readonly state: "pending" | "admitting" | "admitted" }
  | { readonly state: "refused"; readonly outcomeCode: string };

@Injectable()
export class InboundRuntimeBridgeService {
  constructor(
    private readonly database: Database,
    private readonly lifecycle: CallLifecycleService,
  ) {}

  /**
   * A runtime worker has been dispatched into a SIP room. Bind it to the Call that froze it.
   *
   * The room name is the only thing the worker is given, and it is enough: it was chosen by
   * Acalys, committed before the carrier was answered, and is unique across every session. So
   * this is a lookup of durable truth, not a guess -- and a worker dispatched into a room no
   * Call froze gets nothing rather than being attached to the nearest plausible session.
   *
   * The session's move to `ready` and the admission's move to `provisioning` commit together.
   * They are one fact -- the runtime is being brought up for this call -- and a crash between
   * them would leave a session nothing will claim or an admission claiming a runtime that was
   * never attached.
   */
  async attachSipDispatch(
    roomName: string,
    agentDispatchId: string,
  ): Promise<{ sessionId: string; orgId: string; callId: string; trunkFirst: boolean } | null> {
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(runtimeSessions).where(and(
        eq(runtimeSessions.provider, "livekit"),
        eq(runtimeSessions.providerRoomName, roomName),
      )).limit(1).for("update");
      // Not a SIP-carried session, or not a session at all. A web Call's room is provisioned by
      // the dispatcher and must not be adopted through this path.
      if (!session?.sipBindingId) return null;
      // The no-worker sweep already handed this caller to the number's fallback under this same
      // row lock; a worker arriving now must not start talking to a caller being transferred.
      const [handedOff] = await tx.select({ id: callTransfers.id }).from(callTransfers).where(and(
        eq(callTransfers.callId, session.callId), eq(callTransfers.source, "number_fallback"),
      )).limit(1);
      if (handedOff) throw new SipRoomHandedOffError();

      if (session.state === "provisioning") {
        await tx.update(runtimeSessions).set({
          state: "ready",
          readyAt: sql`clock_timestamp()`,
          providerAgentDispatchId: agentDispatchId,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(runtimeSessions.id, session.id),
          // Scoped, so two workers dispatched into one room cannot both believe they attached.
          eq(runtimeSessions.state, "provisioning"),
        ));
      } else if (session.state !== "ready" && session.state !== "active") {
        // Ended or failed. There is nothing left to attach to, and reviving it would run an
        // Assistant for a call that is already over.
        return null;
      }

      await tx.update(inboundCallAdmissions).set({
        state: "provisioning",
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(inboundCallAdmissions.orgId, session.orgId),
        eq(inboundCallAdmissions.callId, session.callId),
        eq(inboundCallAdmissions.state, "answered"),
      ));

      return {
        sessionId: session.id,
        orgId: session.orgId,
        callId: session.callId,
        trunkFirst: session.sipCarriage === "trunk_first",
      };
    });
  }

  /**
   * A caller is ringing in a trunk-first room this worker was dispatched into. Ask the control
   * plane to decide.
   *
   * Recorded, not decided: the worker has none of admission's machinery and must not grow it.
   * What is written is only the room, the address trunk the dispatch rule named, and this job;
   * the admitter re-reads everything that matters from LiveKit's server. Refused outright when
   * the trunk named is not a live trunk-first one -- a job carrying another trunk's id is not a
   * call this deployment can have routed here.
   *
   * Idempotent by room: a second job in the same room reads the first one's arrival.
   */
  async recordTrunkFirstArrival(input: {
    roomName: string;
    ipTrunkId: string;
    jobId: string;
  }): Promise<TrunkFirstArrivalView | null> {
    if (!TRUNK_FIRST_ROOM.test(input.roomName)) return null;
    if (input.jobId === "" || input.jobId.length > 256) return null;
    const [trunk] = await this.database.db.select({
      trustKey: livekitSipIpTrunks.trustKey,
      retiredAt: livekitSipIpTrunks.retiredAt,
    }).from(livekitSipIpTrunks).where(eq(livekitSipIpTrunks.id, input.ipTrunkId)).limit(1);
    if (!trunk || trunk.retiredAt || trustedAdmission(trunk.trustKey) !== "trunk_first") return null;
    await this.database.db.insert(sipTrunkFirstArrivals).values({
      id: newId("sipTrunkFirstArrival"),
      ipTrunkId: input.ipTrunkId,
      roomName: input.roomName,
      jobId: input.jobId,
    }).onConflictDoNothing({ target: sipTrunkFirstArrivals.roomName });
    return this.trunkFirstArrival(input.roomName);
  }

  /** Where the control plane's decision on a trunk-first room stands. */
  async trunkFirstArrival(roomName: string): Promise<TrunkFirstArrivalView | null> {
    const [row] = await this.database.db.select({
      state: sipTrunkFirstArrivals.state,
      outcomeCode: sipTrunkFirstArrivals.outcomeCode,
    }).from(sipTrunkFirstArrivals).where(eq(sipTrunkFirstArrivals.roomName, roomName)).limit(1);
    if (!row) return null;
    return row.state === "refused"
      ? { state: "refused", outcomeCode: row.outcomeCode ?? "refused" }
      : { state: row.state };
  }

  /**
   * A trunk-first caller's leg went live: LiveKit reported the SIP participant `active`.
   *
   * The evidence that stands in for a carrier's answered callback -- for these carriers the
   * answer is LiveKit's, and it happens only once the Assistant is publishing audio. So the
   * admission takes `answered` and `provisioning` together (the runtime already attached while
   * the caller rang) and the Call moves into progress.
   */
  async markTrunkFirstAnswered(orgId: string, callId: string): Promise<BridgeOutcome> {
    const changed = await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(orgId, callId)]);
      const rows = await tx.update(inboundCallAdmissions).set({
        state: "answered",
        answeredAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(inboundCallAdmissions.orgId, orgId),
        eq(inboundCallAdmissions.callId, callId),
        eq(inboundCallAdmissions.state, "answer_requested"),
      )).returning({ id: inboundCallAdmissions.id });
      if (rows.length === 0) return false;
      await tx.update(inboundCallAdmissions).set({
        state: "provisioning",
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(inboundCallAdmissions.id, rows[0]!.id));
      await this.lifecycle.transitionTx(tx, orgId, callId, "in-progress", {
        actorType: "system",
        reason: "call.inbound.sip_answered",
      });
      return true;
    });
    return changed ? "advanced" : "ignored";
  }

  /**
   * A trunk-first caller was admitted and never answered: they hung up while ringing, or the
   * runtime could not bring its audio up. `answer_requested -> answer_failed`, the capacity
   * released and the Call ended -- now, rather than leaving the unsettled sweep to find it.
   */
  async markTrunkFirstUnanswered(orgId: string, callId: string, code: string): Promise<BridgeOutcome> {
    const changed = await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(orgId, callId)]);
      const rows = await tx.update(inboundCallAdmissions).set({
        state: "answer_failed",
        failureCode: code.slice(0, 128),
        failureMessage: "The caller's leg was never answered.",
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(inboundCallAdmissions.orgId, orgId),
        eq(inboundCallAdmissions.callId, callId),
        eq(inboundCallAdmissions.state, "answer_requested"),
      )).returning({ id: inboundCallAdmissions.id });
      if (rows.length === 0) return false;
      await releaseInboundCapacityForAdmissionsTx(tx, rows.map((row) => row.id), "answer_failed");
      const [call] = await tx.select({ id: calls.id }).from(calls).where(and(
        eq(calls.orgId, orgId),
        eq(calls.id, callId),
      )).limit(1).for("update");
      if (call) {
        await this.lifecycle.transitionTx(tx, orgId, callId, "ended", {
          actorType: "system",
          reason: "call.inbound.sip_never_answered",
          endedReason: code.slice(0, 128),
        });
      }
      return true;
    });
    return changed ? "advanced" : "ignored";
  }

  /**
   * The runtime has been dispatched into this call's room.
   *
   * `answered -> provisioning`. Evidence: a worker holding a job for the room this Call froze.
   * Deliberately not "the room exists" -- a room appears as soon as the SIP participant does,
   * with or without anything to answer it.
   */
  async markProvisioning(orgId: string, callId: string): Promise<BridgeOutcome> {
    return this.advance(orgId, callId, ["answered"], {
      state: "provisioning",
      updatedAt: sql`clock_timestamp()`,
    });
  }

  /**
   * The caller's SIP leg and the runtime worker are both in the frozen room.
   *
   * `provisioning -> active`, and only from `provisioning`: reaching `active` without having
   * passed through the state that says the runtime was dispatched would let a stray observation
   * declare a call live that nothing is running.
   */
  async markActive(orgId: string, callId: string): Promise<BridgeOutcome> {
    return this.advance(orgId, callId, ["provisioning"], {
      state: "active",
      updatedAt: sql`clock_timestamp()`,
    }, {
      status: "in-progress",
      reason: "call.inbound.bridge_active",
    });
  }

  /**
   * Answered, and then never carried.
   *
   * Reachable from `answered` as well as `provisioning`, because the two failures are equally
   * real: nothing ever arrived, or something arrived and could not finish. A row stuck at
   * `answered` forever reads exactly like a call still being brought up, which is the one thing
   * an operator must be able to tell apart.
   */
  async markProvisioningFailed(
    orgId: string,
    callId: string,
    code: string,
    message: string,
  ): Promise<BridgeOutcome> {
    return this.advance(orgId, callId, ["answered", "provisioning"], {
      state: "provisioning_failed",
      failureCode: code.slice(0, 128),
      failureMessage: message.slice(0, 512),
      updatedAt: sql`clock_timestamp()`,
    }, {
      status: "ended",
      reason: "call.inbound.provisioning_failed",
      endedReason: "provisioning_failed",
      releaseReason: "provisioning_failed",
    });
  }

  /**
   * The caller left between being connected and the Assistant being ready.
   *
   * Not a provisioning failure. Nothing broke -- a person hung up -- and recording it as one
   * would attribute a customer's caller's impatience to a defect in Acalys, in exactly the
   * metric an operator uses to ask how often the bridge actually breaks.
   */
  async markCallerAbandoned(orgId: string, callId: string, code: string): Promise<BridgeOutcome> {
    return this.advance(orgId, callId, ["answered", "provisioning"], {
      state: "caller_abandoned",
      failureCode: code.slice(0, 128),
      failureMessage: "The caller hung up before the Assistant was ready.",
      updatedAt: sql`clock_timestamp()`,
    }, {
      status: "ended",
      reason: "call.inbound.caller_abandoned",
      endedReason: "caller_abandoned",
      releaseReason: "caller_abandoned",
    });
  }

  /**
   * Settle calls that were answered and never bridged.
   *
   * The counterpart to `expireUnsettled`, one state further along. A worker that dies between
   * being dispatched and reporting leaves a row that nothing else will ever move, and left
   * alone it is indistinguishable from a call still connecting.
   *
   * Bounded by `answered_at`, which is the last moment anything authoritative happened. The
   * deadline has to be longer than a real bridge takes -- a SIP INVITE, a room, a worker
   * claiming and joining -- or a healthy slow call would be failed while it was succeeding.
   */
  async expireUnbridged(olderThan: Date, limit = 100): Promise<number> {
    const candidates = await this.database.db.select({
      id: inboundCallAdmissions.id,
      orgId: inboundCallAdmissions.orgId,
      callId: inboundCallAdmissions.callId,
    }).from(inboundCallAdmissions).where(and(
      inArray(inboundCallAdmissions.state, ["answered", "provisioning"]),
      sql`${inboundCallAdmissions.answeredAt} < ${olderThan.toISOString()}`,
    )).orderBy(asc(inboundCallAdmissions.answeredAt), asc(inboundCallAdmissions.id)).limit(limit);

    let expired = 0;
    for (const candidate of candidates) {
      if (!candidate.orgId || !candidate.callId) continue;
      const changed = await this.database.db.transaction(async (tx) => {
        await lockTextKeys(tx, [runtimeSessionAdmissionKey(candidate.orgId!, candidate.callId!)]);
        const rows = await tx.update(inboundCallAdmissions).set({
          state: "provisioning_failed",
          failureCode: "bridge_never_completed",
          failureMessage: "The call was answered but its media and runtime never both arrived.",
          updatedAt: sql`clock_timestamp()`,
        }).where(and(
          eq(inboundCallAdmissions.id, candidate.id),
          inArray(inboundCallAdmissions.state, ["answered", "provisioning"]),
          sql`${inboundCallAdmissions.answeredAt} < ${olderThan.toISOString()}`,
        )).returning({ id: inboundCallAdmissions.id });
        if (rows.length === 0) return false;
        await releaseInboundCapacityForAdmissionsTx(tx, [candidate.id], "bridge_never_completed");
        const [call] = await tx.select({ id: calls.id }).from(calls).where(and(
          eq(calls.orgId, candidate.orgId!),
          eq(calls.id, candidate.callId!),
        )).limit(1).for("update");
        if (call) {
          await this.lifecycle.transitionTx(tx, candidate.orgId!, candidate.callId!, "ended", {
            actorType: "system",
            reason: "call.inbound.bridge_settlement_expired",
            endedReason: "bridge_never_completed",
          });
        }
        return true;
      });
      if (changed) expired += 1;
    }
    return expired;
  }

  /**
   * One state-scoped move, or nothing.
   *
   * Scoped to the Call AND to the states the move is legal from, so a late or duplicated
   * observation cannot rewind an admission that has already moved past it. The database's own
   * transition graph refuses the illegal ones anyway; this makes them a no-op rather than an
   * exception, because a duplicate observation is normal traffic and not an error.
   */
  private async advance(
    orgId: string,
    callId: string,
    from: readonly ("answered" | "provisioning")[],
    values: Record<string, unknown>,
    callTransition?: {
      status: "in-progress" | "ended";
      reason: string;
      endedReason?: string;
      releaseReason?: string;
    },
  ): Promise<BridgeOutcome> {
    const changed = await this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [runtimeSessionAdmissionKey(orgId, callId)]);
      const rows = await tx.update(inboundCallAdmissions)
        .set(values as never)
        .where(and(
          eq(inboundCallAdmissions.orgId, orgId),
          eq(inboundCallAdmissions.callId, callId),
          inArray(inboundCallAdmissions.state, [...from]),
        ))
        .returning({ id: inboundCallAdmissions.id });
      if (callTransition?.releaseReason) {
        await releaseInboundCapacityForAdmissionsTx(tx, rows.map((row) => row.id), callTransition.releaseReason);
      }
      if (rows.length > 0 && callTransition) {
        await this.lifecycle.transitionTx(tx, orgId, callId, callTransition.status, {
          actorType: "system",
          reason: callTransition.reason,
          ...(callTransition.endedReason ? { endedReason: callTransition.endedReason } : {}),
        });
      }
      return rows;
    });
    return changed.length > 0 ? "advanced" : "ignored";
  }
}
