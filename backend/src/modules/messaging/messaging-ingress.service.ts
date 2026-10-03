import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { phoneNumbers } from "../../common/db/schema.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { endpointForNumber, numberSmsCapabilities } from "./messaging-endpoints.js";
import type { MessagingEndpointRef } from "./sms-domain.js";
import type { ProviderWebhookRequest } from "./sms-provider-adapter.js";
import { SmsProviderRegistry } from "./sms-provider-registry.js";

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
}
