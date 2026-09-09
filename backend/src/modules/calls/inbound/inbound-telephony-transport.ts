/**
 * Whether this deployment can carry an inbound call's media at all.
 *
 * Admission decides whether a call SHOULD be answered. This decides whether Acalys can answer
 * one -- a different question, and one that must be asked before a carrier is told anything.
 *
 * ## Why this exists as a boundary rather than a comment
 *
 * Until the SIP bridge lands there is no media path, and a deployment that answered anyway
 * would connect a caller to silence and bill them for it. That risk is not mitigated by a note
 * in the source saying the answer is a placeholder: it is mitigated by making the answering
 * document impossible to construct while no transport is installed.
 *
 * So `UnavailableInboundTelephonyTransport.buildAnswer` throws rather than returning something
 * inert. A transport that cannot carry a call has no answer to give, and a type that let it
 * return one would put the decision back in the hands of whoever calls it.
 */

export const INBOUND_TELEPHONY_TRANSPORT = Symbol("INBOUND_TELEPHONY_TRANSPORT");

/**
 * Where a carrier should send the media, expressed once and rendered per carrier.
 *
 * Deliberately not TwiML. The instruction is the same fact for every carrier -- bridge this
 * call to that address -- and letting the transport emit a carrier's dialect would make each
 * new carrier a change to the transport rather than a new renderer.
 */
export type InboundAnswerPlan = {
  readonly kind: "sip";
  /** The address the carrier bridges to. */
  readonly uri: string;
  /** Carried into the SIP INVITE, so the runtime can identify the Call it is joining. */
  readonly headers: Readonly<Record<string, string>>;
};

export type InboundAnswerRequest = {
  readonly orgId: string;
  readonly callId: string;
  readonly admissionId: string;
};

export interface InboundTelephonyTransport {
  /** Named for diagnostics. Never rendered to a caller or a carrier. */
  readonly kind: string;

  /**
   * Whether an inbound call can actually be carried right now.
   *
   * Checked AFTER the carrier signature verifies, so an unauthenticated caller cannot use the
   * endpoint to learn what this deployment can do.
   */
  isReady(): boolean;

  /**
   * Where to bridge this call.
   *
   * Only ever called once `isReady()` is true. An implementation that cannot carry a call must
   * throw here rather than return a document that answers and plays nothing.
   */
  buildAnswer(request: InboundAnswerRequest): InboundAnswerPlan;
}

/** Raised when something asks an absent transport to answer a call. */
export class InboundTelephonyUnavailableError extends Error {
  constructor() {
    super("This deployment has no inbound telephony transport, so a call cannot be answered.");
    this.name = "InboundTelephonyUnavailableError";
  }
}

/**
 * The production default.
 *
 * Not a stub that answers with silence -- there is no such thing as a safe placeholder on a
 * path that connects and bills a caller. It refuses, and it refuses in a way that cannot be
 * mistaken for a call-control decision.
 */
export class UnavailableInboundTelephonyTransport implements InboundTelephonyTransport {
  readonly kind = "disabled";

  isReady(): boolean {
    return false;
  }

  buildAnswer(): InboundAnswerPlan {
    // Reachable only through a caller that skipped `isReady()`. Throwing is what makes the
    // readiness check load-bearing rather than conventional.
    throw new InboundTelephonyUnavailableError();
  }
}
