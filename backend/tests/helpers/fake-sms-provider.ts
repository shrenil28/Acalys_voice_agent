import { lookupSmsCapabilities, type SmsCapabilityContext, type SmsCapabilityEntry, type SmsProviderCapabilities } from "../../src/modules/messaging/sms-capabilities.js";
import type {
  MessagingEndpointRef, NormalizedDeliveryEvent, NormalizedInboundSms, NormalizedSmsPriceResult, ProviderSendResult,
} from "../../src/modules/messaging/sms-domain.js";
import type {
  ProviderSmsPriceInput, ProviderSmsSendInput, ProviderWebhookRequest, ProviderWebhookVerificationInput,
  ProviderWebhookVerificationResult, SmsProviderAdapter,
} from "../../src/modules/messaging/sms-provider-adapter.js";

/**
 * A second SMS provider that exists only in tests (SMS foundation phase 1).
 *
 * It proves the core is provider-neutral: everything a real adapter would hand back, scripted, with
 * no Twilio vocabulary anywhere. It is never imported by `src/` and never in the production
 * provider list (a boundary test enforces both); a test registers it on the app's registry.
 *
 * Capabilities, by design unlike Twilio's: E.164 long codes in XA are two-way; an alphanumeric
 * sender in XA can only send (as India's DLT headers can); XB long codes can only receive; US long
 * codes are two-way, so US policy and registrations can be exercised without Twilio.
 */
export const FAKE_SMS_PROVIDER = "fakesms";

const BASE: Omit<SmsProviderCapabilities, "inbound" | "outbound" | "twoWay" | "supportedSenderClasses" | "evidence"> = {
  implemented: true,
  certification: "fake_tested",
  deliveryReceipts: true,
  mmsInbound: false,
  mmsOutbound: false,
  webhookConfiguration: "manual",
  // The number's own webhook, like Twilio: the binding rule never applies to the fake.
  inboundRouting: "number_webhook",
  registrationType: "none",
};

const FAKE_CAPABILITIES: readonly SmsCapabilityEntry[] = [
  { country: "XA", senderClasses: ["long_code"], capabilities: { ...BASE, inbound: true, outbound: true, twoWay: true, supportedSenderClasses: ["long_code"], evidence: "test fake" } },
  { country: "XA", senderClasses: ["alphanumeric"], capabilities: { ...BASE, inbound: false, outbound: true, twoWay: false, supportedSenderClasses: ["alphanumeric"], evidence: "test fake" } },
  { country: "XB", senderClasses: ["long_code"], capabilities: { ...BASE, inbound: true, outbound: false, twoWay: false, supportedSenderClasses: ["long_code"], evidence: "test fake" } },
  // A real country, so compliance (US policy, US registrations) can be driven without Twilio (phase 2).
  { country: "US", senderClasses: ["long_code"], capabilities: { ...BASE, inbound: true, outbound: true, twoWay: true, supportedSenderClasses: ["long_code"], evidence: "test fake" } },
];

export class FakeSmsProviderAdapter implements SmsProviderAdapter {
  readonly provider = FAKE_SMS_PROVIDER;
  readonly credentialSource = "none" as const;

  readonly sends: ProviderSmsSendInput[] = [];
  readonly priced: string[] = [];
  /** The next send's answer; `throw` simulates a lost connection. Default: accepted with a fresh id. */
  next: ProviderSendResult | "throw" | null = null;
  price: NormalizedSmsPriceResult = { status: "pending" };

  async verifyInboundWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult> {
    return { verified: input.headers["x-fake-signature"] === "valid" };
  }

  async parseInboundWebhook(input: ProviderWebhookRequest): Promise<NormalizedInboundSms[]> {
    const body = JSON.parse(String(input.rawBody ?? "{}")) as { id: string; from: string; to: string; text: string };
    return [{ channel: "sms", provider: this.provider, providerMessageId: body.id, from: body.from, to: body.to, text: body.text, media: [], receivedAt: new Date() }];
  }

  async parseDeliveryWebhook(input: ProviderWebhookRequest): Promise<NormalizedDeliveryEvent[]> {
    const body = JSON.parse(String(input.rawBody ?? "{}")) as { id: string; state: NormalizedDeliveryEvent["state"] };
    return [{ provider: this.provider, providerMessageId: body.id, state: body.state, occurredAt: new Date() }];
  }

  async send(input: ProviderSmsSendInput): Promise<ProviderSendResult> {
    this.sends.push(input);
    const next = this.next;
    this.next = null;
    if (next === "throw") throw new Error("connection reset");
    // A UUID-shaped id: provider ids are opaque, never a Twilio SID.
    return next ?? { type: "accepted", providerMessageId: `0b5e${String(this.sends.length).padStart(4, "0")}-6f0c-4d2a-9f3e-${Date.now().toString(16).padStart(12, "0").slice(-12)}`, state: "queued" };
  }

  async fetchPrice(input: ProviderSmsPriceInput): Promise<NormalizedSmsPriceResult> {
    this.priced.push(input.providerMessageId);
    return this.price;
  }

  deliveryCallbackPath(_endpoint: MessagingEndpointRef, _messageId: string): string | null {
    return null;
  }

  getCapabilities(context: SmsCapabilityContext): SmsProviderCapabilities {
    return lookupSmsCapabilities(FAKE_CAPABILITIES, context);
  }
}
