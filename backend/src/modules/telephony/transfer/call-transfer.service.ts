import { Injectable } from "@nestjs/common";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  callOutboundDialAttempts,
  callTransfers,
  calls,
  inboundCallAdmissions,
  phoneNumbers,
  runtimeSessions,
  telephonyOutboundTrunkBindings,
} from "../../../common/db/schema.js";
import { ApiError } from "../../../common/errors/api-error.js";
import { sha256 } from "../../../common/security/hashing.js";
import { newId } from "../../../common/security/ids.js";
import { env } from "../../../config/env.js";
import { LiveKitProjectResolver } from "../../runtime/livekit-project-resolver.service.js";
import { LiveKitOutboundDialAdapter } from "../outbound/livekit-outbound-dial.adapter.js";
import { reserveTransferTx } from "../outbound/outbound-calling-policy.js";
import { outcomeForSipStatus, type LiveKitOutboundDialPort } from "../outbound/outbound-dial.port.js";
import { enqueueOutboundTrunkEnsureTx } from "../outbound/outbound-trunk-jobs.js";
import type { ResolvedTransferDestination } from "./transfer-destination.js";

type Session = typeof runtimeSessions.$inferSelect;
type Transfer = typeof callTransfers.$inferSelect;

export type TransferAuthority = { readonly sessionId: string; readonly leaseToken: string };

export type TransferRequest = {
  readonly toolId: string;
  readonly toolVersionId: string;
  readonly destination: ResolvedTransferDestination;
  /** The caller's participant in the room: the leg a REFER hands over. */
  readonly callerParticipantIdentity: string;
  /** How long the transferred conversation may still run: what is left of the Call's limit. */
  readonly remainingSeconds: number;
};

export type TransferResult =
  /** The carrier took the caller over; they have left Acalys. */
  | { readonly kind: "referred"; readonly transferId: string }
  /** The destination answered and is in the room with the caller. */
  | { readonly kind: "bridged"; readonly transferId: string; readonly participantIdentity: string }
  /** Nothing was transferred; the caller is still with the Assistant. */
  | { readonly kind: "failed"; readonly transferId: string | null; readonly code: string; readonly sipStatusCode?: number };

export type TransferPortFactory = (session: Session) => Promise<LiveKitOutboundDialPort>;

/** How long a transfer destination may ring. */
const TRANSFER_RINGING_SECONDS = 30;
const TRANSFER_DURATION_GRACE_SECONDS = 30;
/** Transfers one Call may attempt: a model in a loop must not keep ringing people. */
export const MAX_TRANSFERS_PER_CALL = 3;
const E164 = /^\+[1-9][0-9]{6,14}$/;

const POLICY_REFUSALS: Readonly<Record<string, string>> = {
  OUTBOUND_CALLING_NOT_ENABLED: "transfer_not_enabled",
  OUTBOUND_DESTINATION_NOT_ALLOWED: "transfer_destination_not_allowed",
  OUTBOUND_RATE_LIMITED: "transfer_rate_limited",
  OUTBOUND_DAILY_MINUTES_EXHAUSTED: "transfer_minutes_exhausted",
};

class TransferRefused extends Error {
  constructor(readonly code: string) { super(code); }
}

/**
 * The durable transfer of a live Call's caller (T5).
 *
 * Everything that can spend money or reach a person is decided here, under the worker's live
 * lease, against the organization's CURRENT outbound policy -- whatever the published Tool says:
 *
 *   - one live transfer per Call, and at most `MAX_TRANSFERS_PER_CALL` attempts;
 *   - a phone destination inside the organization's allowed countries and never a premium or
 *     satellite range; the leg counts against the per-minute rate and, when Acalys dials it,
 *     today's outbound minutes;
 *   - a caller ID that is one of the organization's own numbers, never a number the caller or
 *     model supplied.
 *
 * Intent is committed before any provider request, with a deterministic participant identity, so
 * a lost response is resolved by observing the room -- never by transferring twice.
 */
@Injectable()
export class CallTransferService {
  /** Replaceable in tests, like the dial seam. */
  ports: TransferPortFactory = async (session) => {
    const project = await this.projects.forFrozenProject(session.orgId, {
      serverUrl: session.providerServerUrl,
      source: session.providerProjectSource,
      credentialId: session.providerCredentialId,
    });
    return new LiveKitOutboundDialAdapter(env(), { url: project.url, apiKey: project.apiKey, apiSecret: project.apiSecret });
  };

  constructor(
    private readonly database: Database,
    private readonly projects: LiveKitProjectResolver,
  ) {}

  async transfer(authority: TransferAuthority, request: TransferRequest): Promise<TransferResult> {
    let intent: Awaited<ReturnType<CallTransferService["commitIntent"]>>;
    try {
      intent = await this.commitIntent(authority, request);
    } catch (error) {
      if (error instanceof TransferRefused) return { kind: "failed", transferId: null, code: error.code };
      throw error;
    }
    if ("refused" in intent) return { kind: "failed", transferId: null, code: intent.refused };
    const { transfer, session } = intent;

    const port = await this.ports(session);
    const destination = request.destination;
    if (destination.verb === "refer") {
      if (!port.refer) return this.settle(transfer, "failed", { failureCode: "transfer_refer_unsupported" });
      await this.advance(transfer, "referring");
      const result = await port.refer({
        roomName: session.providerRoomName,
        participantIdentity: request.callerParticipantIdentity,
        transferTo: destination.kind === "phone" ? `tel:${destination.target}` : destination.target,
        ringingTimeoutSeconds: TRANSFER_RINGING_SECONDS,
      });
      if (result.kind === "transferred") return this.settle(transfer, "referred", {});
      if (result.kind === "rejected") {
        return this.settle(transfer, "failed", {
          sipStatusCode: result.sipStatusCode, failureCode: `transfer_${outcomeForSipStatus(result.sipStatusCode)}`,
        });
      }
      if (result.kind === "refused") return this.settle(transfer, "failed", { failureCode: "transfer_refused" });
      // No report either way: the caller's leg tells. Gone means the carrier took it; still here
      // means it did not, and the caller must not be abandoned on a guess.
      const caller = await port.observeParticipant(session.providerRoomName, request.callerParticipantIdentity);
      return caller.kind === "absent"
        ? this.settle(transfer, "referred", {})
        : this.settle(transfer, "failed", { failureCode: "transfer_outcome_unknown" });
    }

    await this.advance(transfer, "dialing");
    const result = await port.dial({
      trunkId: transfer.livekitTrunkId!,
      destination: destination.target,
      roomName: session.providerRoomName,
      participantIdentity: transfer.participantIdentity!,
      callerNumber: transfer.callerId!,
      ringingTimeoutSeconds: TRANSFER_RINGING_SECONDS,
      maxCallDurationSeconds: transfer.maxCallDurationSeconds!,
      ...(destination.extension ? { dtmf: destination.extension } : {}),
    });
    if (result.kind === "answered") return this.settle(transfer, "bridged", {});
    if (result.kind === "rejected") {
      return this.settle(transfer, "failed", {
        sipStatusCode: result.sipStatusCode, failureCode: `transfer_${outcomeForSipStatus(result.sipStatusCode)}`,
      });
    }
    if (result.kind === "refused") return this.settle(transfer, "failed", { failureCode: "transfer_refused" });
    const leg = await port.observeParticipant(session.providerRoomName, transfer.participantIdentity!);
    return leg.kind === "present" && (leg.callStatus === "active" || leg.callStatus === "automation")
      ? this.settle(transfer, "bridged", {})
      : this.settle(transfer, "failed", { failureCode: "transfer_outcome_unknown" });
  }

  /**
   * What an inbound Call's carrier should do with a REFER it received on the media leg.
   *
   * The carrier asks (Twilio calls the `<Sip referUrl>`), and the answer is a destination only
   * when Acalys itself committed a transfer for that very Call, is sending the REFER right now,
   * and the target the carrier reports is that transfer's destination. Anything else -- a REFER
   * nobody asked for, a target that differs, a transfer already settled -- gets no destination,
   * and the carrier declines the REFER while the call carries on.
   */
  async referInstruction(input: {
    provider: string;
    providerCallIds: readonly string[];
    target: string;
  }): Promise<{ kind: "phone" | "sip"; target: string } | null> {
    const ids = input.providerCallIds.filter((id) => id.length > 0 && id.length <= 128);
    if (ids.length === 0) return null;
    const referring = await this.database.db.select({ kind: callTransfers.destinationKind, target: callTransfers.target })
      .from(inboundCallAdmissions)
      .innerJoin(callTransfers, and(
        eq(callTransfers.callId, inboundCallAdmissions.callId),
        eq(callTransfers.orgId, inboundCallAdmissions.orgId),
      ))
      .where(and(
        eq(inboundCallAdmissions.provider, input.provider),
        inArray(inboundCallAdmissions.providerCallId, [...ids]),
        eq(callTransfers.state, "referring"),
        eq(callTransfers.verb, "refer"),
      ))
      .limit(2);
    // One live transfer per Call is enforced by the database; two rows would mean two Calls.
    if (referring.length !== 1) return null;
    const transfer = referring[0]!;
    return referTargetMatches(input.target, transfer.kind, transfer.target) ? transfer : null;
  }

  /** A bridged transfer ended: either side hung up, or the Call's limit was reached. */
  async complete(transferId: string): Promise<void> {
    await this.database.db.update(callTransfers).set({
      state: "completed", completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(callTransfers.id, transferId), eq(callTransfers.state, "bridged")));
  }

  /**
   * The session is over: a bridged transfer is complete, and anything still in flight is
   * canceled so it cannot settle into a Call that has ended.
   */
  async closeForSession(sessionId: string): Promise<void> {
    await this.database.db.update(callTransfers).set({
      state: "completed", completedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(callTransfers.runtimeSessionId, sessionId), eq(callTransfers.state, "bridged")));
    await this.database.db.update(callTransfers).set({
      state: "canceled", settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(callTransfers.runtimeSessionId, sessionId),
      inArray(callTransfers.state, ["requested", "referring", "dialing"]),
    ));
  }

  private async commitIntent(
    authority: TransferAuthority,
    request: TransferRequest,
  ): Promise<{ transfer: Transfer; session: Session } | { refused: string }> {
    return this.database.db.transaction(async (tx) => {
      const [session] = await tx.select().from(runtimeSessions)
        .where(eq(runtimeSessions.id, authority.sessionId)).limit(1).for("update");
      if (!session || session.state !== "active" || session.executionLeaseTokenHash !== sha256(authority.leaseToken)) {
        throw new ApiError(409, "TRANSFER_AUTHORITY_LOST", "This worker no longer owns the Call it would transfer.");
      }
      const [call] = await tx.select().from(calls)
        .where(and(eq(calls.orgId, session.orgId), eq(calls.id, session.callId))).limit(1).for("update");
      if (!call || call.status === "ended") throw new TransferRefused("transfer_call_ended");
      if (call.type !== "inboundPhoneCall" && call.type !== "outboundPhoneCall") throw new TransferRefused("transfer_not_phone_call");

      const [live] = await tx.select({ id: callTransfers.id }).from(callTransfers).where(and(
        eq(callTransfers.callId, call.id),
        inArray(callTransfers.state, ["requested", "referring", "dialing", "bridged"]),
      )).limit(1);
      if (live) throw new TransferRefused("transfer_in_progress");
      const [attempts] = await tx.select({ n: count() }).from(callTransfers).where(eq(callTransfers.callId, call.id));
      if ((attempts?.n ?? 0) >= MAX_TRANSFERS_PER_CALL) throw new TransferRefused("transfer_limit_reached");

      const destination = request.destination;
      const maxCallDurationSeconds = Math.max(
        1, Math.min(86_400, Math.ceil(request.remainingSeconds) + TRANSFER_DURATION_GRACE_SECONDS),
      );
      let callerId: string | null = null;
      let trunkId: string | null = null;
      if (destination.verb === "dial") {
        callerId = await this.presentedCallerId(tx, call, destination.callerId);
        if (call.telephonyCredentialSource !== "provider_account" || !call.telephonyProviderAccountId) {
          throw new TransferRefused("transfer_trunk_unavailable");
        }
        const [binding] = await tx.select().from(telephonyOutboundTrunkBindings).where(and(
          eq(telephonyOutboundTrunkBindings.orgId, call.orgId),
          eq(telephonyOutboundTrunkBindings.telephonyProviderAccountId, call.telephonyProviderAccountId),
          eq(telephonyOutboundTrunkBindings.projectSource, session.providerProjectSource!),
          eq(telephonyOutboundTrunkBindings.projectServerUrl, session.providerServerUrl!),
          session.providerCredentialId === null
            ? isNull(telephonyOutboundTrunkBindings.projectCredentialId)
            : eq(telephonyOutboundTrunkBindings.projectCredentialId, session.providerCredentialId),
          eq(telephonyOutboundTrunkBindings.status, "ready"),
          isNull(telephonyOutboundTrunkBindings.deprovisionRequestedAt),
        )).limit(1).for("share");
        if (!binding?.livekitTrunkId) {
          // Ask for the path now -- committed, not rolled back with this refusal -- so a later
          // transfer finds it; this one cannot wait for it.
          await enqueueOutboundTrunkEnsureTx(tx, call.orgId, call.telephonyProviderAccountId);
          return { refused: "transfer_trunk_unavailable" } as const;
        }
        trunkId = binding.livekitTrunkId;
      }

      try {
        await reserveTransferTx(tx, {
          orgId: call.orgId,
          destinationKind: destination.kind,
          target: destination.target,
          verb: destination.verb,
          maxCallDurationSeconds,
        });
      } catch (error) {
        if (error instanceof ApiError && POLICY_REFUSALS[error.code]) throw new TransferRefused(POLICY_REFUSALS[error.code]!);
        throw error;
      }

      const id = newId("callTransfer");
      const [transfer] = await tx.insert(callTransfers).values({
        id,
        orgId: call.orgId,
        callId: call.id,
        runtimeSessionId: session.id,
        toolId: request.toolId,
        toolVersionId: request.toolVersionId,
        destinationId: destination.id,
        destinationKind: destination.kind,
        target: destination.target,
        mode: destination.mode,
        verb: destination.verb,
        callerId,
        participantIdentity: destination.verb === "dial" ? `acalys-xfer-${id}` : null,
        livekitTrunkId: trunkId,
        maxCallDurationSeconds,
      }).returning();
      return { transfer: transfer!, session };
    });
  }

  /**
   * The caller ID a dialled transfer leg presents: the one the destination asks for, only if it
   * is one of the organization's own registered numbers; otherwise the Call's own number -- the
   * number dialled for an inbound Call, the number dialled from for an outbound one. Never the
   * caller's number: presenting a number the organization does not own is spoofing.
   */
  private async presentedCallerId(
    tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0],
    call: typeof calls.$inferSelect,
    requested: string | null,
  ): Promise<string> {
    if (requested) {
      const [owned] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, call.orgId), eq(phoneNumbers.number, requested), isNull(phoneNumbers.deletedAt),
      )).limit(1);
      if (!owned) throw new TransferRefused("transfer_caller_id_not_owned");
      return requested;
    }
    if (call.type === "outboundPhoneCall") {
      const [dial] = await tx.select({ callerNumber: callOutboundDialAttempts.callerNumber }).from(callOutboundDialAttempts)
        .where(eq(callOutboundDialAttempts.callId, call.id)).limit(1);
      if (dial && E164.test(dial.callerNumber)) return dial.callerNumber;
    }
    if (call.phoneNumberId) {
      const [registered] = await tx.select({ number: phoneNumbers.number }).from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, call.orgId), eq(phoneNumbers.id, call.phoneNumberId),
      )).limit(1);
      if (registered?.number && E164.test(registered.number)) return registered.number;
    }
    throw new TransferRefused("transfer_caller_id_unavailable");
  }

  private async advance(transfer: Transfer, state: "referring" | "dialing"): Promise<void> {
    await this.database.db.update(callTransfers).set({ state, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(callTransfers.id, transfer.id), eq(callTransfers.state, "requested")));
  }

  /** Record the outcome, scoped to the in-flight states: a transfer the Call's end canceled stays canceled. */
  private async settle(
    transfer: Transfer,
    state: "referred" | "bridged" | "failed",
    evidence: { sipStatusCode?: number; failureCode?: string },
  ): Promise<TransferResult> {
    const [settled] = await this.database.db.update(callTransfers).set({
      state,
      settledAt: sql`clock_timestamp()`,
      ...(state === "bridged" ? { answeredAt: sql`clock_timestamp()` } : {}),
      ...(evidence.sipStatusCode !== undefined ? { sipStatusCode: evidence.sipStatusCode } : {}),
      ...(state === "failed" ? { failureCode: (evidence.failureCode ?? "transfer_failed").slice(0, 64) } : {}),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(callTransfers.id, transfer.id),
      inArray(callTransfers.state, ["requested", "referring", "dialing"]),
    )).returning();
    if (!settled) return { kind: "failed", transferId: transfer.id, code: "transfer_canceled" };
    if (state === "referred") return { kind: "referred", transferId: transfer.id };
    if (state === "bridged") return { kind: "bridged", transferId: transfer.id, participantIdentity: transfer.participantIdentity! };
    return {
      kind: "failed",
      transferId: transfer.id,
      code: settled.failureCode ?? "transfer_failed",
      ...(settled.sipStatusCode !== null ? { sipStatusCode: settled.sipStatusCode } : {}),
    };
  }
}

/**
 * Whether the target a carrier reports for a REFER is exactly this transfer's destination.
 * Carriers report it as `<sip:+15551234567@host>`, `sip:...`, or `tel:+1555...`; a phone
 * destination matches on its E.164 user part, a SIP one on the whole normalised URI.
 */
export function referTargetMatches(reported: string, kind: "phone" | "sip", target: string): boolean {
  const value = reported.trim().replace(/^<|>$/g, "").split(";")[0]!.trim();
  if (kind === "phone") {
    const tel = /^tel:(\+[1-9][0-9]{6,14})$/i.exec(value);
    const sipUser = /^sips?:(\+[1-9][0-9]{6,14})@/i.exec(value);
    const number = tel?.[1] ?? sipUser?.[1] ?? null;
    return number === target;
  }
  return value.toLowerCase() === target.toLowerCase();
}
