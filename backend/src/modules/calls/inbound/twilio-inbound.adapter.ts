import { createHmac, timingSafeEqual } from "node:crypto";
import type { CarrierDisposition } from "./inbound-disposition.js";
import type { InboundAnswerPlan } from "./inbound-telephony-transport.js";

/**
 * Twilio's inbound voice webhook: proving it is Twilio, reading it, and answering it.
 *
 * Twilio answers a call by what our HTTP RESPONSE contains, not by a later API call. That makes
 * the response body a call-control instruction, and it is why the refusal document below is
 * built by a function that cannot express an answering verb rather than by string concatenation
 * somebody might later extend.
 */

/**
 * Twilio signs the exact URL it requested plus the POST body, sorted by key.
 *
 * The signature is over `url + concat(sorted(key + value))`, HMAC-SHA1 with the account's auth
 * token, base64. Every part of that is load-bearing: the URL is included so a valid signature
 * for one endpoint cannot be replayed against another, and the sort is Twilio's, not
 * JavaScript's default -- they agree for the ASCII keys Twilio sends, and the sort is written
 * explicitly rather than relied upon implicitly.
 *
 * Documented at https://www.twilio.com/docs/usage/security#validating-requests
 */
export function twilioSignatureBase(url: string, params: Readonly<Record<string, string>>): string {
  const sortedKeys = Object.keys(params).sort();
  return sortedKeys.reduce((accumulated, key) => accumulated + key + params[key]!, url);
}

/**
 * Whether this request really came from the Twilio account that owns the number.
 *
 * Compared in constant time. A byte-by-byte early return would leak, over many attempts, how
 * much of a forged signature was correct -- and this check is the only thing standing between
 * the open internet and creating Calls on a customer's account.
 */
export function verifyTwilioSignature(input: {
  url: string;
  params: Readonly<Record<string, string>>;
  signature: string;
  authToken: string;
}): boolean {
  if (input.signature === "" || input.authToken === "") return false;

  const expected = createHmac("sha1", input.authToken)
    .update(Buffer.from(twilioSignatureBase(input.url, input.params), "utf8"))
    .digest("base64");

  const provided = Buffer.from(input.signature, "utf8");
  const computed = Buffer.from(expected, "utf8");
  // `timingSafeEqual` throws on a length mismatch, which would itself be a length oracle and a
  // crash on hostile input. Length is compared first and both paths return the same way.
  if (provided.length !== computed.length) return false;
  return timingSafeEqual(provided, computed);
}

/**
 * The TwiML that refuses a call WITHOUT answering it.
 *
 * `<Reject>` must be the first and only verb. Twilio answers the call the moment it executes
 * any answering verb -- `<Say>`, `<Play>`, `<Pause>`, `<Gather>` -- so a refusal document that
 * contained one would connect and bill the very call it was refusing. That is the entire reason
 * this is a function returning a fixed document rather than a template anyone can extend.
 *
 * `temporary_failure` has NO TwiML: an Acalys-side failure is not a call-control instruction,
 * and answering with one would tell the carrier a decision had been reached when none had. The
 * ingress returns a 503 instead, so Twilio applies its own retry semantics.
 */
export function twilioRefusalDocument(disposition: Exclude<CarrierDisposition, "temporary_failure">): string {
  const reason = disposition === "busy" ? "busy" : "rejected";
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="${reason}"/></Response>`;
}

/**
 * The TwiML that bridges a call to the media plane.
 *
 * Rendered from a carrier-neutral plan rather than built by whoever happens to be answering, so
 * "where does this call go" is decided by the transport and "how does Twilio express it" is
 * decided here. There is deliberately no version of this that produces a document without a
 * destination: an answer with nothing behind it is dead air a customer pays for.
 */
export function twilioAnswerDocument(plan: InboundAnswerPlan, options: { referUrl?: string } = {}): string {
  const headers = Object.entries(plan.headers)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join("&");
  const target = headers === "" ? plan.uri : `${plan.uri}?${headers}`;
  /**
   * The SIP credential travels as attributes on `<Sip>`.
   *
   * This document is the ONE place the trunk password appears outside the database, and it
   * reaches exactly one recipient: the carrier, over the response to its own authenticated
   * webhook. It is escaped as an XML attribute value rather than interpolated, because a
   * generated secret contains arbitrary bytes and an unescaped `"` would close the attribute
   * and let the rest of it be read as markup.
   *
   * Nothing logs this document. A response body that carries a credential must not be echoed
   * into a log line, an error, or a durable failure column.
   */
  const credentials = plan.username === ""
    ? ""
    : ` username="${escapeXml(plan.username)}" password="${escapeXml(plan.password)}"`;
  // Where Twilio asks what to do when the media leg sends a SIP REFER (a transferCall Tool).
  // Without it Twilio refuses every REFER on the leg, and a transfer could only be bridged.
  const refer = options.referUrl ? ` referUrl="${escapeXml(options.referUrl)}" referMethod="POST"` : "";
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial><Sip${credentials}${refer}>${escapeXml(target)}</Sip></Dial></Response>`;
}

/**
 * The answer to a REFER Acalys asked for: connect the caller to the transfer's destination.
 * The caller keeps the caller ID they arrived with; `answerOnBridge` keeps them hearing ringing,
 * not silence, until the destination picks up.
 */
export function twilioTransferDocument(destination: { kind: "phone" | "sip"; target: string }): string {
  const noun = destination.kind === "phone"
    ? `<Number>${escapeXml(destination.target)}</Number>`
    : `<Sip>${escapeXml(destination.target)}</Sip>`;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<Response><Dial answerOnBridge="true" timeout="30">${noun}</Dial></Response>`;
}

/** Only the five predefined entities; a SIP URI carries `&` and `=` routinely. */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Whether a TwiML document answers the call before doing anything else.
 *
 * Used by the contract test that guards the refusal path. Any verb other than `<Reject>`
 * appearing first means Twilio connects, so this looks for the first ELEMENT rather than for a
 * known list of answering verbs -- an allow-list of one is the only version of this check that
 * a new Twilio verb cannot quietly defeat.
 */
export function answersBeforeRejecting(document: string): boolean {
  const withoutProlog = document.replace(/<\?xml[^?]*\?>/, "").trim();
  const body = withoutProlog.replace(/^<Response>/, "").replace(/<\/Response>$/, "").trim();
  if (body === "") return false;
  const firstElement = /^<\s*([A-Za-z]+)/.exec(body)?.[1];
  return firstElement !== "Reject";
}
