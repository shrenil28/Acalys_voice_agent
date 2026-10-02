import { RoomServiceClient, ServerError, SipCallError, SipClient, TrackType } from "livekit-server-sdk";
import type { AppEnv } from "../../../config/env.js";
import { isSipParticipant } from "../../calls/inbound/sip-participant.js";
import type {
  DialParticipantObservation,
  LiveKitOutboundDialPort,
  OutboundDialRequest,
  OutboundDialResult,
  ReferRequest,
  ReferResult,
} from "./outbound-dial.port.js";

/** Headroom beyond the ringing window for LiveKit to report the answer before we stop waiting. */
const ANSWER_REPORT_GRACE_SECONDS = 15;

/**
 * LiveKit outbound dialing for exactly one project, built from that project's own key -- the
 * room and the trunk must both live there.
 */
export class LiveKitOutboundDialAdapter implements LiveKitOutboundDialPort {
  private readonly sip: SipClient;
  private readonly rooms: RoomServiceClient;

  constructor(config: AppEnv, project: { url: string; apiKey: string; apiSecret: string }) {
    this.sip = new SipClient(project.url, project.apiKey, project.apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
    this.rooms = new RoomServiceClient(project.url, project.apiKey, project.apiSecret, {
      requestTimeout: config.LIVEKIT_REQUEST_TIMEOUT_SECONDS,
    });
  }

  async dial(request: OutboundDialRequest): Promise<OutboundDialResult> {
    try {
      const info = await this.sip.createSipParticipant(request.trunkId, request.destination, request.roomName, {
        participantIdentity: request.participantIdentity,
        fromNumber: request.callerNumber,
        ringingTimeout: request.ringingTimeoutSeconds,
        maxCallDuration: request.maxCallDurationSeconds,
        // Block until answered, so the answer is the provider's report rather than our inference
        // from room events; bounded so a lost response becomes `ambiguous`, never a hang.
        waitUntilAnswered: true,
        timeout: request.ringingTimeoutSeconds + ANSWER_REPORT_GRACE_SECONDS,
        // The callee's number stays out of participant identity and attributes LiveKit exposes.
        hidePhoneNumber: true,
        playDialtone: false,
        ...(request.dtmf ? { dtmf: request.dtmf } : {}),
      });
      return { kind: "answered", sipCallId: info.sipCallId || null };
    } catch (error) {
      if (error instanceof SipCallError && typeof error.sipStatusCode === "number") {
        return { kind: "rejected", sipStatusCode: error.sipStatusCode };
      }
      // A LiveKit API refusal (bad trunk, permission) rejected the request before any INVITE.
      // Timeouts, throttling and server faults say nothing about whether a phone is ringing.
      if (error instanceof ServerError && error.status >= 400 && error.status < 500
        && error.status !== 408 && error.status !== 429) {
        return { kind: "refused", code: `livekit_dial_refused_${error.status}` };
      }
      return { kind: "ambiguous" };
    }
  }

  async refer(request: ReferRequest): Promise<ReferResult> {
    try {
      await this.sip.transferSipParticipant(request.roomName, request.participantIdentity, request.transferTo, {
        playDialtone: false,
        ringingTimeout: request.ringingTimeoutSeconds,
        timeout: request.ringingTimeoutSeconds + ANSWER_REPORT_GRACE_SECONDS,
      });
      return { kind: "transferred" };
    } catch (error) {
      if (error instanceof SipCallError && typeof error.sipStatusCode === "number") {
        return { kind: "rejected", sipStatusCode: error.sipStatusCode };
      }
      if (error instanceof ServerError && error.status >= 400 && error.status < 500
        && error.status !== 408 && error.status !== 429) {
        return { kind: "refused", code: `livekit_transfer_refused_${error.status}` };
      }
      return { kind: "ambiguous" };
    }
  }

  /**
   * Hold: the participant stops receiving the room. Permissions are replaced whole, so the
   * current ones are read and only `canSubscribe` changes.
   */
  async hold(roomName: string, participantIdentity: string, held: boolean): Promise<void> {
    const participant = await this.rooms.getParticipant(roomName, participantIdentity);
    const current = participant.permission;
    await this.rooms.updateParticipant(roomName, participantIdentity, {
      permission: {
        canSubscribe: !held,
        canPublish: current?.canPublish ?? true,
        canPublishData: current?.canPublishData ?? false,
        canPublishSources: current?.canPublishSources ?? [],
        hidden: current?.hidden ?? false,
        canUpdateMetadata: current?.canUpdateMetadata ?? false,
      },
    });
  }

  async setAudioSubscription(roomName: string, subscriber: string, publisher: string, subscribe: boolean): Promise<void> {
    const source = await this.rooms.getParticipant(roomName, publisher);
    const audio = (source.tracks ?? []).filter((track) => track.type === TrackType.AUDIO).map((track) => track.sid);
    if (audio.length === 0) return;
    await this.rooms.updateSubscriptions(roomName, subscriber, audio, subscribe);
  }

  async removeParticipant(roomName: string, participantIdentity: string): Promise<void> {
    try {
      await this.rooms.removeParticipant(roomName, participantIdentity);
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) return;
      throw error;
    }
  }

  /**
   * The caller's SIP leg: the one SIP participant whose identity is not a leg Acalys dialled
   * (`acalys-` prefixed). Ambiguity is null, never a guess -- handing the wrong leg to a carrier
   * would transfer a destination instead of the caller.
   */
  async sipCaller(roomName: string): Promise<string | null> {
    const participants = await this.rooms.listParticipants(roomName);
    const callers = participants.filter((participant) =>
      isSipParticipant({ kind: participant.kind, attributes: participant.attributes })
      && !participant.identity.startsWith("acalys-"));
    return callers.length === 1 ? callers[0]!.identity : null;
  }

  async observeParticipant(roomName: string, participantIdentity: string): Promise<DialParticipantObservation> {
    try {
      const participant = await this.rooms.getParticipant(roomName, participantIdentity);
      const attributes = participant.attributes ?? {};
      return {
        kind: "present",
        callStatus: attributes["sip.callStatus"] ?? "",
        carrierCallId: attributes["sip.twilio.callSid"] ?? null,
      };
    } catch (error) {
      if (error instanceof ServerError && error.status === 404) return { kind: "absent" };
      return { kind: "unknown" };
    }
  }
}
