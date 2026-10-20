import { timingSafeEqual } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { messagingEndpoints, messagingWebhookReceipts, phoneNumbers, smsMessages } from "../../common/db/schema.js";
import { sha256Hex } from "../../common/security/hashing.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { endpointCapabilities, endpointCredentials, endpointForNumber, endpointRef, numberSmsCapabilities } from "./messaging-endpoints.js";
import { MessagingProviderBindingService } from "./messaging-provider-binding.service.js";
import type { MessagingEndpointRef } from "./sms-domain.js";
import type { ProviderWebhookRequest } from "./sms-provider-adapter.js";
import { SmsProviderRegistry } from "./sms-provider-registry.js";

const ENDPOINT_ID = /^msep_[0-9a-z]{26,32}$/;
const MESSAGE_ID = /^smsm_[0-9a-z]{26}$/;
/** 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** How long a message's callback token is honoured: far past any provider's report retries. */
const MESSAGE_TOKEN_LIFETIME = "7 days";

/** A binding's webhook, proven to come from the account the binding lives in. */
export type AuthenticatedBindingWebhook = {
  readonly orgId: string;
  readonly bindingId: string;
  readonly provider: string;
  readonly providerAccountId: string;
};

export class MessagingIngressNotConfiguredError extends Error {
  constructor() {
    super("TELEPHONY_PUBLIC_BASE_URL is not configured.");
    this.name = "MessagingIngressNotConfiguredError";
  }
}

export type AuthenticatedMessagingWebhook = {
  readonly orgId: string;
  readonly phoneNumberId: string;
  /** The number's endpoint, active or not; null when SMS was never turned on for it. */
  readonly endpoint: MessagingEndpointRef | null;
  /** The URL the provider signed, for the adapter's parsing. */
  readonly canonicalUrl: string;
};

/**
 * Prove a provider's messaging webhook (an inbound text or a delivery report) came from the
 * account that owns the named registration (phase 1, generic over providers).
 *
 * The standard the voice webhooks set: the registration comes from the PATH (an id Acalys wrote
 * into the provider's configuration), the credential from that registration, the signed URL from
 * this deployment's configuration and never from request headers. The signature itself, and the
 * check that the signing account is the registration's own, are the provider adapter's. Every
 * failure is the same `null`, so the route is no oracle for which numbers exist.
 */
@Injectable()
export class MessagingIngressService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: SmsProviderRegistry,
    private readonly bindings: MessagingProviderBindingService,
  ) {}

  canonicalUrl(routePath: string): string {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
    if (base === "") throw new MessagingIngressNotConfiguredError();
    return `${base}${routePath}`;
  }

  async authenticate(input: {
    provider: string;
    phoneNumberId: string;
    routePath: string;
    purpose: "inbound" | "delivery";
    request: Omit<ProviderWebhookRequest, "canonicalUrl">;
  }): Promise<AuthenticatedMessagingWebhook | null> {
    const canonicalUrl = this.canonicalUrl(input.routePath);
    if (!this.providers.has(input.provider)) return null;
    const adapter = this.providers.get(input.provider);
    const [registration] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.id, input.phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!registration || registration.provider !== input.provider || !registration.number) return null;
    if (!numberSmsCapabilities(this.providers, registration.provider, registration.number).implemented) return null;
    if (adapter.credentialSource === "none") return null;
    const resolved = await this.credentials.resolve(registration);
    if (!resolved) return null;
    const verify = input.purpose === "delivery" && adapter.verifyDeliveryWebhook
      ? adapter.verifyDeliveryWebhook.bind(adapter)
      : adapter.verifyInboundWebhook.bind(adapter);
    const verified = await verify({ ...input.request, canonicalUrl, credentials: resolved.credentials });
    if (!verified.verified) return null;
    return {
      orgId: registration.orgId,
      phoneNumberId: registration.id,
      endpoint: await endpointForNumber(this.database.db, registration.orgId, registration.id),
      canonicalUrl,
    };
  }

  /**
   * A webhook to a binding Acalys owns (a provider's messaging profile URL): the binding comes from
   * the PATH, the credential from the binding's account, and the signature must be that account's.
   * A signature proves an account; which sender a text is for is decided afterwards, among that
   * account's own endpoints only (`endpointForInbound`).
   */
  async authenticateBinding(input: {
    provider: string;
    bindingId: string;
    request: Omit<ProviderWebhookRequest, "canonicalUrl">;
  }): Promise<AuthenticatedBindingWebhook | null> {
    if (!this.providers.has(input.provider)) return null;
    const adapter = this.providers.get(input.provider);
    if (!adapter.bindingWebhookPath || adapter.credentialSource === "none") return null;
    const binding = await this.bindings.bindingById(input.bindingId);
    if (!binding || binding.provider !== input.provider) return null;
    const resolved = await this.credentials.resolveAccount(binding.orgId, binding.provider, binding.telephonyProviderAccountId).catch(() => null);
    if (!resolved) return null;
    const canonicalUrl = this.canonicalUrl(adapter.bindingWebhookPath(binding.id));
    const verified = await adapter.verifyInboundWebhook({ ...input.request, canonicalUrl, credentials: resolved.credentials });
    if (!verified.verified) return null;
    return { orgId: binding.orgId, bindingId: binding.id, provider: binding.provider, providerAccountId: binding.telephonyProviderAccountId };
  }

  /**
   * The endpoint an authenticated binding webhook's text was sent to: the account's own sender at
   * that address -- active first, else the most recent one turned off (so a STOP in flight as SMS
   * was turned off still counts). Another account's or organization's sender is never found here.
   */
  async endpointForInbound(webhook: AuthenticatedBindingWebhook, address: string): Promise<MessagingEndpointRef | null> {
    const [row] = await this.database.db.select().from(messagingEndpoints).where(and(
      eq(messagingEndpoints.orgId, webhook.orgId),
      eq(messagingEndpoints.provider, webhook.provider),
      eq(messagingEndpoints.telephonyProviderAccountId, webhook.providerAccountId),
      eq(messagingEndpoints.kind, "e164"),
      eq(messagingEndpoints.address, address),
    )).orderBy(desc(messagingEndpoints.active), desc(messagingEndpoints.updatedAt)).limit(1);
    return row ? endpointRef(row) : null;
  }

  /**
   * A delivery report to the URL Acalys named when it sent: the endpoint comes from the PATH, the
   * credential from the endpoint's account, and the signature must be that account's.
   */
  async authenticateEndpointDelivery(input: {
    provider: string;
    endpointId: string;
    request: Omit<ProviderWebhookRequest, "canonicalUrl">;
    routePath: string;
  }): Promise<MessagingEndpointRef | null> {
    if (!ENDPOINT_ID.test(input.endpointId) || !this.providers.has(input.provider)) return null;
    const adapter = this.providers.get(input.provider);
    if (adapter.credentialSource === "none") return null;
    const [row] = await this.database.db.select().from(messagingEndpoints).where(eq(messagingEndpoints.id, input.endpointId)).limit(1);
    if (!row || row.provider !== input.provider) return null;
    const endpoint = endpointRef(row);
    if (!endpointCapabilities(this.providers, endpoint).implemented) return null;
    const credentials = await endpointCredentials(this.database.db, this.credentials, adapter, endpoint);
    if (!credentials) return null;
    const verify = adapter.verifyDeliveryWebhook ?? adapter.verifyInboundWebhook;
    const verified = await verify.call(adapter, { ...input.request, canonicalUrl: this.canonicalUrl(input.routePath), credentials });
    return verified.verified ? endpoint : null;
  }

  /**
   * A delivery report for a provider that signs nothing (`deliveryAuthentication: "message_token"`,
   * SMS phase 4B): the endpoint and message from the PATH, the token from the PATH checked in
   * constant time against the hash kept on that very message -- an outbound message of that
   * endpoint, through that provider, sent within the token's lifetime -- and then the adapter's
   * own checks against the endpoint's account credentials. One `null` for every failure.
   *
   * This is a capability, not a signature: anyone holding the URL can post to it. The URL is
   * random per message and only ever given to the provider; what a report can do is bounded to
   * moving that one message forward.
   */
  async authenticateMessageTokenDelivery(input: {
    provider: string;
    endpointId: string;
    messageId: string;
    token: string;
    request: Omit<ProviderWebhookRequest, "canonicalUrl">;
    routePath: string;
  }): Promise<{ readonly endpoint: MessagingEndpointRef; readonly canonicalUrl: string } | null> {
    if (!ENDPOINT_ID.test(input.endpointId) || !MESSAGE_ID.test(input.messageId) || !TOKEN.test(input.token)) return null;
    if (!this.providers.has(input.provider)) return null;
    const adapter = this.providers.get(input.provider);
    if (adapter.deliveryAuthentication !== "message_token" || adapter.credentialSource === "none") return null;
    const canonicalUrl = this.canonicalUrl(input.routePath);
    const [message] = await this.database.db.select({ tokenHash: smsMessages.deliveryTokenSha256, orgId: smsMessages.orgId }).from(smsMessages).where(and(
      eq(smsMessages.id, input.messageId), eq(smsMessages.endpointId, input.endpointId), eq(smsMessages.provider, input.provider),
      eq(smsMessages.direction, "outbound"), gt(smsMessages.createdAt, sql`clock_timestamp() - ${MESSAGE_TOKEN_LIFETIME}::interval`),
    )).limit(1);
    if (!message?.tokenHash) return null;
    const presented = Buffer.from(sha256Hex(input.token), "hex");
    const kept = Buffer.from(message.tokenHash, "hex");
    if (presented.length !== kept.length || !timingSafeEqual(presented, kept)) return null;
    const [row] = await this.database.db.select().from(messagingEndpoints).where(and(
      eq(messagingEndpoints.orgId, message.orgId), eq(messagingEndpoints.id, input.endpointId),
    )).limit(1);
    if (!row || row.provider !== input.provider) return null;
    const endpoint = endpointRef(row);
    if (!endpointCapabilities(this.providers, endpoint).implemented || !adapter.verifyDeliveryWebhook) return null;
    const credentials = await endpointCredentials(this.database.db, this.credentials, adapter, endpoint);
    if (!credentials) return null;
    const verified = await adapter.verifyDeliveryWebhook({ ...input.request, canonicalUrl, credentials });
    return verified.verified ? { endpoint, canonicalUrl } : null;
  }

  /** Whether a signed event was already processed for this scope. */
  async alreadyReceived(provider: string, scopeId: string, eventId: string): Promise<boolean> {
    const [row] = await this.database.db.select({ eventId: messagingWebhookReceipts.eventId }).from(messagingWebhookReceipts).where(and(
      eq(messagingWebhookReceipts.provider, provider), eq(messagingWebhookReceipts.scopeId, scopeId), eq(messagingWebhookReceipts.eventId, eventId),
    )).limit(1);
    return row !== undefined;
  }

  /** Once an event's effect has committed: a redelivery is answered without being read again. */
  async recordReceipt(orgId: string, provider: string, scopeId: string, eventId: string): Promise<void> {
    await this.database.db.insert(messagingWebhookReceipts).values({ orgId, provider, scopeId, eventId }).onConflictDoNothing();
  }
}
