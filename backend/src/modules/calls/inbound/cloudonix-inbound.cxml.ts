import type { CarrierDisposition } from "./inbound-disposition.js";
import type { InboundAnswerPlan } from "./inbound-telephony-transport.js";

/**
 * Cloudonix CXML for an inbound call, rendered from the carrier-neutral plan.
 *
 * The answer dials the frozen LiveKit room as a `<Sip>` address; Cloudonix answers LiveKit's
 * digest challenge with the binding's credential (`username`/`password`). That credential appears
 * in this response and nowhere else -- never logged, escaped as an XML attribute. The `<Dial>`
 * reports the leg into LiveKit to its `action` URL, which is how Acalys learns it connected.
 */
export function cloudonixAnswerDocument(plan: InboundAnswerPlan, options: { dialActionUrl: string }): string {
  const credentials = plan.username === ""
    ? ""
    : ` username="${escapeXml(plan.username)}" password="${escapeXml(plan.password)}"`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial action="${escapeXml(options.dialActionUrl)}" method="POST" timeout="30">`
    + `<Sip${credentials}>${escapeXml(plan.uri)}</Sip></Dial></Response>`;
}

/**
 * A refusal, first in the response so nothing answers the call. A temporary failure is a
 * `congestion` reject (SIP 500) the caller's network may retry, rather than an HTTP error whose
 * handling Cloudonix does not document.
 */
export function cloudonixRefusalDocument(disposition: CarrierDisposition): string {
  const reason = disposition === "busy" ? "busy" : disposition === "temporary_failure" ? "congestion" : "rejected";
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="${reason}"/></Response>`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
