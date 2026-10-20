/**
 * The provider-neutral SMS domain (SMS foundation phase 1).
 *
 * Everything the messaging core reads or writes about a text is expressed in these types. A
 * provider adapter translates its own wire formats into them at the boundary, so the core never
 * sees a provider's field names, status words or error numbers: it sees an Acalys state, an
 * Acalys failure code and, kept only as diagnostics, the provider's own code as opaque text.
 */

/** A registered provider key, e.g. "twilio". Opaque to the core; the registry decides what exists. */
export type MessagingProvider = string;

/** How a sending identity is addressed on the SMS network. */
export type MessagingEndpointKind = "e164" | "alphanumeric" | "short_code";

/**
 * What kind of sender an endpoint is, which decides registration and capability. `unknown` is a
 * real value: an imported number whose class nobody has established is not assumed to be one.
 */
export type SmsSenderClass =
  | "long_code"
  | "10dlc"
  | "toll_free"
  | "short_code"
  | "alphanumeric"
  | "dlt_header"
  | "unknown";

export const SMS_SENDER_CLASSES: readonly SmsSenderClass[] = [
  "long_code", "10dlc", "toll_free", "short_code", "alphanumeric", "dlt_header", "unknown",
];

/** A sending identity as the core needs it: what to send from, through whom, for whom. */
export type MessagingEndpointRef = {
  readonly id: string;
  readonly orgId: string;
  readonly kind: MessagingEndpointKind;
  readonly address: string;
  /** ISO 3166-1 alpha-2, when known. A phone-linked endpoint derives it from its number. */
  readonly country: string | null;
  readonly provider: MessagingProvider;
  readonly providerAccountId: string | null;
  readonly providerResourceId: string | null;
  readonly phoneNumberId: string | null;
  readonly senderClass: SmsSenderClass;
  readonly active: boolean;
  /** Set on endpoints that existed before US registration enforcement (0148); null or absent for later ones. */
  readonly complianceGrandfatheredAt?: Date | null;
  /**
   * Whether the sender's inbound texts provably reach Acalys (0149), for providers that route them
   * through a binding (`inboundRouting: "provider_binding"`); `unverified` until examined. Absent on
   * refs built before 0149, which reads as `unverified`.
   */
  readonly inboundRouteStatus?: "unverified" | "pending" | "confirmed" | "failed" | "removed";
  readonly inboundRouteFailureCode?: string | null;
  readonly providerBindingId?: string | null;
};

export type NormalizedSmsMedia = {
  readonly providerMediaId?: string;
  readonly url?: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
};

/** One text that arrived, after the adapter verified and parsed it. */
export type NormalizedInboundSms = {
  readonly channel: "sms";
  readonly provider: MessagingProvider;
  readonly providerAccountId?: string;
  /** Opaque, bounded; unique per provider (see migration 0146 on uniqueness). */
  readonly providerMessageId: string;
  readonly endpointId?: string;
  /** The remote party: always E.164 here; a sender the adapter cannot express as E.164 is dropped. */
  readonly from: string;
  /** The address the text was sent to, as the provider reports it. */
  readonly to: string;
  readonly text: string;
  /** Described only. The core never fetches media; MMS is not implemented. */
  readonly media: readonly NormalizedSmsMedia[];
  readonly receivedAt: Date;
  /**
   * What the provider's own keyword handling made of the text, when it says so on the inbound
   * event. An opt-out it reports is a revocation even when Acalys' classifier would
   * not have read one (a custom keyword, the provider's AI detection); an opt-in or help it reports
   * changes nothing on its own -- a resubscription is only ever the recipient's own START.
   */
  readonly providerSignal?: "opt_out" | "opt_in" | "help";
  /** The id of the signed webhook event that carried it, when the provider signs one (receipts). */
  readonly providerEventId?: string;
};

/** The states a provider's delivery report can move an outbound text to. */
export type NormalizedDeliveryState = "queued" | "sent" | "delivered" | "failed" | "undelivered" | "unknown";

export type SmsFailureCategory =
  | "destination_refused"
  | "invalid_destination"
  | "authentication"
  | "rate_limit"
  | "registration"
  | "provider_rejection"
  | "temporary_provider_failure"
  | "unknown";

/**
 * Why a text failed, in Acalys' words. `code` is the closed Acalys vocabulary the API returns
 * (`recipient_opted_out`, `invalid_recipient`, `sender_not_registered`, ...); `providerCode` is the
 * provider's own code as opaque diagnostic text, never shown as an explanation.
 */
export type NormalizedSmsFailure = {
  readonly code: string;
  readonly category: SmsFailureCategory;
  readonly providerCode?: string;
  readonly retryability: "retryable" | "permanent" | "ambiguous";
  /**
   * Set when the failure proves the provider-side configuration of the SENDER wrong (a Sender ID
   * or registered entity the provider does not hold): the sender's transport needs action, named
   * by this code, until it is verified again. Never a statement that a registration was rejected.
   */
  readonly senderTransportAction?: string;
};

/** The Acalys failure code that means "this recipient has unsubscribed"; it suppresses them. */
export const SMS_FAILURE_RECIPIENT_OPTED_OUT = "recipient_opted_out";

/**
 * The Acalys failure code for a text the network refused because of the recipient's registered
 * preference (India's DND scrubbing). Not an opt-out: it never writes consent. It is observed,
 * dated and expiring (`messaging_preference_observations`).
 */
export const SMS_FAILURE_RECIPIENT_PREFERENCE_BLOCKED = "recipient_preference_blocked";

/**
 * The regulated identities a send must carry to its provider, resolved server-side at dispatch
 * from the sender's verified records -- never from the request. `india_dlt`: the Principal
 * Entity's DLT id, the Content Template's DLT id and its DLT category. A provider adapter maps
 * these onto its own parameter names; nothing upstream knows those names.
 */
export type SmsRegulatoryParameters = {
  readonly scheme: "india_dlt";
  readonly principalEntityId: string;
  readonly contentTemplateId: string;
  readonly category: "promotional" | "service_implicit" | "service_explicit" | "transactional" | "government";
};

export type NormalizedDeliveryEvent = {
  readonly provider: MessagingProvider;
  readonly providerAccountId?: string;
  readonly providerMessageId: string;
  readonly state: NormalizedDeliveryState;
  readonly occurredAt: Date;
  readonly failure?: NormalizedSmsFailure;
  /** The id of the signed webhook event that carried it, when the provider signs one (receipts). */
  readonly providerEventId?: string;
  /**
   * The recipient the report is about, when the provider says. A report naming another recipient
   * than the message's is not about this message, and is ignored.
   */
  readonly recipient?: string;
  /** Units the provider reports it billed (segments, in its own counting). */
  readonly providerUnits?: number;
};

/** What the core asks to send, after every gate passed and the attempt is committed. */
export type SmsSendIntent = {
  readonly organizationId: string;
  readonly endpointId: string;
  readonly to: string;
  readonly body: string;
  readonly idempotencyKey: string;
  readonly statusCallbackUrl?: string;
};

/**
 * What a provider said about one send.
 *
 * `outcome_unknown` is the case the core is built around: no answer, a timeout or a server error
 * means the text may or may not have gone out. Providers without a send idempotency key cannot be
 * asked again safely, so the core records it and never resends; a delivery report settles it.
 */
export type ProviderSendResult =
  | {
      readonly type: "accepted";
      readonly providerMessageId: string;
      /** The provider's state at acceptance, already normalized. */
      readonly state?: NormalizedDeliveryState;
    }
  | { readonly type: "refused"; readonly failure: NormalizedSmsFailure }
  | { readonly type: "outcome_unknown"; readonly reason?: string };

/**
 * What a provider charged for one text. Money is held as integer micro-units, as everywhere else
 * in Acalys' cost records; `unavailable` is never a guessed or zero price.
 */
export type NormalizedSmsPriceResult =
  | { readonly status: "known"; readonly amountMicros: number; readonly currency: string }
  | { readonly status: "pending" }
  | { readonly status: "unavailable" };

/**
 * Public error codes of the SMS API. Codes that already existed before phase 1 keep their names
 * (`SMS_RECIPIENT_OPTED_OUT` is what the spec calls a suppressed destination, `SMS_NOT_ENABLED_ON_NUMBER`
 * an inactive phone-linked endpoint): renaming a published code breaks clients.
 */
export const SMS_ERROR = {
  providerNotImplemented: "SMS_PROVIDER_NOT_IMPLEMENTED",
  providerUnavailable: "SMS_PROVIDER_UNAVAILABLE",
  endpointNotFound: "SMS_ENDPOINT_NOT_FOUND",
  endpointInactive: "SMS_ENDPOINT_INACTIVE",
  notEnabledOnNumber: "SMS_NOT_ENABLED_ON_NUMBER",
  outboundUnsupported: "SMS_OUTBOUND_UNSUPPORTED",
  inboundRouteNotReady: "SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY",
  inboundUnsupported: "SMS_INBOUND_UNSUPPORTED",
  recipientOptedOut: "SMS_RECIPIENT_OPTED_OUT",
} as const;
