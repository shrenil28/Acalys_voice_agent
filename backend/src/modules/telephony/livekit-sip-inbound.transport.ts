import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { phoneNumbers, runtimeSessions } from "../../common/db/schema.js";
import { newId } from "../../common/security/ids.js";
import {
  type FrozenSipMediaTarget, type InboundAnswerPlan, type InboundMediaFreezeInput,
  type InboundMediaTransaction, type InboundTelephonyTransport,
} from "../calls/inbound/inbound-telephony-transport.js";
import { LiveKitSipBindingService } from "./livekit-sip-binding.service.js";
import { newSipRoomToken } from "./livekit-sip-spec.js";

/**
 * Carrying an inbound call into a LiveKit room over SIP.
 *
 * The whole mechanism is one value. Acalys generates an opaque room token, commits it to the
 * Call, and puts it in the SIP destination username; LiveKit's long-lived `callee` dispatch
 * rule names the room after that username verbatim. So the room the caller lands in is the
 * room Acalys chose, before the carrier was told anything -- rather than one LiveKit invented
 * after the call arrived and that nothing on our side could have predicted.
 *
 * Nothing here talks to LiveKit. The trunk and the rule already exist, converged by the
 * telephony worker; a caller is waiting, and a provider round trip on this path is a caller
 * listening to silence while we ask a question we could have answered from PostgreSQL.
 */
@Injectable()
export class LiveKitSipInboundTransport implements InboundTelephonyTransport {
  readonly kind = "livekit-sip";

  constructor(
    private readonly database: Database,
    private readonly bindings: LiveKitSipBindingService,
  ) {}

  /**
   * Whether this registration's calls can be carried, from local state alone.
   *
   * ## Why the CARRIER's provisioning state is deliberately not consulted
   *
   * It is the other half of whether a NUMBER is ready, and `TelephonyProvisioningService`
   * reports a number ready only when both halves are. It is not a reason to refuse a call.
   *
   * A signed webhook arriving for this number IS evidence that the carrier is delivering here.
   * Refusing it because our own record says the carrier is misconfigured would mean refusing a
   * call on the strength of a belief the call itself disproves -- our observation is the stale
   * thing in that moment, not the caller. So the gate is the media path: can we route this
   * call once we answer it.
   */
  isInstalled(): boolean {
    return true;
  }

  async bindingForNewCall(input: { phoneNumberId: string }): Promise<{ bindingId: string } | null> {
    const [row] = await this.database.db.select({ orgId: phoneNumbers.orgId })
      .from(phoneNumbers).where(and(
        eq(phoneNumbers.id, input.phoneNumberId),
        isNull(phoneNumbers.deletedAt),
      )).limit(1);
    if (!row) return null;
    const binding = await this.bindings.eligibleBindingForNewCall(row.orgId);
    return binding ? { bindingId: binding.id } : null;
  }

  /**
   * Lock the binding for this admission and revalidate every readiness condition under it.
   *
   * Deliberately re-checks what `bindingForNewCall` already checked. That read happened outside
   * this transaction and is only a precheck -- correctness lives here, where the lock makes the
   * answer stable until the admission commits.
   */
  async lockForAdmissionTx(tx: InboundMediaTransaction, bindingId: string): Promise<boolean> {
    return this.bindings.lockForAdmissionTx(tx, bindingId);
  }

  /**
   * Commit the room this call will be carried in.
   *
   * Idempotent by the CALL, structurally: `runtime_sessions_call_uidx` permits one session per
   * Call, so a carrier retry cannot mint a second room token. That matters more than it looks
   * -- two tokens for one ringing phone would put the caller in one room and the runtime worker
   * in another, and neither side would report an error.
   *
   * The binding is frozen with the row. A customer who changes their LiveKit project between
   * two webhook deliveries has not moved this call: the second delivery reads the session that
   * exists and answers with the SAME binding, never the organization's new one.
   */
  async freezeTx(
    tx: InboundMediaTransaction,
    input: InboundMediaFreezeInput,
  ): Promise<FrozenSipMediaTarget | null> {
    const [existing] = await tx.select().from(runtimeSessions).where(and(
      eq(runtimeSessions.orgId, input.orgId),
      eq(runtimeSessions.callId, input.callId),
    )).limit(1);

    if (existing) {
      // Answer the retry with what was already committed. Resolved by the binding's OWN id, so
      // a project change cannot move a call that is already ringing.
      //
      // The session's binding and the admission's must agree. They are written in different
      // transactions, and a disagreement would mean one of them was re-pointed -- so it is
      // treated as unanswerable rather than resolved in favour of either.
      if (!existing.sipBindingId || existing.sipBindingId !== input.sipBindingId) return null;
      // A call is carried one way for its whole life. A trunk-first retry must find the room it
      // was admitted in; a webhook retry must not find a trunk-first session, or the other way.
      const carriage = input.trunkFirstRoomName === undefined ? "room_token" : "trunk_first";
      if (existing.sipCarriage !== carriage) return null;
      if (input.trunkFirstRoomName !== undefined && existing.providerRoomName !== input.trunkFirstRoomName) return null;
      const frozen = await this.bindings.usableForFrozenCall(existing.sipBindingId);
      if (!frozen) return null;
      return {
        kind: "sip",
        roomName: existing.providerRoomName,
        endpointHost: frozen.sipEndpointHost,
        username: frozen.sipUsername,
        password: frozen.sipPassword,
        bindingId: frozen.id,
      };
    }

    /**
     * The binding the ADMISSION froze -- never the organization's current project.
     *
     * This is the whole point of freezing it a transaction earlier. `usableForFrozenCall` also
     * refuses a binding observed to be broken, so a call whose original project has since
     * failed is deferred rather than quietly answered through whichever project the
     * organization moved to.
     */
    const binding = await this.bindings.usableForFrozenCall(input.sipBindingId);
    if (!binding) return null;

    /**
     * A fresh token, and nothing derived -- unless the caller is already ringing in a room
     * LiveKit's trunk-first rule named, in which case that room is recorded as found.
     *
     * Not the Call id, which carries an underscore LiveKit's destination username does not
     * accept, and not anything about the caller: room names reach LiveKit's logs and traces,
     * so a name built from a phone number puts a person's identity there on every call.
     */
    const roomName = input.trunkFirstRoomName ?? newSipRoomToken();
    await tx.insert(runtimeSessions).values({
      id: newId("runtimeSession"),
      orgId: input.orgId,
      callId: input.callId,
      assistantVersionId: input.assistantVersionId,
      provider: "livekit",
      providerRoomName: roomName,
      // The project identity, frozen exactly as a web Call freezes it: a room cannot move
      // between projects, so every later reach for it must address the same server.
      providerServerUrl: binding.projectServerUrl,
      providerProjectSource: binding.projectSource,
      providerCredentialId: binding.projectCredentialId,
      sipBindingId: binding.id,
      sipCarriage: input.trunkFirstRoomName === undefined ? "room_token" : "trunk_first",
      dispatchIdempotencyKey: `acalys-call-${input.callId}`,
      state: "provisioning",
      provisionAttempt: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    return {
      kind: "sip",
      roomName,
      endpointHost: binding.sipEndpointHost,
      username: binding.sipUsername,
      password: binding.sipPassword,
      bindingId: binding.id,
    };
  }

  /**
   * The carrier-neutral instruction, rendered from what was frozen.
   *
   * Pure. `transport=tcp` because a SIP INVITE carrying SDP routinely exceeds a UDP datagram
   * and would be fragmented or truncated; TCP is what carriers and LiveKit both expect here.
   */
  buildAnswer(target: FrozenSipMediaTarget): InboundAnswerPlan {
    return {
      kind: "sip",
      uri: `sip:${target.roomName}@${target.endpointHost};transport=tcp`,
      username: target.username,
      password: target.password,
      // Deliberately empty. The room name IS the correlation, and it is already the thing the
      // worker looks its session up by -- a header repeating it would be a second identity to
      // keep in step, and any other value here would put call metadata in a SIP header that
      // crosses the carrier's network in the clear.
      headers: {},
    };
  }
}
