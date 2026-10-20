import type { CarrierDisposition } from "./inbound-disposition.js";
import type { InboundAnswerPlan } from "./inbound-telephony-transport.js";

/**
 * Vobiz XML for an inbound call, rendered from the carrier-neutral plan.
 *
 * Vobiz's `<User>` cannot present SIP credentials, so the answer dials the frozen LiveKit room by
 * URI alone and LiveKit admits it through the trunk that trusts Vobiz's signalling addresses. The
 * plan's digest credential is therefore deliberately NOT rendered: it would authenticate nothing
 * and would put a secret in a carrier's call log. No `callerId` either, so Vobiz presents the
 * caller's own number on the leg into LiveKit. The `<Dial>` reports that leg to `callbackUrl`,
 * which is how Acalys learns the call connected.
 */
export function vobizAnswerDocument(plan: InboundAnswerPlan, options: { dialCallbackUrl: string }): string {
  const headers = Object.entries(plan.headers).map(([name, value]) => `${name}=${value}`).join(",");
  const sipHeaders = headers === "" ? "" : ` sipHeaders="${escapeXml(headers)}"`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial callbackUrl="${escapeXml(options.dialCallbackUrl)}" callbackMethod="POST" timeout="30">`
    + `<User${sipHeaders}>${escapeXml(plan.uri)}</User></Dial></Response>`;
}

/** First in the response, a Hangup rejects the call unanswered and unbilled. */
export function vobizRefusalDocument(disposition: Exclude<CarrierDisposition, "temporary_failure">): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup reason="${disposition === "busy" ? "busy" : "rejected"}"/></Response>`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
