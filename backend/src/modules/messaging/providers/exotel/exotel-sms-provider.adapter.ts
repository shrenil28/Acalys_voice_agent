import { Injectable } from "@nestjs/common";
import { EXOTEL_API_ORIGINS } from "../../../telephony/providers/exotel/exotel-api.js";
import type { ExotelCredentials } from "../../../telephony/providers/exotel/exotel-credentials.js";
import { exotelCredentials, type TelephonyProviderCredentials } from "../../../telephony/providers/telephony-provider-specs.js";
import { lookupSmsCapabilities, type SmsCapabilityContext, type SmsCapabilityEntry, type SmsProviderCapabilities } from "../../sms-capabilities.js";
import type {
  MessagingEndpointRef, NormalizedDeliveryEvent, NormalizedInboundSms, NormalizedSmsPriceResult, ProviderSendResult,
} from "../../sms-domain.js";
import { smsSegments } from "../../sms-encoding.js";
import type {
  ProviderSmsSendInput, ProviderSmsStatusInput, ProviderWebhookRequest, ProviderWebhookVerificationInput,
  ProviderWebhookVerificationResult, SmsProviderAdapter,
} from "../../sms-provider-adapter.js";
import { EXOTEL_SMS_SID, ExotelMessagingClient, exotelMessageRecord } from "./exotel-messaging.client.js";
import { exotelDeliveryReading, exotelSendFailure, exotelSmsType } from "./exotel-sms-vocabulary.js";

/** Exotel's documented maximum body (Send SMS: "Max 2000 characters"). */
const MAX_BODY_CHARACTERS = 2000;
/** Delivery callbacks are a dozen short form fields. */
const MAX_CALLBACK_FIELDS = 32;
const MAX_FIELD_LENGTH = 256;
const E164 = /^\+[1-9][0-9]{6,14}$/;

const NOT_IMPLEMENTED_ROW = {
  implemented: false, certification: "untested", inbound: false, outbound: false, twoWay: false, deliveryReceipts: false,
  mmsInbound: false, mmsOutbound: false, supportedSenderClasses: [], webhookConfiguration: "unsupported",
  inboundRouting: "number_webhook",
} as const;

/**
 * What Acalys can do over Exotel, by sending country and sender class (SMS phase 4B).
 *
 * India domestic DLT, outbound only: a DLT Header is an alphanumeric Sender ID that cannot receive
 * a reply, so it is neither inbound nor two-way, and Acalys implements no Exotel inbound SMS for
 * any sender. Delivery reports come to a per-message URL Acalys names on each send (`automatic`).
 * Proven against a fake of Exotel's documented API, not yet on the live network. No `*` row:
 * nothing is claimed for any other country or for ExoPhones.
 */
export const EXOTEL_SMS_CAPABILITIES: readonly SmsCapabilityEntry[] = [
  {
    country: "IN",
    senderClasses: ["dlt_header"],
    capabilities: {
      implemented: true,
      certification: "fake_tested",
      inbound: false,
      outbound: true,
      twoWay: false,
      deliveryReceipts: true,
      mmsInbound: false,
      mmsOutbound: false,
      supportedSenderClasses: ["dlt_header"],
      webhookConfiguration: "automatic",
      inboundRouting: "number_webhook",
      registrationType: "india_dlt",
      regulatoryParameters: "india_dlt",
      senderTransport: "verified_configuration",
      evidence: "Exotel Send SMS, SMS Details, SMS Webhooks and SMS Status Codes (developer.exotel.com, retrieved 2026-10-21); Acalys adapter tested against a fake Exotel API.",
    },
  },
  {
    country: "IN",
    senderClasses: ["long_code", "alphanumeric", "short_code", "unknown"],
    capabilities: { ...NOT_IMPLEMENTED_ROW, registrationType: "india_dlt", evidence: "Indian commercial SMS goes only from a registered DLT Header; Acalys sends nothing else over Exotel." },
  },
];

/**
 * Exotel behind the SMS provider contract (SMS phase 4B): India domestic DLT texts, outbound.
 *
 * Credentials are the account's existing Exotel credential (the one its voice integration uses),
 * on that account's own cluster host; an account in a cluster Acalys does not know is refused,
 * never sent through another. The adapter maps facts it is given -- the Header, the rendered body,
 * the verified PE and Template DLT ids and the template's category -- onto Exotel's parameters; it
 * decides nothing about whether the text is allowed, which the India policy did before.
 *
 * Exotel signs nothing it sends (no signature, secret or authentication scheme is documented for
 * the StatusCallback). A delivery report is therefore proven by a random per-message token Acalys
 * put in the callback URL and keeps only as a hash (`deliveryAuthentication: "message_token"`),
 * then bound to the account (`AccountSid`, when Exotel includes it), the message's Exotel SID and
 * its recipient. That is a capability, not a signature; see docs/EXOTEL_SMS_INTEGRATION.md.
 */
@Injectable()
export class ExotelSmsProviderAdapter implements SmsProviderAdapter {
  readonly provider = "exotel";
  readonly credentialSource = "provider_account" as const;
  readonly deliveryAuthentication = "message_token" as const;

  /** The HTTP client for one account. Replaceable in tests, like every carrier seam. */
  clients: (credentials: ExotelCredentials) => Pick<ExotelMessagingClient, "send" | "lookup"> = (credentials) => new ExotelMessagingClient(credentials);

  /** No Exotel inbound SMS is implemented: nothing arriving can be verified as one. */
  async verifyInboundWebhook(): Promise<ProviderWebhookVerificationResult> {
    return { verified: false };
  }

  async parseInboundWebhook(): Promise<NormalizedInboundSms[]> {
    return [];
  }

  /**
   * The token was checked by the core before this is asked. Here: the report is an Exotel form
   * of bounded size, and when it names an account, that account is the endpoint's own.
   */
  async verifyDeliveryWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    const params = input.params;
    if (!params) return { verified: false };
    const entries = Object.entries(params);
    if (entries.length === 0 || entries.length > MAX_CALLBACK_FIELDS || entries.some(([, value]) => value.length > MAX_FIELD_LENGTH)) return { verified: false };
    let credentials: ExotelCredentials;
    try {
      credentials = exotelCredentials(input.credentials);
    } catch {
      return { verified: false };
    }
    if (params.AccountSid !== undefined && params.AccountSid !== credentials.accountSid) return { verified: false };
    return { verified: true };
  }

  /** A StatusCallback: `SmsSid`, `To`, `Status`, `DetailedStatusCode`, `SmsUnits`, ... (form-encoded). */
  async parseDeliveryWebhook(input: ProviderWebhookRequest): Promise<NormalizedDeliveryEvent[]> {
    const params = input.params;
    if (!params || typeof params.SmsSid !== "string" || !EXOTEL_SMS_SID.test(params.SmsSid)) return [];
    const record = exotelMessageRecord({ Sid: params.SmsSid, Status: params.Status, To: params.To, DetailedStatusCode: params.DetailedStatusCode, SmsUnits: params.SmsUnits });
    if (!record) return [];
    return [this.event(record)];
  }

  async send(input: ProviderSmsSendInput): Promise<ProviderSendResult> {
    const regulatory = input.regulatory;
    // The core never hands a DLT Header over without its verified identities; refuse if it did.
    if (!regulatory || regulatory.scheme !== "india_dlt" || input.from.kind !== "alphanumeric") {
      return { type: "refused", failure: { code: "sender_registration_incomplete", category: "registration", retryability: "permanent" } };
    }
    const smsType = exotelSmsType(regulatory.category);
    if (!smsType) return { type: "refused", failure: { code: "provider_category_unsupported", category: "registration", retryability: "permanent" } };
    if (!E164.test(input.to) || [...input.body].length > MAX_BODY_CHARACTERS || input.body.length === 0) {
      return { type: "refused", failure: { code: "message_body_invalid", category: "provider_rejection", retryability: "permanent" } };
    }
    const client = this.client(input.credentials);
    if (!client) return { type: "refused", failure: { code: "carrier_credentials_unavailable", category: "authentication", retryability: "permanent" } };
    const outcome = await client.send({
      from: input.from.address,
      to: input.to,
      body: input.body,
      encoding: smsSegments(input.body).encoding === "UCS-2" ? "unicode" : "plain",
      smsType,
      dltEntityId: regulatory.principalEntityId,
      dltTemplateId: regulatory.contentTemplateId,
      statusCallback: input.statusCallbackUrl,
    });
    if (outcome.kind === "accepted") {
      const reading = exotelDeliveryReading(outcome.status, outcome.detailedStatusCode);
      // An accepted message is never already "delivered" or "failed" by its own answer; a later report says so.
      const state = reading.state === "queued" || reading.state === "sent" ? reading.state : "queued";
      return { type: "accepted", providerMessageId: outcome.sid, state };
    }
    if (outcome.kind === "refused") {
      const failure = exotelSendFailure(outcome.httpStatus, outcome.code);
      return failure ? { type: "refused", failure } : { type: "outcome_unknown" };
    }
    return { type: "outcome_unknown" };
  }

  /** Exotel's own record, for a message whose report is overdue. */
  async fetchStatus(input: ProviderSmsStatusInput): Promise<NormalizedDeliveryEvent | null> {
    const client = this.client(input.credentials);
    if (!client) return null;
    const outcome = await client.lookup(input.providerMessageId);
    if (outcome.kind !== "found") return null;
    const event = this.event(outcome.record);
    return event.state === "unknown" ? null : event;
  }

  /**
   * Exotel reports a `Price` without a currency in its documented answers, so no price is
   * claimed: `unavailable`, never a guessed rupee amount.
   */
  async fetchPrice(): Promise<NormalizedSmsPriceResult> {
    return { status: "unavailable" };
  }

  /** Delivery reports name the endpoint, Acalys' message row and that message's callback token. */
  deliveryCallbackPath(endpoint: MessagingEndpointRef, messageId: string, token?: string): string | null {
    if (!token) return null;
    return `/carrier/exotel/sms-status/${endpoint.id}/${messageId}/${token}`;
  }

  getCapabilities(context: SmsCapabilityContext): SmsProviderCapabilities {
    return lookupSmsCapabilities(EXOTEL_SMS_CAPABILITIES, context);
  }

  private event(record: { sid: string; to: string | null; status: string; detailedStatusCode: number | null; units: number | null }): NormalizedDeliveryEvent {
    const reading = exotelDeliveryReading(record.status, record.detailedStatusCode);
    return {
      provider: this.provider,
      providerMessageId: record.sid,
      state: reading.state,
      occurredAt: new Date(),
      ...(reading.failure ? { failure: reading.failure } : {}),
      ...(record.to ? { recipient: record.to } : {}),
      ...(record.units !== null ? { providerUnits: record.units } : {}),
    };
  }

  /** The account's client on its own cluster; an unknown cluster is never another's host. */
  private client(credentials: TelephonyProviderCredentials | null) {
    if (!credentials) return null;
    try {
      const exotel = exotelCredentials(credentials);
      if (!Object.hasOwn(EXOTEL_API_ORIGINS, exotel.region)) return null;
      return this.clients(exotel);
    } catch {
      return null;
    }
  }
}
