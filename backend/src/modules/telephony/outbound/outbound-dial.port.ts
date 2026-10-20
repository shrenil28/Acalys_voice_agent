/**
 * Placing one PSTN dial into a LiveKit room, and observing what became of it.
 *
 * The distinction this port exists to keep is between an outcome the provider REPORTED and one
 * nobody knows. A SIP status is evidence (the far end answered, was busy, rejected); a timeout
 * or transport error is not -- the INVITE may be ringing a real phone right now -- so it is
 * returned as `ambiguous` and resolved only by observing the room for the dial's deterministic
 * participant identity. Nothing here ever dials twice.
 */

export type OutboundDialRequest = {
  readonly trunkId: string;
  readonly destination: string;
  readonly roomName: string;
  readonly participantIdentity: string;
  readonly callerNumber: string;
  readonly ringingTimeoutSeconds: number;
  readonly maxCallDurationSeconds: number;
  /** Keys pressed once the destination answers (`w` = half-second pause), e.g. an extension. */
  readonly dtmf?: string;
};

/** Handing a caller's SIP leg to another destination with a SIP REFER. */
export type ReferRequest = {
  readonly roomName: string;
  /** The caller's SIP participant: the leg that is handed over. */
  readonly participantIdentity: string;
  /** `tel:+E164` or a `sip:` URI. */
  readonly transferTo: string;
  readonly ringingTimeoutSeconds: number;
};

export type ReferResult =
  /** The destination answered and the carrier took the caller over. */
  | { readonly kind: "transferred" }
  /** The carrier or destination refused with a final SIP status. */
  | { readonly kind: "rejected"; readonly sipStatusCode: number }
  /** LiveKit refused the request itself; nothing was sent. */
  | { readonly kind: "refused"; readonly code: string }
  /** No evidence either way. */
  | { readonly kind: "ambiguous" };

export type OutboundDialResult =
  /** The callee picked up; the SIP participant is in the room. */
  | { readonly kind: "answered"; readonly sipCallId: string | null }
  /** The far end returned a final SIP status without answering. */
  | { readonly kind: "rejected"; readonly sipStatusCode: number }
  /** LiveKit refused the request itself; nothing was dialed. */
  | { readonly kind: "refused"; readonly code: string }
  /** No evidence either way. The dial may be in progress. */
  | { readonly kind: "ambiguous" };

export type DialParticipantObservation =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly callStatus: string; readonly carrierCallId: string | null }
  | { readonly kind: "unknown" };

export interface LiveKitOutboundDialPort {
  dial(request: OutboundDialRequest): Promise<OutboundDialResult>;
  observeParticipant(roomName: string, participantIdentity: string): Promise<DialParticipantObservation>;
  /** Present where the transport can hand a SIP leg over; absent, `refer` transfers are refused. */
  refer?(request: ReferRequest): Promise<ReferResult>;
  /**
   * Put a participant on hold (it hears nothing in the room) or take it off. Present where the
   * transport can do so; absent, warm transfers are refused.
   */
  hold?(roomName: string, participantIdentity: string, held: boolean): Promise<void>;
  /** Whether `subscriber` hears `publisher`'s audio in the room. */
  setAudioSubscription?(roomName: string, subscriber: string, publisher: string, subscribe: boolean): Promise<void>;
  /** Hang up one participant's leg. */
  removeParticipant?(roomName: string, participantIdentity: string): Promise<void>;
  /**
   * The identity of the caller's SIP leg in a room: the one SIP participant Acalys did not dial.
   * Null when there is none, or more than one could be the caller. Used where no runtime is in the
   * room to say who the caller is (the number fallback after a runtime never arrived).
   */
  sipCaller?(roomName: string): Promise<string | null>;
}

export type OutboundDialOutcome =
  | "answered" | "no_answer" | "busy" | "declined" | "invalid_destination" | "failed";

/**
 * Final SIP responses by what they say about the callee, not by class alone: a 486 is a person
 * on another call, a 603 is a person who pressed decline, and a 404 is a number that does not
 * exist -- three different stories for a customer's call log.
 */
export function outcomeForSipStatus(sipStatusCode: number): OutboundDialOutcome {
  if (sipStatusCode === 486 || sipStatusCode === 600) return "busy";
  if (sipStatusCode === 603 || sipStatusCode === 607) return "declined";
  if ([408, 480, 487].includes(sipStatusCode)) return "no_answer";
  if ([404, 410, 484, 485, 604].includes(sipStatusCode)) return "invalid_destination";
  return "failed";
}
