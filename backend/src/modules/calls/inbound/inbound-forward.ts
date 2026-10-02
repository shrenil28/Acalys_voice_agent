import type { InboundForward } from "./inbound-fallback.service.js";

/**
 * How each carrier is told to forward a refused caller to the number's fallback destination.
 *
 * Every form dials ONE E.164 number (the database refuses anything else on the admission), bounds
 * the ring with a timeout and the call with the forward's time limit, and contains nothing else:
 * no answering verb before the dial, no greeting, no Acalys reasoning read to the caller. A caller
 * who reaches the fallback hears ringing and then a person.
 *
 * Caller ID is each carrier's own default for a forwarded call, except where the carrier demands
 * one of the account's numbers (Vonage), where it is the number that was dialled.
 */

/** How long the fallback may ring before the caller's call ends. Matches the transfer default. */
export const FORWARD_RING_SECONDS = 30;

const E164 = /^\+[1-9][0-9]{6,14}$/;

function checked(forward: InboundForward): InboundForward {
  // Already enforced by the admission's CHECK; asserted again because this string lands in a
  // call-control document, and a non-number there is an instruction, not a typo.
  if (!E164.test(forward.destination)) throw new Error("A fallback destination must be E.164.");
  if (!Number.isInteger(forward.maxSeconds) || forward.maxSeconds < 60 || forward.maxSeconds > 7_200) {
    throw new Error("A fallback time limit must be 60-7200 seconds.");
  }
  return forward;
}

/**
 * Twilio TwiML. `answerOnBridge` keeps the caller's leg unanswered (and hearing ringing) until the
 * fallback picks up, so an unanswered fallback costs the caller nothing.
 */
export function twilioForwardDocument(input: InboundForward): string {
  const forward = checked(input);
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial answerOnBridge="true" timeout="${FORWARD_RING_SECONDS}" timeLimit="${forward.maxSeconds}">`
    + `<Number>${forward.destination}</Number></Dial></Response>`;
}

/** Plivo XML; Vobiz speaks the same dialect. */
export function plivoForwardDocument(input: InboundForward): string {
  const forward = checked(input);
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial timeout="${FORWARD_RING_SECONDS}" timeLimit="${forward.maxSeconds}">`
    + `<Number>${forward.destination}</Number></Dial></Response>`;
}

export const vobizForwardDocument = plivoForwardDocument;

/** Cloudonix CXML (TwiML-shaped). Its Dial attributes are an assumption until certification. */
export function cloudonixForwardDocument(input: InboundForward): string {
  const forward = checked(input);
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial timeout="${FORWARD_RING_SECONDS}" timeLimit="${forward.maxSeconds}">`
    + `<Number>${forward.destination}</Number></Dial></Response>`;
}

/**
 * Vonage NCCO. `connect` to a phone must come FROM one of the account's own numbers, and the
 * number that was dialled is one; numbers are written without the leading `+`.
 */
export function vonageForwardNcco(input: InboundForward, dialledNumber: string): ReadonlyArray<Record<string, unknown>> {
  const forward = checked(input);
  if (!E164.test(dialledNumber)) throw new Error("The dialled number must be E.164.");
  return [{
    action: "connect",
    from: dialledNumber.slice(1),
    timeout: FORWARD_RING_SECONDS,
    limit: forward.maxSeconds,
    endpoint: [{ type: "phone", number: forward.destination.slice(1) }],
  }];
}

/** Telnyx Call Control `transfer` body fields (caller ID defaults to the dialled number). */
export function telnyxForwardTransfer(input: InboundForward): { to: string; timeout_secs: number; time_limit_secs: number } {
  const forward = checked(input);
  return { to: forward.destination, timeout_secs: FORWARD_RING_SECONDS, time_limit_secs: forward.maxSeconds };
}
