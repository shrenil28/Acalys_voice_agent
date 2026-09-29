import type { InboundAnswerPlan } from "./inbound-telephony-transport.js";

/**
 * The NCCO for an admitted Vonage call, rendered from the carrier-neutral plan.
 *
 * NCCO's `connect` to a SIP endpoint takes a URI and headers, and no credential, so the answer
 * dials the frozen LiveKit room by URI alone and LiveKit admits it through the trunk that trusts
 * Vonage's signalling addresses. The plan's digest credential is therefore deliberately NOT
 * rendered: it would authenticate nothing and would put a secret in a carrier's call log.
 *
 * `from` is the Vonage number that was called: `connect` rejects a `from` that is not one of the
 * account's own numbers. The caller's own number is not lost -- Acalys already has it from the
 * answer request. The connect leg reports to `dialEventUrl`, which is how Acalys learns the call
 * connected. `timeout` bounds the ring of the LiveKit leg.
 */
export type VonageNcco = ReadonlyArray<Record<string, unknown>>;

export function vonageAnswerNcco(plan: InboundAnswerPlan, options: { dialEventUrl: string; dialledNumber: string }): VonageNcco {
  return [{
    action: "connect",
    from: options.dialledNumber.replace(/^\+/, ""),
    timeout: 30,
    eventType: "asynchronous",
    eventUrl: [options.dialEventUrl],
    eventMethod: "POST",
    endpoint: [{
      type: "sip",
      uri: plan.uri,
      ...(Object.keys(plan.headers).length === 0 ? {} : { headers: plan.headers }),
    }],
  }];
}
