import { RoomServiceClient, ServerError, SipCallError, SipClient } from "livekit-server-sdk";
import type { AppEnv } from "../../../config/env.js";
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
