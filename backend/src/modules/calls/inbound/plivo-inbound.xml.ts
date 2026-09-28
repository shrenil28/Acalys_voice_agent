import type { CarrierDisposition } from "./inbound-disposition.js";
import type { InboundAnswerPlan } from "./inbound-telephony-transport.js";

/**
 * Plivo XML for an inbound call, rendered from the carrier-neutral plan.
 *
 * The answer dials the frozen LiveKit room as a SIP `<User>`, authenticating with the binding's
 * digest credential (`sipAuthUsername`/`sipAuthPassword`). That credential appears in this
 * response and nowhere else -- never logged, escaped as an XML attribute. The `<Dial>` reports
 * the leg into LiveKit to `callbackUrl`, which is how Acalys learns the call connected.
 */
export function plivoAnswerDocument(plan: InboundAnswerPlan, options: { dialCallbackUrl: string }): string {
  const credentials = plan.username === ""
    ? ""
    : ` sipAuthUsername="${escapeXml(plan.username)}" sipAuthPassword="${escapeXml(plan.password)}"`;
  const headers = Object.entries(plan.headers).map(([name, value]) => `${name}=${value}`).join(",");
  const sipHeaders = headers === "" ? "" : ` sipHeaders="${escapeXml(headers)}"`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial callbackUrl="${escapeXml(options.dialCallbackUrl)}" callbackMethod="POST" timeout="30">`
    + `<User${credentials}${sipHeaders}>${escapeXml(plan.uri)}</User></Dial></Response>`;
}

/** A refusal the caller's network renders as declined or busy; the call is never answered. */
export function plivoRefusalDocument(disposition: Exclude<CarrierDisposition, "temporary_failure">): string {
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
