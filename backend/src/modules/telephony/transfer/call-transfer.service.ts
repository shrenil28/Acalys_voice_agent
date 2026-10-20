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
  telephonyProviderAccounts,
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
import { telephonySupports } from "../providers/telephony-provider-specs.js";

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
  /**
   * Warm: the destination answered and hears only the Assistant; the caller is on hold. The
   * session briefs the destination, then calls `handOver` -- or `abandon` if it cannot.
   */
  | { readonly kind: "consulting"; readonly transferId: string; readonly participantIdentity: string }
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
  EMERGENCY_NUMBER_REFUSED: "transfer_destination_emergency",
  OUTBOUND_RATE_LIMITED: "transfer_rate_limited",
  OUTBOUND_DAILY_MINUTES_EXHAUSTED: "transfer_minutes_exhausted",
};

const FALLBACK_POLICY_REFUSALS: Readonly<Record<string, string>> = {
  OUTBOUND_CALLING_NOT_ENABLED: "fallback_not_enabled",
  OUTBOUND_DESTINATION_NOT_ALLOWED: "fallback_destination_not_allowed",
  EMERGENCY_NUMBER_REFUSED: "fallback_destination_emergency",
  OUTBOUND_RATE_LIMITED: "fallback_rate_limited",
  OUTBOUND_DAILY_MINUTES_EXHAUSTED: "fallback_minutes_exhausted",
};

/** What became of handing an unbridged caller to the number's fallback. */
export type NumberFallbackOutcome =
  /** The carrier took the caller to the fallback. */
  | { readonly kind: "referred" }
  /** Attempted or refused, and recorded; the caller is still in the room and must be ended. */
  | { readonly kind: "failed"; readonly code: string }
  /** Not this call's case (no fallback, a worker attached, already tried); nothing recorded. */
  | { readonly kind: "skipped"; readonly code: string };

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

    const warm = destination.mode !== "blind-transfer";
    if (warm && (!port.hold || !port.setAudioSubscription)) {
      return this.settle(transfer, "failed", { failureCode: "transfer_warm_unsupported" });
    }
    await this.advance(transfer, "dialing");
    if (warm) {
      // On hold before anything rings: the caller hears neither the dialling nor the briefing.
      try {
        await port.hold!(session.providerRoomName, request.callerParticipantIdentity, true);
      } catch {
        return this.settle(transfer, "failed", { failureCode: "transfer_hold_failed" });
      }
    }
    const result = await this.dialLeg(port, session, transfer, destination);
    if (!warm || result.kind !== "bridged") {
      if (warm) await port.hold!(session.providerRoomName, request.callerParticipantIdentity, false).catch(() => undefined);
      return result;
    }
    // The destination must not hear the caller before the briefing is over.
    try {
      await port.setAudioSubscription!(session.providerRoomName, transfer.participantIdentity!, request.callerParticipantIdentity, false);
    } catch {
      await this.abandon(null, result.transferId, request.callerParticipantIdentity, "transfer_isolation_failed");
      return { kind: "failed", transferId: result.transferId, code: "transfer_isolation_failed" };
    }
    return { kind: "consulting", transferId: result.transferId, participantIdentity: result.participantIdentity };
  }

  /** Warm: the briefing is over; the caller and the destination now hear each other. */
  async handOver(authority: TransferAuthority, transferId: string, callerParticipantIdentity: string): Promise<TransferResult> {
    const loaded = await this.load(transferId, authority);
    if (!loaded || loaded.transfer.state !== "consulting") return { kind: "failed", transferId, code: "transfer_canceled" };
    const { transfer, session, port } = loaded;
    try {
      await port.setAudioSubscription!(session.providerRoomName, transfer.participantIdentity!, callerParticipantIdentity, true);
      await port.hold!(session.providerRoomName, callerParticipantIdentity, false);
    } catch {
      await this.abandon(null, transferId, callerParticipantIdentity, "transfer_handover_failed");
      return { kind: "failed", transferId, code: "transfer_handover_failed" };
    }
    const [bridged] = await this.database.db.update(callTransfers).set({
      state: "bridged", settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(callTransfers.id, transferId), eq(callTransfers.state, "consulting"))).returning();
    return bridged
      ? { kind: "bridged", transferId, participantIdentity: transfer.participantIdentity! }
      : { kind: "failed", transferId, code: "transfer_canceled" };
  }

  /**
   * Warm: the transfer cannot complete (the destination hung up during the briefing, or the
   * handover failed). The caller comes off hold and the destination's leg is hung up.
   */
  async abandon(
    authority: TransferAuthority | null,
    transferId: string,
    callerParticipantIdentity: string,
    failureCode: string,
  ): Promise<void> {
    const loaded = await this.load(transferId, authority);
    if (!loaded) return;
    const { transfer, session, port } = loaded;
    await port.hold?.(session.providerRoomName, callerParticipantIdentity, false).catch(() => undefined);
    if (transfer.participantIdentity) {
      await port.removeParticipant?.(session.providerRoomName, transfer.participantIdentity).catch(() => undefined);
    }
    await this.database.db.update(callTransfers).set({
      state: "failed", failureCode: failureCode.slice(0, 64), settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
    }).where(and(eq(callTransfers.id, transferId), inArray(callTransfers.state, ["dialing", "consulting"])));
  }

  /**
   * The transfer and its session, for the worker that owns it. `null` authority is the service's
   * own recovery (abandoning after a failure it just observed), never a caller's.
   */
  private async load(
    transferId: string,
    authority: TransferAuthority | null,
  ): Promise<{ transfer: Transfer; session: Session; port: LiveKitOutboundDialPort } | null> {
    const [transfer] = await this.database.db.select().from(callTransfers).where(eq(callTransfers.id, transferId)).limit(1);
    if (!transfer) return null;
    const [session] = await this.database.db.select().from(runtimeSessions)
      .where(eq(runtimeSessions.id, transfer.runtimeSessionId)).limit(1);
    if (!session) return null;
    if (authority && (session.id !== authority.sessionId || session.state !== "active"
      || session.executionLeaseTokenHash !== sha256(authority.leaseToken))) {
      throw new ApiError(409, "TRANSFER_AUTHORITY_LOST", "This worker no longer owns the Call it would transfer.");
    }
    return { transfer, session, port: await this.ports(session) };
  }

  /** Dial the destination into the room; answered is `bridged` here, which a warm transfer refines. */
  private async dialLeg(
    port: LiveKitOutboundDialPort,
    session: Session,
    transfer: Transfer,
    destination: ResolvedTransferDestination,
  ): Promise<TransferResult> {
    const warm = destination.mode !== "blind-transfer";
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
    if (result.kind === "answered") return this.settle(transfer, warm ? "consulting" : "bridged", {});
    if (result.kind === "rejected") {
      return this.settle(transfer, "failed", {
        sipStatusCode: result.sipStatusCode, failureCode: `transfer_${outcomeForSipStatus(result.sipStatusCode)}`,
      });
    }
    if (result.kind === "refused") return this.settle(transfer, "failed", { failureCode: "transfer_refused" });
    const leg = await port.observeParticipant(session.providerRoomName, transfer.participantIdentity!);
    return leg.kind === "present" && (leg.callStatus === "active" || leg.callStatus === "automation")
      ? this.settle(transfer, warm ? "consulting" : "bridged", {})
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

  /**
   * Hand an answered caller to the number's fallback, because the runtime never carried the call
   * (T7 slice 2b). No Tool asked and no worker may be alive to hold a lease, so the authority is
   * the durable state instead, checked under the session's row lock -- the lock a late worker
   * takes to attach:
   *
   *   - the admission is answered and never reached `active` (owner decision: the trigger is "the
   *     bridge never went active", not "before the first word");
   *   - with `requireNoWorker`, no worker has attached yet (the no-worker sweep), so the transfer
   *     cannot race a runtime that is about to start talking;
   *   - the carrier accepts a REFER for this call (`coldTransfer`), else the outcome is recorded
   *     and the caller is hung up as before;
   *   - the same live outbound gate as any transfer, and never to a number on Acalys.
   *
   * At most one per Call (unique index), recorded even when refused, so a second trigger -- the
   * worker's own exit and the sweep -- is a no-op and an operator can see why the caller was not
   * helped. Never throws for a policy reason: the caller of this is ending the call either way.
   */
  async transferToNumberFallback(input: {
    readonly orgId: string;
    readonly callId: string;
    readonly requireNoWorker: boolean;
  }): Promise<NumberFallbackOutcome> {
    type Prepared = { skipped: string } | { refused: string } | { transfer: Transfer; session: Session };
    const prepared = await this.database.db.transaction(async (tx): Promise<Prepared> => {
      const [session] = await tx.select().from(runtimeSessions).where(and(
        eq(runtimeSessions.orgId, input.orgId), eq(runtimeSessions.callId, input.callId),
      )).limit(1).for("update");
      if (!session?.sipBindingId) return { skipped: "fallback_not_sip" } as const;
      if (input.requireNoWorker && session.state !== "provisioning") return { skipped: "fallback_worker_attached" } as const;
      const [admission] = await tx.select().from(inboundCallAdmissions).where(and(
        eq(inboundCallAdmissions.orgId, input.orgId), eq(inboundCallAdmissions.callId, input.callId),
      )).limit(1).for("update");
      if (!admission || !["answered", "provisioning"].includes(admission.state)) {
        return { skipped: "fallback_not_unbridged" } as const;
      }
      const [already] = await tx.select({ id: callTransfers.id }).from(callTransfers).where(and(
        eq(callTransfers.callId, input.callId), eq(callTransfers.source, "number_fallback"),
      )).limit(1);
      if (already) return { skipped: "fallback_already_attempted" } as const;
      const [call] = await tx.select().from(calls)
        .where(and(eq(calls.orgId, input.orgId), eq(calls.id, input.callId))).limit(1).for("update");
      if (!call?.phoneNumberId || call.type !== "inboundPhoneCall") return { skipped: "fallback_not_inbound" } as const;
      const [number] = await tx.select({ number: phoneNumbers.number, fallback: phoneNumbers.fallbackDestination })
        .from(phoneNumbers).where(and(
          eq(phoneNumbers.orgId, input.orgId), eq(phoneNumbers.id, call.phoneNumberId), isNull(phoneNumbers.deletedAt),
        )).limit(1);
      const destination = number?.fallback ?? "";
      if (!E164.test(destination)) return { skipped: "fallback_not_configured" } as const;

      const row = {
        id: newId("callTransfer"),
        orgId: call.orgId,
        callId: call.id,
        runtimeSessionId: session.id,
        source: "number_fallback" as const,
        destinationId: "number-fallback",
        destinationKind: "phone" as const,
        target: destination,
        mode: "blind-transfer" as const,
        verb: "refer" as const,
      };
      const refused = async (code: string) => {
        await tx.insert(callTransfers).values({
          ...row, state: "failed", failureCode: code, settledAt: sql`clock_timestamp()`,
        });
        return { refused: code } as const;
      };

      if (destination === number?.number) return refused("fallback_loop");
      const [registered] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers)
        .where(and(eq(phoneNumbers.number, destination), isNull(phoneNumbers.deletedAt))).limit(1);
      if (registered) return refused("fallback_loop");
      if (!call.telephonyProvider || !telephonySupports(call.telephonyProvider, "coldTransfer")) {
        return refused("fallback_transfer_unsupported");
      }
      try {
        await reserveTransferTx(tx, {
          orgId: call.orgId, destinationKind: "phone", target: destination, verb: "refer", maxCallDurationSeconds: 1,
        });
      } catch (error) {
        const code = error instanceof ApiError ? FALLBACK_POLICY_REFUSALS[error.code] : undefined;
        if (code) return refused(code);
        throw error;
      }
      const [transfer] = await tx.insert(callTransfers).values(row).returning();
      return { transfer: transfer!, session };
    });
    if ("skipped" in prepared) return { kind: "skipped", code: prepared.skipped };
    if ("refused" in prepared) return { kind: "failed", code: prepared.refused };

    const { transfer, session } = prepared;
    const fail = async (code: string, sipStatusCode?: number): Promise<NumberFallbackOutcome> => {
      await this.settle(transfer, "failed", { failureCode: code, ...(sipStatusCode === undefined ? {} : { sipStatusCode }) });
      return { kind: "failed", code };
    };
    let port: LiveKitOutboundDialPort;
    let caller: string | null;
    try {
      port = await this.ports(session);
      if (!port.refer || !port.sipCaller) return fail("fallback_transfer_unsupported");
      caller = await port.sipCaller(session.providerRoomName);
    } catch {
      return fail("fallback_caller_unknown");
    }
    if (!caller) return fail("fallback_caller_unknown");
    await this.advance(transfer, "referring");
    let result: Awaited<ReturnType<NonNullable<LiveKitOutboundDialPort["refer"]>>>;
    try {
      result = await port.refer({
        roomName: session.providerRoomName,
        participantIdentity: caller,
        transferTo: `tel:${transfer.target}`,
        ringingTimeoutSeconds: TRANSFER_RINGING_SECONDS,
      });
    } catch {
      return fail("fallback_refer_failed");
    }
    if (result.kind === "transferred") {
      await this.settle(transfer, "referred", {});
      return { kind: "referred" };
    }
    if (result.kind === "rejected") return fail(`fallback_${outcomeForSipStatus(result.sipStatusCode)}`, result.sipStatusCode);
    if (result.kind === "refused") return fail("fallback_refused");
    const observed = await port.observeParticipant(session.providerRoomName, caller).catch(() => ({ kind: "unknown" as const }));
    if (observed.kind === "absent") {
      await this.settle(transfer, "referred", {});
      return { kind: "referred" };
    }
    return fail("fallback_outcome_unknown");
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
      inArray(callTransfers.state, ["requested", "referring", "dialing", "consulting"]),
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
        inArray(callTransfers.state, ["requested", "referring", "dialing", "consulting", "bridged"]),
      )).limit(1);
      if (live) throw new TransferRefused("transfer_in_progress");
      const [attempts] = await tx.select({ n: count() }).from(callTransfers).where(eq(callTransfers.callId, call.id));
      if ((attempts?.n ?? 0) >= MAX_TRANSFERS_PER_CALL) throw new TransferRefused("transfer_limit_reached");

      const destination = request.destination;
      // A REFER hands the caller to the carrier, so the carrier must honour one. Where that is
      // not established (Telnyx), the transfer is refused before anything is sent.
      if (destination.verb === "refer" && call.telephonyProviderAccountId) {
        const [account] = await tx.select({ providerKey: telephonyProviderAccounts.providerKey })
          .from(telephonyProviderAccounts).where(eq(telephonyProviderAccounts.id, call.telephonyProviderAccountId)).limit(1);
        if (account && !telephonySupports(account.providerKey, "coldTransfer")) throw new TransferRefused("transfer_refer_unsupported");
      }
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
    state: "referred" | "bridged" | "consulting" | "failed",
    evidence: { sipStatusCode?: number; failureCode?: string },
  ): Promise<TransferResult> {
    const [settled] = await this.database.db.update(callTransfers).set({
      state,
      ...(state === "consulting" ? {} : { settledAt: sql`clock_timestamp()` }),
      ...(state === "bridged" || state === "consulting" ? { answeredAt: sql`clock_timestamp()` } : {}),
      ...(evidence.sipStatusCode !== undefined ? { sipStatusCode: evidence.sipStatusCode } : {}),
      ...(state === "failed" ? { failureCode: (evidence.failureCode ?? "transfer_failed").slice(0, 64) } : {}),
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(callTransfers.id, transfer.id),
      inArray(callTransfers.state, ["requested", "referring", "dialing"]),
    )).returning();
    if (!settled) return { kind: "failed", transferId: transfer.id, code: "transfer_canceled" };
    if (state === "referred") return { kind: "referred", transferId: transfer.id };
    if (state === "bridged" || state === "consulting") {
      return { kind: "bridged", transferId: transfer.id, participantIdentity: transfer.participantIdentity! };
    }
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
