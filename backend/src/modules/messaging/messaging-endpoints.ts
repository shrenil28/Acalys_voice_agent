import { and, eq } from "drizzle-orm";
import type { Database } from "../../common/db/database.js";
import { messagingEndpoints, phoneNumbers } from "../../common/db/schema.js";
import type { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import type { TelephonyProviderCredentials } from "../telephony/providers/telephony-provider-specs.js";
import { e164Country, e164SenderClass, type SmsProviderCapabilities } from "./sms-capabilities.js";
import type { MessagingEndpointRef } from "./sms-domain.js";
import type { SmsProviderAdapter } from "./sms-provider-adapter.js";
import type { SmsProviderRegistry } from "./sms-provider-registry.js";

type Reader = Pick<Database["db"], "select">;
type EndpointRow = typeof messagingEndpoints.$inferSelect;

export function endpointRef(row: EndpointRow): MessagingEndpointRef {
  return {
    id: row.id,
    orgId: row.orgId,
    kind: row.kind,
    address: row.address,
    country: row.country,
    provider: row.provider,
    providerAccountId: row.telephonyProviderAccountId,
    providerResourceId: row.providerResourceId,
    phoneNumberId: row.phoneNumberId,
    senderClass: row.senderClass,
    active: row.active,
    complianceGrandfatheredAt: row.complianceGrandfatheredAt,
    inboundRouteStatus: row.inboundRouteStatus,
    inboundRouteFailureCode: row.inboundRouteFailureCode,
    providerBindingId: row.providerBindingId,
  };
}

/** The country an endpoint sends from: declared, or derived from its number. */
export function endpointCountry(endpoint: Pick<MessagingEndpointRef, "kind" | "address" | "country">): string | null {
  return endpoint.country ?? (endpoint.kind === "e164" ? e164Country(endpoint.address) : null);
}

/** What SMS can do from this endpoint, from the one capability source. */
export function endpointCapabilities(registry: SmsProviderRegistry, endpoint: MessagingEndpointRef): SmsProviderCapabilities {
  return registry.capabilities({ provider: endpoint.provider, country: endpointCountry(endpoint), senderClass: endpoint.senderClass });
}

/**
 * What SMS could do on a phone number, whether or not it is turned on yet: the provider, the
 * number's country, and the sender class the number is known to be. What the dashboard offers and
 * what registration and update accept.
 */
export function numberSmsCapabilities(registry: SmsProviderRegistry, provider: string, number: string | null): SmsProviderCapabilities {
  return registry.capabilities({
    provider,
    country: number ? e164Country(number) : null,
    senderClass: number ? e164SenderClass(number) : "unknown",
  });
}

/** An endpoint of this organization, by id. Another organization's is indistinguishable from none. */
export async function endpointById(db: Reader, orgId: string, id: string): Promise<MessagingEndpointRef | null> {
  const [row] = await db.select().from(messagingEndpoints)
    .where(and(eq(messagingEndpoints.orgId, orgId), eq(messagingEndpoints.id, id))).limit(1);
  return row ? endpointRef(row) : null;
}

/** The endpoint a phone number is, active or not. */
export async function endpointForNumber(db: Reader, orgId: string, phoneNumberId: string): Promise<MessagingEndpointRef | null> {
  const [row] = await db.select().from(messagingEndpoints)
    .where(and(eq(messagingEndpoints.orgId, orgId), eq(messagingEndpoints.phoneNumberId, phoneNumberId))).limit(1);
  return row ? endpointRef(row) : null;
}

/** The active endpoint of this organization at an address (the SMS Tool names senders by address). */
export async function activeEndpointByAddress(db: Reader, orgId: string, address: string): Promise<MessagingEndpointRef | null> {
  const [row] = await db.select().from(messagingEndpoints)
    .where(and(eq(messagingEndpoints.orgId, orgId), eq(messagingEndpoints.address, address), eq(messagingEndpoints.active, true)))
    .limit(1);
  return row ? endpointRef(row) : null;
}

/**
 * The credentials an endpoint sends with, through the existing encrypted resolver: its phone
 * number's (carrier account, or a legacy per-number envelope), else its own carrier account.
 * `undefined` for an adapter that needs none; `null` when credentials are needed and unusable.
 */
export async function endpointCredentials(
  db: Reader,
  resolver: TelephonyCarrierCredentialResolver,
  adapter: Pick<SmsProviderAdapter, "credentialSource">,
  endpoint: MessagingEndpointRef,
): Promise<TelephonyProviderCredentials | null | undefined> {
  if (adapter.credentialSource === "none") return undefined;
  if (endpoint.phoneNumberId) {
    const [number] = await db.select().from(phoneNumbers)
      .where(and(eq(phoneNumbers.orgId, endpoint.orgId), eq(phoneNumbers.id, endpoint.phoneNumberId))).limit(1);
    if (!number) return null;
    return (await resolver.resolve(number).catch(() => null))?.credentials ?? null;
  }
  if (endpoint.providerAccountId) {
    return (await resolver.resolveAccount(endpoint.orgId, endpoint.provider, endpoint.providerAccountId).catch(() => null))?.credentials ?? null;
  }
  return null;
}
