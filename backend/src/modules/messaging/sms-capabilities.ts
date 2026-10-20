import { parsePhoneNumberFromString } from "libphonenumber-js";
import type { MessagingProvider, SmsSenderClass } from "./sms-domain.js";

/**
 * What SMS can do for one provider, in one country, from one kind of sender (phase 1).
 *
 * Replaces the single `sms: boolean` per provider. Every value is a claim about Acalys' own
 * implementation (`implemented`, `certification`) or about the provider as its own documentation
 * states it; nothing is inferred. Each adapter owns its table; the registry answers for providers
 * with no adapter, so the backend gates, the API and the dashboard all read one source.
 */
export type SmsRegistrationType = "none" | "a2p_10dlc" | "toll_free_verification" | "short_code" | "india_dlt" | "unknown";

export type SmsProviderCapabilities = {
  /** Acalys has a working adapter for this provider, country and sender class. */
  readonly implemented: boolean;
  /** How far that claim has been proven: against a fake API, or live on the carrier network. */
  readonly certification: "untested" | "fake_tested" | "live_verified";
  readonly inbound: boolean;
  readonly outbound: boolean;
  readonly twoWay: boolean;
  readonly deliveryReceipts: boolean;
  readonly mmsInbound: boolean;
  readonly mmsOutbound: boolean;
  readonly supportedSenderClasses: readonly SmsSenderClass[];
  /** Whether Acalys points the provider at itself, or the customer must. */
  readonly webhookConfiguration: "automatic" | "manual" | "unsupported";
  /**
   * How the provider delivers a sender's inbound texts: to a URL on the number itself
   * (`number_webhook`), or through a container the number is assigned to (`provider_binding`,
   * a provider's messaging profile). For the second, a sender sends only while its assignment to
   * Acalys' binding is confirmed, so a STOP sent to it always reaches the consent ledger.
   */
  readonly inboundRouting: "number_webhook" | "provider_binding";
  readonly registrationType: SmsRegistrationType;
  /**
   * Regulated identities every send must carry to the provider (India: DLT entity and template
   * ids), resolved by the core from the sender's verified records. A send without them is never
   * handed to the provider. Absent for senders that need none.
   */
  readonly regulatoryParameters?: "india_dlt";
  /**
   * Whether the sender exists only as configuration inside the provider account that no API
   * reads back (an India Header whitelisted as a Sender ID): it sends only while its transport
   * (`messaging_sender_transports`) is verified, enabled and free of provider-proven mismatches.
   */
  readonly senderTransport?: "verified_configuration";
  /** Where the claim comes from, for a reader and for certification. */
  readonly evidence: string;
};

export type SmsCapabilityContext = {
  readonly provider: MessagingProvider;
  /** ISO 3166-1 alpha-2 of the sending endpoint, or null when unknown. */
  readonly country: string | null;
  readonly senderClass: SmsSenderClass;
};

export const SMS_NOT_IMPLEMENTED: SmsProviderCapabilities = {
  implemented: false,
  certification: "untested",
  inbound: false,
  outbound: false,
  twoWay: false,
  deliveryReceipts: false,
  mmsInbound: false,
  mmsOutbound: false,
  supportedSenderClasses: [],
  webhookConfiguration: "unsupported",
  inboundRouting: "number_webhook",
  registrationType: "none",
  evidence: "No Acalys adapter for this provider, country and sender class.",
};

/** A table row: an exact country, or `*` for every country no exact row names. */
export type SmsCapabilityEntry = {
  readonly country: string | "*";
  readonly senderClasses: readonly SmsSenderClass[];
  readonly capabilities: SmsProviderCapabilities;
};

/** The most specific row for a context: exact country first, then `*`; not implemented when none applies. */
export function lookupSmsCapabilities(
  table: readonly SmsCapabilityEntry[],
  context: SmsCapabilityContext,
): SmsProviderCapabilities {
  const matches = (entry: SmsCapabilityEntry) => entry.senderClasses.includes(context.senderClass);
  const exact = context.country ? table.find((entry) => entry.country === context.country && matches(entry)) : undefined;
  return (exact ?? table.find((entry) => entry.country === "*" && matches(entry)))?.capabilities ?? SMS_NOT_IMPLEMENTED;
}

/** Whether an endpoint with these capabilities may be turned on for SMS at all. */
export function smsUsable(capabilities: SmsProviderCapabilities): boolean {
  return capabilities.implemented && (capabilities.inbound || capabilities.outbound);
}

/**
 * NANP toll-free area codes (800, 833, 844, 855, 866, 877, 888). Toll-free SMS is its own sender
 * class in the US: verified through toll-free verification, not 10DLC.
 */
const NANP_TOLL_FREE = /^\+18(00|33|44|55|66|77|88)[0-9]{7}$/;

/** The sender class an E.164 number is known to be, from the number alone. */
export function e164SenderClass(number: string): SmsSenderClass {
  return NANP_TOLL_FREE.test(number) ? "toll_free" : "long_code";
}

/** The country an E.164 number belongs to, or null when the numbering plan does not say. */
export function e164Country(number: string): string | null {
  try {
    return parsePhoneNumberFromString(number)?.country ?? null;
  } catch {
    return null;
  }
}
