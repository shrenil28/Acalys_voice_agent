import { isForbiddenLiteralHost } from "../../../common/security/outbound-http.js";
import { BLOCKED_DESTINATION_PREFIXES } from "../outbound/outbound-calling-policy.js";
import { isEmergencyNumber, isEmergencySipUri } from "../emergency-numbers.js";

/**
 * A transfer destination as published on a transferCall Tool, reduced to what the runtime may
 * act on -- or the one reason it may not.
 *
 * The model never names a destination freely: it chooses among these, by the target shown to it.
 * Everything a caller or a model could steer toward toll fraud is decided here, at resolution,
 * from the published version alone, and decided again at transfer time against the
 * organization's live policy.
 */

export type TransferMode = "blind-transfer" | "warm-transfer" | "warm-transfer-with-summary";
export type TransferVerb = "refer" | "dial";

export type ResolvedTransferDestination = {
  /** Stable within the published version; the durable transfer row records it. */
  readonly id: string;
  readonly kind: "phone" | "sip";
  /** E.164 for a phone, `sip:`/`sips:` URI for SIP. What the model chooses by. */
  readonly target: string;
  /** Keys pressed once the destination answers (`w` = half-second pause). Phone, `dial` only. */
  readonly extension: string;
  /** The caller ID asked for; checked against the organization's own numbers at transfer time. */
  readonly callerId: string | null;
  readonly messageToCustomer: string;
  readonly description: string;
  readonly mode: TransferMode;
  readonly verb: TransferVerb;
  readonly fallbackMessage: string;
  readonly endCallIfTransferFails: boolean;
  /** Warm: what the destination hears before the caller is handed over (Liquid). */
  readonly briefing: string;
};

export type TransferDestinationRefusal =
  | "transfer_warm_requires_dial"
  | "transfer_destination_invalid_number"
  | "transfer_destination_blocked_range"
  | "transfer_destination_emergency"
  | "transfer_destination_invalid_sip_uri"
  | "transfer_destination_invalid_extension"
  | "transfer_destination_invalid_caller_id"
  | "transfer_verb_bye_unsupported"
  | "transfer_sip_dial_unsupported"
  | "transfer_extension_requires_dial";

/** What the Tool editor stores for one destination. */
export type StoredTransferDestination = {
  id?: string | undefined;
  kind: "phone" | "sip";
  phoneNumber: string;
  enforceE164: boolean;
  extension: string;
  callerId: string;
  sipUri: string;
  messageToCustomer: string;
  description: string;
  transferPlan: {
    mode: TransferMode;
    sipVerb: "refer" | "dial" | "bye";
    fallbackMessage: string;
    endCallIfTransferFails: boolean;
    message?: string | undefined;
  };
};

const E164 = /^\+[1-9][0-9]{6,14}$/;
const EXTENSION = /^[0-9*#w]{1,32}$/;

/**
 * A phone number as E.164, or null. With `enforceE164` off, a NANP number written nationally
 * (10 digits, or 11 starting 1) is accepted and normalised; nothing else is guessed at.
 */
export function normalizeTransferNumber(raw: string, enforceE164: boolean): string | null {
  const compact = raw.replace(/[\s().-]/g, "");
  if (E164.test(compact)) return compact;
  if (enforceE164) return null;
  if (/^[2-9][0-9]{9}$/.test(compact)) return `+1${compact}`;
  if (/^1[2-9][0-9]{9}$/.test(compact)) return `+${compact}`;
  return null;
}

/**
 * A SIP URI a transfer may hand the caller to: `sip:`/`sips:`, a user part, and a public host.
 * No credentials, no URI parameters or headers (they can redirect or inject), no private or
 * internal host -- a REFER to one would point the carrier at infrastructure it must not reach.
 */
export function normalizeTransferSipUri(raw: string): string | null {
  const match = /^(sips?):([A-Za-z0-9_.!~*'()%+-]{1,64})@([A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::([0-9]{1,5}))?$/.exec(raw.trim());
  if (!match) return null;
  const [, scheme, user, host, port] = match;
  if (user!.includes(":")) return null;
  if (isForbiddenLiteralHost(host!)) return null;
  if (!host!.startsWith("[") && !/^[0-9.]+$/.test(host!) && !host!.includes(".")) return null;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65_535)) return null;
  return `${scheme}:${user}@${host!.toLowerCase()}${port ? `:${port}` : ""}`;
}

export function resolveTransferDestination(
  stored: StoredTransferDestination,
  index: number,
): ResolvedTransferDestination | TransferDestinationRefusal {
  const plan = stored.transferPlan;
  if (plan.sipVerb === "bye") return "transfer_verb_bye_unsupported";
  const verb: TransferVerb = plan.sipVerb;
  // Briefing the destination needs Acalys on both legs; a REFER hands the caller away first.
  if (plan.mode !== "blind-transfer" && verb !== "dial") return "transfer_warm_requires_dial";
  const extension = stored.extension.trim();
  const callerIdRaw = stored.callerId.trim();
  let callerId: string | null = null;
  if (callerIdRaw !== "") {
    callerId = normalizeTransferNumber(callerIdRaw, true);
    if (!callerId) return "transfer_destination_invalid_caller_id";
  }

  let target: string;
  if (stored.kind === "phone") {
    // Before normalising: `911` is not a number this normaliser accepts, and refusing it as
    // malformed would hide that it is an emergency line.
    if (isEmergencyNumber(stored.phoneNumber)) return "transfer_destination_emergency";
    const number = normalizeTransferNumber(stored.phoneNumber, stored.enforceE164);
    if (!number) return "transfer_destination_invalid_number";
    if (BLOCKED_DESTINATION_PREFIXES.some((prefix) => number.startsWith(prefix))) return "transfer_destination_blocked_range";
    if (extension !== "" && !EXTENSION.test(extension)) return "transfer_destination_invalid_extension";
    // A REFER hands the caller to the carrier, which has no way to press keys afterwards.
    if (extension !== "" && verb !== "dial") return "transfer_extension_requires_dial";
    target = number;
  } else {
    // A REFER to `sip:911@customer-pbx` would hand the caller to an emergency line through the
    // customer's own PBX.
    if (isEmergencySipUri(stored.sipUri)) return "transfer_destination_emergency";
    const uri = normalizeTransferSipUri(stored.sipUri);
    if (!uri) return "transfer_destination_invalid_sip_uri";
    // Dialling needs a trunk that reaches the host; Acalys' trunks reach the PSTN only.
    if (verb === "dial") return "transfer_sip_dial_unsupported";
    if (extension !== "") return "transfer_extension_requires_dial";
    target = uri;
  }

  return {
    id: stored.id?.trim() || `destination-${index + 1}`,
    kind: stored.kind,
    target,
    extension,
    callerId,
    messageToCustomer: stored.messageToCustomer.trim(),
    description: stored.description.trim(),
    mode: plan.mode,
    verb,
    fallbackMessage: plan.fallbackMessage.trim(),
    endCallIfTransferFails: plan.endCallIfTransferFails,
    briefing: plan.message?.trim() ?? "",
  };
}
