import type { TelephonyProviderCredentials } from "../telephony/providers/telephony-provider-specs.js";
import type { MessagingBindingPort } from "./messaging-binding.port.js";
import type { SmsCapabilityContext, SmsProviderCapabilities } from "./sms-capabilities.js";
import type {
  MessagingEndpointRef, NormalizedDeliveryEvent, NormalizedInboundSms, NormalizedSmsPriceResult, ProviderSendResult,
  SmsRegulatoryParameters,
} from "./sms-domain.js";

/**
 * The contract every SMS provider implements (phase 1).
 *
 * An adapter knows its provider's wire formats, signatures, status words, error codes and price
 * semantics, and nothing about Acalys' policy, persistence or tenants. The messaging core knows
 * policy and persistence, and nothing about any provider. They meet in the normalized types.
 *
 * Credentials are resolved by the core from the endpoint's own carrier account (or a number's
 * legacy envelope) through the existing encrypted resolver, and handed in per call; an adapter
 * never looks credentials up itself and never holds them beyond the call.
 */

/** A provider webhook as it arrived: the exact parameters and the headers that can sign it. */
export type ProviderWebhookRequest = {
  /** The URL the provider signed, built from this deployment's configuration, never from headers. */
  readonly canonicalUrl: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Form parameters, for providers that post forms. */
  readonly params?: Readonly<Record<string, string>>;
  /** The exact bytes, for providers that sign the body. */
  readonly rawBody?: Buffer;
};

export type ProviderWebhookVerificationInput = ProviderWebhookRequest & {
  readonly credentials: TelephonyProviderCredentials;
};

/**
 * Whether the request is provably from the provider account that owns the endpoint. One failure
 * shape: why it failed is never reported, so a webhook route is no oracle.
 */
export type ProviderWebhookVerificationResult = { readonly verified: true } | { readonly verified: false };

export type ProviderSmsSendInput = {
  readonly credentials: TelephonyProviderCredentials | null;
  readonly from: Pick<MessagingEndpointRef, "kind" | "address" | "providerResourceId">;
  readonly to: string;
  /** The final text, sent exactly as given: a rendered template is never trimmed or rewritten. */
  readonly body: string;
  /** Where the provider should report delivery; built by the core from `deliveryCallbackPath`. */
  readonly statusCallbackUrl: string | null;
  /**
   * The regulated identities the sender's capabilities require (`regulatoryParameters`), resolved
   * by the core from verified records; null for every other send.
   */
  readonly regulatory?: SmsRegulatoryParameters | null;
};

export type ProviderSmsStatusInput = {
  readonly credentials: TelephonyProviderCredentials | null;
  readonly providerMessageId: string;
};

export type ProviderSmsPriceInput = {
  readonly credentials: TelephonyProviderCredentials | null;
  readonly providerMessageId: string;
};

export interface SmsProviderAdapter {
  readonly provider: string;
  /**
   * Where this provider's credentials come from: the endpoint's carrier account (every real
   * provider), or nowhere (`none`, which only a test fake may declare).
   */
  readonly credentialSource: "provider_account" | "none";

  verifyInboundWebhook(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult>;
  /** Zero texts for a payload that is not one this adapter can attribute (an unsupported sender). */
  parseInboundWebhook(input: ProviderWebhookRequest): Promise<NormalizedInboundSms[]>;
  verifyDeliveryWebhook?(input: ProviderWebhookVerificationInput): Promise<ProviderWebhookVerificationResult>;
  parseDeliveryWebhook(input: ProviderWebhookRequest): Promise<NormalizedDeliveryEvent[]>;

  send(input: ProviderSmsSendInput): Promise<ProviderSendResult>;
  fetchPrice?(input: ProviderSmsPriceInput): Promise<NormalizedSmsPriceResult>;
  /**
   * The provider's own current record of one sent message, as a delivery event, for a message
   * whose report is overdue; null when the provider has no such message or cannot say yet.
   */
  fetchStatus?(input: ProviderSmsStatusInput): Promise<NormalizedDeliveryEvent | null>;

  /**
   * How a delivery report proves it is the provider's: by the provider's own signature (the
   * default), or -- for a provider that signs nothing -- by a random per-message token Acalys put
   * in the callback URL (`message_token`), whose hash the core keeps and checks.
   */
  readonly deliveryAuthentication?: "provider_signature" | "message_token";

  /**
   * The route path a delivery report for this message should come back to, or null when the
   * provider reports delivery some other way. Provider routes differ (signature schemes and path
   * shapes), which is why the adapter, not the core, names them. `token` is the message's callback
   * token for `message_token` providers, and absent otherwise.
   */
  deliveryCallbackPath(endpoint: MessagingEndpointRef, messageId: string, token?: string): string | null;

  getCapabilities(context: SmsCapabilityContext): SmsProviderCapabilities;

  /**
   * For a provider whose capabilities route inbound texts through a binding
   * (`inboundRouting: "provider_binding"`): the binding operations for one account, the version of
   * the settings the adapter requires of a binding (bumped to re-apply every one), and the route
   * the binding's webhook comes back to. All absent for a provider that routes by the number.
   */
  bindings?(credentials: TelephonyProviderCredentials): MessagingBindingPort;
  readonly bindingSettingsVersion?: string;
  bindingWebhookPath?(bindingId: string): string;
}
