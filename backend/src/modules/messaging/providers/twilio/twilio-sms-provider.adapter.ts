import { Injectable } from "@nestjs/common";
import { verifyTwilioSignature } from "../../../calls/inbound/twilio-inbound.adapter.js";
import { twilioCredentials, type TelephonyProviderCredentials } from "../../../telephony/providers/telephony-provider-specs.js";
import {
  lookupSmsCapabilities, type SmsCapabilityContext, type SmsCapabilityEntry, type SmsProviderCapabilities,
} from "../../sms-capabilities.js";
import type {
  MessagingEndpointRef, NormalizedDeliveryEvent, NormalizedInboundSms, NormalizedSmsMedia, NormalizedSmsPriceResult,
  ProviderSendResult,
} from "../../sms-domain.js";
import type {
  ProviderSmsPriceInput, ProviderSmsSendInput, ProviderWebhookRequest, ProviderWebhookVerificationInput,
  ProviderWebhookVerificationResult, SmsProviderAdapter,
} from "../../sms-provider-adapter.js";
import { TwilioMessagingClient } from "./twilio-messaging.client.js";
import { twilioDeliveryState, twilioFailure } from "./twilio-sms-vocabulary.js";

const SID = /^(SM|MM)[0-9a-f]{32}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** Twilio delivers at most 10 media per message; more is not a Twilio payload. */
const MAX_MEDIA = 10;

const IMPLEMENTED = {
  implemented: true,
  certification: "fake_tested",
  inbound: true,
  outbound: true,
  twoWay: true,
  deliveryReceipts: true,
  // Acalys records media metadata only and sends text only: MMS is not implemented.
  mmsInbound: false,
  mmsOutbound: false,
  webhookConfiguration: "automatic",
  // The number's own SmsUrl, configured with its voice routing.
  inboundRouting: "number_webhook",
} as const;

/**
 * What Acalys can do over Twilio, by sending country and sender class.
 *
 * `implemented` describes Acalys' adapter, proven against a fake of Twilio's API and not yet on
 * the live network. The US rows name the registration Twilio documents for each sender class; the
 * `*` row keeps the behaviour phase 1 inherited (any Twilio number with SMS on), without claiming
 * a registration nobody has established for that country. India is recorded as Twilio documents
 * it and is not implemented: Twilio sells no Indian numbers, and domestic Indian traffic needs DLT
 * registration Acalys does not model yet.
 */
const TWILIO_SMS_CAPABILITIES: readonly SmsCapabilityEntry[] = [
  {
    country: "US",
    senderClasses: ["long_code", "10dlc"],
    capabilities: {
      ...IMPLEMENTED, supportedSenderClasses: ["long_code", "10dlc"], registrationType: "a2p_10dlc",
      evidence: "Twilio Messages API and A2P 10DLC docs; Acalys adapter tested against a fake Twilio API.",
    },
  },
  {
    country: "US",
    senderClasses: ["toll_free"],
    capabilities: {
      ...IMPLEMENTED, supportedSenderClasses: ["toll_free"], registrationType: "toll_free_verification",
      evidence: "Twilio toll-free messaging docs; same Acalys send path as long codes, tested against a fake Twilio API.",
    },
  },
  {
    country: "US",
    senderClasses: ["short_code"],
    capabilities: {
      implemented: false, certification: "untested", inbound: false, outbound: false, twoWay: false,
      deliveryReceipts: false, mmsInbound: false, mmsOutbound: false, supportedSenderClasses: [],
      webhookConfiguration: "unsupported", inboundRouting: "number_webhook", registrationType: "short_code",
      evidence: "Twilio offers short codes; Acalys cannot register a short-code endpoint yet.",
    },
  },
  {
    country: "IN",
    senderClasses: ["alphanumeric", "dlt_header", "long_code"],
    capabilities: {
      implemented: false, certification: "untested", inbound: false, outbound: false, twoWay: false,
      deliveryReceipts: false, mmsInbound: false, mmsOutbound: false, supportedSenderClasses: [],
      webhookConfiguration: "unsupported", inboundRouting: "number_webhook", registrationType: "india_dlt",
      evidence: "Twilio India guidelines: domestic alphanumeric senders need DLT pre-registration and are one-way; long codes not supported. Not implemented in Acalys.",
    },
  },
  {
    country: "*",
    senderClasses: ["long_code", "toll_free"],
    capabilities: {
      ...IMPLEMENTED, supportedSenderClasses: ["long_code", "toll_free"], registrationType: "unknown",
      evidence: "Any Twilio number with SMS on, as before phase 1; the country's own rules and registration are not modelled.",
    },
  },
];

/**
 * Twilio behind the SMS provider contract (phase 1).
 *
 * Wraps the code that already ran in production: the Messages API client, HMAC-SHA1 webhook
 * signatures over the configured URL with the signing account checked against the endpoint's
 * own, Twilio's status words and error numbers, and its price records. Behaviour is unchanged;
 * what changed is that only this file knows any of it.
 *
 * Inbound SMS routing (the number's SmsUrl) is still configured with the number's voice routing by
 * `CarrierNumberProvisioningService`: Twilio sets both in one IncomingPhoneNumber update, and that
 * Twilio-specific provisioning path already owns the read-back evidence. No `configureInboundWebhook`
 * here, deliberately, so the two cannot disagree.
 */
@Injectable()
export class TwilioSmsProviderAdapter implements SmsProviderAdapter {
  readonly provider = "twilio";
  readonly credentialSource = "provider_account" as const;

  /** The HTTP client for one account. Replaceable in tests, like every carrier seam. */
  clients: (accountSid: string, authToken: string) => Pick<TwilioMessagingClient, "send" | "price"> =
    (accountSid, authToken) => new TwilioMessagingClient(accountSid, authToken);

  async verifyInboundWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    return { verified: this.verified(input) };
  }

  async verifyDeliveryWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    return { verified: this.verified(input) };
  }

  async parseInboundWebhook(input: ProviderWebhookRequest): Promise<NormalizedInboundSms[]> {
    const params = input.params ?? {};
    const sid = params.MessageSid ?? "";
    const from = params.From ?? "";
    // A sender Acalys cannot attribute (a short code, an alphanumeric id) is not recorded.
    if (!SID.test(sid) || !E164.test(from)) return [];
    return [{
      channel: "sms",
      provider: this.provider,
      ...(params.AccountSid ? { providerAccountId: params.AccountSid } : {}),
      providerMessageId: sid,
      from,
      to: params.To ?? "",
      text: params.Body ?? "",
      media: twilioMedia(params),
      receivedAt: new Date(),
    }];
  }

  async parseDeliveryWebhook(input: ProviderWebhookRequest): Promise<NormalizedDeliveryEvent[]> {
    const params = input.params ?? {};
    const sid = params.MessageSid ?? "";
    if (!SID.test(sid)) return [];
    const state = twilioDeliveryState(params.MessageStatus ?? params.SmsStatus ?? "");
    const errorCode = /^[1-9][0-9]{0,5}$/.test(params.ErrorCode ?? "") ? Number(params.ErrorCode) : null;
    const failed = state === "failed" || state === "undelivered";
    return [{
      provider: this.provider,
      ...(params.AccountSid ? { providerAccountId: params.AccountSid } : {}),
      providerMessageId: sid,
      state,
      occurredAt: new Date(),
      // Twilio names an error only on a failure; a code on any report is kept, as before.
      ...(failed || errorCode !== null ? { failure: twilioFailure(errorCode, "delivery") } : {}),
    }];
  }

  async send(input: ProviderSmsSendInput): Promise<ProviderSendResult> {
    const client = this.client(input.credentials);
    if (!client) return { type: "refused", failure: { code: "carrier_credentials_unavailable", category: "authentication", retryability: "permanent" } };
    const outcome = await client.send({
      to: input.to,
      from: input.from.address,
      body: input.body,
      statusCallback: input.statusCallbackUrl ?? "",
    });
    if (outcome.kind === "accepted") {
      return { type: "accepted", providerMessageId: outcome.sid, state: twilioDeliveryState(outcome.status) };
    }
    if (outcome.kind === "refused") return { type: "refused", failure: twilioFailure(outcome.code, "send", outcome.httpStatus) };
    return { type: "outcome_unknown" };
  }

  async fetchPrice(input: ProviderSmsPriceInput): Promise<NormalizedSmsPriceResult> {
    const client = this.client(input.credentials);
    if (!client) return { status: "pending" };
    const outcome = await client.price(input.providerMessageId);
    if (outcome.kind === "priced") return { status: "known", amountMicros: outcome.micros, currency: outcome.currency };
    // A message Twilio no longer has can never be priced.
    return outcome.kind === "absent" ? { status: "unavailable" } : { status: "pending" };
  }

  /** The route Twilio reports delivery to; the existing URL shape, so messages in flight still settle. */
  deliveryCallbackPath(endpoint: MessagingEndpointRef, messageId: string): string | null {
    return endpoint.phoneNumberId ? `/carrier/twilio/sms-status/${endpoint.phoneNumberId}/${messageId}` : null;
  }

  getCapabilities(context: SmsCapabilityContext): SmsProviderCapabilities {
    return lookupSmsCapabilities(TWILIO_SMS_CAPABILITIES, context);
  }

  /**
   * HMAC-SHA1 over the configured URL and every parameter, compared in constant time
   * (`verifyTwilioSignature`), and the signing account must be the endpoint's own: a valid
   * signature proves an account, not an entitlement to this endpoint.
   */
  private verified(input: ProviderWebhookVerificationInput): boolean {
    let credentials: ReturnType<typeof twilioCredentials>;
    try {
      credentials = twilioCredentials(input.credentials);
    } catch {
      return false;
    }
    const params = input.params;
    if (!params) return false;
    if (!verifyTwilioSignature({
      url: input.canonicalUrl,
      params,
      signature: input.headers["x-twilio-signature"] ?? "",
      authToken: credentials.authToken,
    })) return false;
    return params.AccountSid === credentials.accountSid;
  }

  private client(credentials: TelephonyProviderCredentials | null) {
    if (!credentials) return null;
    try {
      const { accountSid, authToken } = twilioCredentials(credentials);
      return this.clients(accountSid, authToken);
    } catch {
      return null;
    }
  }
}

/** Twilio's `NumMedia` / `MediaUrlN` / `MediaContentTypeN`, described and never fetched. */
function twilioMedia(params: Readonly<Record<string, string>>): NormalizedSmsMedia[] {
  const count = Math.min(MAX_MEDIA, /^[0-9]{1,2}$/.test(params.NumMedia ?? "") ? Number(params.NumMedia) : 0);
  const media: NormalizedSmsMedia[] = [];
  for (let index = 0; index < count; index += 1) {
    const url = params[`MediaUrl${index}`];
    const contentType = params[`MediaContentType${index}`];
    if (!url && !contentType) continue;
    media.push({ ...(url ? { url } : {}), ...(contentType ? { contentType } : {}) });
  }
  return media;
}
