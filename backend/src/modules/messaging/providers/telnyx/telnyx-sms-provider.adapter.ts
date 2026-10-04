import { Injectable } from "@nestjs/common";
import { telnyxCredentials, type TelephonyProviderCredentials } from "../../../telephony/providers/telephony-provider-specs.js";
import { telnyxPublicKey, verifyTelnyxSignature } from "../../../telephony/providers/telnyx/telnyx-webhook.adapter.js";
import type { MessagingBindingPort } from "../../messaging-binding.port.js";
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
import { TELNYX_MESSAGE_ID, TelnyxMessagingClient } from "./telnyx-messaging.client.js";
import { TELNYX_PROFILE_SETTINGS_VERSION, TelnyxMessagingProfilePort } from "./telnyx-messaging-profile.port.js";
import { telnyxAutoresponseSignal, telnyxDeliveryState, telnyxFailure } from "./telnyx-sms-vocabulary.js";

const E164 = /^\+[1-9][0-9]{6,14}$/;
const EVENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Webhook bodies are small; Telnyx's are a few kilobytes. */
const MAX_BODY_BYTES = 64 * 1024;
/** Telnyx MMS carries at most 10 media; more is not a Telnyx payload. */
const MAX_MEDIA = 10;
const MAX_TEXT = 1600;

const IMPLEMENTED = {
  implemented: true,
  certification: "fake_tested",
  inbound: true,
  outbound: true,
  twoWay: true,
  deliveryReceipts: true,
  // Acalys describes inbound media and sends text only: MMS is not implemented.
  mmsInbound: false,
  mmsOutbound: false,
  // Acalys owns the account's messaging profile and assigns each sender to it.
  webhookConfiguration: "automatic",
  inboundRouting: "provider_binding",
} as const;

const NOT_IMPLEMENTED_ROW = {
  implemented: false, certification: "untested", inbound: false, outbound: false, twoWay: false, deliveryReceipts: false,
  mmsInbound: false, mmsOutbound: false, supportedSenderClasses: [], webhookConfiguration: "unsupported",
  inboundRouting: "provider_binding",
} as const;

/**
 * What Acalys can do over Telnyx, by sending country and sender class (SMS phase 3B).
 *
 * United States only, where Acalys enforces the registration Telnyx documents for each class
 * (10DLC campaigns, toll-free verification); proven against a fake of Telnyx's API, not yet on the
 * live network. No `*` row: Telnyx sends elsewhere, but Acalys has established nothing about any
 * other country's rules over Telnyx, so nothing is claimed. Short codes and India are recorded as
 * not implemented.
 */
const TELNYX_SMS_CAPABILITIES: readonly SmsCapabilityEntry[] = [
  {
    country: "US",
    senderClasses: ["long_code", "10dlc"],
    capabilities: {
      ...IMPLEMENTED, supportedSenderClasses: ["long_code", "10dlc"], registrationType: "a2p_10dlc",
      evidence: "Telnyx Messaging API, messaging profiles and 10DLC docs (retrieved 2026-10-04); Acalys adapter tested against a fake Telnyx API.",
    },
  },
  {
    country: "US",
    senderClasses: ["toll_free"],
    capabilities: {
      ...IMPLEMENTED, supportedSenderClasses: ["toll_free"], registrationType: "toll_free_verification",
      evidence: "Telnyx toll-free verification docs (retrieved 2026-10-04); same Acalys send path as long codes, tested against a fake Telnyx API.",
    },
  },
  {
    country: "US",
    senderClasses: ["short_code"],
    capabilities: { ...NOT_IMPLEMENTED_ROW, registrationType: "short_code", evidence: "Telnyx offers short codes; Acalys cannot register a short-code endpoint yet." },
  },
  {
    country: "IN",
    senderClasses: ["alphanumeric", "dlt_header", "long_code"],
    capabilities: { ...NOT_IMPLEMENTED_ROW, registrationType: "india_dlt", evidence: "Indian domestic SMS needs DLT registration Acalys does not model over Telnyx. Not implemented." },
  },
];

type TelnyxEvent = { readonly id: string; readonly eventType: string; readonly occurredAt: Date | null; readonly payload: Record<string, unknown> };

/**
 * The signed body as a Telnyx v2 event, or null for anything that is not one. Called only after
 * the signature held; anything unexpected is refused, never guessed at.
 */
function readEvent(rawBody: Buffer | undefined): TelnyxEvent | null {
  if (!rawBody || rawBody.length > MAX_BODY_BYTES) return null;
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return null;
  }
  const data = (body as { data?: unknown } | null)?.data as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object" || data.record_type !== "event") return null;
  if (typeof data.id !== "string" || !EVENT_ID.test(data.id)) return null;
  if (typeof data.event_type !== "string" || !/^[a-z0-9_.]{1,64}$/.test(data.event_type)) return null;
  const payload = data.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const occurred = typeof data.occurred_at === "string" ? Date.parse(data.occurred_at) : Number.NaN;
  return { id: data.id, eventType: data.event_type, occurredAt: Number.isFinite(occurred) ? new Date(occurred) : null, payload: payload as Record<string, unknown> };
}

function phone(value: unknown): string | null {
  const number = (value as { phone_number?: unknown } | null)?.phone_number;
  return typeof number === "string" && E164.test(number) ? number : null;
}

/** The first error's numeric code, if Telnyx gave one; its text is never read. */
function errorCode(payload: Record<string, unknown>): number | null {
  const first = Array.isArray(payload.errors) ? payload.errors[0] as { code?: unknown } | undefined : undefined;
  const code = first?.code;
  if (typeof code === "number" && Number.isInteger(code) && code > 0 && code < 1_000_000) return code;
  return typeof code === "string" && /^[1-9][0-9]{0,5}$/.test(code) ? Number(code) : null;
}

function telnyxMedia(payload: Record<string, unknown>): NormalizedSmsMedia[] {
  const media = Array.isArray(payload.media) ? payload.media.slice(0, MAX_MEDIA) : [];
  return media.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const { url, content_type: contentType, size } = item as { url?: unknown; content_type?: unknown; size?: unknown };
    const described: NormalizedSmsMedia = {
      ...(typeof url === "string" && url.startsWith("https://") && url.length <= 2048 ? { url } : {}),
      ...(typeof contentType === "string" && /^[a-z]+\/[a-z0-9.+-]{1,100}$/i.test(contentType) ? { contentType } : {}),
      ...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
    };
    return Object.keys(described).length > 0 ? [described] : [];
  });
}

/**
 * Telnyx behind the SMS provider contract (SMS phase 3B).
 *
 * Telnyx signs every messaging webhook with the ACCOUNT's Ed25519 key over `timestamp|body`; the
 * account's public key is already part of its Telnyx credential (the one Call Control uses), so
 * there is no second credential. A verified signature proves the account; which sender a text is
 * for is then decided by the core against that account's endpoints, never by the payload alone.
 *
 * Inbound texts reach Acalys through the messaging profile Acalys owns in the account
 * (`bindings`); delivery reports through a per-message URL naming Acalys' own message row.
 */
@Injectable()
export class TelnyxSmsProviderAdapter implements SmsProviderAdapter {
  readonly provider = "telnyx";
  readonly credentialSource = "provider_account" as const;
  readonly bindingSettingsVersion = TELNYX_PROFILE_SETTINGS_VERSION;

  /** The HTTP clients for one account. Replaceable in tests, like every carrier seam. */
  clients: (apiKey: string) => Pick<TelnyxMessagingClient, "send" | "price"> = (apiKey) => new TelnyxMessagingClient(apiKey);
  profiles: (apiKey: string) => MessagingBindingPort = (apiKey) => new TelnyxMessagingProfilePort(apiKey);
  /** The clock the timestamp window is checked against. Replaceable in tests. */
  now: () => Date = () => new Date();

  async verifyInboundWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    return { verified: this.verified(input) };
  }

  async verifyDeliveryWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    return { verified: this.verified(input) };
  }

  /** `message.received` only; every other event on the profile's URL is not an inbound text. */
  async parseInboundWebhook(input: ProviderWebhookRequest): Promise<NormalizedInboundSms[]> {
    const event = readEvent(input.rawBody);
    if (!event || event.eventType !== "message.received") return [];
    const payload = event.payload;
    if (payload.direction !== "inbound" || typeof payload.id !== "string" || !TELNYX_MESSAGE_ID.test(payload.id)) return [];
    const from = phone(payload.from);
    const to = Array.isArray(payload.to) ? phone(payload.to[0]) : null;
    // A sender Acalys cannot attribute (a short code, an alphanumeric id) is not recorded.
    if (!from || !to) return [];
    const signal = telnyxAutoresponseSignal(payload.autoresponse_type);
    return [{
      channel: "sms",
      provider: this.provider,
      providerMessageId: payload.id,
      providerEventId: event.id,
      from,
      to,
      text: typeof payload.text === "string" ? payload.text.slice(0, MAX_TEXT) : "",
      media: telnyxMedia(payload),
      receivedAt: event.occurredAt ?? new Date(),
      ...(signal ? { providerSignal: signal } : {}),
    }];
  }

  /** `message.sent` and `message.finalized` for a text Acalys sent. */
  async parseDeliveryWebhook(input: ProviderWebhookRequest): Promise<NormalizedDeliveryEvent[]> {
    const event = readEvent(input.rawBody);
    if (!event || (event.eventType !== "message.sent" && event.eventType !== "message.finalized")) return [];
    const payload = event.payload;
    if (payload.direction !== "outbound" || typeof payload.id !== "string" || !TELNYX_MESSAGE_ID.test(payload.id)) return [];
    const recipient = Array.isArray(payload.to) ? payload.to[0] as { status?: unknown } | undefined : undefined;
    const state = telnyxDeliveryState(typeof recipient?.status === "string" ? recipient.status : "");
    const code = errorCode(payload);
    const failed = state === "failed" || state === "undelivered";
    return [{
      provider: this.provider,
      providerMessageId: payload.id,
      providerEventId: event.id,
      state,
      occurredAt: event.occurredAt ?? new Date(),
      ...(failed || code !== null ? { failure: telnyxFailure(code, "delivery") } : {}),
    }];
  }

  async send(input: ProviderSmsSendInput): Promise<ProviderSendResult> {
    const client = this.client(input.credentials);
    if (!client) return { type: "refused", failure: { code: "carrier_credentials_unavailable", category: "authentication", retryability: "permanent" } };
    const outcome = await client.send({ to: input.to, from: input.from.address, text: input.body, webhookUrl: input.statusCallbackUrl });
    if (outcome.kind === "accepted") return { type: "accepted", providerMessageId: outcome.id, state: telnyxDeliveryState(outcome.status) };
    if (outcome.kind === "refused") return { type: "refused", failure: telnyxFailure(outcome.code, "send", outcome.httpStatus) };
    return { type: "outcome_unknown" };
  }

  async fetchPrice(input: ProviderSmsPriceInput): Promise<NormalizedSmsPriceResult> {
    const client = this.client(input.credentials);
    if (!client) return { status: "pending" };
    const outcome = await client.price(input.providerMessageId);
    if (outcome.kind === "priced") return { status: "known", amountMicros: outcome.micros, currency: outcome.currency };
    return outcome.kind === "absent" ? { status: "unavailable" } : { status: "pending" };
  }

  /** Delivery reports name the endpoint and Acalys' message row; the endpoint's account signs them. */
  deliveryCallbackPath(endpoint: MessagingEndpointRef, messageId: string): string | null {
    return `/carrier/telnyx/sms-status/${endpoint.id}/${messageId}`;
  }

  bindingWebhookPath(bindingId: string): string {
    return `/carrier/telnyx/messaging/${bindingId}`;
  }

  bindings(credentials: TelephonyProviderCredentials): MessagingBindingPort {
    return this.profiles(telnyxCredentials(credentials).apiKey);
  }

  getCapabilities(context: SmsCapabilityContext): SmsProviderCapabilities {
    return lookupSmsCapabilities(TELNYX_SMS_CAPABILITIES, context);
  }

  /**
   * Ed25519 over `timestamp|body` with the account's public key, the timestamp within five minutes
   * of now (`verifyTelnyxSignature`, shared with Call Control). The exact bytes that arrived are
   * verified; nothing is parsed before.
   */
  private verified(input: ProviderWebhookVerificationInput): boolean {
    if (!input.rawBody || input.rawBody.length > MAX_BODY_BYTES) return false;
    let publicKey;
    try {
      publicKey = telnyxPublicKey(telnyxCredentials(input.credentials).publicKey);
    } catch {
      return false;
    }
    return verifyTelnyxSignature({
      publicKey,
      rawBody: input.rawBody,
      signature: input.headers["telnyx-signature-ed25519"],
      timestamp: input.headers["telnyx-timestamp"],
      receivedAt: this.now(),
    });
  }

  private client(credentials: TelephonyProviderCredentials | null) {
    if (!credentials) return null;
    try {
      return this.clients(telnyxCredentials(credentials).apiKey);
    } catch {
      return null;
    }
  }
}
